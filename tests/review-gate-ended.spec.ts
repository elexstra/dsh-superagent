/**
 * 2026-12-21：review 的戳门槛终局不能死在「最新 Assignment 已 ended」上（维修单 696b3fd1，来源巡检
 * insp-20261221-1811）。蜂群里 review 常常跑在已 ended 的 Assignment 上：它多轮不落戳时，原先写 failed
 * 报告的路径会被 Assignments.report 以 assignmentEnded 拒绝，异常又被 background() 吞掉，工单因此永远
 * 停在原地。终局改走工单级出口：reviewState=blocked + ticket.review_settled，orchestrator 拿到 review_blocked
 * 决策，同一 step 不再追打。
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { latestAssignment } from '../src/core/index.ts'
import { KV } from '../src/kv.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })

/** Flip the executor's swarm switch the way the panel writes it, before the ticket is created. */
const swarm = (on: boolean) => {
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, swarm: on } })
}
/**
 * A turn of a Session's agent starts and ends, as DSH says. The start is as much a fact as the end: the Executor counts the
 * tools of one turn only, and a stamping call of an earlier turn (the authorize that dispatched this ticket) must not count
 * as this turn's. It clears that count when a turn starts, so a helper that only emits the end leaves the count to whatever
 * delivery happened to wake the Session meanwhile.
 */
const idle = (sessionId: string) => {
  const agent = h.agents.get(sessionId)!
  agent.status = 'running'
  h.ctx.emit('agent/status', { agent, status: 'running' } as never)
  agent.status = 'idle'
  h.ctx.emit('agent/status', { agent, status: 'idle' } as never)
}
/** The prompts a Session got for ending a turn without a successful stamping call. */
const bounces = (sessionId: string) => h.deliveries.mock.calls.map(([call]) => call)
  .filter(call => call.sessionId === sessionId && call.text.includes('ended without'))
/** DSH's host reports a subagent settled: the review records that it owes a verdict. */
const settled = (ticketId: string) => {
  h.ctx.emit('session/event', { id: 'review-' + ticketId } as never, { type: 'user/message', data: { id: 'settled-' + ticketId, role: 'user',
    content: [{ type: 'text', text: 'Subagent drill-exec settled' }], source: { kind: 'subagent-settled', form: 'notice' } } } as never)
}

it('hands a review that cannot stamp on an ended Assignment to the orchestrator instead of dying in the gate', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
  const review = 'review-' + one.ticket.id
  // 蜂群里 review 的授权把先前的 pending 段折叠成 ended/decided：它此后就在一个 ended 的 Assignment 上工作。
  expect(latestAssignment(ticket())?.state).toBe('ended')
  idle(review)
  await h.runtime.idle()
  settled(one.ticket.id)
  idle(review)
  await vi.waitFor(() => expect(bounces(review)).toHaveLength(1))
  idle(review)
  await vi.waitFor(() => expect(bounces(review)).toHaveLength(2))
  // 第三轮是门槛的最后一句话：必须落到工单并交给 orchestrator，而不是在 ended 的 Assignment 上抛错后消失。
  idle(review)
  await vi.waitFor(() => expect(ticket().reviewState).toMatchObject({ state: 'blocked', summary: expect.stringContaining('连续 3 轮') }))
  await h.runtime.idle()
  expect(h.runtime.store.get(KV.executor.gate(review))?.gated).toBeDefined()
  const decisions = () => h.deliveries.mock.calls.map(([call]) => call)
    .filter(call => call.sessionId === h.runtime.masterId && call.text.includes('review 报 blocked'))
  expect(decisions()).toHaveLength(1)
  expect(h.runtime.store.get(KV.runtime.decisionDelivered('review-blocked:' + one.ticket.id + ':' + ticket().reviewState!.at))).toBeDefined()
  // 同一 step 不再追打：下一轮既不新增打回，也不新增 blocked 决策。
  idle(review)
  await h.runtime.idle()
  expect(bounces(review)).toHaveLength(2)
  expect(decisions()).toHaveLength(1)
})
it('lets an orchestrator authorize(to_review) restart a gate-blocked review round', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
  const review = 'review-' + one.ticket.id
  expect(latestAssignment(ticket())?.state).toBe('ended')
  idle(review)
  await h.runtime.idle()
  settled(one.ticket.id)
  idle(review)
  await vi.waitFor(() => expect(bounces(review)).toHaveLength(1))
  idle(review)
  await vi.waitFor(() => expect(bounces(review)).toHaveLength(2))
  idle(review)
  await vi.waitFor(() => expect(ticket().reviewState).toMatchObject({ state: 'blocked', summary: expect.stringContaining('连续 3 轮') }))
  await h.runtime.idle()

  // Orchestrator sends the review back with a concrete instruction (to_review=true): the stale gate-blocked state must
  // not keep the ticket silent. The authorize is a new step and the instruction must reach the review session so a real
  // round can start (2026-12-26 维修 7e9a7600：此前 delivered/updatedAt 但 review 仍 blocked、无新轮次).
  h.deliveries.mockClear()
  await h.runTool(h.runtime.masterId, 'orchestrator_authorize', {
    ticket_id: one.ticket.id,
    instruction: '继续核对：实测当前状态并给出结论',
    to_review: true,
  })
  await h.runtime.idle()

  const updated = ticket()
  expect(updated.reviewState).toBeUndefined()
  expect(updated.undelivered).toEqual([])
  const toReview = h.deliveries.mock.calls.map(([call]) => call)
    .filter(call => call.sessionId === review && call.text.includes('继续核对：实测当前状态并给出结论'))
  expect(toReview.length).toBeGreaterThanOrEqual(1)

  // The step moved on (authorizedAt changed), so the old gate "gave up" record is stale. A later round that owes a
  // verdict is not swallowed by the old terminal record: the gate bounces it fresh.
  settled(one.ticket.id)
  h.deliveries.mockClear()
  idle(review)
  await vi.waitFor(() => expect(bounces(review)).toHaveLength(1))
  expect(ticket().reviewState).toBeUndefined()
})

it('records a review failure as a ticket-level blocked decision when there is no running Assignment', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
  const review = 'review-' + one.ticket.id
  const agent = h.agents.get(review)!
  expect(latestAssignment(ticket())?.state).toBe('ended')
  h.deliveries.mockClear()

  // reviewError() must not throw on the ended (swarm) Assignment: it must go through the ticket-level gate exit
  // (2026-12-26 维修 7e9a7600: reviewFailed() called failed() which throws assignmentEnded and was swallowed by background()).
  h.ctx.emit('agent/error', { agent, error: new Error('review crashed') } as never)
  await vi.waitFor(() => expect(ticket().reviewState).toMatchObject({ state: 'blocked', summary: expect.stringContaining('review crashed') }))
  await h.runtime.idle()
  expect(h.runtime.store.get(KV.executor.gate(review))?.gated).toBeDefined()
  const decisions = () => h.deliveries.mock.calls.map(([call]) => call)
    .filter(call => call.sessionId === h.runtime.masterId && call.text.includes('review 报 blocked'))
  expect(decisions().length).toBeGreaterThanOrEqual(1)
})
