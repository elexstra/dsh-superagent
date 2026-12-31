/** 宿主机械调度器：依赖 / 写域派发、停滞回收、交叉复核与熔断。 */
import { describe, expect, it } from 'vitest'
import type { AddEvent, OpenEvent, SeatEvent, SwarmEvent, TaskEvent, TaskState } from '../src/swarm/board.ts'
import { nextClock, project } from '../src/swarm/board.ts'
import type { SchedulerAction, SchedulerState } from '../src/swarm/scheduler.ts'
import { APPROVAL_HELD } from '../src/swarm/approval.ts'
import { DEFAULT_SCHEDULER_CONFIG, answerEscalation, dropEscalation, initialSchedulerState, isolatedWorktreeSeats, normalizePath, pathsOverlap, reanchorScheduler, stepScheduler } from '../src/swarm/scheduler.ts'

const TIME_ORIGIN = Date.UTC(2026, 0, 1)
const NOW = TIME_ORIGIN + 1_000_000

function timeOf(clock: number): string {
  return new Date(TIME_ORIGIN + clock * 1000).toISOString()
}

function stamp(clock: number, id = `e${clock}`, actor = 'host'): { id: string; at: readonly [number, string]; time: string; by: string } {
  return { id, at: [clock, actor], time: timeOf(clock), by: actor }
}

function open(clock: number, extra: Partial<OpenEvent> = {}): OpenEvent {
  return { ...stamp(clock), kind: 'open', goal: '目标', criteria: ['判据'], ticketDir: 'work/ticket', branch: 'main', worktree: 'wt', ...extra }
}

function seat(clock: number, seatId: string, extra: Partial<SeatEvent> = {}): SeatEvent {
  return { ...stamp(clock, `seat-${seatId}-${clock}`, seatId), kind: 'seat', seatId, model: 'model-a', role: 'builder', workspace: { kind: 'subdir', path: seatId }, tools: ['read'], state: 'idle', ...extra }
}

function add(clock: number, taskId: string, extra: Partial<AddEvent> = {}): AddEvent {
  return { ...stamp(clock, `add-${taskId}-${clock}`), kind: 'add', taskId, title: taskId, details: '', needs: [], writePaths: [], ...extra }
}

function task(clock: number, taskId: string, on: string, state: TaskState, extra: Partial<TaskEvent> = {}, id = `task-${taskId}-${clock}`): TaskEvent {
  return { ...stamp(clock, id, 'seat-a'), kind: 'task', taskId, on, state, who: 'seat-a', ...extra }
}

type Action<K extends SchedulerAction['kind']> = Extract<SchedulerAction, { kind: K }>

function take<K extends SchedulerAction['kind']>(actions: SchedulerAction[], kind: K): Action<K>[] {
  return actions.filter((action): action is Action<K> => action.kind === kind)
}

const boardOf = (events: SwarmEvent[]) => project('ticket', events)

