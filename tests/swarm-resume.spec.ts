/**
 * 蜂群模式热重载后的续接（工单 8eb43949）：review 的待办标记（执行体的完成通知、人的回答）与被打断的轮次都要跨过一次
 * 插件重载。这里量的是 resume() 对每张在办单的续接判据，以及它刻意不做什么：不唤醒已 hold、在等人的工单，不停仍在跑的
 * 执行体，也不重复派工。
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'
import { KV } from '../src/kv.ts'
import { initialSchedulerState, type SchedulerState } from '../src/swarm/scheduler.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })

/** Flip the executor's swarm switch the way the panel writes it. */
const swarm = (on: boolean) => {
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, swarm: on } })
}
const reviewOf = (ticketId: string) => `review-${ticketId}`
/** The continuation messages a ticket's review layer got after the reload, one per message id: re-waking a parked relay re-delivers the same id. */
const resumed = (ticketId: string) => {
  const seen = new Set<string>()
  return h.deliveries.mock.calls.map(([call]) => call)
    .filter(call => call.sessionId === reviewOf(ticketId) && call.text.includes('续接') && !seen.has(call.id) && seen.add(call.id))
}
/** DSH's host reports an executor settled: the notice reaches the review Session as a user message. */
const settled = (ticketId: string, id = `settled-${ticketId}`) => {
  h.ctx.emit('session/event', { id: reviewOf(ticketId) } as never, { type: 'user/message', data: { id, role: 'user',
    content: [{ type: 'text', text: 'Subagent store-drill-exec settled' }], source: { kind: 'subagent-settled', form: 'notice' } } } as never)
}
/** The Session's history ends with a turn that ended in `kind`, as the reload's abort or a model failure leaves it in the durable log. */
const turnEnded = (sessionId: string, kind: 'aborted' | 'completed' | 'error') => {
  h.persisted.set(sessionId, [...h.persisted.get(sessionId) ?? [], { type: 'turn/end', data: { turn: 1, reason: { kind } } }])
}
/** The review turn is over without DSH announcing it: the state a reload finds on its first apply. */
const quiet = (sessionId: string) => { h.agents.get(sessionId)!.status = 'idle' }
/** The stamp-gate prompts a review Session got for a turn that ended without one of its stamping tools. */
const bounces = (ticketId: string) => h.deliveries.mock.calls.map(([call]) => call)
  .filter(call => call.sessionId === reviewOf(ticketId) && call.text.includes('Your turn ended without a successful'))
/** The review's turn starts and ends without a stamping call: `agent/status` idle is what `reviewIdle` gates. */
const endTurn = (sessionId: string) => {
  const agent = h.agents.get(sessionId)!
  agent.status = 'running'
  h.ctx.emit('agent/status', { agent, status: 'running' } as never)
  agent.status = 'idle'
  h.ctx.emit('agent/status', { agent, status: 'idle' } as never)
}

it('wakes a swarm review after a reload for the executor completion notice it never judged', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  settled(one.ticket.id)
  // 通知到了、结论还没有：这一步欠在 Store 里，重载不丢。
  expect(h.runtime.store.get(KV.executor.review(one.ticket.id))).toMatchObject({ settled: expect.any(String) })
  quiet(reviewOf(one.ticket.id))
  h.deliveries.mockClear()
  h.runtime.executor.resume()
  await vi.waitFor(() => expect(resumed(one.ticket.id)).toHaveLength(1))
  // 续接消息要它先核对执行体，不重复派工。
  expect(resumed(one.ticket.id)[0]!.text).toContain('list_agents')
})

