/**
 * 工单内的无锁共享看板：只追加的蜂群事件流 + 确定性投影（架构卷宗 §2.1）。
 *
 * 为什么无锁：每个席位只追加自己的事件，事件自带 `(clock, id)` 全序；看板状态全部由重放算出。
 * 同一 `on` 分叉时按固定规则选主分支，其余完成分支留作旁证，所以到达顺序不影响结果，重复追加也不改变状态。
 * 持久化只经注入的 `SwarmJournal`：本模块不碰 Store/KV，阶段二再接线。
 */
import type { ApprovalPacket, ApprovalVerdict } from './approval.ts'

/** 事件逻辑时钟：[clock, actor]。clock 单调递增，actor 是写入方（席位 id 或宿主）。 */
export type SwarmAt = readonly [clock: number, actor: string]

export type SwarmKind = 'open' | 'seat' | 'add' | 'task' | 'amend' | 'say' | 'ask' | 'finished'

export interface SwarmEventBase {
  /** 全局唯一事件 id；同一 id 重复追加不改变看板。 */
  id: string
  at: SwarmAt
  /** 墙钟时间（ISO 8601）。只用于展示与停滞计时，排序只看 (clock, id)。 */
  time: string
  /** 写入方：席位 id 或 'host'。 */
  by: string
  kind: SwarmKind
}

/** 建单：工单目标、判据、目录与默认分支 / worktree。只有最早一条生效。 */
export interface OpenEvent extends SwarmEventBase {
  kind: 'open'
  goal: string
  criteria: string[]
  ticketDir: string
  branch: string
  worktree: string
}

export type SeatState = 'idle' | 'busy' | 'offline'

/** 席位角色档位：主写码、独立复核、轻量查证。 */
export type SeatRole = 'builder' | 'verifier' | 'scout'

/** 席位的隔离边界：工单内子目录，或自己的独立 worktree。 */
export interface SeatWorkspace {
  kind: 'subdir' | 'worktree'
  path: string
}

/** 席位登记与状态更新；同一 seatId 取全序最新一条。 */
export interface SeatEvent extends SwarmEventBase {
  kind: 'seat'
  seatId: string
  /** 逻辑名（`subagent` 创建时的 `name`，如 split-core-rsi）；老事件没有这一项。 */
  name?: string
  /** 模型档位或具体模型名，用于异构复核匹配。 */
  model: string
  role: SeatRole
  workspace: SeatWorkspace
  /** 允许的工具集。 */
  tools: string[]
  state: SeatState
}

/** 任务卡：依赖、写域与可选的席位偏好。同一 taskId 只有最早一条生效。 */
export interface AddEvent extends SwarmEventBase {
  kind: 'add'
  taskId: string
  title: string
  details: string
  needs: string[]
  writePaths: string[]
  preferSeat?: string
  maxRetries?: number
}

/**
 * 任务状态：`open` 可认领，`doing` 有人持有，`need` 挂起等审批 / 答复，`done` 完成，`failed` 失败可重试，
 * `retired` 已退役（这张卡不再是工作：不派发、不重试、不阻塞结案）。退役是终态，理由写在事件的 `why`。
 */
export type TaskState = 'open' | 'doing' | 'need' | 'done' | 'failed' | 'retired'

/** 任务状态迁移；`on` 指向前一个 revision 的事件 id（add 事件的 id 是初始 revision）。 */
export interface TaskEvent extends SwarmEventBase {
  kind: 'task'
  taskId: string
  on: string
  state: TaskState
  who: string
  step?: number
  result?: string
  evidence?: string[]
  made?: string[]
  why?: string
}

/**
 * 改卡：替换任务卡的依赖列表（`needs`），不改任务状态，也不进状态分支收敛。
 * 同一 taskId 取全序最后一条生效，所以乱序到达、重复追加都得到同一个投影。
 */
export interface AmendEvent extends SwarmEventBase {
  kind: 'amend'
  taskId: string
  needs: string[]
}

