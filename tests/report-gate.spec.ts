/**
 * 2026-11-24 工单「给「该上报却没上报」加硬性门槛」：没拿工具盖戳交差的不许过门。轮次结束时没有成功调用上报/推进
 * 工具的都要被 Executor 打回；连着两轮仍不盖章的，工单记一条可见的 failed，而且只写一次——同一步没有新的报告、
 * 新的 Input 或新的授权时不再追打。
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { latestAssignment } from '../src/core/index.ts'
import { KV } from '../src/kv.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })

/** The turn of a Session's agent ends, and DSH says so. */
const idle = (sessionId: string) => {
  const agent = h.agents.get(sessionId)!
  agent.status = 'idle'
  h.ctx.emit('agent/status', { agent, status: 'idle' } as never)
}
/** A new turn starts: DSH says so, and the Executor forgets the tools of the last one. */
const running = (sessionId: string) => {
  const agent = h.agents.get(sessionId)!
  agent.status = 'running'
  h.ctx.emit('agent/status', { agent, status: 'running' } as never)
}
/** The prompts a Session got for ending a turn without a successful stamping call. */
const bounces = (sessionId: string) => h.deliveries.mock.calls.map(([call]) => call)
  .filter(call => call.sessionId === sessionId && call.text.includes('ended without'))
/** The prompts a review layer got for a report of its ticket, `failed` ones included. */
const reportsTo = (review: string, state: string) => h.deliveries.mock.calls.map(([call]) => call)
  .filter(call => call.sessionId === review && call.text.includes(`报 ${state}`))
/** The Session's durable history ends with a turn that ended in `kind`, as an abort leaves it. */
const turnEnded = (sessionId: string, kind: 'aborted' | 'completed') => {
  h.persisted.set(sessionId, [...h.persisted.get(sessionId) ?? [], { type: 'turn/end', data: { turn: 1, reason: { kind } } }])
}
/** DSH's host reports an executor settled: the notice reaches the review Session as a user message. */
const settled = (ticketId: string) => {
  h.ctx.emit('session/event', { id: `review-${ticketId}` } as never, { type: 'user/message', data: { id: `settled-${ticketId}`, role: 'user',
    content: [{ type: 'text', text: 'Subagent store-drill-exec settled' }], source: { kind: 'subagent-settled', form: 'notice' } } } as never)
}
/** Flip the executor's swarm switch the way the panel writes it: there an interrupted review turn is continued by `resumeReview`. */
const swarm = (on: boolean) => {
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, swarm: on } })
}

it('sends a worker turn that ended without orchestrator_report back instead of recording a waiting status', async () => {
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
  idle(one.sessionId)
  await vi.waitFor(() => expect(bounces(one.sessionId)).toHaveLength(1))
  expect(bounces(one.sessionId)[0]!.text).toContain('orchestrator_report')
  await h.runtime.idle()
  expect(latestAssignment(ticket())?.report).toBeUndefined()
})

it('sends a worker turn back when its orchestrator_report call came back as an error', async () => {
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
  h.failedCall(one.sessionId, 'orchestrator_report')
  idle(one.sessionId)
  await vi.waitFor(() => expect(bounces(one.sessionId)).toHaveLength(1))
  await h.runtime.idle()
  // A call that failed leaves the ticket with no state, as a turn that made no call does.
  expect(latestAssignment(ticket())?.report).toBeUndefined()
})

it('leaves a worker turn that called orchestrator_report alone, and keeps its waiting record', async () => {
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
  h.called(one.sessionId, 'orchestrator_report')
  idle(one.sessionId)
  await vi.waitFor(() => expect(latestAssignment(ticket())?.report?.state).toBe('waiting'))
  expect(bounces(one.sessionId)).toEqual([])
})

it('fails the ticket after two bounces when every turn of the step ends without the report', async () => {
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
  idle(one.sessionId)
  await vi.waitFor(() => expect(bounces(one.sessionId)).toHaveLength(1))
  idle(one.sessionId)
  await vi.waitFor(() => expect(bounces(one.sessionId)).toHaveLength(2))
  idle(one.sessionId)
  await vi.waitFor(() => expect(latestAssignment(ticket())?.report)
    .toMatchObject({ state: 'failed', summary: expect.stringContaining('连续 3 轮') }))
  expect(bounces(one.sessionId)).toHaveLength(2)
})

