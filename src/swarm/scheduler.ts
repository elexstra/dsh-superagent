/**
 * 宿主零成本机械调度器（架构卷宗 §2.2）：纯状态机，无 IO、无模型调用、确定性输出。
 *
 * 它只做不需要语言模型推理的编排：按依赖与写域派发、停滞提醒与回收、全完触发交叉复核、熔断升级。
 * 所有「时间」都从 `tick.now` 进来，所有「动作」都作为返回值出去；写看板、唤醒席位由宿主按动作执行。
 * 这样同一份输入永远得到同一串动作，重载后可以从持久状态继续，也便于单测注入故障。
 */
import type { BoardState, SeatView, TaskView } from './board.ts'
import { dependenciesMet, isTerminal, settled } from './board.ts'
import type { ApprovalPacket } from './approval.ts'
import { APPROVAL_HELD } from './approval.ts'

export interface SchedulerConfig {
  /** 席位各自独立 worktree：开启后写域互斥让位于工作区隔离，只剩依赖与末置合流任务串行。 */
  isolatedWorktrees: boolean
  /** 静默阈值（毫秒）：持任务超过它没有进展就先续跑提醒。 */
  silenceMs: number
  /** 单内累计唤醒预算（轮）。 */
  wakeBudget: number
  /** 单任务失败重试上限（次），任务卡上的 maxRetries 可以覆盖它。 */
  maxRetries: number
  /** 同一份看板的一次复核请求多久没有回音就重问。 */
  reviewRetryMs: number
  /** 同一份看板最多重问几次复核；看板一变就重新起算。 */
  reviewAttempts: number
}

export const DEFAULT_SCHEDULER_CONFIG: SchedulerConfig = {
  isolatedWorktrees: false,
  silenceMs: 5 * 60_000,
  wakeBudget: 40,
  maxRetries: 3,
  reviewRetryMs: 10 * 60_000,
  reviewAttempts: 6,
}

/** 把路径归一成 `/` 分隔的路径段序列：统一分隔符、去掉 `.` 与可消的 `..`、Windows 下忽略大小写。 */
export function normalizePath(path: string, caseInsensitive = true): string {
  const segments: string[] = []
  for (const segment of path.replaceAll('\\', '/').split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..' && segments.length > 0 && segments.at(-1) !== '..') segments.pop()
    else segments.push(segment)
  }
  const value = segments.join('/')
  return caseInsensitive ? value.toLowerCase() : value
}

/**
 * 写域是否重叠：按路径段比较前缀。`a/b` 与 `a/b/c` 重叠，`a/b` 与 `a/bc` 不重叠；
 * 空路径表示不占写域，不与任何路径冲突。Windows 文件系统大小写不敏感，默认忽略大小写。
 */
export function pathsOverlap(left: string, right: string, caseInsensitive = true): boolean {
  const a = normalizePath(left, caseInsensitive)
  const b = normalizePath(right, caseInsensitive)
  if (!a || !b) return false
  const as = a.split('/')
  const bs = b.split('/')
  const shared = Math.min(as.length, bs.length)
  for (let index = 0; index < shared; index += 1) if (as[index] !== bs[index]) return false
  return true
}

/** 两组写域之间是否任一对路径重叠。 */
export function overlapsAny(left: readonly string[], right: readonly string[]): boolean {
  return left.some(a => right.some(b => pathsOverlap(a, b)))
}

/**
 * 写域占用判据：`doing` 有人在做；`need` 在等审批，但席位 worktree 里已经有改动。两者都占着写域，
 * 别人不能同时接重叠的卡。派发与席位工具（`swarm_board` 的 add / take 预检）都读这一处，不各自再列状态。
 * 注意它只管写域占用：need 不占调度器的持有（held），也不被提醒或回收。
 */
export function occupiesWriteDomain(task: Pick<TaskView, 'state'>): boolean {
  return task.state === 'doing' || task.state === 'need'
}

/**
 * Whether every seat runs in an isolated worktree and there is at least one seat.
 * Same predicate used by scheduler config, executor dispatch, tool-side precheck, and telemetry:
 * when true, write-domain overlap is not an actual runtime conflict (each seat has its own worktree).
 */