it('wakes a swarm review after a reload for a person\'s answer it never turned into a step', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  h.runtime.engine.attention(one.ticket.id, '要不要也改桌面端？')
  const answer = feishu('2', '要')
  h.runtime.receive(answer)
  await h.runtime.idle()
  h.runtime.engine.attach(one.ticket.id, answer.id)
  await h.runtime.idle()
  expect(h.runtime.store.get(KV.executor.review(one.ticket.id))).toMatchObject({ answer: expect.any(String) })
  quiet(reviewOf(one.ticket.id))
  h.deliveries.mockClear()
  h.runtime.executor.resume()
  await vi.waitFor(() => expect(resumed(one.ticket.id)).toHaveLength(1))
})

it('leaves a held or person-waiting review alone after a reload', async () => {
  swarm(true)
  const held = await h.acceptedTicket(feishu('1', '@bot 修一'))
  // 2026-12-27：hold 只等仍在办的前置工单（必须指名 watch_tickets）；仍在等待时重载不唤醒这张单。
  h.runtime.store.tickets.save({ ...held.ticket, id: 'watch-swarm-1', title: 'prerequisite for the hold' })
  await h.runTool(h.runtime.masterId, 'orchestrator_authorize', { ticket_id: held.ticket.id, instruction: '等前置工单结束', hold: true, watch_tickets: ['watch-swarm-1'] })
  await h.runtime.idle()
  const waiting = await h.acceptedTicket(feishu('2', '@bot 修二'))
  h.runtime.engine.attention(waiting.ticket.id, '要不要也改桌面端？')
  await h.runtime.idle()
  for (const one of [held, waiting]) {
    quiet(reviewOf(one.ticket.id))
    // 两条都被重载打断过：没有 hold / attention 的闸，它们会在续接里被唤醒。
    turnEnded(reviewOf(one.ticket.id), 'aborted')
  }
  h.deliveries.mockClear()
  h.runtime.executor.resume()
  await new Promise(resolve => setTimeout(resolve, 25))
  expect(resumed(held.ticket.id)).toEqual([])
  expect(resumed(waiting.ticket.id)).toEqual([])
})

it('leaves a running swarm review turn alone without stopping its live executors', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const review = reviewOf(one.ticket.id)
  const child = h.subagents.spawn(review)
  settled(one.ticket.id)
  h.deliveries.mockClear()
  // review 轮次还在跑：有后继的重载里它就是同一轮，不取消、也不重投续接。
  h.runtime.executor.resume()
  await new Promise(resolve => setTimeout(resolve, 25))
  expect(h.agents.get(review)!.cancel).not.toHaveBeenCalled()
  expect(resumed(one.ticket.id)).toEqual([])
  // 执行体是真实工作：不重复派工，也不停它。
  expect(h.subagents.live(child)).toBe(true)
  expect(h.subagents.service.interrupt).not.toHaveBeenCalled()
})

it('continues an interrupted review turn immediately when the review goes idle (断点续接)', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const review = reviewOf(one.ticket.id)
  settled(one.ticket.id)
  turnEnded(review, 'aborted')
  h.ctx.emit('agent/status', { agent: h.agents.get(review), status: 'running' } as never)
  quiet(review)
  h.deliveries.mockClear()
  h.ctx.emit('agent/status', { agent: h.agents.get(review), status: 'idle' } as never)
  await vi.waitFor(() => expect(resumed(one.ticket.id)).toHaveLength(1))
  expect(resumed(one.ticket.id)[0]!.text).toContain('从断点续接')
})

it('wakes a swarm review whose turn a reload cut off, even when no notice was persisted', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  turnEnded(reviewOf(one.ticket.id), 'aborted')
  quiet(reviewOf(one.ticket.id))
  h.deliveries.mockClear()
  h.runtime.executor.resume()
  await vi.waitFor(() => expect(resumed(one.ticket.id)).toHaveLength(1))
})

it('does not wake a swarm review whose turn ended as turns do', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  turnEnded(reviewOf(one.ticket.id), 'completed')
  quiet(reviewOf(one.ticket.id))
  h.deliveries.mockClear()
  h.runtime.executor.resume()
  await new Promise(resolve => setTimeout(resolve, 25))
  expect(resumed(one.ticket.id)).toEqual([])
})

