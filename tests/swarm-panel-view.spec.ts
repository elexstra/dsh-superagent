/** 面板的只读蜂群投影（阶段三）：从重放出的看板与调度状态挑字段，零写操作、零模型调用。 */
import { expect, it } from 'vitest'
import { swarmBoardView, TASK_STATES } from '../src/app/swarm.ts'
import type { ApprovalPacket } from '../src/swarm/approval.ts'
import type { AddEvent, AskEvent, OpenEvent, SeatEvent, SwarmEventBase, TaskEvent } from '../src/swarm/board.ts'
import { project } from '../src/swarm/board.ts'
import { initialSchedulerState } from '../src/swarm/scheduler.ts'

const TIME = '2026-12-19T02:00:00.000Z'
/** 逻辑时钟即事件顺序；同一时间轴便于断言。 */
const stamp = (clock: number, id: string, actor = 'host'): Omit<SwarmEventBase, 'kind'> => ({ id, at: [clock, actor], time: TIME, by: actor })
const open: OpenEvent = { ...stamp(1, 'e-open'), kind: 'open', goal: '目标', criteria: [], ticketDir: 'work/t1', branch: 'main', worktree: 'wt' }
const seat = (clock: number, seatId: string, state: SeatEvent['state'] = 'idle', role: SeatEvent['role'] = 'builder'): SeatEvent =>
  ({ ...stamp(clock, `e-seat-${seatId}`, seatId), kind: 'seat', seatId, model: 'model-a', role, workspace: { kind: 'subdir',
    path: seatId }, tools: [], state })
const add = (clock: number, taskId: string): AddEvent => ({ ...stamp(clock, `e-add-${taskId}`, 'seat-a'), kind: 'add', taskId,
  title: `做 ${taskId}`, details: '', needs: [], writePaths: [] })
const advance = (clock: number, taskId: string, on: string, state: TaskEvent['state']): TaskEvent =>
  ({ ...stamp(clock, `e-${taskId}-${state}-${clock}`, 'seat-a'), kind: 'task', taskId, on, state, who: 'seat-a' })
const packet = (approvalId: string, extra: Partial<ApprovalPacket> = {}): ApprovalPacket => ({ approvalId, ticketId: 't1',
  taskId: 't2', seatId: 'seat-a', tier: 'owner', action: '删除用户数据', risk: '不可回滚', evidence: 'ls → 仍在', options: [],
  createdAt: TIME, ...extra })
const ask = (clock: number, value: ApprovalPacket, verdict?: AskEvent['verdict']): AskEvent =>
  ({ ...stamp(clock, `e-ask-${clock}`, 'seat-a'), kind: 'ask', packet: value, ...verdict ? { verdict } : {} })

it('projects seats with their held task, the board\'s real task states, pending approvals, and head/wakes/paused', () => {
  const t1 = add(3, 't1'), t2 = add(4, 't2')
  const t1doing = advance(5, 't1', t1.id, 'doing')
  const t1done = advance(6, 't1', t1doing.id, 'done')
  const t2failed = advance(7, 't2', t2.id, 'failed')
  const events = [open, seat(2, 'seat-a', 'busy'), t1, t2, t1doing, t1done, t2failed, seat(8, 'seat-b', 'idle', 'verifier'),
    ask(9, packet('ap-owner')), ask(10, packet('ap-bear', { approvalId: 'ap-bear', tier: 'bear' }),
      { state: 'approved', by: 'review', at: TIME })]
  const board = project('t1', events)
  const scheduler = { ...initialSchedulerState(),
    held: { 'seat-a': { taskId: 't2', seatId: 'seat-a', at: 1234, rev: t2failed.id } }, wakes: 3, paused: true }
  const view = swarmBoardView(board, scheduler)
  expect(view).toMatchObject({ ticketId: 't1', head: board.head, events: board.events, wakes: 3, paused: true })
  // 五种真实状态全报，含 0 的也留着位置（顺序即 TASK_STATES），不并成四态。
  expect(view.tasks).toEqual({ total: 2, counts: TASK_STATES.map(state => ({ state,
    count: state === 'done' ? 1 : state === 'failed' ? 1 : 0 })) })
  expect(view.seats).toEqual([
    { seatId: 'seat-a', role: 'builder', model: 'model-a', state: 'busy', workspace: 'subdir',
      held: { taskId: 't2', title: '做 t2', state: 'failed', rev: t2failed.id, at: 1234 } },
    { seatId: 'seat-b', role: 'verifier', model: 'model-a', state: 'idle', workspace: 'subdir' },
  ])
  // 已批复的审批包不留在未决队列里。
  expect(view.approvals).toEqual([{ approvalId: 'ap-owner', taskId: 't2', seatId: 'seat-a', tier: 'owner',
    action: '删除用户数据', createdAt: TIME }])
})

it('projects a Ticket with no swarm record as empty, which the panel hides', () => {
  const view = swarmBoardView(project('t9', []), initialSchedulerState())
  expect(view).toEqual({ ticketId: 't9', head: null, events: 0, wakes: 0, paused: false, seats: [],
    tasks: { total: 0, counts: TASK_STATES.map(state => ({ state, count: 0 })) }, approvals: [] })
})