export function isolatedWorktreeSeats(seats: readonly { workspace: { kind: string } }[]): boolean {
  return seats.length > 0 && seats.every(seat => seat.workspace.kind === 'worktree')
}

/** 席位当前持有（已推送、未答复）的任务。 */
export interface HeldTask {
  taskId: string
  seatId: string
  /** 推送时刻（epoch ms）。 */
  at: number
  /** 推送时任务的 revision，用来判断之后有没有推进。 */
  rev: string
}

/**
 * 席位名下的卡：`doing`（它在做）与 `need`（它在等批复）。看板层面「这个席位手里有没有活」只看这一处，
 * 调度器的席位对账与关单守卫之外的自愈都从这里取，不各写一套状态判断。
 */
export function cardsOfSeat(board: BoardState, seatId: string): TaskView[] {
  return board.taskOrder.flatMap(taskId => {
    const task = board.tasks[taskId]
    return task && occupiesWriteDomain(task) && task.who === seatId ? [task] : []
  })
}

/**
 * 一条持有还算不算数：任务仍在等它（`open`，被推送未认领）、仍归它做（`doing` 且主人是它或未写主人），
 * 或它是 `failed` 卡的重试推送且还停在被推的那一版（席位没认领、也没再次 drop，`rev` 没变）。
 * 最后一种把「重试推送未答复」当持有：席位被推后宿主只写 seat=busy，卡要等席位 take 才变成 doing；
 * 若不认 failed，下一轮对账只见「没有 doing/need 卡、也没有持有」，把席位打回 idle，随后又立刻重推同一张卡，
 * 唤醒预算在 1–2 秒内烧光。席位再次失败会写新 revision，旧持有随之作废并可重新重试。
 * 席位还在看板上、没有下线是前提。持有清理与席位「有没有活」共用这一条，不各写一份。
 */
export function heldAlive(board: BoardState, seatId: string, held: HeldTask): boolean {
  const task = board.tasks[held.taskId]
  const seat = board.seats[seatId]
  if (!task || !seat || seat.state === 'offline') return false
  if (task.state === 'open') return true
  if (task.state === 'doing') return !task.who || task.who === seatId
  return task.state === 'failed' && task.rev === held.rev
}

/**
 * 席位「有没有活」的唯一判据：名下持着 `doing` / `need` 卡，或还持有已推送、尚未答复的任务
 * （含 `failed` 卡的重试推送，见 `heldAlive`）。它是 `seatIdleReason` 的内核，也是被抢单判据
 * （推送的卡被别的席位拿走 / 做完）唯一的写法。
 */
export function seatHasWork(board: BoardState, held: Readonly<Record<string, HeldTask>>, seatId: string): boolean {
  if (cardsOfSeat(board, seatId).length > 0) return true
  const entry = held[seatId]
  return !!entry && heldAlive(board, seatId, entry)
}

/**
 * 忙席位该不该落回 `idle` 的理由；空串表示它还有活、保持忙。
 * - 名下既没有 `doing` / `need` 卡，也没有推送未答复的持有（含 failed 卡的重试推送）：它没有任何可等的事。
 * - 宿主会话已不在运行态（`live` 给出且不含它）且名下没有 `doing` 卡：回合结束、被中断或已销毁，
 *   `need` 卡的批复由看板与 review 继续推进，不靠这个席位。
 * `live` 读不到（`undefined`）时只按第一条判：读不到不等于没有活会话。
 */
export function seatIdleReason(board: BoardState, held: Readonly<Record<string, HeldTask>>, seatId: string, live?: ReadonlySet<string>): string {
  if (!seatHasWork(board, held, seatId)) return '名下没有 doing/need 卡，也没有推送未答复的任务'
  if (!live || live.has(seatId)) return ''
  return cardsOfSeat(board, seatId).some(task => task.state === 'doing') ? '' : '宿主会话已不在运行态，且名下没有 doing 卡'
}

/** 已发续跑提醒：同一 revision 只提醒一次。 */
export interface NudgeState {
  rev: string
  at: number
}

