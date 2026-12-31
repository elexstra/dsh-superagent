/**
 * 蜂群席位的三只会话作用域工具（架构卷宗 §2.3）：读 / 推进共享看板、平级通信、提交审批包。
 *
 * 它们只注册在席位（review 起的子代理）自己的 Session scope 里，不进 `mainTools` / `executorTools` /
 * `REVIEW_TOOLS`，所以静态税一行不变（见 `tests/tax.spec.ts` 与工单的税预算笔记）。
 * `description` 保持单句极简，长细则在技能 `dsh-superagent-swarm`（`skills/dsh-superagent-swarm/SKILL.md`）。
 */
import { z } from 'zod'
import { ATTENTION_CHECK_MAX, ATTENTION_HELD, ATTENTION_NONE } from '../../attention.ts'
import type { ApprovalPacket, ApprovalSubject } from '../../swarm/approval.ts'
import { approvalEvidenceVerdict, classifyTier, RED_LINES } from '../../swarm/approval.ts'
import type { BoardState, SeatView, TaskState, TaskView } from '../../swarm/board.ts'
import { dependenciesMet, isTerminal, settled } from '../../swarm/board.ts'
import { isolatedWorktreeSeats, occupiesWriteDomain, pathsOverlap } from '../../swarm/scheduler.ts'
import { approvalQueueText, boardSummary, type SwarmRuntime } from '../swarm.ts'
import { fail, tool, type Tool } from './tool.ts'

/** What a seat's tools need from the host: the shared swarm state, its own identity, and the two delivery paths. */
export interface SwarmToolsHost {
  readonly swarm: SwarmRuntime
  readonly ticketId: string
  /** The Session id this seat runs as; it is the seat id on the board. */
  readonly seatId: string
  /** Whether that seat's Session still exists; a card whose holding seat is gone can be taken over or retired. */
  seatAlive(seatId: string): boolean
  /** Wakes one seat of the same ticket with a message; false when that seat's Session is gone. */
  wakeSeat(seatId: string, requestId: string, text: string): Promise<boolean>
  /** Hands an approval packet to the ticket's review layer; false when its Session is gone. */
  askReview(requestId: string, text: string): Promise<boolean>
  /** Relays the same packet into the speaking layer's (main Session) unified queue through the existing relay path. */
  relayApproval(requestId: string, text: string): void
}

/** The seat's own latest board entry, which a state change is appended from. */
function seatOf(board: BoardState, seatId: string): SeatView | undefined {
  return board.seats[seatId]
}

/** Whether seats work in isolated worktrees, which turns the write-domain check off (the scheduler reads the same rule). */
function isolated(board: BoardState): boolean {
  return isolatedWorktreeSeats(board.seatOrder.map(seatId => board.seats[seatId]!))
}

/** The tasks a seat currently holds in `doing`. */
function holding(board: BoardState, seatId: string): TaskView[] {
  return board.taskOrder.map(taskId => board.tasks[taskId]!).filter(task => task.state === 'doing' && task.who === seatId)
}

/** Whether the seat a card names can no longer act: not on the board, marked offline, or its Session is gone. */
function holderGone(board: BoardState, seatAlive: (seatId: string) => boolean, task: TaskView): boolean {
  if (!task.who) return true
  const seat = board.seats[task.who]
  return !seat || seat.state === 'offline' || !seatAlive(task.who)
}

/** Whether `from` reaches `target` through the cards' current dependencies. */
function reaches(board: BoardState, from: string, target: string): boolean {
  const seen = new Set<string>()
  const walk = (id: string): boolean => {
    if (id === target) return true
    if (seen.has(id)) return false
    seen.add(id)
    return (board.tasks[id]?.needs ?? []).some(walk)
  }
  return walk(from)
}

/**
 * Checks a dependency list before it is written: existing task ids only, no retired target (it can never be done),
 * and for an existing card no self-dependency and no cycle through the current cards.
 */