it('keeps the gate\'s own failed report of a worker, without writing it again when the worker goes idle again', async () => {
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
  const review = `review-${one.ticket.id}`
  idle(one.sessionId)
  await vi.waitFor(() => expect(bounces(one.sessionId)).toHaveLength(1))
  idle(one.sessionId)
  await vi.waitFor(() => expect(bounces(one.sessionId)).toHaveLength(2))
  idle(one.sessionId)
  await vi.waitFor(() => expect(reportsTo(review, 'failed')).toHaveLength(1))
  const report = () => latestAssignment(ticket())?.report
  const written = report()?.at
  idle(one.sessionId)
  await h.runtime.idle()
  expect(bounces(one.sessionId)).toHaveLength(2)
  expect(report()?.at).toBe(written)
  expect(reportsTo(review, 'failed')).toHaveLength(1)
})

it('keeps a person\'s own turn in the worker\'s Session out of the gate', async () => {
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
  // A message a person typed into the Session, which DSH says it claimed.
  h.ctx.emit('agent/inbox/claimed', { agent: h.agents.get(one.sessionId),
    message: { id: 'typed-1', role: 'user', content: [{ type: 'text', text: '顺便看一眼日志' }], source: { kind: 'user' } } } as never)
  idle(one.sessionId)
  await vi.waitFor(() => expect(latestAssignment(ticket())?.report?.state).toBe('waiting'))
  expect(bounces(one.sessionId)).toEqual([])
})

it('sends a review turn back when a ready report has no verdict and the turn only talked', async () => {
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const review = `review-${one.ticket.id}`
  // The review's dispatch turn ends after orchestrator_authorize; the ready report then wakes a turn of its own.
  idle(review)
  await h.runtime.idle()
  await h.runTool(one.sessionId, 'orchestrator_report', { state: 'ready', summary: '修好了' })
  await vi.waitFor(() => expect(h.agents.get(review)!.status).toBe('running'))
  idle(review)
  await vi.waitFor(() => expect(bounces(review)).toHaveLength(1))
  expect(bounces(review)[0]!.text).toContain('orchestrator_review_result')
})

it('tells a review turn that keeps waiting to report its block, not to answer with a message alone', async () => {
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const review = `review-${one.ticket.id}`
  idle(review)
  await h.runtime.idle()
  await h.runTool(one.sessionId, 'orchestrator_report', { state: 'ready', summary: '修好了' })
  await vi.waitFor(() => expect(h.agents.get(review)!.status).toBe('running'))
  // The review waits for its own executors: it ends the turn after messaging them.
  h.called(review, 'send_message')
  idle(review)
  await vi.waitFor(() => expect(bounces(review)).toHaveLength(1))
  // The advice must name a call that stamps the ticket: send_message is not one of the review's stamps.
  // 2026-12-20：review 不能落 hold，只能标注 blocked，由 orchestrator 裁决是否挂起。
  expect(bounces(review)[0]!.text).toContain('orchestrator_review_result')
  expect(bounces(review)[0]!.text).toContain('attention_check')
  expect(bounces(review)[0]!.text).not.toContain('call send_message with the reason')
})

it('sends a review turn back when its orchestrator_review_result call came back as an error', async () => {
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const review = `review-${one.ticket.id}`
  idle(review)
  await h.runtime.idle()
  await h.runTool(one.sessionId, 'orchestrator_report', { state: 'ready', summary: '修好了' })
  await vi.waitFor(() => expect(h.agents.get(review)!.status).toBe('running'))
  h.failedCall(review, 'orchestrator_review_result')
  idle(review)
  await vi.waitFor(() => expect(bounces(review)).toHaveLength(1))
  expect(bounces(review)[0]!.text).toContain('orchestrator_review_result')
})

it('leaves a review turn that called one of its tools alone', async () => {
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const review = `review-${one.ticket.id}`
  idle(review)
  await h.runtime.idle()
  await h.runTool(one.sessionId, 'orchestrator_report', { state: 'ready', summary: '修好了' })
  await vi.waitFor(() => expect(h.agents.get(review)!.status).toBe('running'))
  h.called(review, 'orchestrator_review_result')
  idle(review)
  await h.runtime.idle()
  expect(bounces(review)).toEqual([])
  expect(latestAssignment(h.runtime.store.tickets.get(one.ticket.id)!)?.report?.state).toBe('ready')
})

it('writes the gate\'s failed once for a review step, without feeding it back to the same review Session', async () => {
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const review = `review-${one.ticket.id}`
  const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
  idle(review)
  await h.runtime.idle()
  await h.runTool(one.sessionId, 'orchestrator_report', { state: 'ready', summary: '修好了' })
  await vi.waitFor(() => expect(h.agents.get(review)!.status).toBe('running'))
  idle(review)
  await vi.waitFor(() => expect(bounces(review)).toHaveLength(1))
  idle(review)
  await vi.waitFor(() => expect(bounces(review)).toHaveLength(2))
  // The third turn writes the failure: it is the review layer's own, so it wakes no turn of the same Session.
  idle(review)
  await vi.waitFor(() => expect(latestAssignment(ticket())?.report?.state).toBe('failed'))
  const written = latestAssignment(ticket())?.report?.at
  expect(reportsTo(review, 'failed')).toEqual([])
  await h.runtime.idle()
  expect(h.agents.get(review)!.status).toBe('idle')
  // A later turn of the same step is left alone: no bounce, and no second failed.
  idle(review)
  await h.runtime.idle()
  expect(bounces(review)).toHaveLength(2)
  expect(latestAssignment(ticket())?.report?.at).toBe(written)
  expect(reportsTo(review, 'failed')).toEqual([])
})

