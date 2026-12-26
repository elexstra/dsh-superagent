/**
 * 看板维护（工单 ff4fbdfa）：重复 / 无主的卡可以退役，既有卡的 needs 可以改，退役与改动都经正式事件入口。
 *
 * 上半段量纯投影（needs 覆盖、retired 终态、乱序 / 重复重放），下半段量席位工具 `swarm_board` 的
 * retire / needs 动作与权限：只用一个注入内存 Store 的 `SwarmRuntime`，不碰 KV，也不起完整宿主。
 */
// 先经宿主入口求值：tools → resources → executor 的循环导入在冷入口下会取到未初始化的 schema，
// 而 runtime 是宿主自己的入口，求值顺序与运行时一致（同 tests/swarm-host.spec.ts 先导入夹具）。
import '../src/app/runtime.ts'
import { describe, expect, it } from 'vitest'
import type { AddEvent, AmendEvent, OpenEvent, SeatEvent, SwarmEvent, TaskEvent, TaskState } from '../src/swarm/board.ts'
import { project } from '../src/swarm/board.ts'
import { initialSchedulerState, stepScheduler, type SchedulerAction } from '../src/swarm/scheduler.ts'
import { SwarmRuntime } from '../src/app/swarm.ts'
import { swarmTools } from '../src/app/tools/swarm.ts'

const TIME_ORIGIN = Date.UTC(2026, 0, 1)
const NOW = TIME_ORIGIN + 1_000_000
function timeOf(clock: number): string {
  return new Date(TIME_ORIGIN + clock * 1000).toISOString()
}
function stamp(clock: number, id = `e${clock}`, actor = 'host'): { id: string; at: readonly [number, string]; time: string; by: string } {
  return { id, at: [clock, actor], time: timeOf(clock), by: actor }
}
function open(clock: number): OpenEvent {
  return { ...stamp(clock), kind: 'open', goal: '目标', criteria: ['判据'], ticketDir: 'work/ticket', branch: 'main', worktree: 'wt' }
}
function seat(clock: number, seatId: string): SeatEvent {
  return { ...stamp(clock, `seat-${seatId}-${clock}`, seatId), kind: 'seat', seatId, model: 'model-a', role: 'builder',
    workspace: { kind: 'subdir', path: seatId }, tools: ['swarm_board'], state: 'idle' }
}
function add(clock: number, taskId: string, extra: Partial<AddEvent> = {}): AddEvent {
  return { ...stamp(clock, `add-${taskId}-${clock}`), kind: 'add', taskId, title: taskId, details: '', needs: [], writePaths: [], ...extra }
}
function task(clock: number, taskId: string, on: string, state: TaskState, extra: Partial<TaskEvent> = {}, id = `task-${taskId}-${clock}`): TaskEvent {
  return { ...stamp(clock, id, 'seat-a'), kind: 'task', taskId, on, state, who: 'seat-a', ...extra }
}
function amend(clock: number, taskId: string, needs: string[], id = `amend-${taskId}-${clock}`): AmendEvent {
  return { ...stamp(clock, id, 'seat-a'), kind: 'amend', taskId, needs }
}

describe('看板维护：投影', () => {
  it('amend 覆盖 add 的 needs，后到的 amend 生效；乱序与重复事件重放结果不变', () => {
    const events: SwarmEvent[] = [open(1), add(2, 't1', { needs: ['t0'] }), add(3, 't0'), amend(4, 't1', ['t0', 't2']), add(5, 't2'), amend(6, 't1', ['t2'])]
    const state = project('ticket', events)
    expect(state.tasks.t1!.needs).toEqual(['t2'])
    // 同一个事件流：倒序到达、整段重复都不改投影。
    expect(project('ticket', [...events].reverse())).toEqual(state)
    expect(project('ticket', [...events, ...events].reverse())).toEqual(state)
  })

  it('retired 是终态：压过更长但没完成的 failed 分支', () => {
    const card = add(2, 't1')
    const doing = task(3, 't1', card.id, 'doing')
    const failed = task(4, 't1', doing.id, 'failed')
    const retired = task(5, 't1', card.id, 'retired')
    const view = project('ticket', [open(1), card, doing, failed, retired]).tasks.t1!
    expect(view.state).toBe('retired')
    expect(view.rev).toBe(retired.id)
  })

  it('退役的卡不再计入未决 need', () => {
    const card = add(2, 't1')
    const waiting = task(3, 't1', card.id, 'need')
    const retired = task(4, 't1', waiting.id, 'retired')
    expect(project('ticket', [open(1), card, waiting]).unresolvedNeeds).toEqual(['t1'])
    expect(project('ticket', [open(1), card, waiting, retired]).unresolvedNeeds).toEqual([])
  })
})