it('continues a swarm review again when the continuation turn is cut off too', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const review = reviewOf(one.ticket.id)
  turnEnded(review, 'aborted')
  quiet(review)
  h.deliveries.mockClear()
  h.runtime.executor.resume()
  await vi.waitFor(() => expect(resumed(one.ticket.id)).toHaveLength(1))
  // 第二次重载又把续接轮次打断：同一步必须换一个 message id 再投，否则投递层按 request id 去重，工单再也接不上。
  turnEnded(review, 'aborted')
  quiet(review)
  h.runtime.executor.resume()
  await vi.waitFor(() => expect(resumed(one.ticket.id)).toHaveLength(2))
  const ids = resumed(one.ticket.id).map(call => call.id)
  expect(new Set(ids).size).toBe(2)
})

it('leaves a review turn that is still running when the reload checks alone, before its abort reaches the history', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const review = reviewOf(one.ticket.id)
  await h.runTool(review, 'orchestrator_authorize', { ticket_id: one.ticket.id, instruction: 'Handle the ticket as its mandate says.' })
  // 重载到来时这一轮还在跑：有后继的重载不打断它，历史末尾也没有 aborted 尾巴可续。
  expect(h.agents.get(review)!.status).toBe('running')
  h.deliveries.mockClear()
  h.runtime.executor.resume()
  await new Promise(resolve => setTimeout(resolve, 25))
  expect(resumed(one.ticket.id)).toEqual([])
  expect(h.agents.get(review)!.cancel).not.toHaveBeenCalled()
})

it('wakes an idle review whose inbox still holds a relay that never got its turn', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const reviewId = reviewOf(one.ticket.id)
  const review = h.agents.get(reviewId)!
  h.agents.get(reviewId)!.status = 'idle'
  // 轮次被中止后留在收件箱里的一条 relay：唤醒丢了，谁也没再碰它。
  const parked = { id: 'dsh-superagent:parked-relay', role: 'user', content: [{ type: 'text', text: '停在收件箱里的续接' }],
    source: { kind: 'dsh-superagent', form: 'relay' } }
  review.inbox.nextTurn.push(parked as never)
  h.deliveries.mockClear()
  await h.runtime.executor.swarmTick(one.ticket.id)
  expect(h.deliveries.mock.calls.some(([call]) => call.id === parked.id)).toBe(true)
  expect(review.status).toBe('running')
})

it('reopens a closed ticket into the swarm: the board stays, the instruction goes to review, and the scheduler runs again', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  // 正常收口：review 交预结案，orchestrator 正式关单。
  await h.runTool(reviewOf(one.ticket.id), 'orchestrator_review_result', { ticket_id: one.ticket.id, passed: true })
  await h.runTool(h.runtime.masterId, 'orchestrator_verify', { ticket_id: one.ticket.id, close: true })
  await h.runtime.idle()
  expect(h.runtime.store.tickets.get(one.ticket.id)!.ended).toBeDefined()
  const events = () => h.runtime.store.get(KV.swarm.events(one.ticket.id)) ?? []
  const before = events().length
  h.deliveries.mockClear()
  const instruction = '关单后发现漏跑回归，接着收尾。'
  await h.runTool(h.runtime.masterId, 'orchestrator_authorize', { ticket_id: one.ticket.id, instruction, reopen_reason: 'leftover' })
  await h.runtime.idle()
  const reopened = h.runtime.store.tickets.get(one.ticket.id)!
  expect(reopened.ended).toBeUndefined()
  expect(reopened.reopen).toMatchObject({ count: 1, reason: 'leftover' })
  // 看板事件流保留（只追加），调度器状态重新落盘，指令投进 review 而不是旧 worker 通道。
  expect(events().length).toBeGreaterThanOrEqual(before)
  expect(h.runtime.store.get(KV.swarm.scheduler(one.ticket.id))).toBeDefined()
  await vi.waitFor(() => expect(h.deliveries.mock.calls.map(([call]) => call)
    .some(call => call.sessionId === reviewOf(one.ticket.id) && call.text.includes(instruction))).toBe(true))
  expect(h.deliveries.mock.calls.map(([call]) => call)
    .some(call => call.sessionId === `worker-${one.ticket.id}` && call.text.includes(instruction))).toBe(false)
})

