/** What the Executor and its workers report about the Assignments that run tickets. */
import { key } from './ids.ts'
import { UserError } from './errors.ts'
import { latestAssignment, liveTicket, maintenanceTicket, person, runningAssignment } from './model.ts'
import type { Assignment, ReportState, Ticket } from './model.ts'
import { EnginePart, type EngineOptions } from './part.ts'
import { STALE_WORKER } from './process-errors.ts'
import type { InterruptionCause } from './reasons.ts'
import type { Replies } from './replies.ts'
import { automatic, type Tickets } from './tickets.ts'

/** What an Assignment reports: a worker's report, or the Executor's own (`waiting` after an idle turn, `failed` after an error). */
export interface WorkerReport {
  state: ReportState
  summary: string
  /** Open question for the review layer to judge: a string records it, `null` clears one, and `undefined` keeps the current one. */
  question?: string | null
  /** The person's message whose request raised the question; routes the question to the channel where it was written. */
  askedBy?: string
  /** The person's question this report answers, which the worker thereby takes up; authorizes the main Session to send an answer reply. */
  answers?: string
  /**
   * Set by the Executor when its own review layer wrote the failure: such a report stays in the ticket chain but is not fed
   * back to that same Session, where it would only replay the failed turn (2026-11-25).
   */
  by?: 'review'
  /** 执行 oracle：ready 报告里真的跑过的命令与它的实际输出；review 据此核对原问题是否消失，格式/结构断言不算数。 */
  verification?: { command: string; output: string }
  /** 本次是否动过代码或文件；`false` 表示没有，ready 报告据此免带 `verification`。 */
  changedFiles?: boolean
  /**
   * The stable class of the error this failed report stops on (see `processErrorCode`): the count of repeated
   * process errors aggregates by it. A worker's own failed report has none: its free-text summary differs every time.
   */
  code?: string
}
const RECOVERY_INSTRUCTION = 'Inspect the current worktree, git history and GitHub state before continuing. Do not repeat an already completed external operation. Finish the original assignment and report its status.'
/**
 * 恢复便条按打断原因各写一句原因，再接同一段指示（只定义一处）。原因由 Executor 按宿主进程身份判定——宿主重启与
 * 进程内插件重载都会再次 apply，但只有前者换了进程（2026-12-01）。
 */
const RECOVERY_REASON: Record<InterruptionCause, string> = {
  hostRestarted: 'The host restarted during this ticket.',
  pluginReloaded: 'dsh-superagent was reloaded inside the running host process (the host did not restart) during this ticket.',
}
const recoveryNote = (cause: InterruptionCause): string => `${RECOVERY_REASON[cause]} ${RECOVERY_INSTRUCTION}`
/**
 * 2026-11-20：running assignment 的工单超过这么久没有任何更新，就当作 worker 已经卡死（宿主没重启、worker 也不再动，
 * 895f6283 卡了 4 天没人发现）。3 小时：superagent 的工单很少跑这么久，0de25450 停摆 5 小时属于卡死而非长任务。
 * 2026-12-08 收窄：光「工单没更新」不够，还要看这个 Assignment 是否仍欠着活（见 `owes`）——等外部 trigger 的 worker
 * 本来就可以几小时不动，a261fc23 因此在 12-07/12-08 被误杀三次。
 */
const STALE_MS = 3 * 60 * 60 * 1000
/** 已交出的报告状态：worker 说完这句就停在那里，等 review 或下一条输入，而不是自己在跑。`interrupted` 与 `owes` 共用这一处定义；`dropped` 也在内（它同样是一次交出，工单随后结束）；`progress` 不在内（worker 还在跑）。 */
const HANDED_OFF: readonly ReportState[] = ['waiting', 'blocked', 'failed', 'ready', 'dropped']

/**
 * Assignments records what the Executor and its workers report about the Assignments that run tickets: one started, Inputs
 * reached it or failed to, its worker's Session took Inputs into a step, a turn of its worker ended, a host restart or a
 * plugin reload interrupted it, and a worker's report with its question for a person. It depends on
 * Tickets to restart or end a ticket and on Replies to withdraw a question a report replaced; the Engine routes the
 * Executor's lifecycle callbacks and its workers' reports here.
 */