/** 注入内存 Store 的看板运行时：席位工具读写同一份投影，不起完整宿主。 */
function harness(seatIds: readonly string[] = ['seat-a']) {
  const records = new Map<string, unknown>()
  const store = { get: (name: string) => records.get(name), set: (name: string, value: unknown) => { records.set(name, value) },
    atomic: <T>(operation: () => T): T => operation() }
  const swarm = new SwarmRuntime(store as never)
  const ticketId = 'ticket'
  swarm.append(ticketId, { ...swarm.stamp(ticketId, 'host', 'open'), kind: 'open', goal: '目标', criteria: ['判据'], ticketDir: 'work/t', branch: 'main', worktree: 'wt' })
  for (const seatId of seatIds) {
    swarm.append(ticketId, { ...swarm.stamp(ticketId, seatId, 'seat'), kind: 'seat', seatId, model: 'model-a', role: 'builder',
      workspace: { kind: 'subdir', path: seatId }, tools: ['swarm_board'], state: 'idle' })
  }
  const alive = new Set(seatIds)
  type ToolResult = { op?: string; task_id?: string; needs?: string[]; board?: string } | undefined
  const callAs = async (seatId: string, name: string, args: Record<string, unknown>): Promise<ToolResult> => {
    const tool = swarmTools({ swarm, ticketId, seatId, seatAlive: id => alive.has(id),
      wakeSeat: async () => true, askReview: async () => true, relayApproval: () => {} }).find(item => item.name === name)!
    return await tool.execute(args, new AbortController().signal) as ToolResult
  }
  const call = (name: string, args: Record<string, unknown>) => callAs('seat-a', name, args)
  const addCard = async (extra: Record<string, unknown> = {}): Promise<string> => (await call('swarm_board', { op: 'add', title: '任务', ...extra }))!.task_id!
  const board = () => swarm.board(ticketId).state
  /** Puts a card into `need` as the seat that asked would, without going through the approval tool. */
  const toNeed = (taskId: string, who: string): void => {
    swarm.append(ticketId, { ...swarm.stamp(ticketId, who, 'task'), kind: 'task', taskId, on: board().tasks[taskId]!.rev, state: 'need', who, why: '等批复' })
  }
  return { swarm, ticketId, alive, call, callAs, addCard, board, toNeed }
}