it('drops a completion notice that arrives after its ticket ended', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const review = reviewOf(one.ticket.id)
  // 正常收口：review 交预结案，orchestrator 正式关单（同上一用例）；结束路径清掉 review 的待办标记。
  await h.runTool(review, 'orchestrator_review_result', { ticket_id: one.ticket.id, passed: true })
  await h.runTool(h.runtime.masterId, 'orchestrator_verify', { ticket_id: one.ticket.id, close: true })
  await h.runtime.idle()
  expect(h.runtime.store.tickets.get(one.ticket.id)!.ended).toBeDefined()
  expect(h.runtime.store.get(KV.executor.review(one.ticket.id))).toBeUndefined()
  const tick = vi.spyOn(h.runtime.executor, 'swarmTick')
  // 执行体的完成通知迟到：这张工单不会再读这份欠步，标记不写、也不请一轮调度。
  settled(one.ticket.id)
  expect(h.runtime.store.get(KV.executor.review(one.ticket.id))).toBeUndefined()
  expect(tick).not.toHaveBeenCalled()
  // 已有标记同样不更新。
  h.runtime.store.set(KV.executor.review(one.ticket.id), { settled: 'earlier' })
  settled(one.ticket.id, 'settled-again')
  expect(h.runtime.store.get(KV.executor.review(one.ticket.id))).toEqual({ settled: 'earlier' })
})

it('re-queues an Input stranded by a consumed delivery when the swarm reloads', async () => {
  swarm(true)
  const trigger = feishu('1', '@bot 修一')
  h.runtime.receive(trigger)
  await h.runtime.idle()
  const accepted = await h.route({ kind: 'accept', trigger_id: trigger.id, title: 'Fix 1', worktree_name: 'stranded-note', acknowledgement: '收到，修复回归。', facts: '无事实断言（纯指令）' })
  const ticketId = (accepted.ticket as { ticket_id: string }).ticket_id
  await h.runtime.idle()
  // 真实的滞留形态：投递 effect 已被消费（没有错误、没有 delivery 记录），Input 仍在 undelivered。
  const stored = h.runtime.store.tickets.get(ticketId)!
  const late = { id: 'input-stranded', kind: 'note' as const, text: '滞留的补充上下文', at: new Date().toISOString() }
  h.runtime.store.tickets.save({ ...stored, inputs: [...stored.inputs, late], undelivered: [...stored.undelivered, late.id] })
  quiet(reviewOf(ticketId))
  h.deliveries.mockClear()
  h.runtime.executor.resume()
  await vi.waitFor(() => expect(h.deliveries.mock.calls.map(([call]) => call)
    .some(call => call.sessionId === reviewOf(ticketId) && call.text.includes('滞留的补充上下文'))).toBe(true))
})


it('gives the continuation a new request id after a turn that ended on a model failure', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const review = reviewOf(one.ticket.id)
  settled(one.ticket.id)
  quiet(review)
  h.deliveries.mockClear()
  h.runtime.executor.resume()
  await vi.waitFor(() => expect(resumed(one.ticket.id)).toHaveLength(1))
  const first = resumed(one.ticket.id)[0]!.id
  // 续接轮次以模型失败（429，配额耗尽）结束：落盘历史末尾是 error 而不是 aborted，aborted 轮数回落到 0。
  turnEnded(review, 'error')
  quiet(review)
  h.deliveries.mockClear()
  h.runtime.executor.resume()
  // 改前：request id 仍按 aborted 轮数（0）拼出与第一次续接相同的 message id，被投递层按会话历史去重，
  // 此后再重载也叫不醒 review（工单 3ad2c09d 静默 2.3h，10:27Z 的重载续接被吞）。
  // 改后这一步的续接每次都自成一投：重载会投出第一条尚未投过的 id（同时收件箱里那条 parked 续接也被唤醒）。
  await vi.waitFor(() => expect(resumed(one.ticket.id).some(call => call.id !== first)).toBe(true))
})

