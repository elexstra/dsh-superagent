/**
 * 蜂群宿主接线（工单 f810cb9a，架构卷宗阶段二）：把阶段一的纯模块接进真实宿主。
 * 这里量的是接线本身：open 事件落盘、调度推送、任务推进后再调度、写域互斥、停滞提醒 / 回收、
 * 全完交叉复核、熔断升级，以及热重载后从 KV 重放并继续调度。夹具沿用 `tests/fixtures/host.ts`。
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'
import { KV } from '../src/kv.ts'
import { Runtime } from '../src/app/runtime.ts'
import type { SwarmRuntime } from '../src/app/swarm.ts'
import type { AskEvent, SeatEvent } from '../src/swarm/board.ts'
import type { SchedulerState } from '../src/swarm/scheduler.ts'
import { testMachine } from './fixtures/deployment.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })

/** Flip the executor's swarm switch the way the panel writes it. */
const swarm = (on: boolean) => {
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, swarm: on } })
}
const eventsOf = (ticketId: string) => h.runtime.store.get(KV.swarm.events(ticketId)) ?? []
/** 一个席位在事件流里的状态序列（读事件流，不读内存投影）。 */
const seatStates = (ticketId: string, seatId: string) => eventsOf(ticketId)
  .filter((event): event is SeatEvent => event.kind === 'seat' && event.seatId === seatId).map(event => event.state)
const schedulerOf = (ticketId: string) => h.runtime.store.get(KV.swarm.scheduler(ticketId))
const sentTo = (sessionId: string) => h.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === sessionId)
/**
 * 把调度状态种进宿主正在用的那一份。`SwarmRuntime` 按工单缓存状态，只写 KV 下一轮 tick 读不到，
 * 所以经它的 `save`（内存与 KV 一起更新）摆出边界条件，而不是伪造一次漫长的自然触顶。
 */
const seedScheduler = (ticketId: string, patch: Partial<SchedulerState>): void => {
  const swarm = (h.runtime.executor as unknown as { host: { swarm: SwarmRuntime } }).host.swarm
  swarm.save(ticketId, { ...swarm.state(ticketId), ...patch })
}
/** The same runtime the executor uses, for reading a board's approval projection directly. */
const swarmRuntime = (): SwarmRuntime => (h.runtime.executor as unknown as { host: { swarm: SwarmRuntime } }).host.swarm
/** The pending / decided approval the tests read from the board projection. */
const approvalOf = (ticketId: string, approvalId: string) =>
  swarmRuntime().board(ticketId).state.approvals.find(approval => approval.approvalId === approvalId)
/** The first `ask` event on the board matching `match`, typed as the ask event it is. */
const askEvent = (ticketId: string, match: (id: string) => boolean) =>
  eventsOf(ticketId).find((event): event is AskEvent => event.kind === 'ask' && match(event.packet.approvalId))
/** A seat's approval packet, submitted through its own tool: returns what the tool reported. */
async function seatAsk(seat: string, args: Record<string, unknown> = {}): Promise<{ approval_id: string; tier: string; task_id: string | null }> {
  return await h.runTool(seat, 'swarm_ask', { action: '要不要删旧表', risk: '可回滚，只动 src/a', evidence: 'cmd:rg old_table src/a → 3 处\n→ 仍在',
    options: [{ id: 'yes', label: '删' }, { id: 'no', label: '保留' }], paths: ['src/a'], ...args }) as { approval_id: string; tier: string; task_id: string | null }
}

/**
 * A seat as DSH creates it: a Session under the review layer's, which the plugin decorates. The fixture's
 * `subagents.spawn` starts no Session of its own, so the seat is created through the controller like runtime.spec.ts does.
 */
async function startSeat(ticketId: string, id = 'seat-1'): Promise<string> {
  const create = h.controller.create as (options: { sessionId: string }) => Promise<void>
  await create({ sessionId: id })
  const agent = h.agents.get(id)! as unknown as { session: { header: { parentSession?: string } } }
  agent.session.header = { parentSession: `review-${ticketId}` }
  h.ctx.emit('agent/created', { agent } as never)
  await vi.waitFor(() => expect(h.tools.get(id)?.has('swarm_board'), `swarm tools for ${id}`).toBe(true))
  return id
}

/** One board tool call, typed to what the tests read back. */
async function boardCall(seat: string, args: Record<string, unknown>): Promise<{ op?: string; task_id?: string; needs?: string[]; warning?: string; board?: string }> {
  return await h.runTool(seat, 'swarm_board', args) as { op?: string; task_id?: string; needs?: string[]; warning?: string; board?: string }
}

it('writes the open event when a swarm ticket starts', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const events = eventsOf(one.ticket.id)
  expect(events[0]).toMatchObject({ kind: 'open', goal: one.ticket.mandate.scope, ticketDir: one.ticket.execution?.directory })
  // 重投、重载都走 startReview：open 事件只有最早一条。
  await h.runtime.executor.swarmTick(one.ticket.id)
  expect(eventsOf(one.ticket.id).filter(event => event.kind === 'open')).toHaveLength(1)
})

it('registers a seat with the executor chain\'s live model, as provider/model', async () => {
  swarm(true)
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, model: { provider: 'seat-provider', model: 'seat-model' } } })
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const seat = await startSeat(one.ticket.id)
  const registered = eventsOf(one.ticket.id).find(event => event.kind === 'seat' && event.seatId === seat)
  expect(registered).toMatchObject({ model: 'seat-provider/seat-model' })
  // 模型真的钉在席位会话上（model/selection 事件），不是只写进看板。
  const appended = (h.agents.get(seat)!.session as unknown as { append: ReturnType<typeof vi.fn> }).append.mock.calls
    .filter(([type]) => type === 'model/selection')
  expect(appended.at(-1)?.[1]).toMatchObject({ provider: 'seat-provider', model: 'seat-model' })
})

it('pushes a claimable task to an idle seat and dispatches the next one once it advances', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const seat = await startSeat(one.ticket.id)
  const first = await boardCall(seat, { op: 'add', title: '改 a', details: '删旧实现', write_paths: ['src/a'] })
  const second = await boardCall(seat, { op: 'add', title: '改 b', details: '接着 a', needs: [first.task_id], write_paths: ['src/b'] })
  await h.runtime.executor.swarmTick(one.ticket.id)
  await vi.waitFor(() => expect(sentTo(seat).some(call => call.text.includes(`把看板任务 ${first.task_id}`))).toBe(true))
  // 未答复前同一任务不重复推送。
  const pushes = () => sentTo(seat).filter(call => call.text.includes('【宿主调度】把看板任务')).length
  const before = pushes()
  await h.runtime.executor.swarmTick(one.ticket.id)
  expect(pushes()).toBe(before)
  await boardCall(seat, { op: 'take', task_id: first.task_id })
  await boardCall(seat, { op: 'done', task_id: first.task_id, result: '改完', evidence: ['pnpm test → 1 passed'] })
  await h.runtime.executor.swarmTick(one.ticket.id)
  await vi.waitFor(() => expect(sentTo(seat).some(call => call.text.includes(`把看板任务 ${second.task_id}`))).toBe(true))
  expect(eventsOf(one.ticket.id).some(event => event.kind === 'task' && event.state === 'done' && event.taskId === first.task_id)).toBe(true)
})