describe('看板维护：席位工具', () => {
  it('退役无主的重复 open 卡：不再被调度器派发，也不再阻塞 seal', async () => {
    const h = harness()
    const duplicate = await h.addCard({ title: '重复卡' })
    const real = await h.addCard({ title: '真任务' })
    await h.call('swarm_board', { op: 'take', task_id: real })
    await h.call('swarm_board', { op: 'done', task_id: real, result: '改完', evidence: ['pnpm test → 1 passed'] })
    // 重复卡留在 open：seal 过不去。
    await expect(h.call('swarm_board', { op: 'seal', result: '通过', evidence: ['看板重放'] })).rejects.toThrow(/seal waits/)
    const retired = await h.call('swarm_board', { op: 'retire', task_id: duplicate, why: '重复卡，无人认领' })
    expect(retired).toMatchObject({ op: 'retire', task_id: duplicate })
    expect(h.board().tasks[duplicate]!.state).toBe('retired')
    // 原因与操作者都在事件里，不是只改投影。
    const event = h.swarm.board(h.ticketId).events.find(entry => entry.kind === 'task' && entry.taskId === duplicate && entry.state === 'retired')
    expect(event).toMatchObject({ by: 'seat-a', why: '重复卡，无人认领' })
    // 调度器不再推它。
    const { actions } = stepScheduler(initialSchedulerState(), { now: NOW, board: h.board() })
    expect(actions.filter((action: SchedulerAction) => action.kind === 'push' && action.taskId === duplicate)).toEqual([])
    // 也不再挡 seal。
    const sealed = await h.call('swarm_board', { op: 'seal', result: '通过', evidence: ['看板重放'] })
    expect(sealed!.board).toContain('已结案')
  })

  it('拒绝对还有活任务依赖的卡退役：先改 needs 或先退役依赖它的卡', async () => {
    const h = harness()
    const base = await h.addCard({ title: '底座' })
    const dependent = await h.addCard({ title: '依赖它', needs: [base] })
    await expect(h.call('swarm_board', { op: 'retire', task_id: base, why: '重复' })).rejects.toThrow(/needed by/)
    // 先退役依赖者，再退役底座就放行。
    await h.call('swarm_board', { op: 'retire', task_id: dependent, why: '重复' })
    const retired = await h.call('swarm_board', { op: 'retire', task_id: base, why: '重复' })
    expect(retired).toMatchObject({ op: 'retire', task_id: base })
  })

  it('拒绝退役别的席位正在 doing 的卡', async () => {
    const h = harness(['seat-a', 'seat-b'])
    const card = await h.addCard({ title: 'B 的活' })
    await h.callAs('seat-b', 'swarm_board', { op: 'take', task_id: card })
    await expect(h.callAs('seat-a', 'swarm_board', { op: 'retire', task_id: card, why: '我看它不顺眼' })).rejects.toThrow(/doing/)
    expect(h.board().tasks[card]!.state).toBe('doing')
  })

  it('need 卡的持有席位还在时，别的席位不能接管也不能退役', async () => {
    const h = harness(['seat-a', 'seat-b'])
    const card = await h.addCard({ title: '等批复的活' })
    await h.callAs('seat-b', 'swarm_board', { op: 'take', task_id: card })
    h.toNeed(card, 'seat-b')
    await expect(h.callAs('seat-a', 'swarm_board', { op: 'take', task_id: card })).rejects.toThrow(/not claimable/)
    await expect(h.callAs('seat-a', 'swarm_board', { op: 'retire', task_id: card, why: '卡死' })).rejects.toThrow(/seat-b/)
  })

  it('need 卡的持有席位消失或离线后，别的席位可以接管', async () => {
    const h = harness(['seat-a', 'seat-b'])
    const card = await h.addCard({ title: '等批复的活' })
    await h.callAs('seat-b', 'swarm_board', { op: 'take', task_id: card })
    h.toNeed(card, 'seat-b')
    h.alive.delete('seat-b')
    const taken = await h.callAs('seat-a', 'swarm_board', { op: 'take', task_id: card })
    expect(taken!.board).toContain(`${card} [doing]`)
  })

  it('need 卡的持有席位消失或离线后，它可以被退役', async () => {
    const h = harness(['seat-a', 'seat-b'])
    const card = await h.addCard({ title: '等批复的活' })
    await h.callAs('seat-b', 'swarm_board', { op: 'take', task_id: card })
    h.toNeed(card, 'seat-b')
    h.alive.delete('seat-b')
    const retired = await h.callAs('seat-a', 'swarm_board', { op: 'retire', task_id: card, why: '持有席位已消失' })
    expect(retired).toMatchObject({ op: 'retire', task_id: card })
    expect(h.board().tasks[card]!.state).toBe('retired')
    expect(h.board().unresolvedNeeds).toEqual([])
  })

  it('改既有卡的 needs：被错依赖挡住的卡重新可认领，摘要同步', async () => {
    const h = harness()
    const base = await h.addCard({ title: '底座' })
    const blocked = await h.addCard({ title: '被挡', needs: [base] })
    await expect(h.call('swarm_board', { op: 'take', task_id: blocked })).rejects.toThrow(/still needs/)
    const shown = await h.call('swarm_board', { op: 'needs', task_id: blocked, needs: [base] })
    expect(shown).toMatchObject({ op: 'needs', task_id: blocked, needs: [base] })
    expect(shown!.board).toContain(`依赖:${base}`)
    const cleared = await h.call('swarm_board', { op: 'needs', task_id: blocked, needs: [] })
    expect(cleared).toMatchObject({ op: 'needs', needs: [] })
    expect(h.board().tasks[blocked]!.needs).toEqual([])
    const taken = await h.call('swarm_board', { op: 'take', task_id: blocked })
    expect(taken!.board).toContain(`${blocked} [doing]`)
  })

  it('拒绝不存在的依赖、自依赖与成环', async () => {
    const h = harness()
    const left = await h.addCard({ title: '左' })
    const right = await h.addCard({ title: '右', needs: [left] })
    await expect(h.call('swarm_board', { op: 'needs', task_id: left, needs: ['t-404'] })).rejects.toThrow(/Unknown dependency/)
    await expect(h.call('swarm_board', { op: 'needs', task_id: left, needs: [left] })).rejects.toThrow(/itself/)
    await expect(h.call('swarm_board', { op: 'needs', task_id: left, needs: [right] })).rejects.toThrow(/cycle/)
    expect(h.board().tasks[left]!.needs).toEqual([])
  })

  it('拒绝改别的席位正在持有的卡的 needs', async () => {
    const h = harness(['seat-a', 'seat-b'])
    const card = await h.addCard({ title: 'B 的活' })
    await h.callAs('seat-b', 'swarm_board', { op: 'take', task_id: card })
    await expect(h.callAs('seat-a', 'swarm_board', { op: 'needs', task_id: card, needs: [] })).rejects.toThrow(/seat-b/)
    // 持有者自己能改。
    const mine = await h.callAs('seat-b', 'swarm_board', { op: 'needs', task_id: card, needs: [] })
    expect(mine).toMatchObject({ op: 'needs', task_id: card })
  })
})

describe('看板维护：调度器', () => {
  it('只剩终态卡（done / retired）时按交叉复核处理，而不是报死锁', () => {
    const card = add(3, 't1')
    const done = task(4, 't1', card.id, 'done')
    const duplicate = add(5, 't2')
    const retired = task(6, 't2', duplicate.id, 'retired')
    const board = project('ticket', [open(1), seat(2, 'a'), card, done, duplicate, retired])
    const { actions } = stepScheduler(initialSchedulerState(), { now: NOW, board })
    expect(actions.filter(action => action.kind === 'request-review').map(action => action.kind === 'request-review' ? action.reason : '')).toEqual(['crosscheck'])
  })
})
