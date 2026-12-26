/**
 * 2026-12-07 主人定案：review 层与执行体合成蜂群——派发不再经过 worker 会话。2026-12-19 灰度通过、旧路退役：
 * 默认走蜂群，`swarm=false` 只在回滚时保留（这里仍量回滚那一路能不能起 worker）。
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'
import { testMachine } from './fixtures/deployment.ts'
import { Runtime } from '../src/app/runtime.ts'
import { REVIEW_DISPATCH_TOOLS, REVIEW_JUDGE_TOOLS, reviewPrompt } from '../src/app/sessions.ts'
import { STAMP_TOOLS } from '../src/executor/dsh.ts'
import { KV } from '../src/kv.ts'
import { LIMITS } from '../src/limits.ts'
import type { Ticket } from '../src/core/model.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })

/** Flip the executor's swarm switch the way the panel writes it, before the ticket is created. */
const swarm = (on: boolean) => {
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, swarm: on } })
}

it('starts no worker Session once the swarm is on, now that it is the only path', async () => {
  // 默认值是 true，由设置层保证（`ExecutorConfigSchema.swarm`，src/policy.ts；断言在 tests/policy.spec.ts 与
  // tests/panel-settings.spec.tsx）。host 夹具默认走旧路，因为多数用例驱动 worker 会话，这里显式切到蜂群。
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  expect(h.agents.has(`worker-${one.ticket.id}`)).toBe(false)
  // 蜂群路径真的接管了：看板落了 open 事件，调度状态从同一份 KV 起步。
  const events = h.runtime.store.get(KV.swarm.events(one.ticket.id)) ?? []
  expect(events.some(event => event.kind === 'open')).toBe(true)
  const wakes = h.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === `review-${one.ticket.id}`)
  expect(wakes.some(call => call.text.includes('蜂群模式下它只把计划记进工单'))).toBe(true)
  // 2026-12-20：无法自解时 review 只标 blocked，订单是否挂起由 orchestrator 裁决，它不再自己落 hold。
  expect(wakes.some(call => call.text.includes('orchestrator_review_result 标注 blocked'))).toBe(true)
})

it('still starts the worker when the swarm is rolled back to the legacy path', async () => {
  swarm(false)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  expect(h.agents.has(`worker-${one.ticket.id}`)).toBe(true)
  // 旧路真的走通了派工，而不是停在派工步：review 的 authorize 落了授权时间。
  expect(h.runtime.store.tickets.get(one.ticket.id)?.authorizedAt).toBeTruthy()
})

it('tells the review layer to run executors itself', async () => {
  const ticket = { id: 'ticket-1', mandate: { scope: '修好它' } } as Ticket
  const prompt = reviewPrompt(ticket)
  expect(prompt).toContain('一个执行体一个 worktree')
  expect(prompt).toContain('subagent')
  // 2026-12-23：review 不再落 hold；继续等只标 blocked（question+attention_check），把建议的 hold 形态交给 orchestrator 裁决。
  expect(prompt).toContain('orchestrator_review_result 的 question+attention_check 标 blocked')
  expect(prompt).toContain('由 orchestrator 落 hold')
  expect(prompt).not.toContain('orchestrator_authorize 的 hold')
  for (const gone of ['team_task_create', 'team_task_list', 'spawn_teammate', 'subagent_fork']) {
    expect(prompt, gone).not.toContain(gone)
  }
  // 旧路的 authorize 派工文案已退役：蜂群里 authorize 只用于 hold 与记录计划。
  expect(prompt).not.toContain('再派 worker 修复')
  expect(prompt).toContain(ticket.id)
  // 每轮固定前缀有上限（`LIMITS.staticPrefix.review`）。
  expect(prompt.length).toBeLessThanOrEqual(LIMITS.staticPrefix.review.chars)
})