export class Assignments extends EnginePart {
  constructor(options: EngineOptions, private readonly tickets: Tickets, private readonly replies: Replies) { super(options) }

  /** Marks a non-ended assignment running, queues delivery of waiting undelivered inputs on an open ticket, and emits `assignment.started`. */
  started(ticketId: string, assignmentId: string): void {
    const ticket = this.require(ticketId)
    const assignment = ticket.assignments.find(item => item.id === assignmentId)
    if (!assignment || assignment.state === 'ended') return
    assignment.state = 'running'; assignment.startedAt ??= this.now()
    ticket.updatedAt = this.now()
    this.repo.tickets.save(ticket)
    if (liveTicket(ticket) && ticket.undelivered.length) this.options.executor.deliver(ticket, assignment)
    this.emit('assignment.started', { ticketId, assignmentId })
  }
  /**
   * Marks `inputIds` delivered on the ticket's running assignment and clears any prior `delivery` failure; ignored if no
   * longer running. Its worker reads each once its Session takes it into a step (see `read`).
   */
  delivered(ticketId: string, assignmentId: string, inputIds: string[]): void {
    const ticket = this.running(ticketId, assignmentId)
    if (!ticket) return
    ticket.undelivered = ticket.undelivered.filter(id => !inputIds.includes(id)); ticket.updatedAt = this.now()
    // 蜂群下没有 running 的 Assignment，投给 review 的输入记在最新那一个上（见 `running`）。
    const held = this.policy().swarm ? latestAssignment(ticket) : runningAssignment(ticket)
    if (held) held.deliveredAt = ticket.updatedAt
    for (const input of ticket.inputs) {
      if (input.kind === 'trigger' && inputIds.includes(input.id)) { input.readAt ??= null; input.deliveredTo = assignmentId }
    }
    delete ticket.delivery
    this.repo.tickets.save(ticket)
  }
  /** Records when the worker's Session of an open ticket took `inputIds` into a step, from which its model reads them. */
  read(ticketId: string, inputIds: string[]): void {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket)) return
    for (const input of ticket.inputs) if (input.kind === 'trigger' && inputIds.includes(input.id)) input.readAt ||= this.now()
    this.repo.tickets.save(ticket)
  }
  turnEnded(ticketId: string, assignmentId: string): void {
    const ticket = this.running(ticketId, assignmentId)
    if (!ticket) return
    runningAssignment(ticket)!.idleAt = this.now()
    this.repo.tickets.save(ticket)
  }
  deliveryFailed(ticketId: string, assignmentId: string, error: string): void {
    const ticket = this.running(ticketId, assignmentId)
    if (!ticket) return
    ticket.delivery = { error: error.slice(0, 300), at: this.now() }
    this.repo.tickets.save(ticket)
  }
  /**
   * Handles a running assignment interrupted by a host restart or by an in-process reload of dsh-superagent: restarts it with
   * the recovery note for `cause` unless its latest report is `waiting`, `ready`, `blocked`, or `failed` and no input was
   * delivered after that report, in which case it keeps its session and flushes any waiting undelivered inputs.
   */
  interrupted(ticketId: string, assignmentId: string, cause: InterruptionCause): void {
    const ticket = this.running(ticketId, assignmentId)
    const running = ticket && runningAssignment(ticket)
    if (!ticket || !running) return
    const note = recoveryNote(cause)
    const report = running.report
    const busy = !!running.deliveredAt && !!report && running.deliveredAt >= report.at
    const settled = !!report && HANDED_OFF.includes(report.state) && !busy
    if (!settled) this.tickets.restart(ticket, running, cause, note)
    else if (ticket.undelivered.length) this.options.executor.deliver(ticket, running)
    // 2026-11-20：settled 但没有待投递输入、且工单长期没有更新的 running assignment 也没人推进（worker 交完报告就停在那里），重启它。
    else if (this.pauseAware(ticket) && this.stale(ticket)) this.tickets.restart(ticket, running, cause, note)
  }
  /** Whether an open ticket with a running assignment has had no update for longer than a worker could plausibly run silently. */
  private stale(ticket: Ticket): boolean {
    return Date.parse(this.now()) - Date.parse(ticket.updatedAt) > STALE_MS
  }
  /**
   * Keeps the processing pause out of the health window, as `Evals.due` keeps it out of an Eval's deadline: while
   * processing is paused it records when the pause was first seen on a ticket with a running Assignment, and once
   * processing resumes it moves `updatedAt` past the pause, keeping the time already elapsed before it.
   * @returns whether the ticket may be judged now.
   */
  private pauseAware(ticket: Ticket): boolean {
    if (this.policy().paused) {
      if (runningAssignment(ticket) && !ticket.pausedAt) { ticket.pausedAt = this.now(); this.repo.tickets.save(ticket) }
      return false
    }
    if (!ticket.pausedAt) return true
    const now = Date.parse(this.now())
    ticket.updatedAt = new Date(now - Math.max(0, Date.parse(ticket.pausedAt) - Date.parse(ticket.updatedAt))).toISOString()
    delete ticket.pausedAt
    this.repo.tickets.save(ticket)
    return true
  }
  /**
   * Whether the running Assignment still owes work: an Input the ticket holds for it, a delivery that failed, a report
   * it has not handed off yet, or an Input delivered after its last report. One that handed off its result owes nothing
   * while it waits for a later trigger: its Session is idle and holds no slot (`DshExecutor.running`), so an old ticket
   * update is waiting, not a stall. A dead mailbox is still caught once something is actually delivered to it, through
   * `delivery` or `undelivered`.
   */
  private owes(ticket: Ticket, running: Assignment): boolean {
    if (ticket.delivery || ticket.undelivered.length) return true
    const report = running.report
    if (!report || !HANDED_OFF.includes(report.state)) return true
    return !!running.deliveredAt && running.deliveredAt >= report.at
  }
  /** Marks the running Assignment of every open ticket failed when it still owes work and its worker stopped without a report for longer than STALE_MS. */
  healthCheck(): void {
    for (const ticket of this.repo.tickets.open()) {
      if (!this.pauseAware(ticket)) continue
      const running = runningAssignment(ticket)
      if (!running || !this.stale(ticket) || !this.owes(ticket, running)) continue
      try {
        this.report(ticket.id, { state: 'failed', code: STALE_WORKER,
          summary: `worker 超过 ${STALE_MS / 3_600_000} 小时没有活动，判为卡死（2026-11-20 健康检查）` })
      } catch {
        // The ticket may have ended between the list and the report; another pass reports nothing either.
      }
    }
  }
  /**
   * Records a worker status report on an open ticket's current assignment, updating `answers` and held automated inputs, and
   * ending the ticket when `dropped` or when `ready` and not waiting on followed threads (`followsDone`). A `ready`, `blocked`
   * or `failed` report wakes the ticket's review layer (`ticket.review`) instead of a person: only review may ask one.
   * @throws UserError for an unknown or ended ticket, an ended assignment, a question combined with a ready result or answer,
   * or a question/answer that names a message that is not a person's (the owner Session's reply counts) or did not reach the
   * ticket.
   */
  report(ticketId: string, report: WorkerReport): Ticket {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket)) throw new UserError('ticketEnded')
    if (report.question && (report.state === 'ready' || report.answers)) throw new UserError('questionWithResult')
    if (report.askedBy && !report.question) throw new UserError('askerWithoutQuestion')
    // 有资格的消息（`person`：人的话，或主人会话里那条回复）+ 需要 channel 的那一支 + 到达了这张工单。
    const reachesFromPerson = (id: string, channel: boolean) => {
      const trigger = this.repo.triggers.get(id)
      return !!trigger && person(trigger) && (!channel || !!trigger.channel) && this.reaches(ticket, trigger, false)
    }
    if (report.askedBy && !reachesFromPerson(report.askedBy, true)) throw new UserError('notAsker')
    if (report.answers && !reachesFromPerson(report.answers, false)) throw new UserError('notAnswerable')
    const assignment = runningAssignment(ticket) ?? latestAssignment(ticket)
    if (!assignment) throw new UserError('unknownAssignment')
    if (assignment.state === 'ended') throw new UserError('assignmentEnded')
    const at = this.now()
    // 维修工单只有执行中与完成两态（2026-12-06 主人定案）：`dropped` 会留下第三态。判定放在写入之前，报告的录音不会落库。
    if (report.state === 'dropped' && maintenanceTicket(ticket)) throw new UserError('maintenanceDropped')
    // 2026-11-16 主人定稿：worker 的 question 先交给 review（report 带上它，review 读后决定），
    // 不再直接生成 attention——否则每个「觉得有问题」的 worker 都把问题压到人工管线上，
    // 无人值守时整条链会堵死。人工通知只由 review 的 question 发起（见 tickets.review）。
    assignment.report = { state: report.state, summary: report.summary, at, ...(report.question ? { question: report.question } : {}),
      ...(report.by ? { by: report.by } : {}), ...(report.verification ? { verification: report.verification } : {}),
      ...(report.changedFiles === undefined ? {} : { changedFiles: report.changedFiles }), ...(report.code ? { code: report.code } : {}) }
    ticket.updatedAt = at
    if (report.answers && !ticket.answers?.includes(report.answers)) ticket.answers = [...ticket.answers ?? [], report.answers]
    if (report.answers) this.takeUp(ticketId, report.answers)
    if (report.state === 'blocked' || report.state === 'failed') ticket.undelivered = ticket.undelivered.filter(id => !automatic(ticket.inputs.find(input => input.id === id)))
    this.repo.tickets.save(ticket)
    // A dropped report ends the ticket as the close did; a ready report first goes to the review layer (a reviewer
    // Session) and ends only after its verdict — see `Engine.reviewResult`.
    // 2026-12-20：预结案之后关单权在 orchestrator，执行体的 dropped 报告不得替它结束工单（否则绕过关单裁决）。
    // 报告照常落库，工单留给 pending_close 的通知与 orchestrator 的裁决。
    const outcome = report.state === 'dropped' ? this.tickets.followsDone(ticket)?.outcome ?? 'dropped' : undefined
    if (outcome && !ticket.pendingClose) this.tickets.end(ticketId, 'executor', outcome, at)
    // 同类失败按稳定类别累计（见 `ProcessErrors`）：维修单不再只靠人读日志或巡检。维修单自己的失败报告已经直送
    // 开单的 orchestrator（`Runtime.relayMaintenance`），再计一次只会对同一次失败重复通知。
    if (report.state === 'failed' && report.code && !maintenanceTicket(ticket)) {
      this.emit('process.error', { code: report.code, detail: report.summary, ticketId, assignmentId: assignment.id, at })
    }
    // 2026-11-24 主人定稿：ready 之外，blocked/failed 也先交 review。此前只有 ready 唤醒 review，worker 报 blocked/failed
    // 时 review 毫不知情，`waitsForPerson` 直接把工单判成等人——遇阻就把活推给主人。review 收到后先判断能否自行解除
    // （换方法、缩范围、补前提、重派），确实只有主人能决定时才用 review_result 的 question 上报人工。
    // 报告若同时带 question，问题就写在报告里由 review 读，不再另发 ticket.question，免得同一份报告唤起两次。
    if (report.state === 'ready' || report.state === 'blocked' || report.state === 'failed') {
      this.emit('ticket.review', { ticketId, assignmentId: assignment.id, state: report.state, summary: report.summary, at,
        ...(report.by ? { by: report.by } : {}) })
    }
    // 2026-11-16 主人定稿：worker 的提问先交 review 决定（review 处理不了才问人），所以它唤的是 review，不是人工。
    else if (report.question) this.emit('ticket.question', { ticketId, assignmentId: assignment.id, question: report.question, at })
    return this.require(ticketId)
  }
  /** The ticket, while it is open and `assignmentId` runs it. */
  private running(ticketId: string, assignmentId: string): Ticket | undefined {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket)) return undefined
    // 蜂群模式下工单不启动 worker，没有 running 的 Assignment：投给 review 的输入认最新那一个。
    const held = this.policy().swarm ? latestAssignment(ticket) : runningAssignment(ticket)
    return held?.id === assignmentId ? ticket : undefined
  }
}