/** 平级发言：`to` 缺省是群内静默留言，指定收件席位才定向唤醒。 */
export interface SayEvent extends SwarmEventBase {
  kind: 'say'
  text: string
  to?: string[]
  replyTo?: string
  aboutTask?: string
}

/** 审批包提交与批复闭环；同一 approvalId 的最新批复生效。 */
export interface AskEvent extends SwarmEventBase {
  kind: 'ask'
  packet: ApprovalPacket
  verdict?: ApprovalVerdict
}

/** 结案记录：全看板 done 且交叉复核通过；它之后的 add / task 事件会让这条复核作废。 */
export interface FinishedEvent extends SwarmEventBase {
  kind: 'finished'
  /** 复核覆盖的看板 head 事件 id，便于人读。 */
  through: string
  result: string
  evidence: string[]
}

export type SwarmEvent = OpenEvent | SeatEvent | AddEvent | TaskEvent | AmendEvent | SayEvent | AskEvent | FinishedEvent

/** 只追加的事件日志端口；Store/KV 实现在阶段二接入。 */
export interface SwarmJournal {
  load(ticketId: string): SwarmEvent[]
  append(ticketId: string, event: SwarmEvent): void
}

/** 全局全序：先比逻辑时钟，再比事件 id。 */
export function compareEvents(a: SwarmEventBase, b: SwarmEventBase): number {
  const clock = a.at[0] - b.at[0]
  if (clock !== 0) return clock
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

export function before(a: SwarmEventBase, b: SwarmEventBase): boolean {
  return compareEvents(a, b) < 0
}

/** 下一个逻辑时钟：调用方追加事件前取一次，保证自己的事件排在本单已有事件之后。 */
export function nextClock(events: readonly SwarmEventBase[]): number {
  return events.reduce((max, event) => Math.max(max, event.at[0]), 0) + 1
}

/** 键排序的 JSON，用于同 id 冲突时做出与到达顺序无关的确定性取舍。 */
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`
}

/**
 * 按全序排序并按 id 去重。同 id 重复事件只留一条；万一 id 相同内容不同（损坏的日志），
 * 取规范序列更小的一条，保证与到达顺序无关。
 */
export function orderEvents(events: readonly SwarmEvent[]): SwarmEvent[] {
  const byId = new Map<string, SwarmEvent>()
  for (const event of events) {
    const seen = byId.get(event.id)
    if (!seen || canonical(event) < canonical(seen)) byId.set(event.id, event)
  }
  return [...byId.values()].sort(compareEvents)
}

export interface OpenView {
  goal: string
  criteria: string[]
  ticketDir: string
  branch: string
  worktree: string
  by: string
  time: string
}

export interface SeatView {
  seatId: string
  /** 逻辑名（`subagent` 创建时的 `name`）；老事件没有这一项。 */
  name?: string
  model: string
  role: SeatRole
  workspace: SeatWorkspace
  tools: string[]
  state: SeatState
  /** 最新一条 seat 事件 id。 */
  rev: string
}

/** 一条任务分支的摘要：主分支与旁证共用同一形态。 */
export interface TaskBranch {
  /** 分支头事件 id（初始 revision 是 add 事件的 id）。 */
  rev: string
  state: TaskState
  who: string
  step?: number
  result?: string
  /** 沿分支累计、去重后的证据。 */
  evidence: string[]
  /** 沿分支累计、去重后的产出路径。 */
  made: string[]
  why?: string
  time: string
  /** 分支上的状态迁移条数（不含 add）。 */
  steps: number
  /** 分支上出现 failed 的次数，用于重试上限。 */
  failures: number
}

export interface TaskView extends TaskBranch {
  taskId: string
  title: string
  details: string
  needs: string[]
  writePaths: string[]
  preferSeat?: string
  maxRetries?: number
  /** add 事件 id，即初始 revision。 */
  origin: string
  /** 未被选为主分支的完成分支，按全序排列；只作旁证，不丢记录。 */
  others: TaskBranch[]
}

export interface ApprovalView {
  approvalId: string
  packet: ApprovalPacket
  verdict: ApprovalVerdict | null
  state: 'pending' | ApprovalVerdict['state']
  /** 最新一条 ask 事件 id。 */
  rev: string
}

export interface FinishedView {
  id: string
  through: string
  result: string
  evidence: string[]
  by: string
  time: string
  /** 它之后的 add / task 事件 id；非空表示这条复核已作废。 */
  invalidatedBy: string[]
}

export interface BoardState {
  ticketId: string
  open: OpenView | null
  seats: Record<string, SeatView>
  /** 席位首次登记的先后（按全序）。 */
  seatOrder: string[]
  tasks: Record<string, TaskView>
  /** 任务卡首次 add 的先后（按全序）。 */
  taskOrder: string[]
  says: SayEvent[]
  approvals: ApprovalView[]
  /** 当前有效的最新一条结案记录。 */
  finished: FinishedView | null
  /** 被后来的 add / task 作废的旧复核记录，保留供追溯。 */
  staleFinished: FinishedView[]
  /** 处于 need、等审批或人等答复的任务。 */
  unresolvedNeeds: string[]
  /** 去重后的事件数。 */
  events: number
  /** 全序下最后一条事件 id；没有任何事件时为 null。 */
  head: string | null
}

/** 任务再也不会推进的状态：done 是做完，retired 是这张卡已不是工作。 */
export function isTerminal(task: Pick<TaskView, 'state'>): boolean {
  return task.state === 'done' || task.state === 'retired'
}

/**
 * 看板已无剩余工作：每张卡都是终态，且没有卡停在 need。
 * 结案判据只在这里定义：调度器、席位工具的 seal 与宿主收尾都读它。
 */
export function settled(board: BoardState): boolean {
  return board.taskOrder.length > 0 && board.taskOrder.every(taskId => {
    const task = board.tasks[taskId]
    return !!task && isTerminal(task)
  }) && board.unresolvedNeeds.length === 0
}

/** 依赖是否都已满足：每一条 needs 指向的任务都完成了。退役的卡不能当依赖，由写入口校验。 */
export function dependenciesMet(board: BoardState, needs: readonly string[]): boolean {
  return needs.every(need => board.tasks[need]?.state === 'done')
}

interface PathSummary {
  state: TaskState
  length: number
  head: string
}

/** 终态优先：done 高于 retired，retired 高于一切未完成分支；同级比推进步数，再比 before 早。 */
function branchRank(state: TaskState): number {
  return state === 'done' ? 2 : state === 'retired' ? 1 : 0
}

function betterBranch(a: PathSummary, b: PathSummary): boolean {
  const rank = branchRank(a.state) - branchRank(b.state)
  if (rank !== 0) return rank > 0
  if (a.length !== b.length) return a.length > b.length
  return a.head < b.head
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)]
}

function projectTask(add: AddEvent, events: readonly TaskEvent[], amendments: readonly AmendEvent[]): TaskView {
  const nodes = new Map<string, TaskEvent>()
  for (const event of events) if (!nodes.has(event.id)) nodes.set(event.id, event)
  const root = add.id
  const children = new Map<string, string[]>()
  const link = (parent: string, child: string): void => {
    const list = children.get(parent)
    if (list) list.push(child)
    else children.set(parent, [child])
  }
  for (const event of nodes.values()) {
    // 父节点丢失（损坏日志）时挂到根上：宁可让分支参与收敛，也不丢这条记录。
    const parent = event.on === root || nodes.has(event.on) ? event.on : root
    link(parent, event.id)
  }
  for (const list of children.values()) {
    list.sort((left, right) => {
      const a = nodes.get(left)
      const b = nodes.get(right)
      return a && b ? compareEvents(a, b) : 0
    })
  }

  const memo = new Map<string, PathSummary>()
  const best = (node: string): PathSummary => {
    const cached = memo.get(node)
    if (cached) return cached
    const event = nodes.get(node)
    const own: PathSummary = { state: event?.state ?? 'open', length: 1, head: node }
    const branches = children.get(node) ?? []
    let chosen: PathSummary = own
    if (branches.length > 0) {
      chosen = best(branches[0]!)
      for (const child of branches.slice(1)) {
        const candidate = best(child)
        if (betterBranch(candidate, chosen)) chosen = candidate
      }
      // 自身算一步：终态与分支头沿用选中的子分支。
      chosen = { state: chosen.state, length: chosen.length + 1, head: chosen.head }
    }
    memo.set(node, chosen)
    return chosen
  }

  /** 从根沿每层胜出的分支走到头，得到主分支的节点序列。 */
  const main: string[] = []
  const walked = new Set<string>()
  let cursor: string | undefined = root
  while (cursor && !walked.has(cursor)) {
    walked.add(cursor)
    main.push(cursor)
    const branches = children.get(cursor) ?? []
    let winner: string | undefined
    for (const child of branches) {
      if (!winner || betterBranch(best(child), best(winner))) winner = child
    }
    cursor = winner
  }

  /** 从任意节点回溯到根，累计证据、产出、步数与失败次数；环路时截断。 */
  const branchAt = (node: string): TaskBranch => {
    const chain: string[] = []
    const seen = new Set<string>()
    let cursor: string | undefined = node
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor)
      chain.push(cursor)
      if (cursor === root) break
      cursor = nodes.get(cursor)?.on
    }
    chain.reverse()
    let branch: TaskBranch = { rev: node, state: 'open', who: '', evidence: [], made: [], time: add.time, steps: 0, failures: 0 }
    for (const id of chain) {
      const event = id === root ? undefined : nodes.get(id)
      if (!event) continue
      branch = {
        rev: event.id,
        state: event.state,
        who: event.who,
        step: event.step,
        result: event.result ?? branch.result,
        evidence: [...branch.evidence, ...(event.evidence ?? [])],
        made: [...branch.made, ...(event.made ?? [])],
        why: event.why ?? branch.why,
        time: event.time,
        steps: branch.steps + 1,
        failures: branch.failures + (event.state === 'failed' ? 1 : 0),
      }
    }
    return { ...branch, rev: node, evidence: unique(branch.evidence), made: unique(branch.made) }
  }

  const mainSet = new Set(main)
  const head = main.at(-1) ?? root
  const others = [...nodes.values()]
    .filter(event => !mainSet.has(event.id) && event.state === 'done')
    .sort(compareEvents)
    .map(event => branchAt(event.id))
  const mainBranch = branchAt(head)
  // 依赖是卡片元数据，不进状态分支：最后一条 amend 生效（amendments 已按全序排列）。
  const latest = amendments.at(-1)
  return {
    taskId: add.taskId,
    title: add.title,
    details: add.details,
    needs: latest ? [...latest.needs] : [...add.needs],
    writePaths: [...add.writePaths],
    preferSeat: add.preferSeat,
    maxRetries: add.maxRetries,
    origin: root,
    ...mainBranch,
    others,
  }
}

/**
 * 从事件流重建整张看板。纯函数：同一组事件（无论到达顺序、是否重复）总是得到同一个结果。
 */
export function project(ticketId: string, events: readonly SwarmEvent[]): BoardState {
  const ordered = orderEvents(events)
  const state: BoardState = {
    ticketId,
    open: null,
    seats: {},
    seatOrder: [],
    tasks: {},
    taskOrder: [],
    says: [],
    approvals: [],
    finished: null,
    staleFinished: [],
    unresolvedNeeds: [],
    events: ordered.length,
    head: ordered.at(-1)?.id ?? null,
  }

  for (const event of ordered) {
    if (event.kind === 'open') {
      // 工单边界只有一条：重复 open 不覆盖最早建立的目标与目录。
      if (!state.open) state.open = { goal: event.goal, criteria: [...event.criteria], ticketDir: event.ticketDir, branch: event.branch, worktree: event.worktree, by: event.by, time: event.time }
    } else if (event.kind === 'seat') {
      if (!state.seats[event.seatId]) state.seatOrder.push(event.seatId)
      // 逻辑名创建后不变：后续状态事件没带 name 时沿用最近一次的名字（老事件与外部写法都容错）。
      const name = event.name ?? state.seats[event.seatId]?.name
      state.seats[event.seatId] = { seatId: event.seatId, ...(name !== undefined ? { name } : {}), model: event.model, role: event.role, workspace: { ...event.workspace }, tools: [...event.tools], state: event.state, rev: event.id }
    } else if (event.kind === 'say') {
      state.says.push(event)
    }
  }

  const adds = new Map<string, AddEvent>()
  const transitions = new Map<string, TaskEvent[]>()
  const amendments = new Map<string, AmendEvent[]>()
  for (const event of ordered) {
    if (event.kind === 'add') {
      // taskId 是任务的身份：重复 add 不改写任务卡，但事件本身仍在日志里。
      if (!adds.has(event.taskId)) adds.set(event.taskId, event)
    } else if (event.kind === 'task') {
      const list = transitions.get(event.taskId)
      if (list) list.push(event)
      else transitions.set(event.taskId, [event])
    } else if (event.kind === 'amend') {
      const list = amendments.get(event.taskId)
      if (list) list.push(event)
      else amendments.set(event.taskId, [event])
    }
  }
  for (const [taskId, add] of adds) {
    state.taskOrder.push(taskId)
    state.tasks[taskId] = projectTask(add, transitions.get(taskId) ?? [], amendments.get(taskId) ?? [])
  }
  state.unresolvedNeeds = state.taskOrder.filter(taskId => state.tasks[taskId]?.state === 'need')

  const approvals = new Map<string, ApprovalView>()
  for (const event of ordered) {
    if (event.kind !== 'ask') continue
    const existing = approvals.get(event.packet.approvalId)
    const verdict = event.verdict ?? existing?.verdict ?? null
    approvals.set(event.packet.approvalId, {
      approvalId: event.packet.approvalId,
      packet: event.packet,
      verdict,
      state: verdict?.state ?? 'pending',
      rev: event.id,
    })
  }
  state.approvals = [...approvals.values()]

  const moves = ordered.filter(event => event.kind === 'add' || event.kind === 'task' || event.kind === 'amend')
  const finishes: FinishedView[] = []
  for (const event of ordered) {
    if (event.kind !== 'finished') continue
    finishes.push({
      id: event.id,
      through: event.through,
      result: event.result,
      evidence: [...event.evidence],
      by: event.by,
      time: event.time,
      invalidatedBy: moves.filter(move => before(event, move)).map(move => move.id),
    })
  }
  state.staleFinished = finishes.filter(view => view.invalidatedBy.length > 0)
  state.finished = finishes.filter(view => view.invalidatedBy.length === 0).at(-1) ?? null
  return state
}

/**
 * 用注入的事件日志维护一张看板。每次追加后从完整事件流重放，
 * 所以实时状态与热重载后的重放结果按构造一致；阶段二可以换成增量投影，判据仍是 `project` 的同一份规则。
 */
export class SwarmBoard {
  private ordered: SwarmEvent[]
  private current: BoardState

  constructor(private readonly journal: SwarmJournal, readonly ticketId: string) {
    this.ordered = orderEvents(journal.load(ticketId))
    this.current = project(ticketId, this.ordered)
  }

  get state(): BoardState {
    return this.current
  }

  get events(): readonly SwarmEvent[] {
    return this.ordered
  }

  /** 追加一条事件并重放；同一 id 已落过盘时（重试、热重载重放）不再追加，看板也不变。 */
  append(event: SwarmEvent): BoardState {
    if (this.ordered.some(entry => entry.id === event.id)) return this.current
    this.journal.append(this.ticketId, event)
    this.ordered = orderEvents([...this.ordered, event])
    this.current = project(this.ticketId, this.ordered)
    return this.current
  }

  /** 模拟热重载：丢掉内存投影，只从日志重建。 */
  replay(): BoardState {
    this.ordered = orderEvents(this.journal.load(this.ticketId))
    this.current = project(this.ticketId, this.ordered)
    return this.current
  }
}