it('falls a pushed seat back to idle after another seat takes and finishes its task, so the ticket can pre-close and close', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const pushed = await startSeat(one.ticket.id, 'seat-1')
  const thief = await startSeat(one.ticket.id, 'seat-2')
  const task = await boardCall(pushed, { op: 'add', title: '改 a', write_paths: ['src/a'] })
  await h.runtime.executor.swarmTick(one.ticket.id)
  expect(seatStates(one.ticket.id, pushed).at(-1)).toBe('busy')
  // 11 ms 竞态的另一半：推送的卡被另一个席位抢先 take 并做完。
  await boardCall(thief, { op: 'take', task_id: task.task_id })
  await boardCall(thief, { op: 'done', task_id: task.task_id, result: '改完', evidence: ['pnpm test → 1 passed'] })
  await h.runtime.executor.swarmTick(one.ticket.id)
  // 席位 A 名下零卡零持有：自动回落 idle，自愈记录在事件流里（不只是日志）。
  expect(seatStates(one.ticket.id, pushed).at(-1)).toBe('idle')
  expect(eventsOf(one.ticket.id).some(event => event.kind === 'say' && event.by === 'host'
    && event.text.includes('【自愈】') && event.text.includes(pushed))).toBe(true)
  // 工单可正常预结案与关单。
  h.runtime.engine.reviewResult(one.ticket.id, true)
  await h.runtime.idle()
  expect(h.runtime.store.tickets.get(one.ticket.id)!.pendingClose).toBeDefined()
  expect(h.runtime.engine.closeTicket(one.ticket.id).ended).toMatchObject({ by: 'orchestrator', outcome: 'completed' })
})

it('rolls a pushed seat back to idle when its Session is already gone', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const gone = await startSeat(one.ticket.id, 'seat-1')
  const other = await startSeat(one.ticket.id, 'seat-2')
  // 席位会话先消失，再有一张点名推给它的卡。
  h.agents.delete(gone)
  h.deliveries.mockClear()
  await boardCall(other, { op: 'add', title: '改 a', prefer_seat: gone })
  await h.runtime.executor.swarmTick(one.ticket.id)
  // push 先落 busy，投递失败后同一次动作里回滚 idle。
  expect(seatStates(one.ticket.id, gone).slice(-2)).toEqual(['busy', 'idle'])
  expect(h.deliveries.mock.calls.some(([call]) => call.sessionId === gone)).toBe(false)
})

it('falls a disposed seat back to idle when it holds no doing card', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const seat = await startSeat(one.ticket.id)
  const task = await boardCall(seat, { op: 'add', title: '改 a', write_paths: ['src/a'] })
  await h.runtime.executor.swarmTick(one.ticket.id)
  expect(seatStates(one.ticket.id, seat).at(-1)).toBe('busy')
  // 强制中断 / 销毁：agent 表里没了，宿主发 agent/disposed；对账 tick 由事件自己触发。
  const agent = h.agents.get(seat)!
  h.agents.delete(seat)
  h.ctx.emit('agent/disposed', { agent } as never)
  await vi.waitFor(() => expect(seatStates(one.ticket.id, seat).at(-1)).toBe('idle'))
  // 名下没有 doing 卡：卡仍是 open（推送未认领），由停滞安全网回收，不靠席位状态兜底。
  expect(swarmRuntime().board(one.ticket.id).state.tasks[task.task_id!]!.state).toBe('open')
})

it('refuses a dependency that names no task on the board', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const seat = await startSeat(one.ticket.id)
  await expect(boardCall(seat, { op: 'add', title: '改 a', needs: ['t-404'] })).rejects.toThrow(/Unknown dependency t-404/)
  expect(eventsOf(one.ticket.id).some(event => event.kind === 'add')).toBe(false)
})

it('refuses a task whose write domain overlaps one in progress', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const left = await startSeat(one.ticket.id, 'seat-1')
  const right = await startSeat(one.ticket.id, 'seat-2')
  const first = await boardCall(left, { op: 'add', title: '改 a', write_paths: ['src/a'] })
  const second = await boardCall(left, { op: 'add', title: '改 a 的子文件', write_paths: ['src/a/deep/file.ts'] })
  await boardCall(left, { op: 'take', task_id: first.task_id })
  await expect(boardCall(right, { op: 'take', task_id: second.task_id })).rejects.toThrow(/overlaps/)
})

it('refuses an add whose write domain overlaps a task waiting in need', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const left = await startSeat(one.ticket.id, 'seat-1')
  const right = await startSeat(one.ticket.id, 'seat-2')
  const card = await boardCall(left, { op: 'add', title: '改 a', write_paths: ['src/a'] })
  await boardCall(left, { op: 'take', task_id: card.task_id })
  await seatAsk(left)
  expect(swarmRuntime().board(one.ticket.id).state.tasks[card.task_id!]!.state).toBe('need')
  // need 的卡仍占写域：席位 worktree 里已有改动，别人不能接重叠的卡。
  let error: Error | undefined
  try {
    await boardCall(right, { op: 'add', title: '改 a 的子文件', write_paths: ['src/a/deep/file.ts'] })
  } catch (caught) {
    error = caught as Error
  }
  expect(error).toBeInstanceOf(Error)
  expect(error?.message).toContain(card.task_id!)
  expect(error?.message).toContain('src/a/deep/file.ts')
  // 三条可执行出路都在错误里。
  expect(error?.message).toContain(`merge into ${card.task_id}`)
  expect(error?.message).toContain('narrow writePaths')
  expect(error?.message).toContain(`needs: [${card.task_id}]`)
  // 被拒的卡没有落盘。
  expect(eventsOf(one.ticket.id).filter(event => event.kind === 'add')).toHaveLength(1)
})

it('warns, but does not refuse, an add overlapping an open card', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const seat = await startSeat(one.ticket.id)
  const first = await boardCall(seat, { op: 'add', title: '改 a', write_paths: ['src/a'] })
  const second = await boardCall(seat, { op: 'add', title: '改 a 的子文件', write_paths: ['src/a/deep/file.ts'] })
  // 还没开工的卡只提醒：卡照常建出来，人自己决定合并、收窄还是串行。
  expect(second.task_id).toBeDefined()
  expect(second.warning).toContain(first.task_id!)
  expect(second.warning).toContain('src/a/deep/file.ts')
  expect(second.warning).toContain(`merge into ${first.task_id}`)
  expect(eventsOf(one.ticket.id).filter(event => event.kind === 'add')).toHaveLength(2)
})