it('stamps a review turn with a verdict, a dispatched subagent, or an authorize dispatch', () => {
  // 2026-12-12：review 改用 subagent 派活；派工工具留在 allow 内（蜂群里 authorize 记 hold/计划，回滚时还要靠它派工），
  // 所以两条派工路径都得能盖章：给结论、起子代理、authorize 派工都算戳。route 只挂需求，不是戳。
  expect(STAMP_TOOLS.review).toContain('subagent')
  expect(STAMP_TOOLS.review).toContain('orchestrator_review_result')
  expect(STAMP_TOOLS.review).toContain('orchestrator_authorize')
  expect(STAMP_TOOLS.review).not.toContain('orchestrator_route')
  expect([...REVIEW_JUDGE_TOOLS].some(name => (STAMP_TOOLS.review as readonly string[]).includes(name))).toBe(true)
  for (const name of REVIEW_DISPATCH_TOOLS) expect(REVIEW_JUDGE_TOOLS.has(name), name).toBe(false)
})

it('delivers an orchestrator note to the review layer before the ticket is authorized', async () => {
  swarm(true)
  const trigger = feishu('1', '@bot 修一')
  h.runtime.receive(trigger)
  await h.runtime.idle()
  const accepted = await h.route({ kind: 'accept', trigger_id: trigger.id, title: 'Fix 1', worktree_name: 'note-before-authorize', acknowledgement: '收到，修复回归。', facts: '无事实断言（纯指令）' })
  const ticketId = (accepted.ticket as { ticket_id: string }).ticket_id
  await h.runtime.idle()
  // The review owns the chain now but has not authorized its first step: the note must still reach it.
  expect(h.runtime.store.tickets.get(ticketId)?.authorizedAt).toBeUndefined()
  h.deliveries.mockClear()
  await h.runTool(h.runtime.masterId, 'orchestrator_ticket_note', { ticket_id: ticketId, text: '补充一条上下文' })
  await h.runtime.idle()
  const notes = h.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === `review-${ticketId}` && call.text.includes('补充一条上下文'))
  expect(notes).toHaveLength(1)
})

it('hands a main-session authorization to review after the orchestrator interrupted its assignment', async () => {
  swarm(true)
  const trigger = feishu('1', '@bot 修一')
  h.runtime.receive(trigger); await h.runtime.idle()
  const accepted = await h.route({ kind: 'accept', trigger_id: trigger.id, title: 'Fix 1', worktree_name: 'interrupt-review',
    acknowledgement: '收到，修复回归。', facts: '无事实断言（纯指令）' })
  const ticketId = (accepted.ticket as { ticket_id: string }).ticket_id
  await h.runtime.idle()
  // 蜂群里 worker 不启动，链条停在 review：派工前的 Assignment 还没被批复折叠，就是这一段在跑。
  expect(h.runtime.store.tickets.get(ticketId)!.assignments.at(-1)).toMatchObject({ state: 'pending' })
  await h.runTool(h.runtime.masterId, 'orchestrator_ticket_interrupt', { ticket_id: ticketId, reason: '换个方向' })
  const interrupted = h.runtime.store.tickets.get(ticketId)!
  expect(interrupted.ended).toBeUndefined()
  expect(interrupted.assignments.at(-1)).toMatchObject({ state: 'ended', endedReason: 'interrupted', endedNote: '换个方向' })
  h.deliveries.mockClear()
  // 中断后工单仍开着：主会话的授权必须重新送到 review，而不是永远留在 undelivered。
  await h.runTool(h.runtime.masterId, 'orchestrator_authorize', { ticket_id: ticketId, instruction: '改成先补回归' })
  await h.runtime.idle()
  const sent = h.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === `review-${ticketId}` && call.text.includes('改成先补回归'))
  expect(sent).toHaveLength(1)
})