it('holds a blocked ticket on the review layer\'s decision instead of bouncing its next turn', async () => {
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const review = `review-${one.ticket.id}`
  const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
  // The worker waits for a subscribed external trigger and says so; the report reaches the review layer.
  await h.runTool(one.sessionId, 'orchestrator_report', { state: 'blocked', summary: '等日常跑完再来' })
  await vi.waitFor(() => expect(h.agents.get(review)!.status).toBe('running'))
  // The orchestrator decides to keep waiting on another ticket, and records that decision with its own stamp:
  // authorize's hold form now names its prerequisite tickets (2026-12-27).
  // 2026-12-20：hold 只有 orchestrator 能落，review 侧调用一律拒收。
  h.runtime.store.tickets.save({ ...one.ticket, id: 'watch-report-1', title: 'prerequisite for the hold' })
  await h.runTool(h.runtime.masterId, 'orchestrator_authorize', { ticket_id: one.ticket.id, instruction: '等前置工单完成后再继续', hold: true, watch_tickets: ['watch-report-1'] })
  idle(review)
  await h.runtime.idle()
  expect(bounces(review)).toEqual([])
  expect(ticket().hold).toMatchObject({ reason: expect.stringContaining('等前置工单完成'), watchTickets: ['watch-report-1'] })
  expect(latestAssignment(ticket())?.report?.state).toBe('blocked')
  // The hold covers the report it was decided on: another turn of the same step is left alone too.
  idle(review)
  await h.runtime.idle()
  expect(bounces(review)).toEqual([])
  expect(latestAssignment(ticket())?.report?.state).toBe('blocked')
})

it('keeps the bounce count in the Store under the Session, so a reload counts on instead of chasing the step again', async () => {
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
  idle(one.sessionId)
  await vi.waitFor(() => expect(bounces(one.sessionId)).toHaveLength(1))
  // Not an Executor field: the record outlives an in-process reload, which is what makes the same step stay one step.
  expect(h.runtime.store.get(KV.executor.gate(one.sessionId))).toMatchObject({ misses: { count: 1 } })
  idle(one.sessionId)
  await vi.waitFor(() => expect(bounces(one.sessionId)).toHaveLength(2))
  expect(h.runtime.store.get(KV.executor.gate(one.sessionId))).toMatchObject({ misses: { count: 2 } })
  // The step the failure ended leaves nothing behind for a reload: once a new authorization moved the ticket on, the next
  // turn counts afresh from one.
  idle(one.sessionId)
  await vi.waitFor(() => expect(latestAssignment(ticket())?.report?.state).toBe('failed'))
  expect(h.runtime.store.get(KV.executor.gate(one.sessionId))?.gated).toBeDefined()
  await h.dispatch(one.ticket.id, 'Try again with a smaller change.')
  await vi.waitFor(() => expect(h.agents.get(one.sessionId)!.status).toBe('running'))
  idle(one.sessionId)
  await vi.waitFor(() => expect(bounces(one.sessionId)).toHaveLength(3))
  expect(h.runtime.store.get(KV.executor.gate(one.sessionId))).toMatchObject({ misses: { count: 1 } })
  expect(h.runtime.store.get(KV.executor.gate(one.sessionId))?.gated).toBeUndefined()
})

it('sends a worker turn back again once a new authorization moved the step on, after the gate failed the old one', async () => {
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
  idle(one.sessionId)
  await vi.waitFor(() => expect(bounces(one.sessionId)).toHaveLength(1))
  idle(one.sessionId)
  await vi.waitFor(() => expect(bounces(one.sessionId)).toHaveLength(2))
  idle(one.sessionId)
  await vi.waitFor(() => expect(latestAssignment(ticket())?.report?.state).toBe('failed'))
  // The review layer authorizes a new instruction: the ticket moved on, so the gate watches the new step again.
  await h.dispatch(one.ticket.id, 'Try again with a smaller change.')
  await vi.waitFor(() => expect(h.agents.get(one.sessionId)!.status).toBe('running'))
  idle(one.sessionId)
  await vi.waitFor(() => expect(bounces(one.sessionId)).toHaveLength(3))
})