it('warns about an add overlapping a failed card', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const seat = await startSeat(one.ticket.id)
  const first = await boardCall(seat, { op: 'add', title: '改 a', write_paths: ['src/f/f.ts'] })
  await boardCall(seat, { op: 'take', task_id: first.task_id })
  await boardCall(seat, { op: 'drop', task_id: first.task_id, why: '失败一次' })
  const retry = await boardCall(seat, { op: 'add', title: '再来', write_paths: ['src/f/f.ts'] })
  expect(retry.warning).toContain(first.task_id!)
  expect(retry.warning).toContain('src/f/f.ts')
})

it('does not warn when needs already serializes the two cards', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const seat = await startSeat(one.ticket.id)
  const base = await boardCall(seat, { op: 'add', title: '底座', write_paths: ['src/base/b.ts'] })
  // 依赖已经排在那张卡之后：不会同时跑，写域重叠不算冲突。
  const after = await boardCall(seat, { op: 'add', title: '接着做', needs: [base.task_id!], write_paths: ['src/base/b.ts'] })
  expect(after.warning).toBeUndefined()
})

it('refuses to take a task whose write domain is held by a card in need', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const left = await startSeat(one.ticket.id, 'seat-1')
  const right = await startSeat(one.ticket.id, 'seat-2')
  const card = await boardCall(left, { op: 'add', title: '改 a', write_paths: ['src/a'] })
  const other = await boardCall(right, { op: 'add', title: '改 a 的另一处', write_paths: ['src/a/other.ts'] })
  await boardCall(left, { op: 'take', task_id: card.task_id })
  await seatAsk(left)
  await expect(boardCall(right, { op: 'take', task_id: other.task_id })).rejects.toThrow(/overlaps/)
})

it('does not push a task whose write domain is held by a card in need', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const left = await startSeat(one.ticket.id, 'seat-1')
  const right = await startSeat(one.ticket.id, 'seat-2')
  const card = await boardCall(left, { op: 'add', title: '改 a', write_paths: ['src/a'] })
  const other = await boardCall(right, { op: 'add', title: '改 a 的另一处', write_paths: ['src/a/other.ts'] })
  await boardCall(left, { op: 'take', task_id: card.task_id })
  await seatAsk(left)
  await h.runtime.executor.swarmTick(one.ticket.id)
  const pushed = h.deliveries.mock.calls.map(([call]) => call.text).filter(text => text.includes(`把看板任务 ${other.task_id}`))
  expect(pushed).toEqual([])
})

it('nudges a silent seat once, then reclaims its task and releases the write domain', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const seat = await startSeat(one.ticket.id)
  const task = await boardCall(seat, { op: 'add', title: '改 a', write_paths: ['src/a'] })
  // 活动的原始时间是真实的 now；用未来的 tick.now 模拟「整整 6 分钟没有任何工具事件」。
  const base = Date.now()
  await h.runtime.executor.swarmTick(one.ticket.id, base)
  // 投递会唤醒席位（status=running），而活着的 running 席位不算静默：这里让它结束这一轮，模拟收到任务却不干。
  h.agents.get(seat)!.status = 'idle'
  await h.runtime.executor.swarmTick(one.ticket.id, base + 6 * 60_000)
  await vi.waitFor(() => expect(sentTo(seat).some(call => call.text.includes('续跑提醒'))).toBe(true))
  // 提醒又把它唤醒；再结束一轮，第二个窗口后仍无推进才回收。
  h.agents.get(seat)!.status = 'idle'
  await h.runtime.executor.swarmTick(one.ticket.id, base + 12 * 60_000)
  await vi.waitFor(() => expect(sentTo(seat).some(call => call.text.includes('被回收'))).toBe(true))
  const reclaimed = schedulerOf(one.ticket.id)!
  // 回收之后同一 tick 就把它转推给空闲席位，所以只看累计次数与看板写回，不看 held 当前是否为空。
  expect(reclaimed.retries[task.task_id!]).toBe(1)
  const board = await boardCall(seat, { op: 'summary' })
  expect(board.board).toContain(`${task.task_id} [open]`)
  expect(eventsOf(one.ticket.id).some(event => event.kind === 'task' && event.state === 'open' && event.who === 'host')).toBe(true)
})

it('keeps a task whose seat is alive and running instead of reclaiming it', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const seat = await startSeat(one.ticket.id)
  const task = await boardCall(seat, { op: 'add', title: '改 a', write_paths: ['src/a'] })
  const base = Date.now()
  await h.runtime.executor.swarmTick(one.ticket.id, base)
  // 推送后席位开始一轮：夹具的投递把空闲席位置 running，这正是「活着且正在干」的席位。
  expect(h.agents.get(seat)!.status).toBe('running')
  h.deliveries.mockClear()
  await h.runtime.executor.swarmTick(one.ticket.id, base + 12 * 60_000)
  await h.runtime.executor.swarmTick(one.ticket.id, base + 18 * 60_000)
  const texts = h.deliveries.mock.calls.map(([call]) => call.text)
  expect(texts.filter(text => text.includes('被回收'))).toEqual([])
  expect(texts.filter(text => text.includes('续跑提醒')).length).toBeLessThanOrEqual(1)
  expect(schedulerOf(one.ticket.id)!.held[seat]?.taskId).toBe(task.task_id)
})

it('still reclaims a held task after two windows when its seat is gone', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const seat = await startSeat(one.ticket.id)
  const task = await boardCall(seat, { op: 'add', title: '改 a', write_paths: ['src/a'] })
  const base = Date.now()
  await h.runtime.executor.swarmTick(one.ticket.id, base)
  // 席位会话没了：没人能干这活，安全网照旧在第二个窗口后回收。
  h.agents.delete(seat)
  await h.runtime.executor.swarmTick(one.ticket.id, base + 6 * 60_000)
  await h.runtime.executor.swarmTick(one.ticket.id, base + 12 * 60_000)
  expect(schedulerOf(one.ticket.id)!.retries[task.task_id!]).toBe(1)
  expect(eventsOf(one.ticket.id).some(event => event.kind === 'task' && event.state === 'open' && event.who === 'host')).toBe(true)
})

it('re-anchors held tasks after a reload: no nudge or reclaim from pre-reload silence, retries kept', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const seat = await startSeat(one.ticket.id)
  const task = await boardCall(seat, { op: 'add', title: '改 a', write_paths: ['src/a'] })
  await boardCall(seat, { op: 'take', task_id: task.task_id })
  await h.runtime.executor.swarmTick(one.ticket.id)
  const rev = swarmRuntime().board(one.ticket.id).state.tasks[task.task_id!]!.rev
  const old = Date.now() - 30 * 60_000
  // 重载前的调度状态：持有与提醒都是旧值，活动表只在内存里、重载后为空。
  seedScheduler(one.ticket.id, { held: { [seat]: { taskId: task.task_id!, seatId: seat, at: old, rev } },
    nudges: { [task.task_id!]: { rev, at: old + 60_000 } }, retries: { [task.task_id!]: 1 } })
  h.deliveries.mockClear()
  h.runtime.executor.resume()
  await h.runtime.idle()
  // 窗口从重载时刻重新起算：持有被重新起算、旧提醒作废，retries 不动。
  const resumed = schedulerOf(one.ticket.id)!
  expect(resumed.held[seat]?.at).toBeGreaterThan(old + 30 * 60_000)
  expect(resumed.nudges).toEqual({})
  expect(resumed.retries[task.task_id!]).toBe(1)
  const stalled = h.deliveries.mock.calls.map(([call]) => call).filter(call => call.text.includes('续跑提醒') || call.text.includes('被回收'))
  expect(stalled).toEqual([])
})