it('hands a main-session authorization to the worker path after an interrupt without the swarm', async () => {
  swarm(false)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const ticketId = one.ticket.id
  await h.runTool(h.runtime.masterId, 'orchestrator_ticket_interrupt', { ticket_id: ticketId })
  expect(h.runtime.store.tickets.get(ticketId)).toMatchObject({ assignments: expect.arrayContaining([
    expect.objectContaining({ state: 'ended', endedReason: 'interrupted' })]) })
  h.deliveries.mockClear()
  await h.runTool(h.runtime.masterId, 'orchestrator_authorize', { ticket_id: ticketId, instruction: '改完再看' })
  await h.runtime.idle()
  // 非蜂群：新的一段 Assignment 重新启动 worker 会话，指令沿投递路径到达 review/worker。
  const sent = h.deliveries.mock.calls.map(([call]) => call).filter(call => call.text.includes('改完再看'))
  expect(sent.length).toBeGreaterThanOrEqual(1)
  const ticket = h.runtime.store.tickets.get(ticketId)!
  expect(ticket.ended).toBeUndefined()
  expect(ticket.assignments.at(-1)).toMatchObject({ state: expect.not.stringMatching(/^ended$/) })
})

it('does not hand the review\'s own rework instruction back to the review Session when no executor is left', async () => {
  // 2026-12-23（维修单 6d1fda14）：review 用 passed=false 写下的 instruction 在蜂群里又被投回 review 自己
  // （tickets.ts 的 decided 分支），它自问自答一步后整张单静默。
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const review = `review-${one.ticket.id}`
  const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
  // 蜂群里派工把 pending 段折叠成 ended/decided（见 review-gate-ended.spec.ts）：没有 running/pending 的执行体。
  expect(ticket().assignments.at(-1)).toMatchObject({ state: 'ended', endedReason: 'decided' })
  h.deliveries.mockClear()
  await h.runTool(review, 'orchestrator_review_result', { ticket_id: one.ticket.id, passed: false, instruction: '继续等：请 orchestrator 决定 hold 形态' })
  await h.runtime.idle()
  const back = h.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === review && call.text.includes('请 orchestrator 决定 hold 形态'))
  expect(back).toEqual([])
  // 2026-12-21 的原意不变：orchestrator 的授权仍投给 review。
  await h.runTool(h.runtime.masterId, 'orchestrator_authorize', { ticket_id: one.ticket.id, instruction: '按新方向继续' })
  await h.runtime.idle()
  const sent = h.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === review && call.text.includes('按新方向继续'))
  expect(sent).toHaveLength(1)
})

it('does not hand the review\'s own rework instruction back while its Assignment is running', async () => {
  // 2026-12-23（维修单 6d1fda14）：自投防护不看最新 Assignment 的状态；running 时输入同样交给 review 层。
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const review = `review-${one.ticket.id}`
  const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
  const running = ticket()
  running.assignments.at(-1)!.state = 'running'
  h.runtime.store.tickets.save(running)
  h.deliveries.mockClear()
  await h.runTool(review, 'orchestrator_review_result', { ticket_id: one.ticket.id, passed: false, instruction: '返工：把回归补上' })
  await h.runtime.idle()
  const back = h.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === review && call.text.includes('返工：把回归补上'))
  expect(back).toEqual([])
  // 记录仍在工单上（review 下一轮读得到），只是不投递。
  expect(ticket().inputs.some(input => input.kind === 'text' && input.text === '返工：把回归补上' && input.by === 'review')).toBe(true)
})