export interface ReviewRequest {
  /** 请求复核时的看板签名（缘由 + 任务集）；任务集一变就重新请求。 */
  signature: string
  /** 为什么请复核：交叉复核、看板死锁（没有可执行的任务）、或看板还没有任务卡。 */
  reason: 'crosscheck' | 'deadlock' | 'empty'
  seatId: string | null
  independent: boolean
  /** 本次请求的时刻（epoch ms）；同一签名超过 `reviewRetryMs` 没有回音就重问。 */
  at: number
  /** 同一签名已问过几次（含第一次）；旧记录没有这个字段时按 0 读。 */
  attempts: number
}

/** 调度器要跨轮保存的全部状态；可 JSON 序列化，阶段二随看板一起落盘。 */
export interface SchedulerState {
  /** 席位 → 持有任务；席位答复前一直占着。 */
  held: Record<string, HeldTask>
  /** 任务 → 已发的续跑提醒。 */
  nudges: Record<string, NudgeState>
  /** 任务 → 自动回收 / 失败累计次数。 */
  retries: Record<string, number>
  /** 本单累计唤醒轮数。 */
  wakes: number
  /** 熔断后暂停自动派发；由人批复后恢复。 */
  paused: boolean
  /**
   * 任务 → 额外重试窗口数：熔断升级被答复后，宿主给触顶的任务再开一窗（每窗等于它的重试上限）。
   * 看板上的失败历史只追加、不改写，所以只能在这里加额度，不能把 attempts 抹掉。
   */
  grants: Record<string, number>
  /** 已生成的熔断审批包，避免每轮重复生成。 */
  escalations: ApprovalPacket[]
  /** 已请求的交叉复核。 */
  review: ReviewRequest | null
  /** 已落定的 finished 事件 id。 */
  sealed: string | null
  /** 空闲席位轮转游标。 */
  cursor: number
}

export function initialSchedulerState(): SchedulerState {
  return { held: {}, nudges: {}, retries: {}, wakes: 0, paused: false, grants: {}, escalations: [], review: null, sealed: null, cursor: 0 }
}

/**
 * After a reload (or a restart): every still-held task's silence window starts at `now`, and the reminders sent
 * before the reload are dropped, so silence this instance never judged cannot nudge or reclaim at once.
 * Retries, grants and the rest of the state stay: only the clock is re-anchored.
 */
export function reanchorScheduler(state: SchedulerState, now: number): SchedulerState {
  if (Object.keys(state.held).length === 0) return state
  return { ...state,
    held: Object.fromEntries(Object.entries(state.held).map(([seatId, entry]) => [seatId, { ...entry, at: now }])),
    // 旧提醒只针对重载前持有的任务，一律作废；没有新提醒时下一个窗口从重载时刻算。
    nudges: {} }
}

/**
 * 批复一个熔断升级包之后的状态（approved）：唤醒预算窗口重开，触顶的任务各加一窗重试
 * （每窗等于它的重试上限），已答复的升级包清空，恢复自动派发。
 * 只在批复 `approved` 时用；rejected / revise 见 `dropEscalation`。
 */
export function answerEscalation(state: SchedulerState, board: BoardState, partialConfig: Partial<SchedulerConfig> = {}): SchedulerState {
  const config = resolveConfig(partialConfig)
  const grants = { ...state.grants }
  for (const taskId of board.taskOrder) {
    const task = board.tasks[taskId]
    if (!task) continue
    const window = Math.max(task.maxRetries ?? config.maxRetries, 1)
    const attempts = (state.retries[taskId] ?? 0) + task.failures
    const cap = capOf(task, config, grants[taskId] ?? 0)
    // 批复后至少放行一次：maxRetries=0 时一窗也追不上已失败次数，旧算法不给额度，下一轮立刻再次触顶（维修单 a17d5bad）。
    if (attempts >= cap) grants[taskId] = (grants[taskId] ?? 0) + Math.max(window, attempts - cap + 1)
  }
  return { ...state, wakes: 0, paused: false, grants, escalations: [] }
}

/**
 * 把已答复的升级包移出队列，但不重开派发：`rejected` 是停，`revise` 是「换方案再来」，
 * 两者都等新的计划或授权，而不是把同一个触顶分支再跑一遍。
 */
export function dropEscalation(state: SchedulerState, approvalIds: readonly string[]): SchedulerState {
  const answered = new Set(approvalIds)
  return { ...state, escalations: state.escalations.filter(packet => !answered.has(packet.approvalId)) }
}