it('asks a non-authoring seat for the cross-check once every task is done, and seals after it', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const author = await startSeat(one.ticket.id, 'seat-1')
  const checker = await startSeat(one.ticket.id, 'seat-2')
  const task = await boardCall(author, { op: 'add', title: '改 a', write_paths: ['src/a'] })
  await boardCall(author, { op: 'take', task_id: task.task_id })
  await boardCall(author, { op: 'done', task_id: task.task_id, result: '改完', evidence: ['pnpm test → 1 passed'], made: ['src/a.ts'] })
  await h.runtime.executor.swarmTick(one.ticket.id)
  await vi.waitFor(() => expect(sentTo(checker).some(call => call.text.includes('交叉复核'))).toBe(true))
  await boardCall(checker, { op: 'seal', result: '复核通过：证据与产物一致', evidence: ['pnpm test → 1 passed', 'file:src/a.ts:1'] })
  expect(eventsOf(one.ticket.id).some(event => event.kind === 'finished')).toBe(true)
  await h.runtime.executor.swarmTick(one.ticket.id)
  await vi.waitFor(() => expect(sentTo(`review-${one.ticket.id}`).some(call => call.text.includes('已由交叉复核结案'))).toBe(true))
})

/** review 交出预结案（pending_close）：工单仍开着，关单权在 orchestrator。 */
const preClose = async (ticketId: string): Promise<void> => {
  h.runtime.engine.reviewResult(ticketId, true)
  await h.runtime.idle()
}
/** The messages a ticket's review layer received. */
const sentToReview = (ticketId: string) => h.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === `review-${ticketId}`)

it('does not ask review for a cross-check while the ticket waits for its close, and asks again once it is withdrawn', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const seat = await startSeat(one.ticket.id)
  const task = await boardCall(seat, { op: 'add', title: '改 a', write_paths: ['src/a'] })
  await boardCall(seat, { op: 'take', task_id: task.task_id })
  await boardCall(seat, { op: 'done', task_id: task.task_id, result: '改完', evidence: ['pnpm test → 1 passed'] })
  // 收住自动 tick，再把复核窗口摆到干净状态：下面的抑制只能来自 pendingClose，不是重试窗口。
  await h.runtime.executor.swarmTick(one.ticket.id)
  seedScheduler(one.ticket.id, { review: null })
  await preClose(one.ticket.id)
  expect(h.runtime.store.tickets.get(one.ticket.id)!.pendingClose).toBeDefined()
  h.deliveries.mockClear()
  await h.runtime.executor.swarmTick(one.ticket.id)
  expect(sentToReview(one.ticket.id).filter(call => call.text.includes('交叉复核'))).toEqual([])
  expect(schedulerOf(one.ticket.id)?.review).toBeNull()
  // 退回续单：预结案被删除，同一趟 tick 立刻重新请求，不必再等一个复核窗口。
  h.runtime.engine.authorizeTicket(one.ticket.id, '补跑一次回归再收口', undefined, true)
  await h.runtime.idle()
  expect(h.runtime.store.tickets.get(one.ticket.id)!.pendingClose).toBeUndefined()
  await vi.waitFor(() => expect(sentToReview(one.ticket.id).some(call => call.text.includes('交叉复核'))).toBe(true))
})

it('does not ask review to split an empty board while the ticket waits for its close', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  await h.runtime.executor.swarmTick(one.ticket.id)
  seedScheduler(one.ticket.id, { review: null })
  await preClose(one.ticket.id)
  h.deliveries.mockClear()
  // 空看板的窗口早已过去：旧行为在这里会请 review 拆卡。
  await h.runtime.executor.swarmTick(one.ticket.id, Date.now() + 600_000)
  expect(sentToReview(one.ticket.id).filter(call => call.text.includes('看板还没有任务卡'))).toEqual([])
  expect(schedulerOf(one.ticket.id)?.review).toBeNull()
})

it('does not re-wake a parked relay to review while the ticket waits for its close', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const review = h.agents.get(`review-${one.ticket.id}`)!
  await preClose(one.ticket.id)
  review.status = 'idle'
  // 轮次被中止后留在收件箱里的一条 relay：旧行为会在下一趟 tick 把它重新投给已经交卷的 review。
  const parked = { id: 'dsh-superagent:parked-crosscheck', role: 'user', content: [{ type: 'text', text: '交叉复核：看板任务已全部完成' }],
    source: { kind: 'dsh-superagent', form: 'relay' } }
  review.inbox.nextTurn.push(parked as never)
  h.deliveries.mockClear()
  await h.runtime.executor.swarmTick(one.ticket.id)
  expect(h.deliveries.mock.calls.some(([call]) => call.id === parked.id)).toBe(false)
})

it('falls back to review for the cross-check when the chosen seat Session is gone', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const seat = await startSeat(one.ticket.id)
  const task = await boardCall(seat, { op: 'add', title: '改 a' })
  await boardCall(seat, { op: 'take', task_id: task.task_id })
  await boardCall(seat, { op: 'done', task_id: task.task_id, result: '改完', evidence: ['pnpm test → 1 passed'] })
  // 席位会话被删掉（重载后没恢复 / 人删了），调度器仍按看板把它当空闲复核席选中。
  h.agents.delete(seat)
  h.deliveries.mockClear()
  await h.runtime.executor.swarmTick(one.ticket.id)
  await vi.waitFor(() => expect(sentTo(`review-${one.ticket.id}`).some(call => call.text.includes('单席退化'))).toBe(true))
})

it('suspends a task on a seat approval packet, hands it to review, and lets the seat resume it', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const seat = await startSeat(one.ticket.id)
  const task = await boardCall(seat, { op: 'add', title: '改 a', write_paths: ['src/a'] })
  await boardCall(seat, { op: 'take', task_id: task.task_id })
  const asked = await h.runTool(seat, 'swarm_ask', { action: '要不要删掉旧表', risk: '可回滚，只动 src/a', evidence: 'cmd:rg old_table src/a → 3 处\n→ 仍在',
    options: [{ id: 'yes', label: '删' }, { id: 'no', label: '保留' }], paths: ['src/a'] }) as { approval_id: string; tier: string; task_id: string }
  expect(asked).toMatchObject({ tier: 'bear', task_id: task.task_id })
  const need = eventsOf(one.ticket.id).find(event => event.kind === 'task' && event.state === 'need')
  expect(need).toMatchObject({ taskId: task.task_id, who: seat })
  expect(eventsOf(one.ticket.id).some(event => event.kind === 'ask' && event.packet.approvalId === asked.approval_id)).toBe(true)
  await vi.waitFor(() => expect(sentTo(`review-${one.ticket.id}`).some(call => call.text.includes('席位审批包'))).toBe(true))
  // 批复（阶段二：review 的 send_message）之后，原席位接着做同一张卡。
  const resumed = await boardCall(seat, { op: 'take', task_id: task.task_id })
  expect(resumed.board).toContain(`${task.task_id} [doing]`)
})

