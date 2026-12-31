/**
 * 蜂群在宿主侧的运行时（架构卷宗 §2.1、§3.1）：把阶段一的纯模块接到 Store 上。
 *
 * 这里只做三件事：把看板事件流和调度器状态落到 KV（`KV.swarm` 键族）、按工单缓存重放出来的投影、
 * 给宿主一个「看板变了」的通知口。真正执行调度动作（推给席位、提醒、回收、请复核、结案、升级）的是
 * `DshExecutor`；工具与会话作用域的注册在 `Sessions` 与 `src/app/tools/swarm.ts`。
 *
 * 热重载无损续做的依据就是这里：内存里只有投影缓存，丢了就从 KV 重放，
 * 所以 `DshExecutor.resume()` 读到的看板与调度器状态与重载前一模一样。
 */
import { key } from '../core/index.ts'
import { KV } from '../kv.ts'
import type { ApprovalPacket, ApprovalVerdict, ApprovalVerdictState } from '../swarm/approval.ts'
import { checkVerdict } from '../swarm/approval.ts'
import type { ApprovalView, BoardState, SeatRole, SeatState, SeatWorkspace, SwarmAt, SwarmEvent, SwarmJournal, SwarmKind, TaskEvent, TaskState } from '../swarm/board.ts'
import { SwarmBoard, dependenciesMet, nextClock } from '../swarm/board.ts'
import type { ApprovalTier } from '../swarm/approval.ts'
import type { SchedulerState } from '../swarm/scheduler.ts'
import { answerEscalation, dropEscalation, initialSchedulerState } from '../swarm/scheduler.ts'
import type { Store } from './store.ts'

/**
 * 看板事件流的 Store 实现：一张工单一条 KV 记录（`KV.swarm.events`），每次追加在事务里读改写，
 * 单条事件原子落盘。同一 id 重复追加（模型重试、热重载重放）不改动事件流，与 `SwarmBoard.append` 的判据一致。
 */
export class StoreSwarmJournal implements SwarmJournal {
  constructor(private readonly store: Pick<Store, 'get' | 'set' | 'atomic'>) {}
  load(ticketId: string): SwarmEvent[] {
    return this.store.get(KV.swarm.events(ticketId)) ?? []
  }
  append(ticketId: string, event: SwarmEvent): void {
    this.store.atomic(() => {
      const events = this.store.get(KV.swarm.events(ticketId)) ?? []
      if (events.some(entry => entry.id === event.id)) return
      // 一条事件一次写：崩溃只会丢最后一条未提交的写，SQLite 事务保证前面的都在。
      this.store.set(KV.swarm.events(ticketId), [...events, event])
    })
  }
}

/** 一条新事件的身份：逻辑时钟、事件 id、墙钟与写入方，由 `SwarmRuntime.stamp` 生成。 */
export interface SwarmStamp {
  id: string
  at: SwarmAt
  time: string
  by: string
}

/** What one verdict did, which the caller reports and wakes the seat from. */
export interface ApprovalDecision {
  packet: ApprovalPacket
  verdict: ApprovalVerdict
  /** The task put back to work, when the packet was holding one. */
  taskId: string | null
  /** The seat holding that task, which the caller wakes. */
  seatId: string | null
  /** Whether a suspended task left `need`. */
  resumed: boolean
  /** Whether the packet was a circuit-breaker escalation, whose answer reopens dispatch (approved) or holds it (rejected / revise). */
  escalation: boolean
}

/** The line a task's own event carries after a verdict, so the seat reads the decision on the card, not only in a message. */
function verdictWhy(verdict: ApprovalVerdict): string {
  const tail = verdict.constraints?.trim() ? `：${verdict.constraints.trim()}` : ''
  return `审批${verdict.state === 'approved' ? '通过' : verdict.state === 'rejected' ? '被驳回' : '要求改法'}（by ${verdict.by}）${tail}`
}

/**
 * 宿主侧的蜂群运行时：每张工单的看板投影与调度器状态都从这里取，写也经过这里，
 * 这样 `Sessions`（席位工具）与 `DshExecutor`（调度）读写的是同一份状态，不会各建一套。
 */
export class SwarmRuntime {
  private readonly boards = new Map<string, SwarmBoard>()
  private readonly states = new Map<string, SchedulerState>()
  private readonly listeners = new Set<(ticketId: string) => void>()
  /** 事件 id 的进程内序号：同一毫秒、同一时钟的两个事件也不会撞 id。 */
  private sequence = 0
  constructor(private readonly store: Pick<Store, 'get' | 'set' | 'atomic'>) {}