/** 一次回收要写回看板的最小迁移；id、time、at 由宿主补齐。 */
export interface ReclaimTransition {
  taskId: string
  on: string
  state: 'open'
  who: string
  why: string
}

export type SchedulerAction =
  | { kind: 'push'; seatId: string; taskId: string; at: number; retry: boolean }
  /** 席位没有活（或宿主会话已不在运行态）却还挂在 busy：宿主把它追加为 idle，并把理由写进事件流。 */
  | { kind: 'seat-idle'; seatId: string; at: number; why: string }
  | { kind: 'nudge'; seatId: string; taskId: string; at: number }
  | { kind: 'reclaim'; seatId: string; taskId: string; at: number; transition: ReclaimTransition }
  | { kind: 'request-review'; reason: 'crosscheck' | 'deadlock' | 'empty'; seatId: string | null; independent: boolean; tasks: string[]; at: number }
  | { kind: 'seal'; finished: string; at: number }
  | { kind: 'escalate'; packet: ApprovalPacket; reason: 'wake-budget' | 'retry-cap' }

export interface SchedulerTick {
  now: number
  board: BoardState
  /** 席位或任务最近一次工具事件 / 进展的时间（epoch ms），键是 seatId 或 taskId。 */
  activity?: Record<string, number>
  /**
   * 宿主会话仍在运行态的席位（`Sessions.liveSessions`）。缺省表示宿主读不到：席位对账只按「有没有活」判，
   * 不把读不到当成「没有活会话」。
   */
  liveSeats?: ReadonlySet<string>
  /**
   * 工单已交预结案、等 orchestrator 关单或退回（`Ticket.pendingClose`，见 stage 的 `pending_close`）。
   * 待关单期间 review 的决断已交出：不再请求复核（交叉复核 / 死锁 / 空看板）也不再请它结案。
   * 抑制本身不消耗复核重试窗口（不写 `review`、不加 attempts）：退回后只要重试上限没满，同一份看板立刻重新请求；
   * 已经问满的次数照旧生效，不会被这一跳绕过。
   */
  pendingClose?: boolean
  /** The ticket's latest authorization time; one newer than the last escalation verdict lifts a rejected / revise pause, reopening the wake window when it is already spent. */
  authorizedAt?: string
}

function resolveConfig(partial: Partial<SchedulerConfig> | undefined): SchedulerConfig {
  return { ...DEFAULT_SCHEDULER_CONFIG, ...(partial ?? {}) }
}

/** 任务签名：任务 id、各自 revision 与依赖。新增任务、推进 revision 或改 needs 都会让它变。 */
function taskSignature(board: BoardState): string {
  return board.taskOrder.map(taskId => {
    const task = board.tasks[taskId]
    return `${taskId}@${task?.rev ?? ''}[${task?.needs.join(',') ?? ''}]`
  }).join('|')
}

function attemptsOf(task: TaskView, retries: Record<string, number>): number {
  return (retries[task.taskId] ?? 0) + task.failures
}

/** A task's retry cap, raised by the windows a person or review granted after an escalation. */
function capOf(task: TaskView, config: SchedulerConfig, granted = 0): number {
  return (task.maxRetries ?? config.maxRetries) + granted
}

/**
 * 选复核席：排除主笔席位，优先 verifier，优先与主笔模型不同（异构）；没有可用席位时
 * 返回 null 让宿主起独立只读复核会话（单席退化的情形）。
 */
function pickReviewer(board: BoardState): { seatId: string | null; independent: boolean } {
  const authors = new Set(board.taskOrder.flatMap(taskId => {
    const task = board.tasks[taskId]
    return task && task.state === 'done' && task.who ? [task.who] : []
  }))
  const authorModels = new Set([...authors].flatMap(seatId => {
    const model = board.seats[seatId]?.model
    return model ? [model] : []
  }))
  // 只找空闲席位：忙着的席位正在做别的任务，复核请求排在它后面只会拖时间；没有空闲就交给 review 自己。
  const available = board.seatOrder
    .map(seatId => board.seats[seatId])
    .filter((seat): seat is SeatView => !!seat && seat.state === 'idle' && !authors.has(seat.seatId))
  if (available.length === 0) return { seatId: null, independent: true }
  const verifiers = available.filter(seat => seat.role === 'verifier')
  const heterogeneous = verifiers.find(seat => !authorModels.has(seat.model))
  return { seatId: (heterogeneous ?? verifiers[0] ?? available[0]!).seatId, independent: false }
}