describe('调度器', () => {
  it('默认配置符合卷宗：5 分钟静默、40 轮预算、3 次重试、写域互斥', () => {
    expect(DEFAULT_SCHEDULER_CONFIG).toEqual({ isolatedWorktrees: false, silenceMs: 300_000, wakeBudget: 40, maxRetries: 3,
      reviewRetryMs: 600_000, reviewAttempts: 6 })
  })

  it('只在依赖全 done 且写域不重叠时派发', () => {
    const events: SwarmEvent[] = [
      open(1), seat(2, 'a'), seat(3, 'b'),
      add(4, 't1', { writePaths: ['src/a'] }),
      add(5, 't2', { needs: ['t1'], writePaths: ['src/b'] }),
      add(6, 't3', { writePaths: ['src/a/deep/file.ts'] }),
      add(7, 't4', { writePaths: ['src/ab/file.ts'] }),
      add(8, 't5', { needs: ['missing'] }),
    ]
    const { actions } = stepScheduler(initialSchedulerState(), { now: NOW, board: boardOf(events) })
    expect(take(actions, 'push').map(action => action.taskId)).toEqual(['t1', 't4'])
  })

  it('写域按路径段比较，Windows 大小写不敏感', () => {
    expect(pathsOverlap('a/b', 'a/b/c')).toBe(true)
    expect(pathsOverlap('a/b', 'a/bc')).toBe(false)
    expect(pathsOverlap('A/B', 'a/b/c')).toBe(true)
    expect(pathsOverlap('a\\b', 'a/b/c')).toBe(true)
    expect(pathsOverlap('a/b/../c', 'a/c')).toBe(true)
    expect(pathsOverlap('', 'a')).toBe(false)
    expect(normalizePath('A\\B\\..\\C')).toBe('a/c')
    expect(normalizePath('A/B', false)).toBe('A/B')
  })

  it('席位各自独立 worktree 时跳过写域互斥，依赖仍生效', () => {
    const events: SwarmEvent[] = [
      open(1), seat(2, 'a'), seat(3, 'b'),
      add(4, 't1', { writePaths: ['src/a'] }),
      add(5, 't2', { writePaths: ['src/a/b.ts'] }),
      add(6, 't3', { needs: ['t1'] }),
    ]
    const shared = stepScheduler(initialSchedulerState(), { now: NOW, board: boardOf(events) })
    expect(take(shared.actions, 'push').map(action => action.taskId)).toEqual(['t1'])
    const isolated = stepScheduler(initialSchedulerState(), { now: NOW, board: boardOf(events) }, { isolatedWorktrees: true })
    expect(take(isolated.actions, 'push').map(action => action.taskId)).toEqual(['t1', 't2'])
  })

  it('isolatedWorktreeSeats: all worktree seats => true; mixed/subdir/empty => false (executor config predicate)', () => {
    const wt = { workspace: { kind: 'worktree', path: '/wt/a', branch: 'b' } }
    const wt2 = { workspace: { kind: 'worktree', path: '/wt/b', branch: 'c' } }
    const sub = { workspace: { kind: 'subdir', path: '/repo/sub' } }
    const shared = { workspace: { kind: 'shared', path: '/repo' } }
    expect(isolatedWorktreeSeats([wt, wt2])).toBe(true)
    expect(isolatedWorktreeSeats([wt, sub])).toBe(false)
    expect(isolatedWorktreeSeats([wt, shared])).toBe(false)
    expect(isolatedWorktreeSeats([sub])).toBe(false)
    expect(isolatedWorktreeSeats([])).toBe(false)
  })

  it('need 任务仍占写域：重叠卡不派发，不重叠卡照常派发', () => {
    const first = add(4, 't1', { writePaths: ['src/a'] })
    const waiting = task(5, 't1', first.id, 'need', { who: 'a' })
    const events: SwarmEvent[] = [open(1), seat(2, 'a'), seat(3, 'b'), first, waiting,
      add(6, 't2', { writePaths: ['src/a/deep/file.ts'] }),
      add(7, 't3', { writePaths: ['src/b'] })]
    const { actions } = stepScheduler(initialSchedulerState(), { now: NOW, board: boardOf(events) })
    // need 的卡席位 worktree 里已有改动：它的写域仍然占着，t2 不能同时开工。
    expect(take(actions, 'push').map(action => action.taskId)).toEqual(['t3'])
  })

  it('need 卡不提醒也不回收：它不是静默，是在等人或审批', () => {
    const card = add(3, 't1', { writePaths: ['src/a'] })
    const events: SwarmEvent[] = [open(1), seat(2, 'a'), card]
    const first = stepScheduler(initialSchedulerState(), { now: NOW, board: boardOf(events) })
    expect(first.state.held.a).toMatchObject({ taskId: 't1' })
    const waiting = boardOf([...events, task(4, 't1', card.id, 'need', { who: 'a' })])
    // 两个窗口之后：持有的记录被清掉（席位可以做别的），但既不提醒也不回收，重试次数不动。
    const later = stepScheduler(first.state, { now: NOW + 1_200_000, board: waiting })
    expect(take(later.actions, 'nudge')).toEqual([])
    expect(take(later.actions, 'reclaim')).toEqual([])
    expect(later.state.held).toEqual({})
    expect(later.state.nudges).toEqual({})
    expect(later.state.retries).toEqual({})
  })

  it('need 批复回到 doing 仍占写域；卡退役后才释放给重叠卡', () => {
    const first = add(4, 't1', { writePaths: ['src/a'] })
    const waiting = task(5, 't1', first.id, 'need', { who: 'a' })
    const second = add(6, 't2', { writePaths: ['src/a/x.ts'] })
    const events: SwarmEvent[] = [open(1), seat(2, 'a'), seat(3, 'b'), first, waiting, second]
    const held = stepScheduler(initialSchedulerState(), { now: NOW, board: boardOf(events) })
    expect(take(held.actions, 'push')).toEqual([])
    // 批复后原卡继续做（doing）：同样占域，t2 仍不派发。
    const resumed = task(7, 't1', waiting.id, 'doing', { who: 'a' })
    expect(take(stepScheduler(held.state, { now: NOW + 1, board: boardOf([...events, resumed]) }).actions, 'push')).toEqual([])
    // 卡退役、不再是工作：写域释放，t2 派发。
    const retired = task(8, 't1', resumed.id, 'retired', { why: '不做了' })
    const freed = stepScheduler(held.state, { now: NOW + 2, board: boardOf([...events, resumed, retired]) })
    expect(take(freed.actions, 'push').map(action => action.taskId)).toEqual(['t2'])
  })

  it('回收释放写域：被回收的卡不再占域，重叠卡同一 tick 可派发', () => {
    const card = add(3, 't1', { writePaths: ['src/a'] })
    const events: SwarmEvent[] = [open(1), seat(2, 'a'), seat(3, 'b'), card, add(4, 't2', { writePaths: ['src/a/x.ts'] })]
    const first = stepScheduler(initialSchedulerState(), { now: NOW, board: boardOf(events) })
    expect(take(first.actions, 'push').map(action => action.taskId)).toEqual(['t1'])
    // 席位认领后卡是 doing；持有与提醒都停在旧时间，两个窗口之后该回收。
    const doing = task(5, 't1', card.id, 'doing', { who: 'a' })
    const board = boardOf([...events, doing])
    const rev = board.tasks.t1!.rev
    const stale: SchedulerState = { ...first.state,
      held: { a: { taskId: 't1', seatId: 'a', at: NOW - 600_000, rev } },
      nudges: { t1: { rev, at: NOW - 400_000 } } }
    const reclaimed = stepScheduler(stale, { now: NOW, board })
    expect(take(reclaimed.actions, 'reclaim').map(action => action.taskId)).toEqual(['t1'])
    // 同一 tick 写域已经释放：重叠的 t2 派给空出来的席位。
    expect(take(reclaimed.actions, 'push').map(action => action.taskId)).toEqual(['t2'])
  })

  it('空闲席位轮流推送，一次一个，未答复前暂留', () => {
    const events: SwarmEvent[] = [open(1), seat(2, 'a'), seat(3, 'b'), add(4, 't1'), add(5, 't2'), add(6, 't3')]
    const first = stepScheduler(initialSchedulerState(), { now: NOW, board: boardOf(events) })
    expect(take(first.actions, 'push').map(action => [action.seatId, action.taskId])).toEqual([['a', 't1'], ['b', 't2']])
    const second = stepScheduler(first.state, { now: NOW + 1, board: boardOf(events) })
    expect(take(second.actions, 'push')).toEqual([])
    const done = task(7, 't1', 'add-t1-4', 'done', { who: 'a' })
    const third = stepScheduler(second.state, { now: NOW + 2, board: boardOf([...events, done]) })
    expect(take(third.actions, 'push').map(action => [action.seatId, action.taskId])).toEqual([['a', 't3']])
  })

  it('任务卡点名 preferSeat 时优先推给它', () => {
    const events: SwarmEvent[] = [open(1), seat(2, 'a'), seat(3, 'b'), add(4, 't1', { preferSeat: 'b' })]
    const { actions } = stepScheduler(initialSchedulerState(), { now: NOW, board: boardOf(events) })
    expect(take(actions, 'push')[0]?.seatId).toBe('b')
  })

  it('静默超阈值先提醒，再过一个阈值仍无进展就回收并转推下一席位', () => {
    const events: SwarmEvent[] = [open(1), seat(2, 'a'), seat(3, 'b'), add(4, 't1')]
    const board = boardOf(events)
    const first = stepScheduler(initialSchedulerState(), { now: NOW, board })
    expect(take(first.actions, 'push')).toHaveLength(1)

    const nudged = stepScheduler(first.state, { now: NOW + 300_001, board })
    expect(take(nudged.actions, 'nudge').map(action => action.taskId)).toEqual(['t1'])
    expect(take(nudged.actions, 'reclaim')).toEqual([])

    const reclaimed = stepScheduler(nudged.state, { now: NOW + 600_002, board })
    const reclaim = take(reclaimed.actions, 'reclaim')
    expect(reclaim.map(action => action.taskId)).toEqual(['t1'])
    expect(reclaim[0]?.transition).toMatchObject({ taskId: 't1', state: 'open', on: 'add-t1-4' })
    expect(reclaimed.state.retries.t1).toBe(1)
    expect(reclaimed.state.held).toEqual({})

    const back = task(nextClock(events), 't1', reclaim[0]!.transition.on, 'open', { who: 'host', why: reclaim[0]!.transition.why }, 'reclaim-1')
    const next = stepScheduler(reclaimed.state, { now: NOW + 600_003, board: boardOf([...events, back]) })
    expect(take(next.actions, 'push').map(action => action.seatId)).toEqual(['b'])
  })

  it('没有空闲席位时把交叉复核交给 review 自己，而不是塞给忙着的席位', () => {
    const card = add(3, 't1')
    const done = task(4, 't1', card.id, 'done', { who: 'author' })
    const events: SwarmEvent[] = [open(1), seat(2, 'author', { state: 'busy' }), card, done]
    const { actions } = stepScheduler(initialSchedulerState(), { now: NOW, board: boardOf(events) })
    expect(take(actions, 'request-review')[0]).toMatchObject({ seatId: null, independent: true })
  })

  it('有工具事件进展时不提醒，也不回收', () => {
    const events: SwarmEvent[] = [open(1), seat(2, 'a'), add(3, 't1')]
    const board = boardOf(events)
    const first = stepScheduler(initialSchedulerState(), { now: NOW, board })
    const active = stepScheduler(first.state, { now: NOW + 300_001, board, activity: { t1: NOW + 300_001 } })
    expect(take(active.actions, 'nudge')).toEqual([])
    expect(take(active.actions, 'reclaim')).toEqual([])
  })

  it('重载后再起算：旧持有与旧提醒不在第一次 tick 就提醒或回收，窗口从重载时刻算', () => {
    const events: SwarmEvent[] = [open(1), seat(2, 'a'), add(3, 't1')]
    const board = boardOf(events)
    const first = stepScheduler(initialSchedulerState(), { now: NOW, board })
    const rev = board.tasks.t1!.rev
    expect(first.state.held.a).toMatchObject({ taskId: 't1', at: NOW })
    // 重载前的状态：持有与提醒都是旧值，内存里的活动表重载后为空；retries 是重载前已累计的。
    const stale: SchedulerState = { ...first.state,
      held: { a: { taskId: 't1', seatId: 'a', at: NOW - 600_000, rev } },
      nudges: { t1: { rev, at: NOW - 400_000 } },
      retries: { t1: 1 } }
    // 旧行为：重载后第一次 tick 就凭重载前的静默回收。
    expect(take(stepScheduler(stale, { now: NOW, board }).actions, 'reclaim').map(action => action.taskId)).toEqual(['t1'])
    // 修复后：窗口从重载时刻重新起算，第一次 tick 既不提醒也不回收；retries 不动。
    const anchored = reanchorScheduler(stale, NOW)
    expect(anchored.held.a?.at).toBe(NOW)
    expect(anchored.nudges).toEqual({})
    expect(anchored.retries).toEqual({ t1: 1 })
    const resumed = stepScheduler(anchored, { now: NOW + 1, board })
    expect(take(resumed.actions, 'nudge')).toEqual([])
    expect(take(resumed.actions, 'reclaim')).toEqual([])
    // 安全网不拆：一个阈值后提醒，再一个阈值后回收。
    const nudged = stepScheduler(resumed.state, { now: NOW + 300_002, board })
    expect(take(nudged.actions, 'nudge').map(action => action.taskId)).toEqual(['t1'])
    expect(take(nudged.actions, 'reclaim')).toEqual([])
    const reclaimed = stepScheduler(nudged.state, { now: NOW + 600_003, board })
    expect(take(reclaimed.actions, 'reclaim').map(action => action.taskId)).toEqual(['t1'])
  })

  it('重载再起算只动持有与提醒：没有持有任务时原样返回', () => {
    const state = initialSchedulerState()
    expect(reanchorScheduler(state, NOW)).toBe(state)
  })

  it('全部 done 且无未决 need 时自动指派非主笔异构 verifier', () => {
    const events: SwarmEvent[] = [
      open(1), seat(2, 'author', { model: 'm-a' }), seat(3, 'verifier', { role: 'verifier', model: 'm-b' }),
      add(4, 't1'), task(5, 't1', 'add-t1-4', 'done', { who: 'author' }),
    ]
    const { actions } = stepScheduler(initialSchedulerState(), { now: NOW, board: boardOf(events) })
    expect(take(actions, 'request-review')).toEqual([expect.objectContaining({ seatId: 'verifier', independent: false, tasks: ['t1'] })])
  })

  it('单席退化时请求独立只读复核', () => {
    const events: SwarmEvent[] = [open(1), seat(2, 'author'), add(3, 't1'), task(4, 't1', 'add-t1-3', 'done', { who: 'author' })]
    const { actions } = stepScheduler(initialSchedulerState(), { now: NOW, board: boardOf(events) })
    expect(take(actions, 'request-review')[0]).toMatchObject({ seatId: null, independent: true })
  })

  it('复核期间出现新任务会重新请求复核，有效 finished 才结案', () => {
    const card = add(3, 't1')
    const done = task(4, 't1', card.id, 'done', { who: 'author' })
    const events: SwarmEvent[] = [open(1), seat(2, 'author'), card, done]
    const first = stepScheduler(initialSchedulerState(), { now: NOW, board: boardOf(events) })
    expect(take(first.actions, 'request-review')).toHaveLength(1)

    const rework = add(5, 't2')
    const afterAdd = stepScheduler(first.state, { now: NOW + 1, board: boardOf([...events, rework]) })
    expect(take(afterAdd.actions, 'request-review')).toEqual([])

    const reworked = task(6, 't2', rework.id, 'done', { who: 'author' })
    const afterRework = stepScheduler(afterAdd.state, { now: NOW + 2, board: boardOf([...events, rework, reworked]) })
    expect(take(afterRework.actions, 'request-review')).toHaveLength(1)

    const seal = { ...stamp(7, 'fin-7', 'verifier'), kind: 'finished' as const, through: reworked.id, result: '通过', evidence: ['pnpm test 全绿'] }
    const sealed = stepScheduler(afterRework.state, { now: NOW + 3, board: boardOf([...events, rework, reworked, seal]) })
    expect(take(sealed.actions, 'seal').map(action => action.finished)).toEqual(['fin-7'])
  })

  it('看板死锁时请 review 修卡，同一份看板按窗口重问、问满就停，看板一变重新起算', () => {
    const events: SwarmEvent[] = [open(1), seat(2, 'a'), add(3, 't1', { needs: ['missing'] })]
    const board = boardOf(events)
    const first = stepScheduler(initialSchedulerState(), { now: NOW, board })
    expect(take(first.actions, 'request-review')).toEqual([expect.objectContaining({ reason: 'deadlock', tasks: ['t1'] })])
    expect(first.state.review).toMatchObject({ reason: 'deadlock', attempts: 1, at: NOW })
    // 同一份看板：窗口内不重复问。
    expect(take(stepScheduler(first.state, { now: NOW + 1, board }).actions, 'request-review')).toEqual([])
    // 窗口后重问，次数累计。
    const retry = stepScheduler(first.state, { now: NOW + 600_001, board })
    expect(take(retry.actions, 'request-review')).toHaveLength(1)
    expect(retry.state.review?.attempts).toBe(2)
    // 问满次数就停，不无限刷屏。
    const exhausted: SchedulerState = { ...retry.state, review: { ...retry.state.review!, attempts: 6 } }
    expect(take(stepScheduler(exhausted, { now: NOW + 1_300_000, board }).actions, 'request-review')).toEqual([])
    // 看板一变（任务推进到 need），签名变了，重新起算。
    const moved = boardOf([...events, task(4, 't1', 'add-t1-3', 'need', { who: 'a' })])
    expect(take(stepScheduler(exhausted, { now: NOW + 1_300_001, board: moved }).actions, 'request-review')).toHaveLength(1)
  })

  it('空看板在窗口后请 review 拆卡，而不是永远沉默', () => {
    const board = boardOf([open(1), seat(2, 'a')])
    const openedAt = Date.parse(board.open!.time)
    expect(take(stepScheduler(initialSchedulerState(), { now: openedAt + 1_000, board }).actions, 'request-review')).toEqual([])
    const due = stepScheduler(initialSchedulerState(), { now: openedAt + 600_001, board })
    expect(take(due.actions, 'request-review')).toEqual([expect.objectContaining({ reason: 'empty', tasks: [] })])
  })

  it('交叉复核请求没人应时按窗口重问，而不是一次就永远沉默', () => {
    const card = add(3, 't1')
    const done = task(4, 't1', card.id, 'done', { who: 'author' })
    const board = boardOf([open(1), seat(2, 'author'), card, done])
    const first = stepScheduler(initialSchedulerState(), { now: NOW, board })
    expect(take(first.actions, 'request-review')).toHaveLength(1)
    expect(take(stepScheduler(first.state, { now: NOW + 1, board }).actions, 'request-review')).toEqual([])
    const retry = stepScheduler(first.state, { now: NOW + 600_001, board })
    expect(take(retry.actions, 'request-review')).toHaveLength(1)
    expect(retry.state.review?.attempts).toBe(2)
  })

  it('待关单期间不请 review 复核，也不占用复核重试窗口', () => {
    const card = add(3, 't1')
    const done = task(4, 't1', card.id, 'done', { who: 'author' })
    const board = boardOf([open(1), seat(2, 'author'), card, done])
    const held = stepScheduler(initialSchedulerState(), { now: NOW, board, pendingClose: true })
    expect(take(held.actions, 'request-review')).toEqual([])
    expect(held.state.review).toBeNull()
    // 预结案退回 / 关单重开后，同一份看板立刻再问：抑制不消耗重试窗口。
    expect(take(stepScheduler(held.state, { now: NOW + 1, board }).actions, 'request-review')).toHaveLength(1)
  })

  it('待关单不消耗重试窗口，但已问满的次数仍然生效', () => {
    const card = add(3, 't1')
    const done = task(4, 't1', card.id, 'done', { who: 'author' })
    const board = boardOf([open(1), seat(2, 'author'), card, done])
    const first = stepScheduler(initialSchedulerState(), { now: NOW, board })
    expect(take(first.actions, 'request-review')).toHaveLength(1)
    // 同一签名已经问满上限：待关单这一跳既不增加也不清零 attempts。
    const exhausted: SchedulerState = { ...first.state, review: { ...first.state.review!, attempts: 6 } }
    const held = stepScheduler(exhausted, { now: NOW + 1, board, pendingClose: true })
    expect(take(held.actions, 'request-review')).toEqual([])
    expect(held.state.review?.attempts).toBe(6)
    // 退回后仍然不请求：上限不被待关单绕过，也不因退回重开一轮。
    expect(take(stepScheduler(held.state, { now: NOW + 600_001, board }).actions, 'request-review')).toEqual([])
  })

  it('待关单期间空看板与死锁也不请 review', () => {
    const empty = boardOf([open(1), seat(2, 'a')])
    expect(take(stepScheduler(initialSchedulerState(), { now: NOW, board: empty }).actions, 'request-review')).toHaveLength(1)
    expect(take(stepScheduler(initialSchedulerState(), { now: NOW, board: empty, pendingClose: true }).actions, 'request-review')).toEqual([])
    const stuck = boardOf([open(1), seat(2, 'a'), add(3, 't1', { needs: ['missing'] })])
    expect(take(stepScheduler(initialSchedulerState(), { now: NOW, board: stuck }).actions, 'request-review')).toHaveLength(1)
    expect(take(stepScheduler(initialSchedulerState(), { now: NOW, board: stuck, pendingClose: true }).actions, 'request-review')).toEqual([])
  })

  it('待关单期间不推进复核结案，退回后照常 seal', () => {
    const card = add(3, 't1')
    const done = task(4, 't1', card.id, 'done', { who: 'author' })
    const seal = { ...stamp(5, 'fin-5', 'verifier'), kind: 'finished' as const, through: done.id, result: '通过', evidence: ['pnpm test 全绿'] }
    const board = boardOf([open(1), seat(2, 'author'), card, done, seal])
    const held = stepScheduler(initialSchedulerState(), { now: NOW, board, pendingClose: true })
    expect(take(held.actions, 'seal')).toEqual([])
    expect(held.state.sealed).toBeNull()
    expect(take(stepScheduler(held.state, { now: NOW + 1, board }).actions, 'seal')).toHaveLength(1)
  })

  it('失败但未触顶的任务可以重试派发，need 任务等审批不派发', () => {
    const card = add(3, 't1')
    const failed = task(4, 't1', card.id, 'failed', { who: 'a' })
    const waiting = add(5, 't2')
    const need = task(6, 't2', waiting.id, 'need', { who: 'a' })
    const { actions } = stepScheduler(initialSchedulerState(), { now: NOW, board: boardOf([open(1), seat(2, 'a'), card, failed, waiting, need]) })
    expect(take(actions, 'push')).toEqual([expect.objectContaining({ taskId: 't1', retry: true })])
  })

  it('重推的 failed 卡在席位答复前算持有：不落回 idle，也不再重推', () => {
    const card = add(3, 't1')
    const failed = task(4, 't1', card.id, 'failed', { who: 'a' })
    const events: SwarmEvent[] = [open(1), seat(2, 'a'), card, failed]
    const pushed = stepScheduler(initialSchedulerState(), { now: NOW, board: boardOf(events) })
    expect(take(pushed.actions, 'push')).toEqual([expect.objectContaining({ seatId: 'a', taskId: 't1', retry: true })])
    expect(pushed.state.held.a).toMatchObject({ taskId: 't1', rev: boardOf(events).tasks.t1!.rev })
    // 宿主执行 push：席位落 busy，卡仍是 failed（席位还没 take）。下一轮对账不能把席位打回 idle。
    const busy = boardOf([...events, seat(5, 'a', { state: 'busy' })])
    const second = stepScheduler(pushed.state, { now: NOW + 1, board: busy })
    expect(take(second.actions, 'seat-idle')).toEqual([])
    expect(take(second.actions, 'push')).toEqual([])
    expect(second.state.held.a).toMatchObject({ taskId: 't1' })
    expect(second.state.wakes).toBe(1)
    // 席位认领后（doing）照常保持忙。
    const taken = boardOf([...events, seat(5, 'a', { state: 'busy' }), task(6, 't1', failed.id, 'doing', { who: 'a' })])
    expect(take(stepScheduler(second.state, { now: NOW + 2, board: taken }).actions, 'seat-idle')).toEqual([])
  })

  it('重推的 failed 卡再次失败（新 revision）才清持有并再重试，触顶则熔断', () => {
    const card = add(3, 't1')
    const failed1 = task(4, 't1', card.id, 'failed', { who: 'a' })
    const events: SwarmEvent[] = [open(1), seat(2, 'a'), card, failed1]
    const pushed = stepScheduler(initialSchedulerState(), { now: NOW, board: boardOf(events) })
    const doing = task(5, 't1', failed1.id, 'doing', { who: 'a' })
    const failed2 = task(6, 't1', doing.id, 'failed', { who: 'a' })
    const second = stepScheduler(pushed.state, { now: NOW + 1, board: boardOf([...events, doing, failed2]) })
    expect(take(second.actions, 'push')).toEqual([expect.objectContaining({ seatId: 'a', taskId: 't1', retry: true })])
    expect(second.state.held.a).toMatchObject({ taskId: 't1', rev: failed2.id })
    // 第三次失败到达重试上限：不再重推，升级暂停。
    const failed3 = task(7, 't1', failed2.id, 'failed', { who: 'a' })
    const capped = stepScheduler(second.state, { now: NOW + 2, board: boardOf([...events, doing, failed2, failed3]) })
    expect(take(capped.actions, 'push')).toEqual([])
    expect(take(capped.actions, 'escalate')[0]).toMatchObject({ reason: 'retry-cap' })
    expect(capped.state.paused).toBe(true)
  })

  it('preferSeat 按席位逻辑名（subagent name）匹配，不只 seatId', () => {
    // 点名逻辑名的是第二张席位：只按 seatId 匹配会轮转到第一张，测试才能分辨。
    const events: SwarmEvent[] = [
      open(1),
      seat(2, 'seat-uuid-other', { name: 'split-tools-client' }),
      seat(3, 'seat-uuid-named', { name: 'split-core-rsi' }),
      add(4, 't1', { preferSeat: 'split-core-rsi' }),
    ]
    const { actions } = stepScheduler(initialSchedulerState(), { now: NOW, board: boardOf(events) })
    expect(take(actions, 'push').map(action => action.seatId)).toEqual(['seat-uuid-named'])
  })

  it('已退役的卡不再重试、不触发熔断，结案判据把它当终态', () => {
    const card = add(3, 't1')
    const failed1 = task(4, 't1', card.id, 'failed', { who: 'a' })
    const failed2 = task(5, 't1', failed1.id, 'failed', { who: 'a' })
    const failed3 = task(6, 't1', failed2.id, 'failed', { who: 'a' })
    const retired = task(7, 't1', failed3.id, 'retired')
    const { state, actions } = stepScheduler(initialSchedulerState(), { now: NOW, board: boardOf([open(1), seat(2, 'a'), card, failed1, failed2, failed3, retired]) })
    // 失败历史是 3 次，到达上限；退役后既不再派发，也不升级暂停。
    expect(take(actions, 'push')).toEqual([])
    expect(take(actions, 'escalate')).toEqual([])
    expect(state.paused).toBe(false)
    // 全板都是终态：走交叉复核，而不是死锁。
    expect(take(actions, 'request-review')[0]).toMatchObject({ reason: 'crosscheck' })
  })

  it('唤醒预算触顶时暂停并升级审批', () => {
    const events: SwarmEvent[] = [open(1), seat(2, 'a'), seat(3, 'b'), add(4, 't1'), add(5, 't2')]
    const result = stepScheduler(initialSchedulerState(), { now: NOW, board: boardOf(events) }, { wakeBudget: 1 })
    expect(take(result.actions, 'push')).toHaveLength(1)
    expect(result.state.paused).toBe(true)
    const escalated = take(result.actions, 'escalate')
    expect(escalated).toHaveLength(1)
    expect(escalated[0]?.reason).toBe('wake-budget')
    expect(escalated[0]?.packet).toMatchObject({ ticketId: 'ticket', tier: 'bear', taskId: '' })
    expect(escalated[0]?.packet.evidence.endsWith(APPROVAL_HELD)).toBe(true)
    expect(stepScheduler(result.state, { now: NOW + 1, board: boardOf(events) }).actions).toEqual([])
  })

  it('单任务失败触顶时暂停并升级审批，任务卡的 maxRetries 覆盖默认值', () => {
    const card = add(3, 't1')
    const failed1 = task(4, 't1', card.id, 'failed', { who: 'a' })
    const failed2 = task(5, 't1', failed1.id, 'failed', { who: 'a' })
    const failed3 = task(6, 't1', failed2.id, 'failed', { who: 'a' })
    const events: SwarmEvent[] = [open(1), seat(2, 'a'), card, failed1, failed2, failed3]
    const result = stepScheduler(initialSchedulerState(), { now: NOW, board: boardOf(events) })
    const escalated = take(result.actions, 'escalate')
    expect(escalated[0]?.reason).toBe('retry-cap')
    expect(escalated[0]?.packet.taskId).toBe('t1')
    expect(escalated[0]?.packet.evidence.endsWith(APPROVAL_HELD)).toBe(true)
    expect(result.state.paused).toBe(true)

    const strict = add(3, 't2', { maxRetries: 1 })
    const oneFailure = task(4, 't2', strict.id, 'failed', { who: 'a' })
    const early = stepScheduler(initialSchedulerState(), { now: NOW, board: boardOf([open(1), seat(2, 'a'), strict, oneFailure]) })
    expect(take(early.actions, 'escalate')[0]?.reason).toBe('retry-cap')
  })

  it('maxRetries=0 的卡没失败过不预先熔断，做完后也不再触发', () => {
    // 维修单 a17d5bad：0 ≥ 0 让「上限 0」的卡在开工前、甚至做完后都判触顶，整张单被永久暂停。
    const card = add(3, 't1', { maxRetries: 0 })
    const fresh = stepScheduler(initialSchedulerState(), { now: NOW, board: boardOf([open(1), seat(2, 'a'), card]) })
    expect(take(fresh.actions, 'escalate')).toEqual([])
    expect(fresh.state.paused).toBe(false)
    expect(take(fresh.actions, 'push').map(action => action.taskId)).toEqual(['t1'])

    const done = boardOf([open(1), seat(2, 'a'), card, task(5, 't1', card.id, 'done'), add(6, 't2')])
    const after = stepScheduler(initialSchedulerState(), { now: NOW, board: done })
    expect(take(after.actions, 'escalate')).toEqual([])
    expect(after.state.paused).toBe(false)
    expect(take(after.actions, 'push').map(action => action.taskId)).toEqual(['t2'])
  })

  it('已批复的熔断包不再扣着派发：没有触顶任务时解除残留暂停', () => {
    const card = add(3, 't1', { maxRetries: 0 })
    const failed = task(4, 't1', card.id, 'failed', { who: 'a' })
    const done = task(5, 't1', failed.id, 'done', { who: 'a' })
    // 旧版本留下的状态：包在看板上已 approved，调度器里还挂着它、paused 仍为 true。
    const packet = { approvalId: 'ap:ticket:retry-cap:t1:1', ticketId: 'ticket', taskId: 't1', seatId: 'host', tier: 'bear' as const,
      action: '任务 t1 已失败 / 回收 1 次（上限 0），是否继续重试或返工', risk: '无', evidence: 'head → 仍在',
      options: [{ id: 'retry', label: '再试一次' }], createdAt: timeOf(6) }
    const ask = { ...stamp(6, 'ask-1'), kind: 'ask' as const, packet, verdict: { state: 'approved' as const, by: 'review', at: timeOf(7) } }
    const board = boardOf([open(1), seat(2, 'a'), card, failed, done, ask, add(8, 't2')])
    const leftover: SchedulerState = { ...initialSchedulerState(), paused: true, escalations: [packet] }
    const { state, actions } = stepScheduler(leftover, { now: NOW, board })
    expect(state.paused).toBe(false)
    expect(state.escalations).toEqual([])
    expect(take(actions, 'push').map(action => action.taskId)).toEqual(['t2'])
  })

  it('maxRetries=0 的任务失败一次后，批复给出至少一次可派发的窗口', () => {
    const card = add(3, 't1', { maxRetries: 0 })
    const failed = task(4, 't1', card.id, 'failed', { who: 'a' })
    const board = boardOf([open(1), seat(2, 'a'), card, failed])
    const capped = stepScheduler(initialSchedulerState(), { now: NOW, board })
    expect(capped.state.paused).toBe(true)
    const approved = answerEscalation(capped.state, board)
    expect(approved.paused).toBe(false)
    const next = stepScheduler(approved, { now: NOW + 1, board })
    expect(take(next.actions, 'push').map(action => action.taskId)).toEqual(['t1'])
  })

  it('同样的输入产生同样的动作与状态，且不修改传入状态', () => {
    const events: SwarmEvent[] = [open(1), seat(2, 'a'), seat(3, 'b'), add(4, 't1', { writePaths: ['src/a'] }), add(5, 't2', { writePaths: ['src/a/b'] })]
    const initial = initialSchedulerState()
    const left = stepScheduler(initial, { now: NOW, board: boardOf(events) })
    const right = stepScheduler(initial, { now: NOW, board: boardOf(events) })
    expect(left).toEqual(right)
    expect(initial).toEqual(initialSchedulerState())
  })

  it('升级被答复后授权窗口让触顶任务重新派发，预算重开也继续派发', () => {
    // retry-cap：失败三次触顶；授权一窗后同一个任务能再被推一次。
    const card = add(3, 't1')
    const failed1 = task(4, 't1', card.id, 'failed', { who: 'a' })
    const failed2 = task(5, 't1', failed1.id, 'failed', { who: 'a' })
    const failed3 = task(6, 't1', failed2.id, 'failed', { who: 'a' })
    const retried = boardOf([open(1), seat(2, 'a'), card, failed1, failed2, failed3])
    const capped = stepScheduler(initialSchedulerState(), { now: NOW, board: retried })
    expect(capped.state.paused).toBe(true)
    const granted = stepScheduler({ ...capped.state, paused: false, grants: { t1: 3 } }, { now: NOW + 1, board: retried })
    expect(granted.actions.filter(action => action.kind === 'push').map(action => action.taskId)).toEqual(['t1'])

    // wake-budget：只清暂停位会在同一分支静默空转；重开窗口（wakes 归零）才继续派发。
    const budgeted = boardOf([open(1), seat(2, 'a'), seat(3, 'b'), add(4, 't1'), add(5, 't2')])
    const hit = stepScheduler(initialSchedulerState(), { now: NOW, board: budgeted }, { wakeBudget: 1 })
    expect(hit.state.paused).toBe(true)
    // 同一个预算配置：只清暂停位会立刻在同一分支再次触顶，重开窗口（wakes 归零）才继续派发。
    const cleared = stepScheduler({ ...hit.state, paused: false }, { now: NOW + 1, board: budgeted }, { wakeBudget: 1 })
    expect(cleared.actions).toEqual([])
    expect(cleared.state.paused).toBe(true)
    const reopened = stepScheduler({ ...cleared.state, paused: false, wakes: 0 }, { now: NOW + 2, board: budgeted }, { wakeBudget: 1 })
    expect(reopened.actions.some(action => action.kind === 'push')).toBe(true)
  })

  it('批复契约：approved 重开窗口并加一窗授权，rejected / revise 只移出升级包、保持暂停', () => {
    const card = add(3, 't1')
    const failed1 = task(4, 't1', card.id, 'failed', { who: 'a' })
    const failed2 = task(5, 't1', failed1.id, 'failed', { who: 'a' })
    const failed3 = task(6, 't1', failed2.id, 'failed', { who: 'a' })
    const board = boardOf([open(1), seat(2, 'a'), card, failed1, failed2, failed3])
    const capped = stepScheduler(initialSchedulerState(), { now: NOW, board })
    expect(capped.state.paused).toBe(true)
    const packet = capped.state.escalations[0]!
    const approved = answerEscalation(capped.state, board)
    expect(approved).toMatchObject({ paused: false, wakes: 0, escalations: [], grants: { t1: 3 } })
    // 同一个状态不会被改：纯函数。
    expect(capped.state.paused).toBe(true)
    const rejected = dropEscalation(capped.state, [packet.approvalId])
    expect(rejected.paused).toBe(true)
    expect(rejected.escalations).toEqual([])
    expect(rejected.grants).toEqual({})
  })

  it('驳回的熔断暂停只被判决之后的新授权解除', () => {
    const packet = { approvalId: 'ap:ticket:retry-cap:t1:1', ticketId: 'ticket', taskId: 't1', seatId: 'host', tier: 'bear' as const,
      action: '任务 t1 已失败 / 回收 1 次（上限 1），是否继续重试或返工', risk: '无', evidence: 'head → 仍在',
      options: [{ id: 'retry', label: '再试一次' }], createdAt: timeOf(6) }
    const ask = { ...stamp(6, 'ask-1'), kind: 'ask' as const, packet, verdict: { state: 'revise' as const, by: 'review', at: timeOf(8) } }
    const board = boardOf([open(1), seat(2, 'a'), add(3, 't1'), ask])
    const paused: SchedulerState = { ...initialSchedulerState(), paused: true }
    expect(stepScheduler(paused, { now: NOW, board, authorizedAt: timeOf(7) }).state.paused).toBe(true)
    expect(stepScheduler(paused, { now: NOW, board }).state.paused).toBe(true)
    expect(stepScheduler(paused, { now: NOW, board, authorizedAt: timeOf(9) }).state.paused).toBe(false)
  })

  it('驳回后唤醒预算已用尽的残留暂停被新授权解除并重开窗口，不重发已驳回的包', () => {
    const events: SwarmEvent[] = [open(1), seat(2, 'a'), seat(3, 'b'), seat(4, 'c'), add(5, 't1'), add(6, 't2'), add(7, 't3')]
    const hit = stepScheduler(initialSchedulerState(), { now: NOW, board: boardOf(events) }, { wakeBudget: 2 })
    expect(hit.state).toMatchObject({ paused: true, wakes: 2 })
    expect(take(hit.actions, 'push').map(action => action.taskId)).toEqual(['t1', 't2'])
    const packet = hit.state.escalations[0]!
    const rejected = { ...stamp(9, 'ask-rejected', 'review'), kind: 'ask' as const, packet,
      verdict: { state: 'rejected' as const, by: 'review', at: timeOf(9) } }
    const board = boardOf([...events, rejected])
    // decide() 的 rejected 路径：升级包移出，paused 与已用尽的 wakes 留着。
    const residual = dropEscalation(hit.state, [packet.approvalId])
    expect(residual).toMatchObject({ paused: true, wakes: 2, escalations: [] })
    expect(stepScheduler(residual, { now: NOW + 1, board, authorizedAt: timeOf(8) }, { wakeBudget: 2 }).state.paused).toBe(true)
    expect(stepScheduler(residual, { now: NOW + 1, board }, { wakeBudget: 2 }).state.paused).toBe(true)
    // 判决之后的新授权：解除暂停、wakes 归零重开窗口，同一 tick 立刻派发 t3，不再重发已驳回的 wake-budget 包。
    const lifted = stepScheduler(residual, { now: NOW + 2, board, authorizedAt: timeOf(10) }, { wakeBudget: 2 })
    expect(lifted.state).toMatchObject({ paused: false, wakes: 1, escalations: [] })
    expect(take(lifted.actions, 'escalate')).toEqual([])
    expect(take(lifted.actions, 'push').map(action => action.taskId)).toEqual(['t3'])
  })
})