it('re-drives a review that owes a verdict and has been silent past the stall window, once per window', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const review = reviewOf(one.ticket.id)
  settled(one.ticket.id)
  quiet(review)
  const executor = h.runtime.executor as unknown as { swarmActivity: { set(key: string, value: number): void } }
  executor.swarmActivity.set(review, Date.now() - 20 * 60_000)
  // 静默超过重叫窗口：updatedAt 与 review 的最后活动时间一起往前挪，等价于这一步之后再没有过活动。
  const stored = h.runtime.store.tickets.get(one.ticket.id)!
  h.runtime.store.tickets.save({ ...stored, updatedAt: new Date(Date.now() - 20 * 60_000).toISOString() })
  h.deliveries.mockClear()
  await h.runtime.executor.swarmTick(one.ticket.id)
  const woken = h.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === review && call.text.includes('已静默'))
  expect(woken).toHaveLength(1)
  expect(woken[0]!.text).toContain('orchestrator_review_result')
  // 每 30 秒一次的 tick 不会风暴：窗口内再 tick 一次不再重叫。
  quiet(review)
  await h.runtime.executor.swarmTick(one.ticket.id)
  expect(h.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === review && call.text.includes('已静默'))).toHaveLength(1)
})

it('does not add a stall re-drive to the stamp-gate bounce for the review turn that just ended', async function () {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const id = one.ticket.id
  const review = reviewOf(id)
  // An executor completion left a review step owed, while the ticket itself has not changed for a while.
  settled(id)
  const stored = h.runtime.store.tickets.get(id)!
  h.runtime.store.tickets.save({ ...stored, updatedAt: new Date(Date.now() - 20 * 60_000).toISOString() })
  h.deliveries.mockClear()
  // The review's turn ends normally without a successful stamp tool: the stamp gate bounces it at once.
  const agent = h.agents.get(review)!
  agent.status = 'running'
  h.ctx.emit('agent/status', { agent, status: 'running' } as never)
  agent.status = 'idle'
  h.ctx.emit('agent/status', { agent, status: 'idle' } as never)
  const sent = function () {
    return h.deliveries.mock.calls.map(function (call) { return call[0] }).filter(function (call) { return call.sessionId === review })
  }
  await vi.waitFor(function () {
    expect(sent().some(function (call) { return call.text.includes('Your turn ended without a successful') })).toBe(true)
  })
  await new Promise(function (resolve) { setTimeout(resolve, 25) })
  // The stall re-driver must yield to that immediate gate bounce: one activation for this step, not two.
  expect(sent().filter(function (call) { return call.text.includes('已静默') })).toHaveLength(0)
  expect(sent().filter(function (call) { return call.text.includes('Your turn ended without a successful') })).toHaveLength(1)
})

it('sends one wake when stallReview and queueHealth both see the same silent review', async function () {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const id = one.ticket.id
  const review = reviewOf(id)
  settled(id)
  quiet(review)
  const executor = h.runtime.executor as unknown as { swarmActivity: { set(key: string, value: number): void } }
  executor.swarmActivity.set(review, Date.now() - 20 * 60_000)
  const scheduler = h.runtime.store.get(KV.swarm.scheduler(id)) as SchedulerState | undefined
  h.runtime.store.set(KV.swarm.scheduler(id), { ...scheduler ?? initialSchedulerState(), review: null })
  const stored = h.runtime.store.tickets.get(id)!
  h.runtime.store.tickets.save({ ...stored, updatedAt: new Date(Date.now() - 20 * 60_000).toISOString() })
  h.deliveries.mockClear()
  h.runtime.executor.reconcile()
  await h.runtime.executor.swarmTick(id)
  await new Promise(function (resolve) { setTimeout(resolve, 50) })
  const msgs = h.deliveries.mock.calls.map(function (call) { return call[0] }).filter(function (call) {
    return call.sessionId === review && (call.text.includes('【工单队列续接】') || call.text.includes('已静默'))
  })
  expect(msgs).toHaveLength(1)
  expect(msgs[0]!.text).toContain('【工单队列续接】')
})