it('escalates to review and pauses dispatch when a task keeps failing', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const seat = await startSeat(one.ticket.id)
  const task = await boardCall(seat, { op: 'add', title: '改 a' })
  for (let attempt = 0; attempt < 3; attempt++) {
    await boardCall(seat, { op: 'take', task_id: task.task_id })
    await boardCall(seat, { op: 'drop', task_id: task.task_id, why: `第 ${attempt + 1} 次失败` })
    await h.runtime.executor.swarmTick(one.ticket.id)
  }
  await vi.waitFor(() => expect(schedulerOf(one.ticket.id)?.paused).toBe(true))
  const ask = eventsOf(one.ticket.id).find(event => event.kind === 'ask')
  expect(ask).toMatchObject({ kind: 'ask', packet: { ticketId: one.ticket.id, tier: 'bear' } })
  await vi.waitFor(() => expect(sentTo(`review-${one.ticket.id}`).some(call => call.text.includes('熔断升级'))).toBe(true))
})

it('resumes dispatch after review approves a wake-budget escalation', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const seat = await startSeat(one.ticket.id)
  const review = `review-${one.ticket.id}`
  // 先落一份调度状态，再把唤醒预算摆到触顶。
  await h.runtime.executor.swarmTick(one.ticket.id)
  seedScheduler(one.ticket.id, { wakes: 40, paused: false, escalations: [] })
  await h.runtime.executor.swarmTick(one.ticket.id)
  await vi.waitFor(() => expect(schedulerOf(one.ticket.id)?.paused).toBe(true))
  const ask = askEvent(one.ticket.id, id => id.includes('wake-budget'))!
  h.deliveries.mockClear()
  // 批复走结构化的 swarm_decide：approved 才重开窗口，不再靠「任何一次成功盖章」猜结论。
  const decided = await h.runTool(review, 'swarm_decide', { approval_id: ask.packet.approvalId, verdict: 'approved' }) as { resumed: boolean; escalation: boolean }
  expect(decided).toMatchObject({ resumed: false, escalation: true })
  await h.runtime.executor.swarmTick(one.ticket.id)
  expect(schedulerOf(one.ticket.id)?.paused).toBe(false)
  expect(schedulerOf(one.ticket.id)?.wakes).toBe(0)
  // 批复在事件流里留痕：审批包 id 与结论写进一条宿主发言。
  expect(eventsOf(one.ticket.id).some(event => event.kind === 'say' && event.by === 'host'
    && event.text.includes('已批复：通过') && event.text.includes('wake-budget'))).toBe(true)
  const task = await boardCall(seat, { op: 'add', title: '改 a' })
  await h.runtime.executor.swarmTick(one.ticket.id)
  await vi.waitFor(() => expect(sentTo(seat).some(call => call.text.includes(`把看板任务 ${task.task_id}`))).toBe(true))
})

it('lifts a rejected wake-budget pause on a newer authorization even after the budget is spent', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const seat = await startSeat(one.ticket.id)
  const review = `review-${one.ticket.id}`
  await h.runtime.executor.swarmTick(one.ticket.id)
  seedScheduler(one.ticket.id, { wakes: 40, paused: false, escalations: [] })
  await h.runtime.executor.swarmTick(one.ticket.id)
  await vi.waitFor(() => expect(schedulerOf(one.ticket.id)?.paused).toBe(true))
  const ask = askEvent(one.ticket.id, id => id.includes('wake-budget'))!
  await h.runTool(review, 'swarm_decide', { approval_id: ask.packet.approvalId, verdict: 'rejected', constraints: '暂停自动派发' })
  await h.runtime.executor.swarmTick(one.ticket.id)
  expect(schedulerOf(one.ticket.id)).toMatchObject({ paused: true, wakes: 40, escalations: [] })
  // review 之后写下返工授权（orchestrator_review_result(passed=false) / orchestrator_authorize 都刷新 authorizedAt）：
  // 新授权解除残留暂停并重开唤醒窗口，不再卡死在 40/40。
  await h.runTool(review, 'orchestrator_authorize', { ticket_id: one.ticket.id, instruction: '返工：修掉残留的无用 import。' })
  await h.runtime.executor.swarmTick(one.ticket.id)
  expect(schedulerOf(one.ticket.id)).toMatchObject({ paused: false, wakes: 0, escalations: [] })
  const task = await boardCall(seat, { op: 'add', title: '返工 a' })
  await h.runtime.executor.swarmTick(one.ticket.id)
  await vi.waitFor(() => expect(sentTo(seat).some(call => call.text.includes(`把看板任务 ${task.task_id}`))).toBe(true))
})

it('grants another retry window after review approves a retry-cap escalation', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const seat = await startSeat(one.ticket.id)
  const review = `review-${one.ticket.id}`
  const task = await boardCall(seat, { op: 'add', title: '改 a' })
  for (let attempt = 0; attempt < 3; attempt++) {
    await boardCall(seat, { op: 'take', task_id: task.task_id })
    await boardCall(seat, { op: 'drop', task_id: task.task_id, why: `第 ${attempt + 1} 次失败` })
    await h.runtime.executor.swarmTick(one.ticket.id)
  }
  await vi.waitFor(() => expect(schedulerOf(one.ticket.id)?.paused).toBe(true))
  const ask = askEvent(one.ticket.id, id => id.includes('retry-cap'))!
  h.deliveries.mockClear()
  await h.runTool(review, 'swarm_decide', { approval_id: ask.packet.approvalId, verdict: 'approved' })
  await h.runtime.executor.swarmTick(one.ticket.id)
  expect(schedulerOf(one.ticket.id)?.grants[task.task_id!]).toBe(3)
  await vi.waitFor(() => expect(sentTo(seat).some(call => call.text.includes(`把看板任务 ${task.task_id}`) && call.text.includes('重试'))).toBe(true))
})