it('sends a review turn back again after a new report moved the step on, past the failed step it gave up on', async () => {
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const review = `review-${one.ticket.id}`
  const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
  idle(review)
  await h.runtime.idle()
  await h.runTool(one.sessionId, 'orchestrator_report', { state: 'ready', summary: '修好了' })
  await vi.waitFor(() => expect(h.agents.get(review)!.status).toBe('running'))
  idle(review)
  await vi.waitFor(() => expect(bounces(review)).toHaveLength(1))
  idle(review)
  await vi.waitFor(() => expect(bounces(review)).toHaveLength(2))
  idle(review)
  await vi.waitFor(() => expect(latestAssignment(ticket())?.report?.state).toBe('failed'))
  // A new report on the ticket is a new step: the failure the gate wrote for the old one does not excuse it.
  h.runtime.engine.report(one.ticket.id, { state: 'blocked', summary: '卡在权限上' })
  await vi.waitFor(() => expect(h.agents.get(review)!.status).toBe('running'))
  idle(review)
  await vi.waitFor(() => expect(bounces(review)).toHaveLength(3))
})

it('sends a review turn back when a person answered the ticket and the turn only talked', async () => {
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const review = `review-${one.ticket.id}`
  idle(review)
  await h.runtime.idle()
  // The review could not decide by itself and put a question to a person; the answer is attached to the ticket, and its
  // Input goes to the review Session rather than the worker.
  h.runtime.engine.attention(one.ticket.id, '要不要也改桌面端？')
  const answer = feishu('2', '要')
  h.runtime.receive(answer)
  await h.runtime.idle()
  h.runtime.engine.attach(one.ticket.id, answer.id)
  await h.runtime.idle()
  await vi.waitFor(() => expect(h.agents.get(review)!.status).toBe('running'))
  idle(review)
  await vi.waitFor(() => expect(bounces(review)).toHaveLength(1))
  expect(bounces(review)[0]!.text).toContain('A person answered')
})

it('does not treat an orchestrator authorization as a person answering the ticket', async () => {
  // 2026-12-23（维修单 6d1fda14）：orchestrator_authorize 的 instruction 也是 text 输入，旧判据把任何 text 都算成人回答，
  // 门槛因此说「A person answered…」并只给 passed=false 的出路。来源标记之后只有真人来源才算答案。
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const review = `review-${one.ticket.id}`
  idle(review)
  await h.runtime.idle()
  h.runtime.engine.attention(one.ticket.id, '要不要也改桌面端？')
  await h.runTool(h.runtime.masterId, 'orchestrator_authorize', { ticket_id: one.ticket.id, instruction: '先继续等上游', to_review: true })
  await h.runtime.idle()
  idle(review)
  await h.runtime.idle()
  expect(bounces(review).filter(call => call.text.includes('A person answered'))).toEqual([])
})

it('sends a review turn back when the ticket was never dispatched', async () => {
  const trigger = feishu('1', '@bot 修一')
  h.runtime.receive(trigger)
  await h.runtime.idle()
  const result = await h.route({ kind: 'accept', trigger_id: trigger.id, title: 'Fix', worktree_name: 'fix-one', acknowledgement: '收到。', facts: '无事实断言（纯指令）' })
  await h.runtime.idle()
  const review = `review-${(result.ticket as { ticket_id: string }).ticket_id}`
  idle(review)
  await vi.waitFor(() => expect(bounces(review)).toHaveLength(1))
  expect(bounces(review)[0]!.text).toContain('orchestrator_authorize')
})

it('does not bounce or count a review turn that was aborted, and still bounces a completed one without a stamp', async () => {
  // 蜂群：被打断的 review 轮次由 `resumeReview` 续接，不是 review 的选择，门槛不该记它一次漏戳（维修单 a288f82a）。
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const review = `review-${one.ticket.id}`
  // An executor settled: the review owes a verdict for it, so a turn that ends without a stamp would be bounced.
  settled(one.ticket.id)
  running(review)
  await h.runtime.idle()
  turnEnded(review, 'aborted')
  idle(review)
  await h.runtime.idle()
  expect(bounces(review)).toEqual([])
  expect(h.runtime.store.get(KV.executor.gate(review))?.misses).toBeUndefined()
  // 2026-11-24 的硬门槛不削弱：正常结束且没有成功戳的轮次照旧打回、照旧累计。
  turnEnded(review, 'completed')
  idle(review)
  await vi.waitFor(() => expect(bounces(review)).toHaveLength(1))
  expect(h.runtime.store.get(KV.executor.gate(review))?.misses).toMatchObject({ count: 1 })
})

it('leaves a review turn alone when nothing waits on it', async () => {
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const review = `review-${one.ticket.id}`
  idle(review)
  await h.runtime.idle()
  expect(bounces(review)).toEqual([])
})