/** 熔断审批包：bear 级（预算与重试是工程取舍，不是硬红线），证据以「→ 仍在」收尾。 */
function escalationPacket(board: BoardState, now: number, reason: 'wake-budget' | 'retry-cap', task: TaskView | undefined, attempts: number, wakes: number, config: SchedulerConfig, grants: Record<string, number>): ApprovalPacket {
  const approvalId = reason === 'wake-budget'
    ? `ap:${board.ticketId}:wake-budget:${wakes}`
    : `ap:${board.ticketId}:retry-cap:${task?.taskId ?? 'board'}:${attempts}`
  const cap = task ? capOf(task, config, grants[task.taskId] ?? 0) : config.maxRetries
  const action = reason === 'wake-budget'
    ? `单内唤醒预算已用尽（${wakes}/${config.wakeBudget} 轮），是否继续自动派发`
    : `任务 ${task?.taskId ?? ''} 已失败 / 回收 ${attempts} 次（上限 ${cap}），是否继续重试或返工`
  const risk = reason === 'wake-budget'
    ? '继续派发会消耗更多模型调用；停止则剩余任务停在 open，由人决定下一步。'
    : `继续重试可能重复烧同一处失败；改派返工要占用写域 ${task?.writePaths.join('、') || '无'}。`
  const evidence = reason === 'wake-budget'
    ? `看板重放（SwarmJournal.load）：ticket ${board.ticketId} 已唤醒 ${wakes} 轮，预算 ${config.wakeBudget}；事件 head ${board.head ?? '无'} ${APPROVAL_HELD}`
    : `看板重放（SwarmJournal.load）：任务 ${task?.taskId ?? ''} 主分支 failed ${task?.failures ?? 0} 次、回收 ${attempts - (task?.failures ?? 0)} 次，共 ${attempts} 次（上限 ${cap}）；事件 head ${board.head ?? '无'} ${APPROVAL_HELD}`
  return {
    approvalId,
    ticketId: board.ticketId,
    taskId: task?.taskId ?? '',
    seatId: task?.who || 'host',
    tier: 'bear',
    action,
    risk,
    evidence,
    options: reason === 'wake-budget'
      ? [{ id: 'continue', label: '继续派发（上调预算）' }, { id: 'stop', label: '停止自动派发' }]
      : [{ id: 'retry', label: '再试一次' }, { id: 'rework', label: '改派返工' }, { id: 'stop', label: '停止该任务' }],
    createdAt: new Date(now).toISOString(),
  }
}

/**
 * 推进一步调度器。纯函数：不修改传入的 state，也不读时钟；同样的 (state, tick, config) 永远得到同样的
 * (state, actions)。宿主按返回的动作写看板、唤醒席位，再把新看板喂回下一轮。
 */