it('keeps dispatch paused when review rejects or revises a retry-cap escalation', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const seat = await startSeat(one.ticket.id)
  const review = `review-${one.ticket.id}`
  const task = await boardCall(seat, { op: 'add', title: '改 a' })
  for (let attempt = 0; attempt < 3; attempt++) {
    await boardCall(seat, { op: 'take', task_id: task.task_id })
    await boardCall(seat, { op: 'drop', task_id: task.task_id, why: `第 ${attempt + 1} 次失败` })
    await h.runtime.executor.swarmTick(one.ticket.id)
  }
  await vi.waitFor(() => expect(schedulerOf(one.ticket.id)?.paused).toBe(true))
  const ask = askEvent(one.ticket.id, id => id.includes('retry-cap'))!
  await h.runTool(review, 'swarm_decide', { approval_id: ask.packet.approvalId, verdict: 'rejected', constraints: '别在同一处反复烧' })
  await h.runtime.executor.swarmTick(one.ticket.id)
  // rejected 是停：不重开窗口，也不给新授权；已答复的包离开升级队列。
  expect(schedulerOf(one.ticket.id)?.paused).toBe(true)
  expect(schedulerOf(one.ticket.id)?.grants[task.task_id!]).toBeUndefined()
  expect(schedulerOf(one.ticket.id)?.escalations.some(packet => packet.approvalId === ask.packet.approvalId)).toBe(false)
})

it('writes a bear verdict back to the board, clears need and wakes the seat', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const seat = await startSeat(one.ticket.id)
  const review = `review-${one.ticket.id}`
  const task = await boardCall(seat, { op: 'add', title: '改 a', write_paths: ['src/a'] })
  await boardCall(seat, { op: 'take', task_id: task.task_id })
  const asked = await seatAsk(seat)
  expect(asked).toMatchObject({ tier: 'bear', task_id: task.task_id })
  h.deliveries.mockClear()
  const decided = await h.runTool(review, 'swarm_decide', { approval_id: asked.approval_id, verdict: 'approved' }) as
    { resumed: boolean; delivered: boolean; task_id: string; verdict: string }
  expect(decided).toMatchObject({ resumed: true, delivered: true, task_id: task.task_id, verdict: 'approved' })
  // 看板：批复落进 ask 事件，任务从 need 回到 doing，席位拿到批复正文。
  expect(approvalOf(one.ticket.id, asked.approval_id)).toMatchObject({ state: 'approved', verdict: { state: 'approved' } })
  const board = await boardCall(seat, { op: 'summary' })
  expect(board.board).toContain(`${task.task_id} [doing]`)
  await vi.waitFor(() => expect(sentTo(seat).some(call => call.text.includes('【审批批复】') && call.text.includes('approved'))).toBe(true))
})

it('refuses an owner-level approval no person has spoken for since the packet', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const seat = await startSeat(one.ticket.id)
  const review = `review-${one.ticket.id}`
  const task = await boardCall(seat, { op: 'add', title: '改设定', write_paths: ['prompts/x.md'] })
  await boardCall(seat, { op: 'take', task_id: task.task_id })
  const asked = await seatAsk(seat, { action: '改设定文件', risk: '不可回滚', paths: ['prompts/x.md'] })
  expect(asked.tier).toBe('owner')
  await expect(h.runTool(review, 'swarm_decide', { approval_id: asked.approval_id, verdict: 'approved' })).rejects.toThrow(/owner 级/)
  expect(approvalOf(one.ticket.id, asked.approval_id)?.state).toBe('pending')
  // 代理也不能自报 human_trigger_id：工具 schema 里根本没有这个字段。
  await expect(h.runTool(review, 'swarm_decide', { approval_id: asked.approval_id, verdict: 'approved', human_trigger_id: 'ht-fake' })).rejects.toThrow()
})

it('takes an owner-level human_trigger_id from the person\'s own message', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const seat = await startSeat(one.ticket.id)
  const review = `review-${one.ticket.id}`
  const task = await boardCall(seat, { op: 'add', title: '改设定', write_paths: ['prompts/x.md'] })
  await boardCall(seat, { op: 'take', task_id: task.task_id })
  const asked = await seatAsk(seat, { action: '改设定文件', risk: '不可回滚', paths: ['prompts/x.md'] })
  // 主人在审批提出之后才发话：工单记下这条 trigger Input，宿主从它取 human_trigger_id。
  await new Promise(resolve => setTimeout(resolve, 5))
  const answer = feishu('2', '同意改设定，只改这一处')
  h.runtime.receive(answer)
  await h.runtime.idle()
  h.runtime.engine.attach(one.ticket.id, answer.id)
  await h.runtime.idle()
  const decided = await h.runTool(review, 'swarm_decide', { approval_id: asked.approval_id, verdict: 'approved' }) as { human_trigger_id: string }
  expect(decided.human_trigger_id).toBe(answer.id)
  expect(approvalOf(one.ticket.id, asked.approval_id)).toMatchObject({ state: 'approved', verdict: { humanTriggerId: answer.id } })
  // 摘要也带出人令与结论，不用 web 投影。
  const summary = (await boardCall(seat, { op: 'summary' })).board ?? ''
  expect(summary).toContain(`已决审批：${asked.approval_id} approved by ${review}`)
  expect(summary).toContain(`人令：${answer.id}`)
})

it('tells approved, rejected and revise apart and keeps a revise constraint on the card', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const seat = await startSeat(one.ticket.id)
  const review = `review-${one.ticket.id}`
  const asks: Record<string, { approval_id: string; task_id: string }> = {}
  for (const name of ['a', 'b', 'c', 'd']) {
    const task = await boardCall(seat, { op: 'add', title: `改 ${name}`, write_paths: [`src/${name}`] })
    await boardCall(seat, { op: 'take', task_id: task.task_id })
    asks[name] = await seatAsk(seat) as { approval_id: string; task_id: string }
  }
  await h.runTool(review, 'swarm_decide', { approval_id: asks.a!.approval_id, verdict: 'approved' })
  await h.runTool(review, 'swarm_decide', { approval_id: asks.b!.approval_id, verdict: 'rejected', constraints: '范围外' })
  await h.runTool(review, 'swarm_decide', { approval_id: asks.c!.approval_id, verdict: 'revise', constraints: '只改 board.ts，并补一条分叉测试' })
  // revise 没有约束说明时拒绝回写，且不改动那个包。
  await expect(h.runTool(review, 'swarm_decide', { approval_id: asks.d!.approval_id, verdict: 'revise' })).rejects.toThrow(/约束说明/)
  expect(approvalOf(one.ticket.id, asks.d!.approval_id)?.state).toBe('pending')
  const approvals = swarmRuntime().board(one.ticket.id).state.approvals
  expect(approvals.map(approval => [approval.approvalId, approval.state])).toEqual([
    [asks.a!.approval_id, 'approved'], [asks.b!.approval_id, 'rejected'], [asks.c!.approval_id, 'revise'], [asks.d!.approval_id, 'pending']])
  expect(approvals.find(approval => approval.approvalId === asks.c!.approval_id)?.verdict?.constraints).toBe('只改 board.ts，并补一条分叉测试')
  // 三种结论都解除 need，但写给席位的下一步不同；revise 的约束也写进任务卡。
  const board = swarmRuntime().board(one.ticket.id).state
  expect(board.tasks[asks.c!.task_id]?.why).toContain('只改 board.ts')
  const wakes = h.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === seat && call.text.includes('【审批批复】')).map(call => call.text)
  expect(wakes.join('\n')).toContain('approved')
  expect(wakes.join('\n')).toContain('rejected')
  expect(wakes.join('\n')).toContain('revise')
  expect(board.unresolvedNeeds).toEqual([asks.d!.task_id])
  // agent 侧的只读投影（HTTP 投影被宿主 web 鉴权挡住）：三种 verdict 原文、revise 约束、未决单列与调度行都在摘要里。
  const summary = (await boardCall(seat, { op: 'summary' })).board ?? ''
  expect(summary).toContain(`已决审批：${asks.a!.approval_id} approved by ${review}`)
  expect(summary).toContain(`已决审批：${asks.b!.approval_id} rejected by ${review}`)
  expect(summary).toContain(`已决审批：${asks.c!.approval_id} revise by ${review}`)
  expect(summary).toContain('约束：只改 board.ts，并补一条分叉测试')
  expect(summary).toContain(`未决审批：${asks.d!.approval_id}`)
  expect(summary).toMatch(/调度：wakes \d+，paused (true|false)/)
})