describe('席位对账（僵尸 busy 自愈）', () => {
  it('暂停中的看板也对账，且不重开派发', () => {
    const board = boardOf([open(1), seat(2, 'a', { state: 'busy' })])
    const paused: SchedulerState = { ...initialSchedulerState(), paused: true }
    const { state, actions } = stepScheduler(paused, { now: NOW, board })
    expect(take(actions, 'seat-idle').map(action => action.seatId)).toEqual(['a'])
    // 对账只是席位簿记：暂停位原样保留，不派发也不请复核。
    expect(state.paused).toBe(true)
    expect(take(actions, 'push')).toEqual([])
    expect(take(actions, 'request-review')).toEqual([])
  })

  it('没有卡也没有推送持有的忙席位落回 idle，理由进动作', () => {
    const board = boardOf([open(1), seat(2, 'a', { state: 'busy' })])
    const { actions } = stepScheduler(initialSchedulerState(), { now: NOW, board })
    expect(take(actions, 'seat-idle')).toEqual([expect.objectContaining({ seatId: 'a', why: expect.stringContaining('没有 doing/need 卡') })])
  })

  it('持着 doing 或 need 卡的席位保持忙', () => {
    const doing = add(3, 't1')
    const doingBoard = boardOf([open(1), seat(2, 'a', { state: 'busy' }), doing, task(4, 't1', doing.id, 'doing', { who: 'a' })])
    expect(take(stepScheduler(initialSchedulerState(), { now: NOW, board: doingBoard }).actions, 'seat-idle')).toEqual([])
    const waiting = add(5, 't2')
    const needBoard = boardOf([open(1), seat(2, 'a', { state: 'busy' }), waiting, task(6, 't2', waiting.id, 'need', { who: 'a' })])
    expect(take(stepScheduler(initialSchedulerState(), { now: NOW, board: needBoard }).actions, 'seat-idle')).toEqual([])
  })

  it('持有一条尚未答复的推送时保持忙；被抢单 / 做完后回落', () => {
    const card = add(3, 't1')
    const board = boardOf([open(1), seat(2, 'a', { state: 'busy' }), card])
    const rev = board.tasks.t1!.rev
    const held: SchedulerState = { ...initialSchedulerState(), held: { a: { taskId: 't1', seatId: 'a', at: NOW, rev } } }
    expect(take(stepScheduler(held, { now: NOW, board }).actions, 'seat-idle')).toEqual([])
    // 另一个席位把卡做完：持有不再算数，席位回落。
    const done = boardOf([open(1), seat(2, 'a', { state: 'busy' }), card, task(4, 't1', rev, 'done', { who: 'seat-a' })])
    expect(take(stepScheduler(held, { now: NOW, board: done }).actions, 'seat-idle').map(action => action.seatId)).toEqual(['a'])
  })

  it('宿主会话不在运行态且没有 doing 卡时回落；有 doing 卡或在运行态时不动', () => {
    const card = add(3, 't1')
    const board = boardOf([open(1), seat(2, 'a', { state: 'busy' }), card])
    const rev = board.tasks.t1!.rev
    const held: SchedulerState = { ...initialSchedulerState(), held: { a: { taskId: 't1', seatId: 'a', at: NOW, rev } } }
    // 读不到活会话集合：只按「有没有活」判，不把读不到当没有会话。
    expect(take(stepScheduler(held, { now: NOW, board }).actions, 'seat-idle')).toEqual([])
    // 在运行态：保持忙。
    expect(take(stepScheduler(held, { now: NOW, board, liveSeats: new Set(['a']) }).actions, 'seat-idle')).toEqual([])
    // 不在运行态：回落，理由点明会话。
    const gone = take(stepScheduler(held, { now: NOW, board, liveSeats: new Set<string>() }).actions, 'seat-idle')
    expect(gone).toHaveLength(1)
    expect(gone[0]?.why).toContain('宿主会话')
    // 有 doing 卡就不回落：它手里还有活。
    const doingBoard = boardOf([open(1), seat(2, 'a', { state: 'busy' }), card, task(4, 't1', rev, 'doing', { who: 'a' })])
    expect(take(stepScheduler(initialSchedulerState(), { now: NOW, board: doingBoard, liveSeats: new Set<string>() }).actions, 'seat-idle')).toEqual([])
  })

  it('看板全 done 时同一轮对账清理残留忙席位，结案请求照常发出', () => {
    const card = add(3, 't1')
    const board = boardOf([open(1), seat(2, 'a', { state: 'busy' }), card, task(4, 't1', card.id, 'done', { who: 'seat-a' })])
    const { actions } = stepScheduler(initialSchedulerState(), { now: NOW, board })
    expect(take(actions, 'seat-idle').map(action => action.seatId)).toEqual(['a'])
    expect(take(actions, 'request-review')).toHaveLength(1)
  })
})