it('does not queue a queue-health re-drive while the review has just been active', async function () {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const id = one.ticket.id
  const review = reviewOf(id)
  quiet(review)
  const executor = h.runtime.executor as unknown as { swarmActivity: { set(key: string, value: number): void } }
  executor.swarmActivity.set(review, Date.now())
  const scheduler = h.runtime.store.get(KV.swarm.scheduler(id)) as SchedulerState | undefined
  h.runtime.store.set(KV.swarm.scheduler(id), { ...scheduler ?? initialSchedulerState(), review: null })
  const stored = h.runtime.store.tickets.get(id)!
  h.runtime.store.tickets.save({ ...stored, updatedAt: new Date(Date.now() - 20 * 60_000).toISOString() })
  h.deliveries.mockClear()
  h.runtime.executor.reconcile()
  await new Promise(function (resolve) { setTimeout(resolve, 25) })
  const queueNotes = h.deliveries.mock.calls.map(function (call) { return call[0] })
    .filter(function (call) { return call.sessionId === review && call.text.includes('【工单队列续接】') })
  expect(queueNotes).toHaveLength(0)
})

it('re-drives a working swarm ticket that has no live session or queued input', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const id = one.ticket.id
  const review = reviewOf(id)
  quiet(review)
  const executor = h.runtime.executor as unknown as { swarmActivity: { set(key: string, value: number): void } }
  executor.swarmActivity.set(review, Date.now() - 20 * 60_000)
  const scheduler = h.runtime.store.get(KV.swarm.scheduler(id)) as SchedulerState | undefined
  h.runtime.store.set(KV.swarm.scheduler(id), { ...scheduler ?? initialSchedulerState(), review: null })
  const stored = h.runtime.store.tickets.get(id)!
  h.runtime.store.tickets.save({ ...stored, updatedAt: new Date(Date.now() - 20 * 60_000).toISOString() })
  h.runtime.executor.reconcile()
  const queueNotes = () => h.deliveries.mock.calls.map(([call]) => call)
    .filter(call => call.sessionId === review && call.text.includes('【工单队列续接】'))
  await vi.waitFor(() => expect(queueNotes()).toHaveLength(1))
  expect(queueNotes()[0]!.text).toContain('swarm_board add')
  expect(queueNotes()[0]!.text).toContain('review、席位与 worker 都没有在跑')
  // 同一状态再扫一次不重复投递：请求 id 带着这一步的 stepOf，投递层按消息 id 去重。
  h.runtime.executor.reconcile()
  await h.runtime.idle()
  await new Promise(resolve => setTimeout(resolve, 25))
  expect(queueNotes()).toHaveLength(1)
})

it('lets a swarm review end its turn while a seat it started is still running', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const id = one.ticket.id, review = reviewOf(id)
  // 一个席位先交卷、另一个还在跑：完成通知已经到了，这一步还不是下结论的时候。
  settled(id, 'settled-first')
  const running = h.subagents.spawn(review)
  h.deliveries.mockClear()
  endTurn(review)
  await new Promise(resolve => setTimeout(resolve, 25))
  // 门槛不打回：review 结束本轮等那个席位，完成通知会再把它叫醒。
  expect(bounces(id)).toHaveLength(0)
  expect(h.subagents.live(running)).toBe(true)
  // 待办没有丢：最后一个通知到了，门槛仍会要这份结论。
  expect(h.runtime.store.get(KV.executor.review(id))).toMatchObject({ settled: expect.any(String) })
  // 重载也不在这一刻叫醒它：这一步由还在跑的席位决定，不是欠结论。
  h.deliveries.mockClear()
  h.runtime.executor.resume()
  await new Promise(resolve => setTimeout(resolve, 25))
  expect(h.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === review
    && call.text.includes('插件重载/宿主重启之后的续接'))).toHaveLength(0)
})