export function stepScheduler(state: SchedulerState, tick: SchedulerTick, partialConfig: Partial<SchedulerConfig> = {}): { state: SchedulerState; actions: SchedulerAction[] } {
  const config = resolveConfig(partialConfig)
  const board = tick.board
  const actions: SchedulerAction[] = []
  const next: SchedulerState = {
    held: { ...state.held },
    nudges: { ...state.nudges },
    retries: { ...state.retries },
    wakes: state.wakes,
    paused: state.paused,
    grants: { ...state.grants },
    escalations: [...state.escalations],
    review: state.review ? { ...state.review } : null,
    sealed: state.sealed,
    cursor: state.cursor,
  }
  // 0. 席位对账（先于暂停、派发与结案，任何 tick 都做）：挂在 busy 却没有活、或宿主会话已不在运行态且名下
  //    没有 doing 卡的席位，由 host 落回 idle。这是 push 竞态、投递失败、强制中断与席位销毁的唯一收口；
  //    判据只在 seatIdleReason 一处，宿主只执行动作。席位簿记不属于派发，暂停中的看板也照常自愈。
  for (const seatId of board.seatOrder) {
    if (board.seats[seatId]?.state !== 'busy') continue
    const why = seatIdleReason(board, next.held, seatId, tick.liveSeats)
    if (why) actions.push({ kind: 'seat-idle', seatId, at: tick.now, why })
  }
  // 0.5 已批复的熔断包不再扣着派发：answerEscalation 本该在批复时清包并重开窗口，但重载或写回丢失后
  //     paused 会永久 latch（维修单 a17d5bad：done 的 maxRetries=0 卡每轮都判触顶）。只有确实没有触顶任务
  //     时才清，否则第 3 步会重发同一审批通知；rejected / revise 的包保持暂停，等新的计划或授权。
  // 2026-12-27（队列维修）：旧的熔断包已移出而 paused 残留时，晚于最后判决的新授权就是「新的计划或授权」。
  // 2026-12-31（stale-ticket 维修）：预算已用尽也认这条新授权——驳回 / 要求改法后 review 写的返工授权
  // 曾因 `wakes < wakeBudget` 永远解不开暂停（工单 49e6c96f 静默 2.2h）。用尽时同时重开唤醒窗口（wakes 归零，
  // 与 approved 的 answerEscalation 同语义）；否则下一步会拿同一个 wakes 值再发已驳回的 wake-budget 包、又回到暂停。
  // 有触顶任务时仍不解除，否则第 3 步会立刻熔断。
  if (next.paused) {
    const stuck = board.taskOrder.some(taskId => {
      const task = board.tasks[taskId]
      if (!task || isTerminal(task)) return false
      const attempts = attemptsOf(task, next.retries)
      return attempts > 0 && attempts >= capOf(task, config, next.grants[taskId] ?? 0)
    })
    if (!stuck) {
      const hadEscalation = next.escalations.length > 0
      const approved = new Set(board.approvals.filter(approval => approval.state === 'approved').map(approval => approval.approvalId))
      const left = next.escalations.filter(packet => !approved.has(packet.approvalId))
      if (left.length !== next.escalations.length) next.escalations = left
      if (hadEscalation && !left.length) next.paused = false
      else if (!hadEscalation) {
        const authorizedAt = tick.authorizedAt ? Date.parse(tick.authorizedAt) : NaN
        const verdicts = board.approvals.flatMap(approval => approval.verdict ? [Date.parse(approval.verdict.at)] : []).filter(Number.isFinite)
        if (Number.isFinite(authorizedAt) && verdicts.length && authorizedAt > Math.max(...verdicts)) {
          next.paused = false
          if (next.wakes >= config.wakeBudget) next.wakes = 0
        }
      }
    }
  }
  if (next.paused) return { state: next, actions }

  /**
   * 向 review 要一步：同一份看板只在第一次、以及超过 `reviewRetryMs` 没有回音时重问，
   * 问满 `reviewAttempts` 次就停（看板一变，签名随之变，重新起算）。
   */
  const askReview = (reason: 'crosscheck' | 'deadlock' | 'empty', tasks: string[]): boolean => {
    // 待关单：review 已交卷，关单权在 orchestrator。既不投递，也不记请求：抑制本身不消耗重试窗口。
    // 已累计的 attempts 不动，问满次数后照旧不再请求（退回也不重开一轮）。
    if (tick.pendingClose) return false
    const signature = `${reason}:${taskSignature(board)}`
    const previous = next.review
    const same = previous?.signature === signature
    if (same && previous) {
      const attempts = previous.attempts ?? 0
      if (attempts >= config.reviewAttempts || tick.now - (previous.at ?? 0) < config.reviewRetryMs) return false
    }
    const picked = pickReviewer(board)
    next.review = { signature, reason, ...picked, at: tick.now, attempts: same ? (previous?.attempts ?? 0) + 1 : 1 }
    actions.push({ kind: 'request-review', reason, ...picked, tasks, at: tick.now })
    return true
  }

  // 1. 清掉已结束 / 已换人的持有；任务推进过的刷新计时并作废旧提醒。
  for (const seatId of board.seatOrder) {
    const held = next.held[seatId]
    if (!held) continue
    const task = board.tasks[held.taskId]
    if (!task || !heldAlive(board, seatId, held)) {
      delete next.held[seatId]
      delete next.nudges[held.taskId]
      continue
    }
    if (task.rev !== held.rev) {
      next.held[seatId] = { ...held, rev: task.rev, at: Math.max(held.at, Date.parse(task.time) || held.at) }
      delete next.nudges[held.taskId]
    }
  }
  for (const taskId of Object.keys(next.nudges)) {
    if (!Object.values(next.held).some(held => held.taskId === taskId)) delete next.nudges[taskId]
  }

  // 2. 停滞：静默超过阈值先提醒一次；提醒后再过一个阈值仍无推进就回收并释放写域。
  const released = new Set<string>()
  const activity = tick.activity ?? {}
  for (const seatId of board.seatOrder) {
    const held = next.held[seatId]
    if (!held) continue
    const task = board.tasks[held.taskId]
    if (!task) continue
    const anchor = task.state === 'doing' ? Math.max(held.at, Date.parse(task.time) || 0) : held.at
    const lastProgress = Math.max(anchor, activity[task.taskId] ?? 0, activity[seatId] ?? 0)
    if (tick.now - lastProgress <= config.silenceMs) continue
    const nudge = next.nudges[task.taskId]
    if (!nudge || nudge.rev !== task.rev) {
      next.nudges[task.taskId] = { rev: task.rev, at: tick.now }
      actions.push({ kind: 'nudge', seatId, taskId: task.taskId, at: tick.now })
    } else if (tick.now - Math.max(lastProgress, nudge.at) > config.silenceMs) {
      actions.push({
        kind: 'reclaim',
        seatId,
        taskId: task.taskId,
        at: tick.now,
        transition: { taskId: task.taskId, on: task.rev, state: 'open', who: 'host', why: `席位 ${seatId} 静默超过 ${config.silenceMs} ms，自动回收` },
      })
      next.retries[task.taskId] = (next.retries[task.taskId] ?? 0) + 1
      delete next.held[seatId]
      delete next.nudges[task.taskId]
      released.add(task.taskId)
    }
  }

  // 3. 熔断：单任务失败 / 回收次数触顶，先生成升级包并暂停。终态卡不再是工作，不重试也不升级
  //    （done 也算：maxRetries=0 的任务 attempts 0 ≥ cap 0，不跳过会让整张单永久暂停，维修单 a17d5bad）。
  //    attempts 为 0 的卡还没有失败过，同样不升级：maxRetries=0 的语义是「失败不自动重试」，不是「开工前先审批」。
  for (const taskId of board.taskOrder) {
    const task = board.tasks[taskId]
    if (!task || isTerminal(task)) continue
    const attempts = attemptsOf(task, next.retries)
    if (attempts === 0 || attempts < capOf(task, config, next.grants[taskId] ?? 0)) continue
    const packet = escalationPacket(board, tick.now, 'retry-cap', task, attempts, next.wakes, config, next.grants)
    // 已发过的包不再重发，但暂停照旧：否则有人只清 paused 就会在下一轮静默空转。
    next.paused = true
    if (next.escalations.some(entry => entry.approvalId === packet.approvalId)) return { state: next, actions }
    next.escalations.push(packet)
    actions.push({ kind: 'escalate', packet, reason: 'retry-cap' })
    return { state: next, actions }
  }

  // 4. 全完：自动交叉复核；复核通过（有效 finished）才结案。判据在 board.settled（done 与 retired 都算终态）。
  const allDone = settled(board)
  if (allDone) {
    if (board.finished) {
      // 待关单期间 review 的结论已经交出：不再请它结案，sealed 也不落，退回后同一份 finished 照常投递。
      if (next.sealed !== board.finished.id && !tick.pendingClose) {
        next.sealed = board.finished.id
        next.review = null
        actions.push({ kind: 'seal', finished: board.finished.id, at: tick.now })
      }
    } else askReview('crosscheck', board.taskOrder.slice())
    return { state: next, actions }
  }

  // 5. 唤醒预算：到顶就升级暂停，不再派发。
  if (next.wakes >= config.wakeBudget) {
    const packet = escalationPacket(board, tick.now, 'wake-budget', undefined, 0, next.wakes, config, next.grants)
    // 暂停不依赖审批包是否新：升级被答复后由宿主重开窗口，只清 paused 不会让这里静默空转。
    next.paused = true
    if (!next.escalations.some(entry => entry.approvalId === packet.approvalId)) {
      next.escalations.push(packet)
      actions.push({ kind: 'escalate', packet, reason: 'wake-budget' })
    }
    return { state: next, actions }
  }

  // 空看板：review 还没拆卡。给它一个窗口，之后按同一份看板重问，直到有卡或问满次数。
  if (board.taskOrder.length === 0) {
    const openedAt = board.open ? Date.parse(board.open.time) : NaN
    if (!Number.isFinite(openedAt) || tick.now - openedAt >= config.reviewRetryMs) askReview('empty', [])
    return { state: next, actions }
  }

  // 6. 派发：依赖全 done、写域不撞，才轮到空闲席位；一次推一个，未答复前席位暂留。
  const heldTaskIds = new Set(Object.values(next.held).map(held => held.taskId))
  const usedSeats = new Set<string>()
  // 写域占用判据只有 occupiesWriteDomain 一处（doing 与 need）；need 不占持有（held 已在上一步清掉），
  // 所以席位可以继续做不重叠的卡，need 期间也不提醒、不回收。
  const domains: string[][] = board.taskOrder.flatMap(taskId => {
    const task = board.tasks[taskId]
    return task && occupiesWriteDomain(task) && !released.has(taskId) ? [task.writePaths] : []
  })
  const pickSeat = (task: TaskView): SeatView | undefined => {
    const idle = board.seatOrder.filter(seatId => {
      const seat = board.seats[seatId]
      return !!seat && seat.state === 'idle' && !next.held[seatId] && !usedSeats.has(seatId)
    })
    if (idle.length === 0) return undefined
    // preferSeat 可写 seatId（UUID）或席位的逻辑名（subagent 创建时的 name，如 split-core-rsi）；两者都认。
    if (task.preferSeat) {
      const preferred = idle.find(seatId => seatId === task.preferSeat || board.seats[seatId]?.name === task.preferSeat)
      if (preferred) return board.seats[preferred]
    }
    for (let offset = 0; offset < board.seatOrder.length; offset += 1) {
      const index = (next.cursor + offset) % board.seatOrder.length
      const seatId = board.seatOrder[index]
      if (!seatId || !idle.includes(seatId)) continue
      next.cursor = (index + 1) % board.seatOrder.length
      return board.seats[seatId]
    }
    return undefined
  }
  for (const taskId of board.taskOrder) {
    const task = board.tasks[taskId]
    if (!task || heldTaskIds.has(taskId) || released.has(taskId)) continue
    const attempts = attemptsOf(task, next.retries)
    const claimable = task.state === 'open' || (task.state === 'failed' && attempts < capOf(task, config, next.grants[taskId] ?? 0))
    if (!claimable) continue
    if (!dependenciesMet(board, task.needs)) continue
    if (!config.isolatedWorktrees && domains.some(paths => overlapsAny(task.writePaths, paths))) continue
    const seat = pickSeat(task)
    if (!seat) break
    next.held[seat.seatId] = { taskId, seatId: seat.seatId, at: tick.now, rev: task.rev }
    heldTaskIds.add(taskId)
    usedSeats.add(seat.seatId)
    domains.push(task.writePaths)
    next.wakes += 1
    actions.push({ kind: 'push', seatId: seat.seatId, taskId, at: tick.now, retry: task.state === 'failed' })
    if (next.wakes >= config.wakeBudget) {
      const packet = escalationPacket(board, tick.now, 'wake-budget', undefined, 0, next.wakes, config, next.grants)
      if (!next.escalations.some(entry => entry.approvalId === packet.approvalId)) {
        next.escalations.push(packet)
        next.paused = true
        actions.push({ kind: 'escalate', packet, reason: 'wake-budget' })
      }
      break
    }
  }
  // 派发之后仍无动作、无执行中的任务、无持有：剩下的任务谁也推不动（依赖指向不存在或成环、没有席位、都停在 need）。
  // 这是调度器自己解不开的死锁，交给 review 修卡或补席位；同一份看板按 reviewRetryMs 重问，问满次数就停。
  const doing = board.taskOrder.some(taskId => board.tasks[taskId]?.state === 'doing')
  const held = Object.keys(next.held).length > 0
  const progressed = actions.some(action => action.kind === 'push' || action.kind === 'nudge' || action.kind === 'reclaim')
  if (!doing && !held && !progressed) askReview('deadlock', board.taskOrder.slice())
  return { state: next, actions }
}
