/**
 * 2026-12-23（维修单 0bddc694，来源巡检 insp-20261224-0059）：预结案交出去之后，执行体的完成通知
 * 不该再让戳门槛向 review 讨一个 verdict。实机：工单 0db6d5b3 的 review 在 14:44:29 交预结案，
 * 14:45:08 deploy 席的完成通知到达，门槛随即打回；review 用 orchestrator_authorize 盖了戳，
 * 而 authorize 会撤掉 pendingClose，工单随后被 stale-ticket 探针压成 mismatch。
 */
import { afterEach, beforeEach, expect, it } from 'vitest'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })
/** The prompts a Session got for ending a turn without a successful stamping call. */
const bounces = (sessionId: string) => h.deliveries.mock.calls.map(([call]) => call)
  .filter(call => call.sessionId === sessionId && call.text.includes('ended without'))
/** The host reports a subagent settled: the notice reaches the review Session and records a verdict debt. */
const settled = (ticketId: string) => {
  h.ctx.emit('session/event', { id: 'review-' + ticketId } as never, { type: 'user/message', data: { id: 'settled-' + ticketId, role: 'user',
    content: [{ type: 'text', text: 'Subagent deploy-exec settled' }], source: { kind: 'subagent-settled', form: 'notice' } } } as never)
}
/** A new turn starts and ends, as DSH says: the stamp gate counts the tools of one turn only. */
const turn = (sessionId: string) => {
  const agent = h.agents.get(sessionId)!
  agent.status = 'running'
  h.ctx.emit('agent/status', { agent, status: 'running' } as never)
  agent.status = 'idle'
  h.ctx.emit('agent/status', { agent, status: 'idle' } as never)
}

it('does not chase a review that already submitted its pre-close when an executor settles afterwards', async () => {
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const review = 'review-' + one.ticket.id
  const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
  await h.runTool(review, 'orchestrator_review_result', { ticket_id: one.ticket.id, passed: true })
  expect(ticket().pendingClose).toBeDefined()
  settled(one.ticket.id)
  turn(review)
  await h.runtime.idle()
  expect(bounces(review)).toEqual([])
  expect(ticket().pendingClose).toBeDefined()
})