it('does not hand the review\'s own rework instruction back after its Assignment was interrupted', async () => {
  // ended 的其他原因（这里 interrupted）也不能把 review 自己写的话投回去。
  swarm(true)
  const trigger = feishu('1', '@bot 修一')
  h.runtime.receive(trigger); await h.runtime.idle()
  const accepted = await h.route({ kind: 'accept', trigger_id: trigger.id, title: 'Fix 1', worktree_name: 'self-interrupt',
    acknowledgement: '收到，修复回归。', facts: '无事实断言（纯指令）' })
  const ticketId = (accepted.ticket as { ticket_id: string }).ticket_id
  await h.runtime.idle()
  const review = `review-${ticketId}`
  const ticket = () => h.runtime.store.tickets.get(ticketId)!
  // 派工前的 Assignment 还在，才能被中断（accept 之后蜂群里它是 pending）。
  expect(ticket().assignments.at(-1)).toMatchObject({ state: 'pending' })
  await h.runTool(h.runtime.masterId, 'orchestrator_ticket_interrupt', { ticket_id: ticketId, reason: '换个方向' })
  expect(ticket().assignments.at(-1)).toMatchObject({ state: 'ended', endedReason: 'interrupted' })
  h.deliveries.mockClear()
  await h.runTool(review, 'orchestrator_review_result', { ticket_id: ticketId, passed: false, instruction: '中断后按新方向返工' })
  await h.runtime.idle()
  const back = h.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === review && call.text.includes('中断后按新方向返工'))
  expect(back).toEqual([])
})

it('does not hand the review\'s own instruction back when its round is not reworking', async () => {
  // 判据不绑 reviewState：已交卷（completed）之后再 authorize 记计划，也不能收到自己的话。
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const review = `review-${one.ticket.id}`
  const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
  h.runtime.store.tickets.save({ ...ticket(), reviewState: { state: 'completed', at: '2026-12-23T00:00:00.000Z' } })
  h.deliveries.mockClear()
  await h.runTool(review, 'orchestrator_authorize', { ticket_id: one.ticket.id, instruction: '完成后补记的计划' })
  await h.runtime.idle()
  const back = h.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === review && call.text.includes('完成后补记的计划'))
  expect(back).toEqual([])
})

it('does not hand queued inputs to an interrupted segment after a reload; the next authorization carries them', async () => {
  swarm(true)
  const trigger = feishu('1', '@bot 修一')
  h.runtime.receive(trigger); await h.runtime.idle()
  const accepted = await h.route({ kind: 'accept', trigger_id: trigger.id, title: 'Fix 1', worktree_name: 'interrupt-queued',
    acknowledgement: '收到，修复回归。', facts: '无事实断言（纯指令）' })
  const ticketId = (accepted.ticket as { ticket_id: string }).ticket_id
  await h.runtime.idle()
  await h.runTool(h.runtime.masterId, 'orchestrator_ticket_interrupt', { ticket_id: ticketId, reason: '换个方向' })
  // 中断之后到的补充输入：留在队列里，不叫醒已结束的段落。
  await h.runTool(h.runtime.masterId, 'orchestrator_ticket_note', { ticket_id: ticketId, text: '补充：先补回归' })
  await h.runtime.idle()
  const interrupted = h.runtime.store.tickets.get(ticketId)!
  expect(interrupted.assignments.at(-1)).toMatchObject({ state: 'ended', endedReason: 'interrupted' })
  expect(interrupted.undelivered.length).toBeGreaterThan(0)
  // 一条投递 effect 在中断前就可能排好；Effects 是持久化的，不 drain 直接关停后由后继实例消费（见 `Effects.drain`）。
  h.runtime.executor.deliver(interrupted, interrupted.assignments.at(-1)!)
  h.deliveries.mockClear()
  await h.runtime.stop()
  const next = new Runtime(h.ctx.isolate('orchestrator'), testMachine({ stateDir: h.directory }), vi.fn())
  try {
    await next.ready
    await next.idle()
    const toReview = () => h.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === `review-${ticketId}`)
    // 重载后消费那条投递：已结束的中断段落一条都收不到。
    expect(toReview().filter(call => call.text.includes('先补回归'))).toHaveLength(0)
    // 下一次正式授权建新段落，队列里的输入随之带下去。
    await h.runTool(h.runtime.masterId, 'orchestrator_authorize', { ticket_id: ticketId, instruction: '按新方向做' })
    await next.idle()
    expect(toReview().some(call => call.text.includes('先补回归'))).toBe(true)
    expect(toReview().some(call => call.text.includes('按新方向做'))).toBe(true)
  } finally { await next.stop() }
})