it('relays the same pending queue to the speaking layer', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const seat = await startSeat(one.ticket.id)
  const task = await boardCall(seat, { op: 'add', title: '改 a', write_paths: ['src/a'] })
  await boardCall(seat, { op: 'take', task_id: task.task_id })
  const asked = await seatAsk(seat)
  await vi.waitFor(() => expect(h.deliveries.mock.calls.map(([call]) => call)
    .some(call => call.sessionId === h.runtime.masterId && call.text.includes('待批队列') && call.text.includes(asked.approval_id))).toBe(true))
})

it('stays paused without churning when review gives no decision', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  await h.runtime.executor.swarmTick(one.ticket.id)
  seedScheduler(one.ticket.id, { wakes: 40, paused: false, escalations: [] })
  await h.runtime.executor.swarmTick(one.ticket.id)
  await vi.waitFor(() => expect(schedulerOf(one.ticket.id)?.paused).toBe(true))
  const asks = eventsOf(one.ticket.id).filter(event => event.kind === 'ask').length
  h.deliveries.mockClear()
  await h.runtime.executor.swarmTick(one.ticket.id, Date.now() + 60_000)
  await h.runtime.executor.swarmTick(one.ticket.id, Date.now() + 120_000)
  expect(schedulerOf(one.ticket.id)?.paused).toBe(true)
  expect(schedulerOf(one.ticket.id)?.wakes).toBe(40)
  expect(eventsOf(one.ticket.id).filter(event => event.kind === 'ask')).toHaveLength(asks)
  expect(h.deliveries.mock.calls.map(([call]) => call)).toEqual([])
})

it('replays the board and scheduler from KV after a hot reload and continues scheduling', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const seat = await startSeat(one.ticket.id)
  const first = await boardCall(seat, { op: 'add', title: '改 a', write_paths: ['src/a'] })
  const second = await boardCall(seat, { op: 'add', title: '改 b', needs: [first.task_id], write_paths: ['src/b'] })
  await h.runtime.executor.swarmTick(one.ticket.id)
  await boardCall(seat, { op: 'take', task_id: first.task_id })
  expect(schedulerOf(one.ticket.id)?.held[seat]?.taskId).toBe(first.task_id)
  const seatEvents = eventsOf(one.ticket.id).filter(event => event.kind === 'seat' && event.seatId === seat).length
  // 插件重载：旧实例先 dispose，再在同一进程里构造新实例，读同一个状态目录。
  await h.runtime.stop()
  h.deliveries.mockClear()
  const next = new Runtime(h.ctx.isolate('orchestrator'), testMachine({ stateDir: h.directory }), vi.fn())
  await next.ready
  // 席位会话在关停时被停掉；DSH 重载后会重新加载它，这里按同一 id 重建。
  const create = h.controller.create as (options: { sessionId: string }) => Promise<void>
  await create({ sessionId: seat })
  const agent = h.agents.get(seat)! as unknown as { session: { header: { parentSession?: string } } }
  agent.session.header = { parentSession: `review-${one.ticket.id}` }
  h.ctx.emit('agent/created', { agent } as never)
  await vi.waitFor(() => expect(h.tools.get(seat)?.has('swarm_board')).toBe(true))
  // 看板从事件流重建：旧任务与完成情况都还在，席位没有被重复登记。
  const board = await boardCall(seat, { op: 'summary' })
  expect(board.board).toContain(first.task_id!)
  expect(board.board).toContain(second.task_id!)
  // 席位没有被重复登记：重载后的装饰认得看板上已有的席位，不重置它忙 / 闲的状态。
  expect((next.store.get(KV.swarm.events(one.ticket.id)) ?? []).filter(event => event.kind === 'seat' && event.seatId === seat)).toHaveLength(seatEvents)
  // 调度器状态也重放了：first 仍被持有，不会重推；推进后从同一断点继续。
  await next.executor.swarmTick(one.ticket.id)
  expect(h.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === seat && call.text.includes(`把看板任务 ${first.task_id}`))).toHaveLength(0)
  await boardCall(seat, { op: 'done', task_id: first.task_id, result: '改完', evidence: ['pnpm test → 1 passed'] })
  await next.executor.swarmTick(one.ticket.id)
  await vi.waitFor(() => expect(h.deliveries.mock.calls.map(([call]) => call).some(call => call.sessionId === seat && call.text.includes(`把看板任务 ${second.task_id}`))).toBe(true))
  await next.stop()
})

it('retires an unowned duplicate card through the tool and then seals the board', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const seat = await startSeat(one.ticket.id)
  const duplicate = await boardCall(seat, { op: 'add', title: '重复卡', write_paths: ['src/dup'] })
  const real = await boardCall(seat, { op: 'add', title: '真任务', write_paths: ['src/real'] })
  await boardCall(seat, { op: 'take', task_id: real.task_id })
  await boardCall(seat, { op: 'done', task_id: real.task_id, result: '改完', evidence: ['pnpm test → 1 passed'] })
  await expect(boardCall(seat, { op: 'seal', result: '通过', evidence: ['看板重放'] })).rejects.toThrow(/seal waits/)
  const retired = await boardCall(seat, { op: 'retire', task_id: duplicate.task_id, why: '重复卡，无人认领' })
  expect(retired).toMatchObject({ op: 'retire', task_id: duplicate.task_id })
  // 原因与操作者落在事件流里，不是只改投影。
  expect(eventsOf(one.ticket.id).some(event => event.kind === 'task' && event.taskId === duplicate.task_id
    && event.state === 'retired' && event.why === '重复卡，无人认领' && event.by === seat)).toBe(true)
  const sealed = await boardCall(seat, { op: 'seal', result: '通过', evidence: ['看板重放'] })
  expect(sealed.board).toContain('已结案')
})