function checkNeeds(board: BoardState, needs: readonly string[], taskId?: string): void {
  const unknown = needs.filter(need => !board.tasks[need])
  if (unknown.length) fail('DEPENDENCY', `Unknown dependency ${unknown.join(', ')}: needs takes existing task ids (${Object.keys(board.tasks).join(', ') || 'none yet'})`, 'Use a task id from the board summary, or add that task first.')
  const retired = needs.filter(need => board.tasks[need]?.state === 'retired')
  if (retired.length) fail('DEPENDENCY', `Dependency ${retired.join(', ')} is retired: it will never be done, pick a live task`, 'Remove it from needs or pick a live task.')
  if (!taskId) return
  if (needs.includes(taskId)) fail('DEPENDENCY', `Task ${taskId} cannot depend on itself`, 'Remove the task from its own needs.')
  for (const need of needs) if (reaches(board, need, taskId)) fail('DEPENDENCY', `Dependency ${need} would make a cycle back to ${taskId}`, 'Remove the dependency that closes the cycle.')
}

/**
 * 工具侧只提醒、不拦的状态：与 `open` / `failed` 的卡重叠时卡照常建出来（之后再合并、收窄或串行）。
 * 真正「占写域」的判据不在这里，是 scheduler 的 `occupiesWriteDomain`（`doing` / `need`）；这里只是
 * 另一组用于 warning 的状态，不要把它当成第二套占用定义。
 */
const DOMAIN_QUEUED: readonly TaskState[] = ['open', 'failed']

/** 一次写域冲突：被撞的卡，以及两侧实际重叠的路径对。 */
interface DomainClash {
  task: TaskView
  /** 形如 `src/a ↔ src/a/deep/file.ts`，按出现顺序去重。 */
  paths: string[]
}

/** 两张卡实际重叠的路径对；判据只用 scheduler 的 `pathsOverlap`（路径段比较，Windows 忽略大小写）。 */
function clashingPaths(left: readonly string[], right: readonly string[]): string[] {
  const pairs: string[] = []
  for (const a of left) for (const b of right) if (pathsOverlap(a, b)) pairs.push(a === b ? a : `${a} ↔ ${b}`)
  return [...new Set(pairs)]
}

/**
 * 写域机械预检，`add` 与 `take` 共用同一套判断：`held` 是与 `doing` / `need` 的硬冲突（必须拒绝），
 * `queued` 是与 `open` / `failed` 的软冲突（只提醒）。已经被 `needs` 串行到那张卡之后的不算冲突：
 * 它们不会同时跑。`exceptTaskId` 让 take / 续做排除卡自己。
 */
function domainCheck(board: BoardState, writePaths: readonly string[], needs: readonly string[], exceptTaskId?: string): { held?: DomainClash; queued?: DomainClash } {
  const found: { held?: DomainClash; queued?: DomainClash } = {}
  for (const taskId of board.taskOrder) {
    const task = board.tasks[taskId]
    if (!task || task.taskId === exceptTaskId || isTerminal(task)) continue
    const occupying = occupiesWriteDomain(task)
    if (!occupying && !DOMAIN_QUEUED.includes(task.state)) continue
    const paths = clashingPaths(writePaths, task.writePaths)
    if (!paths.length) continue
    if (needs.some(need => reaches(board, need, task.taskId))) continue
    if (occupying) found.held ??= { task, paths }
    else found.queued ??= { task, paths }
  }
  return found
}

/** 写域冲突的统一文案：撞了哪张卡、哪些路径、三条可执行出路。错误与提醒都从这里出。 */
function domainClashText(clash: DomainClash): string {
  const id = clash.task.taskId
  return `overlaps ${id} (${clash.task.state}) at ${clash.paths.join(', ')}: merge into ${id}, narrow writePaths to the files you actually change, or add needs: [${id}] to serialize them`
}

/** The structured red-line facts of an approval packet; its keys are RED_LINES ids, so a new line needs no second edit. */
const touchesSchema = z.object(Object.fromEntries(RED_LINES.map(({ id }) => [id, z.boolean().optional().describe(
  `true when the action touches this red line (${id}); omit the key when it does not, and pass booleans only.`)]))).strict()
  .describe(`Structured facts: ${RED_LINES.map(({ id }) => id).join(', ')}, true when touched; an unknown key is rejected.`)