  /** The ticket's board, replayed from KV on first use and kept until it is forgotten or changes. */
  board(ticketId: string): SwarmBoard {
    const known = this.boards.get(ticketId)
    if (known) return known
    const board = new SwarmBoard(new StoreSwarmJournal(this.store), ticketId)
    this.boards.set(ticketId, board)
    return board
  }
  /** The ticket's scheduler state as last saved, or a fresh one: the state a reload continues from. */
  state(ticketId: string): SchedulerState {
    const known = this.states.get(ticketId)
    if (known) return known
    const state = this.store.get(KV.swarm.scheduler(ticketId)) ?? initialSchedulerState()
    this.states.set(ticketId, state)
    return state
  }
  /** Saves the scheduler state after a tick, so a reload resumes the same holds, retries and budget. */
  save(ticketId: string, state: SchedulerState): void {
    this.states.set(ticketId, state)
    this.store.set(KV.swarm.scheduler(ticketId), state)
  }
  /** Subscribes the scheduler: every board append notifies it to run a tick. Returns the unsubscribe. */
  listen(listener: (ticketId: string) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  /** Announces a board change to the scheduler; called after every append made here. */
  changed(ticketId: string): void {
    for (const listener of [...this.listeners]) listener(ticketId)
  }
  /** Drops one ticket's in-memory projection after it ended; the KV records stay for a resume or an audit. */
  forget(ticketId: string): void {
    this.boards.delete(ticketId)
    this.states.delete(ticketId)
  }
  /** Drops every projection, as a reload of the plugin does with its whole instance. */
  forgetAll(): void {
    this.boards.clear()
    this.states.clear()
  }
  /** The identity of the next event: one past the highest logical clock, with a globally unique id. */
  stamp(ticketId: string, actor: string, kind: SwarmKind, time = new Date().toISOString()): SwarmStamp {
    const clock = nextClock(this.board(ticketId).events)
    this.sequence += 1
    return { id: key('swarm', ticketId, actor, kind, String(clock), String(this.sequence)), at: [clock, actor], time, by: actor }
  }
  /** Appends one event and tells the scheduler, which reads the replayed board. */
  append(ticketId: string, event: SwarmEvent): BoardState {
    const state = this.board(ticketId).append(event)
    this.changed(ticketId)
    return state
  }
  /**
   * Writes one verdict back (架构卷宗 §2.5): a new `ask` event carrying it, the held task back to `doing` for its seat,
   * and the scheduler state that follows from it. The invariants are `checkVerdict`'s, the same the pure queue enforces,
   * and `humanTriggerId` must already have come from a person's message (see `latestPersonMessage`), never from the agent.
   * Throws on an unknown or already decided packet, so a second verdict cannot overwrite the first.
   */
  decide(ticketId: string, approvalId: string, input: { state: ApprovalVerdictState; constraints?: string; by: string; humanTriggerId?: string }): ApprovalDecision {
    const board = this.board(ticketId)
    const view = board.state.approvals.find(approval => approval.approvalId === approvalId)
    if (!view) throw new Error(`未知的审批包 ${approvalId}`)
    const verdict: ApprovalVerdict = {
      state: input.state,
      ...(input.constraints?.trim() ? { constraints: input.constraints.trim() } : {}),
      by: input.by,
      at: new Date().toISOString(),
      ...(input.humanTriggerId?.trim() ? { humanTriggerId: input.humanTriggerId.trim() } : {}),
    }
    checkVerdict(view.packet, view.verdict, verdict)
    this.append(ticketId, { ...this.stamp(ticketId, input.by, 'ask'), kind: 'ask', packet: view.packet, verdict })
    const task = view.packet.taskId ? board.state.tasks[view.packet.taskId] : undefined
    let taskId: string | null = null
    let seatId: string | null = null
    let scheduler = this.state(ticketId)
    let touched = false
    if (task?.state === 'need') {
      const who = task.who || view.packet.seatId
      const event: TaskEvent = { ...this.stamp(ticketId, input.by, 'task'), kind: 'task', taskId: task.taskId, on: task.rev,
        state: 'doing', who, why: verdictWhy(verdict) }
      this.append(ticketId, event)
      taskId = task.taskId
      seatId = who
      scheduler = { ...scheduler, held: { ...scheduler.held, [who]: { taskId, seatId: who, at: Date.now(), rev: event.id } } }
      touched = true
    }
    const escalation = scheduler.escalations.some(packet => packet.approvalId === approvalId)
    if (escalation) {
      scheduler = input.state === 'approved' ? answerEscalation(scheduler, board.state) : dropEscalation(scheduler, [approvalId])
      touched = true
    }
    if (touched) this.save(ticketId, scheduler)
    const decided = input.state === 'approved' ? '通过' : input.state === 'rejected' ? '驳回' : '要求改法'
    this.append(ticketId, { ...this.stamp(ticketId, 'host', 'say'), kind: 'say',
      text: `【宿主】审批包 ${approvalId} 已批复：${decided}（by ${input.by}${verdict.humanTriggerId ? `，人令 ${verdict.humanTriggerId}` : ''}）。`
        + `${verdict.constraints ? `约束：${verdict.constraints}。` : ''}`
        + (escalation ? (input.state === 'approved' ? '熔断窗口重开，继续派发。' : '自动派发保持暂停，等新的计划或授权。') : '')
        + (taskId ? `任务 ${taskId} 回到席位 ${seatId} 手里。` : '') })
    return { packet: view.packet, verdict, taskId, seatId, resumed: taskId !== null, escalation }
  }
}

/** One approval in the unified queue: who is blocked, the action, the risk, the evidence and the options. */
function approvalLine(approval: ApprovalView): string {
  const { packet } = approval
  const where = [packet.taskId ? `任务 ${packet.taskId}` : '无挂起任务', packet.seatId ? `席位 ${packet.seatId}` : ''].filter(Boolean).join('，')
  return `【审批包 ${packet.approvalId}】tier ${packet.tier}（${where}）\n动作：${packet.action}\n风险：${packet.risk}\n证据：\n${packet.evidence}\n选项：${packet.options.map(option => `${option.id}. ${option.label}`).join('；')}`
}

/**
 * The unified pending queue of one ticket, as the speaking layer (main Session) reads it; empty when nothing waits.
 * It is a projection of the same `ask` events the review sees, not a second queue: one board, one source.
 */
export function approvalQueueText(board: BoardState): string {
  const pending = board.approvals.filter(approval => approval.state === 'pending')
  if (!pending.length) return ''
  return [`待批队列（工单 ${board.ticketId}，${pending.length} 条）：`, ...pending.map(approvalLine),
    '批复：用 swarm_decide 给 approval_id、verdict（approved / rejected / revise）与 constraints；owner 级要主人在这条审批提出之后说过话，human_trigger_id 由宿主从主人的消息取，不接受代理自报。'].join('\n\n')
}

/** One line of a board summary: a task with its state, holder, write domain and dependencies. */
function taskLine(task: BoardState['tasks'][string]): string {
  const holder = task.who ? ` @${task.who}` : ''
  const domain = task.writePaths.length ? ` 写域:${task.writePaths.join(',')}` : ''
  const needs = task.needs.length ? ` 依赖:${task.needs.join(',')}` : ''
  return `- ${task.taskId} [${task.state}] ${task.title}${holder}${domain}${needs}`
}

/** A task's details, clipped so a summary never carries a whole task card. */
function clip(text: string, limit = 240): string {
  const one = text.replace(/\s+/g, ' ').trim()
  return one.length <= limit ? one : `${one.slice(0, limit)}…`
}

/**
 * The compact board a seat or the review layer reads: task lines, the claimable set, seats, the scheduler line, pending and
 * decided approvals and the current closing record. `seatId` expands the details of the tasks that seat holds or could
 * claim; `expand` opens every task's details (the review layer's summary, which has no board tools of its own). `scheduler`
 * adds the wake count and pause flag; decided approvals always carry their verdict, so a seat reads the decision itself
 * instead of relying on the web projection, which the host authentication gates.
 */
export function boardSummary(board: BoardState, options: { seatId?: string; expand?: boolean; scheduler?: SchedulerState } = {}): string {
  const tasks = board.taskOrder.map(taskId => board.tasks[taskId]!)
  const claimable = tasks.filter(task => task.state === 'open' && dependenciesMet(board, task.needs))
  const lines = [`看板 ${board.ticketId}：${tasks.length} 个任务，${board.seatOrder.length} 个席位，head ${board.head ?? '无'}`]
  if (board.open) lines.push(`目标：${clip(board.open.goal)}${board.open.criteria.length ? `；判据：${board.open.criteria.map(item => clip(item, 120)).join(' / ')}` : ''}`)
  lines.push(...tasks.map(taskLine))
  if (claimable.length) lines.push(`可认领：${claimable.map(task => task.taskId).join(', ')}`)
  if (board.seatOrder.length) lines.push(`席位：${board.seatOrder.map(seatId => {
    const seat = board.seats[seatId]!
    // 有逻辑名时写成「逻辑名=seatId」(subagent 创建时的 name 与 seatId 两个都能填 preferSeat)。
    const label = seat.name ? `${seat.name}=${seatId}` : seatId
    return `${label}(${seat.role},${seat.state}${seat.workspace.kind === 'worktree' ? ',worktree' : ''})`
  }).join(' ')}`)
  if (options.scheduler) lines.push(`调度：wakes ${options.scheduler.wakes}，paused ${options.scheduler.paused}`)
  const pending = board.approvals.filter(approval => approval.state === 'pending')
  if (pending.length) lines.push(`未决审批：${pending.map(approval => `${approval.approvalId}(${approval.packet.tier})`).join(' ')}`)
  for (const approval of board.approvals) {
    const verdict = approval.verdict
    if (approval.state === 'pending' || !verdict) continue
    lines.push(`已决审批：${approval.approvalId} ${verdict.state} by ${verdict.by} at ${verdict.at}`
      + `${verdict.constraints ? `；约束：${verdict.constraints}` : ''}${verdict.humanTriggerId ? `；人令：${verdict.humanTriggerId}` : ''}`)
  }
  if (board.finished) lines.push(`已结案：${board.finished.result}（by ${board.finished.by}）`)
  const expanded = tasks.filter(task => options.expand || options.seatId !== undefined && (task.who === options.seatId || claimable.includes(task)))
  for (const task of expanded) {
    if (!task.details && !task.evidence.length) continue
    lines.push(`  ${task.taskId} 详情：${clip(task.details)}${task.evidence.length ? `；证据 ${task.evidence.length} 条` : ''}`)
  }
  return lines.join('\n')
}

/** 看板任务状态按这个顺序排：进度条与状态分布都按它，空状态不占位。 */
export const TASK_STATES: readonly TaskState[] = ['open', 'doing', 'need', 'done', 'failed', 'retired']

/** 面板上的一行席位：它是谁，以及调度器推给它的那个任务。 */
export interface SwarmSeatView {
  seatId: string
  role: SeatRole
  model: string
  state: SeatState
  workspace: SeatWorkspace['kind']
  /** 已推送、席位还没答复的任务，取看板上的当前视图；没有持有任务时缺省。 */
  held?: { taskId: string; title: string; state: TaskState; rev: string; at: number }
}

/** 一种任务状态与落在它里面的任务数；看板有几种状态就报几种，不并成四态。 */
export interface SwarmTaskCount { state: TaskState; count: number }

/** 一条未决审批：审批包的身份、分级与待批动作。 */
export interface SwarmApprovalView {
  approvalId: string
  taskId: string
  seatId: string
  tier: ApprovalTier
  action: string
  createdAt: string
}

/**
 * 面板的只读蜂群投影：全部来自重放的事件流与已保存的调度状态，零写操作、零模型调用。
 * `head` / `wakes` / `paused` 与执行体续做时从 KV 读到的值同源。
 */
export interface SwarmBoardView {
  ticketId: string
  /** 全序下最后一条事件 id；没有蜂群记录时为 null。 */
  head: string | null
  /** 去重后的事件数；0 表示这张工单没有蜂群记录。 */
  events: number
  wakes: number
  paused: boolean
  seats: SwarmSeatView[]
  /** 任务总数与按真实状态的分布（顺序见 `TASK_STATES`）。 */
  tasks: { total: number; counts: SwarmTaskCount[] }
  /** 未决审批队列，顺序沿用看板的审批顺序。 */
  approvals: SwarmApprovalView[]
}

/** 把重放出的看板与调度状态收成面板要的字段；只是挑选与计数，不改任何状态。 */
export function swarmBoardView(board: BoardState, scheduler: SchedulerState): SwarmBoardView {
  const tasks = board.taskOrder.map(taskId => board.tasks[taskId]!)
  return {
    ticketId: board.ticketId,
    head: board.head,
    events: board.events,
    wakes: scheduler.wakes,
    paused: scheduler.paused,
    seats: board.seatOrder.map(seatId => {
      const seat = board.seats[seatId]!
      const pushed = scheduler.held[seatId]
      const task = pushed ? board.tasks[pushed.taskId] : undefined
      return { seatId, role: seat.role, model: seat.model, state: seat.state, workspace: seat.workspace.kind,
        ...pushed ? { held: { taskId: pushed.taskId, title: task?.title ?? pushed.taskId, state: task?.state ?? 'open', rev: pushed.rev,
          at: pushed.at } } : {} }
    }),
    tasks: { total: tasks.length, counts: TASK_STATES.map(state => ({ state, count: tasks.filter(task => task.state === state).length })) },
    approvals: board.approvals.filter(approval => approval.state === 'pending').map(approval => ({ approvalId: approval.approvalId,
      taskId: approval.packet.taskId, seatId: approval.packet.seatId, tier: approval.packet.tier, action: approval.packet.action,
      createdAt: approval.packet.createdAt })),
  }
}