it('amends a card\'s needs through the tool so a blocked task becomes claimable', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const seat = await startSeat(one.ticket.id)
  const base = await boardCall(seat, { op: 'add', title: '底座', write_paths: ['src/base'] })
  const blocked = await boardCall(seat, { op: 'add', title: '被挡', needs: [base.task_id!], write_paths: ['src/blocked'] })
  await expect(boardCall(seat, { op: 'take', task_id: blocked.task_id })).rejects.toThrow(/still needs/)
  const amended = await boardCall(seat, { op: 'needs', task_id: blocked.task_id, needs: [] })
  expect(amended).toMatchObject({ op: 'needs', task_id: blocked.task_id, needs: [] })
  // 一条 amend 事件在流里；投影、摘要与调度器读的是同一份 TaskView.needs。
  expect(eventsOf(one.ticket.id).some(event => event.kind === 'amend' && event.taskId === blocked.task_id && event.needs.length === 0)).toBe(true)
  expect(swarmRuntime().board(one.ticket.id).state.tasks[blocked.task_id!]!.needs).toEqual([])
  const taken = await boardCall(seat, { op: 'take', task_id: blocked.task_id })
  expect(taken.board).toContain(`${blocked.task_id} [doing]`)
})

it('lets another seat take over a need card once its holder Session is gone', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const left = await startSeat(one.ticket.id, 'seat-1')
  const right = await startSeat(one.ticket.id, 'seat-2')
  const card = await boardCall(right, { op: 'add', title: '等批复的活', write_paths: ['src/a'] })
  await boardCall(right, { op: 'take', task_id: card.task_id })
  await seatAsk(right)
  expect(swarmRuntime().board(one.ticket.id).state.tasks[card.task_id!]!.state).toBe('need')
  // 持有席位还在时不能抢。
  await expect(boardCall(left, { op: 'take', task_id: card.task_id })).rejects.toThrow(/not claimable/)
  // 席位 Session 消失（重载后没恢复 / 人删了）：另一个席位可以接管，不让 need 卡永久悬空。
  h.agents.delete(right)
  const taken = await boardCall(left, { op: 'take', task_id: card.task_id })
  expect(taken.board).toContain(`${card.task_id} [doing]`)
  expect(taken.board).toContain(`@${left}`)
})

/**
 * Marks a seat as DSH really creates it: a subagent child of the ticket's review layer. The Session
 * controller refuses an ordinary prompt to such a Session (`owned by subagent routing`), so delivery has to
 * take the subagent tree's messaging, the same path the host's send_message tool uses.
 */
function markSubagentSeat(id: string, ticketId: string): void {
  const agent = h.agents.get(id)! as unknown as { session: { header: Record<string, unknown> } }
  agent.session.header = { parentSession: `review-${ticketId}`, origin: 'subagent' }
}

it('pushes a task to a subagent seat through subagent messaging instead of the refused Session prompt', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const seat = await startSeat(one.ticket.id)
  markSubagentSeat(seat, one.ticket.id)
  const task = await boardCall(seat, { op: 'add', title: '改 a', write_paths: ['src/a'] })
  await h.runtime.executor.swarmTick(one.ticket.id)
  await vi.waitFor(() => expect(h.subagents.sent.some(message => message.targetId === seat
    && message.text.includes(`把看板任务 ${task.task_id}`))).toBe(true))
  // 发送者是席位所在子代理树的根（review 层）: 宿主 sendMessage 只认活着的根或树内成员。
  expect(h.subagents.sent.find(message => message.targetId === seat && message.text.includes(`把看板任务 ${task.task_id}`))?.sender)
    .toBe(`review-${one.ticket.id}`)
  // 普通 Session prompt 没有投递这个席位（它会被宿主拒绝）。
  expect(sentTo(seat).some(call => call.text.includes(`把看板任务 ${task.task_id}`))).toBe(false)
})

it('wakes a peer subagent seat through subagent messaging and reports it as delivered', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const from = await startSeat(one.ticket.id, 'seat-1')
  const to = await startSeat(one.ticket.id, 'seat-2')
  for (const id of [from, to]) markSubagentSeat(id, one.ticket.id)
  const said = await h.runTool(from, 'swarm_peer', { text: '帮我看一下 src/a 的改法', to: [to] }) as { said: string; delivered: string[] }
  expect(said.delivered).toEqual([to])
  expect(h.subagents.sent.some(message => message.targetId === to && message.text.includes('帮我看一下 src/a 的改法'))).toBe(true)
})

it('does not spin a retried failed card through busy → 自愈 idle → re-push until the wake budget is gone', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const seat = await startSeat(one.ticket.id)
  const task = await boardCall(seat, { op: 'add', title: '改 a' })
  await boardCall(seat, { op: 'take', task_id: task.task_id })
  await h.runtime.executor.swarmTick(one.ticket.id)
  await boardCall(seat, { op: 'drop', task_id: task.task_id, why: '第一次失败' })
  // 调度器把 failed 卡重推一次；席位没答复前不得被对账成 idle 再重推。
  await h.runtime.executor.swarmTick(one.ticket.id)
  await vi.waitFor(() => expect(sentTo(seat).some(call => call.text.includes('（重试）'))).toBe(true))
  await h.runtime.executor.swarmTick(one.ticket.id)
  await h.runtime.executor.swarmTick(one.ticket.id)
  expect(eventsOf(one.ticket.id).some(event => event.kind === 'say' && event.by === 'host' && event.text.includes('【自愈】'))).toBe(false)
  expect(sentTo(seat).filter(call => call.text.includes('（重试）'))).toHaveLength(1)
  expect(seatStates(one.ticket.id, seat).at(-1)).toBe('busy')
  expect(schedulerOf(one.ticket.id)).toMatchObject({ paused: false })
  expect(schedulerOf(one.ticket.id)!.wakes).toBeLessThan(5)
})

it('matches prefer_seat against the seat name DSH records in the review catalog', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const other = await startSeat(one.ticket.id, 'seat-1')
  const named = await startSeat(one.ticket.id, 'seat-2')
  // DSH 在 review 会话上记一条 subagent/catalog（version 3 带 name）；插件把它写回席位。
  h.ctx.emit('session/event', { id: `review-${one.ticket.id}` } as never,
    { type: 'subagent/catalog', seq: 1, data: { version: 3, childId: named, childCreatedAt: 1, mode: 'continuable', label: '席位 B', name: 'split-core-rsi' } } as never)
  await vi.waitFor(() => expect(swarmRuntime().board(one.ticket.id).state.seats[named]?.name).toBe('split-core-rsi'))
  const task = await boardCall(other, { op: 'add', title: '拆 tickets', prefer_seat: 'split-core-rsi' })
  await h.runtime.executor.swarmTick(one.ticket.id)
  await vi.waitFor(() => expect(sentTo(named).some(call => call.text.includes(`把看板任务 ${task.task_id}`))).toBe(true))
  expect(sentTo(other).some(call => call.text.includes(`把看板任务 ${task.task_id}`))).toBe(false)
  const summary = (await boardCall(named, { op: 'summary' })).board ?? ''
  expect(summary).toContain(`split-core-rsi=${named}`)
})