/**
 * Builds the three tools of one seat. Every call re-reads the board from the shared runtime, so a seat always acts on
 * the latest revision; each mutation is one appended event, and the scheduler hears of it through `SwarmRuntime.append`.
 */
export function swarmTools(host: SwarmToolsHost): Tool[] {
  const { swarm, ticketId, seatId } = host
  const board = () => swarm.board(ticketId)
  const summary = (state: BoardState = board().state): string => boardSummary(state, { seatId, scheduler: swarm.state(ticketId) })

  /** Appends a state change of the seat itself, so the scheduler sees the seat free or busy. */
  const seatState = (seat: SeatView, state: SeatView['state']): void => {
    swarm.append(ticketId, { ...swarm.stamp(ticketId, seatId, 'seat'), kind: 'seat', seatId: seat.seatId,
      ...(seat.name ? { name: seat.name } : {}), model: seat.model,
      role: seat.role, workspace: seat.workspace, tools: seat.tools, state })
  }

  const boardTool = tool({
    name: 'swarm_board',
    description: '读蜂群看板摘要，或用 add/take/step/done/drop/retire/needs/seal 推进与维护任务卡。',
    schema: z.object({
      op: z.enum(['summary', 'add', 'take', 'step', 'done', 'drop', 'retire', 'needs', 'seal']).default('summary')
        .describe('summary (default): read the board; add/take/step/done/drop/retire/needs move or maintain a card; seal finishes the board. Each op reads only the fields its description names.'),
      task_id: z.string().min(1).optional().describe('take/step/done/drop/retire/needs: the task card.'),
      title: z.string().trim().min(1).optional().describe('add: one line naming the task.'),
      details: z.string().trim().optional().describe('add: what to do and how it is checked; not just the title.'),
      needs: z.array(z.string().min(1)).optional().describe('add/needs: task ids that must be done first. With op needs it is required and replaces the whole list ([] clears it); with add it is optional.'),
      write_paths: z.array(z.string().min(1)).optional().describe('add: the paths this task writes; another doing task may not overlap them.'),
      prefer_seat: z.string().min(1).optional().describe('add: the seat that should take it.'),
      max_retries: z.number().int().min(0).optional().describe('add: how often a failed task may be retried.'),
      step: z.number().int().min(0).optional().describe('step: how many steps this progress counts (a number, not a task id); omitted, it is one more than the card\'s current step.'),
      result: z.string().trim().optional().describe('step/done/seal: the conclusion in one or two sentences.'),
      evidence: z.array(z.string().min(1)).optional().describe('step/done/seal: first-hand commands with their output, file:line, or URLs; done and seal require it.'),
      made: z.array(z.string().min(1)).optional().describe('step/done: the first-hand paths this task produced or changed.'),
      why: z.string().trim().min(1).optional().describe('drop/retire: why it cannot go on (or is not work any more) and what was ruled out.'),
    }).strict(),
    execute: async args => {
      const state = board().state
      const stamp = (kind: 'add' | 'task' | 'amend' | 'finished') => swarm.stamp(ticketId, seatId, kind)
      const task = args.task_id ? state.tasks[args.task_id] : undefined
      const mine = task && task.state === 'doing' && task.who === seatId ? task : undefined
      switch (args.op) {
        case 'summary':
          return { board: summary() }
        case 'add': {
          if (!args.title) fail('INVALID_ARGUMENT', 'add needs title', 'Pass title, one line naming the task.')
          // 依赖只能是已存在的任务 id：写错或写成序号的 needs 谁也等不到，会让整张看板永远推不动。
          checkNeeds(state, args.needs ?? [])
          const at = stamp('add')
          const taskId = `t-${at.at[0]}`
          const writePaths = args.write_paths ?? []
          const needs = args.needs ?? []
          // 建卡前先做写域预检：与 doing / need 冲突当场拒绝，与 open / failed 冲突只提醒。
          let warning: string | undefined
          if (!isolated(state)) {
            const clash = domainCheck(state, writePaths, needs)
            if (clash.held) fail('CONFLICT', `Write domain conflict on ${taskId}: ${domainClashText(clash.held)}`, 'Pick paths no doing task writes, narrow write_paths to what you will really change, or add needs to run after that task.')
            if (clash.queued) warning = `Write domain warning on ${taskId}: ${domainClashText(clash.queued)}`
          }
          swarm.append(ticketId, { ...at, kind: 'add', taskId, title: args.title, details: args.details ?? '',
            needs, writePaths, ...(args.prefer_seat ? { preferSeat: args.prefer_seat } : {}),
            ...(args.max_retries !== undefined ? { maxRetries: args.max_retries } : {}) })
          return { op: 'add', task_id: taskId, ...(warning ? { warning } : {}), board: summary() }
        }
        case 'take': {
          if (!task) fail('UNKNOWN_TARGET', `Unknown task ${args.task_id ?? ''}`, 'Read the board summary for the task ids, then retry with one of them.')
          // need 的任务在批复后由原席位用 take 接着做：批复本身（review 的 send_message）是阶段二放行的依据，
          // 审批结论回写看板是阶段三的事（见工单报告）。持有席位已离线 / 消失时，别的席位可以接管，不让卡永久悬空。
          const resumable = task.state === 'need' && (task.who === seatId || holderGone(state, host.seatAlive, task))
          if (task.state !== 'open' && task.state !== 'failed' && !resumable) fail('WRONG_STATE', `Task ${task.taskId} is ${task.state}, not claimable`, 'Take an open or failed task, or a need task whose seat is gone; the board summary shows each state.')
          if (!dependenciesMet(state, task.needs)) fail('DEPENDENCY', `Task ${task.taskId} still needs ${task.needs.filter(need => state.tasks[need]?.state !== 'done').join(', ')}`, 'Finish or retire those tasks first, or amend this task\'s needs with op needs.')
          if (holding(state, seatId).length) fail('CONFLICT', 'Hold one task at a time: finish or drop the current one first', 'Finish or drop the task you hold, then take this one.')
          // 与 add 同一套写域预检：doing 与 need 都算占用（need 的卡在等审批，worktree 里已有改动）。
          let warning: string | undefined
          if (!isolated(state)) {
            const clash = domainCheck(state, task.writePaths, task.needs, task.taskId)
            if (clash.held) fail('CONFLICT', `Write domain conflict on ${task.taskId}: ${domainClashText(clash.held)}`, 'Pick a task whose write paths do not overlap, or ask the holder to narrow them.')
            if (clash.queued) warning = `Write domain warning on ${task.taskId}: ${domainClashText(clash.queued)}`
          }
          swarm.append(ticketId, { ...stamp('task'), kind: 'task', taskId: task.taskId, on: task.rev, state: 'doing', who: seatId, step: 0 })
          const seat = seatOf(state, seatId)
          if (seat) seatState(seat, 'busy')
          return { op: 'take', task_id: task.taskId, ...(warning ? { warning } : {}), board: summary() }
        }
        case 'step': {
          if (!mine) fail('NOT_YOURS', `Task ${args.task_id ?? ''} is not yours to advance`, 'Take the task first (op take); only its holder advances it.')
          swarm.append(ticketId, { ...stamp('task'), kind: 'task', taskId: mine.taskId, on: mine.rev, state: 'doing', who: seatId,
            step: args.step ?? (mine.step ?? 0) + 1, ...(args.result ? { result: args.result } : {}),
            ...(args.evidence?.length ? { evidence: args.evidence } : {}), ...(args.made?.length ? { made: args.made } : {}) })
          return { op: 'step', task_id: mine.taskId, board: summary() }
        }
        case 'done': {
          if (!mine) fail('NOT_YOURS', `Task ${args.task_id ?? ''} is not yours to finish`, 'Take the task first; only its holder finishes it.')
          if (!args.evidence?.length) fail('EVIDENCE_REQUIRED', 'done needs evidence: the command and its actual output, or file:line', 'Pass evidence with the command you ran and its actual output, or file:line of what changed.')
          swarm.append(ticketId, { ...stamp('task'), kind: 'task', taskId: mine.taskId, on: mine.rev, state: 'done', who: seatId,
            ...(args.result ? { result: args.result } : {}), evidence: args.evidence, ...(args.made?.length ? { made: args.made } : {}) })
          const seat = seatOf(state, seatId)
          if (seat) seatState(seat, 'idle')
          return { op: 'done', task_id: mine.taskId, board: summary() }
        }
        case 'drop': {
          if (!mine) fail('NOT_YOURS', `Task ${args.task_id ?? ''} is not yours to drop`, 'Take the task first; only its holder drops it.')
          if (!args.why) fail('INVALID_ARGUMENT', 'drop needs why: what cannot go on and what was ruled out', 'Pass why: what cannot go on, and what you ruled out.')
          swarm.append(ticketId, { ...stamp('task'), kind: 'task', taskId: mine.taskId, on: mine.rev, state: 'failed', who: seatId, why: args.why })
          const seat = seatOf(state, seatId)
          if (seat) seatState(seat, 'idle')
          return { op: 'drop', task_id: mine.taskId, board: summary() }
        }
        case 'retire': {
          // 退役不是放弃自己的活：它是看板维护，只动没有人在做的卡（重复卡、无主卡、持有席位已消失的 need 卡）。
          if (!task) fail('UNKNOWN_TARGET', `Unknown task ${args.task_id ?? ''}`, 'Read the board summary for the task ids, then retry with one of them.')
          if (!args.why) fail('INVALID_ARGUMENT', 'retire needs why: why this card is not work any more', 'Pass why: why the card is not work any more.')
          if (task.state === 'doing') fail('WRONG_STATE', `Task ${task.taskId} is doing${task.who ? ` by ${task.who}` : ''}: only its holder can drop or finish it`, 'Leave it to its holder, or ask the holder to drop or finish it.')
          if (isTerminal(task)) fail('WRONG_STATE', `Task ${task.taskId} is already ${task.state}`, 'Nothing to do on it; pick another card.')
          if (task.state === 'need' && task.who !== seatId && !holderGone(state, host.seatAlive, task)) {
            fail('NOT_YOURS', `Task ${task.taskId} is in need held by ${task.who}: wait for its answer, or retire it once that seat is gone`, 'Wait for that seat\'s answer, or retire the card once that seat is gone.')
          }
          // 已推给别的席位的卡先让它答复或等回收，不在这里抽走。
          const pushed = Object.values(swarm.state(ticketId).held).find(entry => entry.taskId === task.taskId)
          if (pushed && pushed.seatId !== seatId) fail('NOT_YOURS', `Task ${task.taskId} is held by ${pushed.seatId}: it must finish or be reclaimed first`, 'Wait for it to finish, or reclaim it with op take once its seat is gone.')
          const dependents = state.taskOrder.map(taskId => state.tasks[taskId]!).filter(other => other.taskId !== task.taskId
            && !isTerminal(other) && other.needs.includes(task.taskId))
          if (dependents.length) fail('DEPENDENCY', `Task ${task.taskId} is still needed by ${dependents.map(other => other.taskId).join(', ')}: amend their needs or retire them first`, 'Amend those tasks\' needs (op needs) or retire them first.')
          swarm.append(ticketId, { ...stamp('task'), kind: 'task', taskId: task.taskId, on: task.rev, state: 'retired', who: '', why: args.why })
          if (task.state === 'need' && task.who === seatId) {
            const seat = seatOf(state, seatId)
            if (seat) seatState(seat, 'idle')
          }
          return { op: 'retire', task_id: task.taskId, board: summary() }
        }
        case 'needs': {
          // 依赖是卡片元数据：只追加一条 amend，状态分支不变；投影与调度器读同一份 TaskView.needs。
          if (!task) fail('UNKNOWN_TARGET', `Unknown task ${args.task_id ?? ''}`, 'Read the board summary for the task ids, then retry with one of them.')
          if (!args.needs) fail('INVALID_ARGUMENT', 'needs op needs needs: the full dependency list (empty clears it)', 'Pass needs with op needs: the full list, or [] to clear it.')
          if (isTerminal(task)) fail('WRONG_STATE', `Task ${task.taskId} is already ${task.state}: its dependencies no longer matter`, 'Skip it: a terminal card takes no dependency change.')
          // doing 是持有者的活；need 只在持有席位还在时归它，席位消失后别人可以接手维护。
          const heldByOther = (task.state === 'doing' || task.state === 'need') && task.who !== seatId
          const holderPresent = task.state === 'doing' || !holderGone(state, host.seatAlive, task)
          if (heldByOther && holderPresent) fail('NOT_YOURS', `Task ${task.taskId} is held by ${task.who}: only its holder can amend it`, 'Ask its holder to amend it, or take it over once that seat is gone.')
          checkNeeds(state, args.needs, task.taskId)
          swarm.append(ticketId, { ...stamp('amend'), kind: 'amend', taskId: task.taskId, needs: [...args.needs] })
          return { op: 'needs', task_id: task.taskId, needs: args.needs, board: summary() }
        }
        case 'seal': {
          if (!settled(state)) fail('WRONG_STATE', 'seal waits until every task is done or retired and no task is in need', 'Finish or retire every task and settle every need card, then seal.')
          if (state.finished) fail('WRONG_STATE', `Already sealed: ${state.finished.id}`, 'Nothing to do: read the summary for the finished entry.')
          if (!args.result) fail('INVALID_ARGUMENT', 'seal needs result: the cross-check conclusion', 'Pass result, the cross-check conclusion.')
          if (!args.evidence?.length) fail('EVIDENCE_REQUIRED', 'seal needs evidence: what you checked and its actual output', 'Pass evidence: what you checked and its actual output.')
          swarm.append(ticketId, { ...stamp('finished'), kind: 'finished', through: state.head ?? '', result: args.result, evidence: args.evidence })
          return { op: 'seal', board: summary() }
        }
      }
    },
  })

  const peerTool = tool({
    name: 'swarm_peer',
    description: '向同单其他席位定向提问、答复或留静默注记；默认异步送达。',
    schema: z.object({
      text: z.string().trim().min(1).describe('First line the conclusion, then the context and the exact question.'),
      to: z.array(z.string().min(1)).max(4).optional().describe('Seat ids to wake; omit for a silent note the next turn of each seat reads.'),
      reply_to: z.string().min(1).optional().describe('The say event id this answers.'),
      about_task: z.string().min(1).optional().describe('The task id it is about, so the reader has the card.'),
    }).strict(),
    execute: async args => {
      const stamp = swarm.stamp(ticketId, seatId, 'say')
      const state = swarm.append(ticketId, { ...stamp, kind: 'say', text: args.text, ...(args.to?.length ? { to: args.to } : {}),
        ...(args.reply_to ? { replyTo: args.reply_to } : {}), ...(args.about_task ? { aboutTask: args.about_task } : {}) })
      const delivered: string[] = []
      for (const target of args.to ?? []) {
        if (target === seatId || !state.seats[target]) continue
        const text = `席位 ${seatId} 给你留言${args.about_task ? `（任务 ${args.about_task}）` : ''}：\n${args.text}\n\n`
          + `要回复就用 swarm_peer（to 指定对方）；不要反复等同一答复，先做自己能做的。`
        if (await host.wakeSeat(target, `swarm-peer:${ticketId}:${stamp.id}:${target}`, text)) delivered.push(target)
      }
      return { said: stamp.id, delivered }
    },
  })

  const askTool = tool({
    name: 'swarm_ask',
    description: '提交结构化审批包并挂起当前任务，等批复后继续。',
    schema: z.object({
      action: z.string().trim().min(1).max(500).describe('What is blocked and what exactly is being approved.'),
      risk: z.string().trim().min(1).max(500).describe('Reversibility, impact, paths involved.'),
      evidence: z.string().trim().min(1).max(ATTENTION_CHECK_MAX).describe(`First-hand check (command and output, or file:line), last line ending with ${ATTENTION_HELD} or ${ATTENTION_NONE}.`),
      options: z.array(z.object({ id: z.string().min(1).describe('The option id the approver replies with, such as yes or no.'), label: z.string().min(1).describe('One line saying what choosing this option does.') }).strict()).min(1).max(6)
        .describe('The choices offered, so the approver picks instead of rewriting.'),
      touches: touchesSchema.optional(),
      paths: z.array(z.string().min(1)).optional().describe('Paths the action touches; persona and credential paths grade it owner by themselves.'),
    }).strict(),
    execute: async args => {
      const verdict = approvalEvidenceVerdict(args.evidence)
      if (verdict === 'unknown') fail('INVALID_ARGUMENT', `evidence must end with ${ATTENTION_HELD} (the blocker still holds) or ${ATTENTION_NONE} (a pure decision)`, `End evidence with ${ATTENTION_HELD} when the blocker still holds, or ${ATTENTION_NONE} for a pure decision.`)
      const state = board().state
      const subject: ApprovalSubject = { action: args.action, touches: args.touches as ApprovalSubject['touches'], paths: args.paths }
      const { tier, reasons } = classifyTier(subject)
      const stamp = swarm.stamp(ticketId, seatId, 'ask')
      const packet: ApprovalPacket = { approvalId: `ap:${ticketId}:${stamp.at[0]}`, ticketId, taskId: mineOf(state, seatId) ?? '',
        seatId, tier, action: args.action, risk: args.risk, evidence: args.evidence, options: args.options, createdAt: stamp.time }
      swarm.append(ticketId, { ...stamp, kind: 'ask', packet })
      const held = state.tasks[packet.taskId]
      if (held && held.state === 'doing' && held.who === seatId) {
        swarm.append(ticketId, { ...swarm.stamp(ticketId, seatId, 'task'), kind: 'task', taskId: held.taskId, on: held.rev,
          state: 'need', who: seatId, why: `等审批包 ${packet.approvalId} 的批复` })
      }
      const text = `【席位审批包】${packet.approvalId}（tier ${tier}${reasons.length ? `：${reasons.join(', ')}` : ''}，席位 ${seatId}，任务 ${packet.taskId || '无'}）\n`
        + `动作：${packet.action}\n风险：${packet.risk}\n证据：\n${packet.evidence}\n`
        + `选项：${packet.options.map(option => `${option.id}. ${option.label}`).join('；')}\n`
        + `批复：用 swarm_decide 给 approval_id=${packet.approvalId}、verdict（approved / rejected / revise）与 constraints；`
        + `${tier === 'owner' ? 'owner 级要主人自己拍板，宿主从主人的消息取 human_trigger_id，你只能转达不能代批；' : 'bear 级你可当场处置；'}`
        + `决定不了就转交流层，不要只回文字。看板摘要：\n${summary()}`
      const delivered = await host.askReview(`swarm-ask:${ticketId}:${packet.approvalId}`, text)
      host.relayApproval(`swarm-queue:${ticketId}:${packet.approvalId}`, approvalQueueText(board().state))
      // 任务已挂起等批复，席位空出来；批复回来后它再认领（看板与其余任务照常并行）。
      const mine = seatOf(state, seatId)
      if (mine) seatState(mine, 'idle')
      return { approval_id: packet.approvalId, tier, task_id: packet.taskId || null, delivered }
    },
  })
  return [boardTool, peerTool, askTool]
}

/** The task a seat currently holds, which an approval packet names. */
function mineOf(board: BoardState, seatId: string): string | undefined {
  return holding(board, seatId)[0]?.taskId
}