it('owes the verdict again once the last seat finishes, not while another is running', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const id = one.ticket.id, review = reviewOf(id)
  settled(id, 'settled-first')
  const seat = h.subagents.spawn(review)
  h.deliveries.mockClear()
  endTurn(review)
  await new Promise(resolve => setTimeout(resolve, 25))
  expect(bounces(id)).toHaveLength(0)
  // 最后一个席位收工：DSH 保留它的会话为 idle（可再续聊），它的完成通知到了——本轮无戳结束照旧打回。
  h.agents.get(seat)!.status = 'idle'
  settled(id, 'settled-last')
  h.deliveries.mockClear()
  endTurn(review)
  await vi.waitFor(() => expect(bounces(id)).toHaveLength(1))
})

it('wakes the review of a working ticket whose scheduler is paused without an escalation packet, once per step', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const id = one.ticket.id
  const review = reviewOf(id)
  quiet(review)
  // 夹具的 review 轮次从不收尾：inbox 里还留着未认领的投递，swarmTick 的 wakeParkedReview 会把它再送一次并刷新活动时间。
  // 真实停机态里那些消息已被认领进历史（inbox 为空），这里清掉它们模拟同一状态。
  const parked = h.agents.get(review) as unknown as { inbox: { nextTurn: unknown[]; nextStep: unknown[] } }
  parked.inbox.nextTurn.length = 0
  parked.inbox.nextStep.length = 0
  const executor = h.runtime.executor as unknown as {
    swarmActivity: { set(key: string, value: number): void }
    host: { swarm: { state(ticketId: string): SchedulerState; save(ticketId: string, state: SchedulerState): void } }
  }
  executor.swarmActivity.set(review, Date.now() - 20 * 60_000)
  executor.host.swarm.save(id, { ...executor.host.swarm.state(id), paused: true, wakes: 40, escalations: [] })
  const stored = h.runtime.store.tickets.get(id)!
  h.runtime.store.tickets.save({ ...stored, updatedAt: new Date(Date.now() - 20 * 60_000).toISOString() })
  h.deliveries.mockClear()
  const queueNotes = () => h.deliveries.mock.calls.map(([call]) => call)
    .filter(call => call.sessionId === review && call.text.includes('【工单队列续接】'))
  // 第一轮只按调度状态签名探测一次（没有晚于判决的新授权，stepScheduler 解不开暂停），不直接叫醒 review。
  h.runtime.executor.reconcile()
  await h.runtime.executor.swarmTick(id)
  expect(queueNotes()).toHaveLength(0)
  // 探测后仍停在同一暂停态：按同一静默窗口叫醒 review，告诉它调度暂停且无待批包，要新计划 / 授权或落 hold。
  h.runtime.executor.reconcile()
  await vi.waitFor(() => expect(queueNotes()).toHaveLength(1))
  expect(queueNotes()[0]!.text).toContain('调度器仍停在暂停，且没有待批的升级包')
  expect(queueNotes()[0]!.text).toContain('orchestrator_authorize')
  expect(queueNotes()[0]!.text).toContain('paused true')
  // 同一状态再扫不重复轰炸。
  h.runtime.executor.reconcile()
  await h.runtime.idle()
  await new Promise(resolve => setTimeout(resolve, 25))
  expect(queueNotes()).toHaveLength(1)
})
