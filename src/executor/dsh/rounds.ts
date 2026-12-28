/**
 * What a turn that ended owes the ticket: the worker and review idle handling, the pending review step and its
 * bounce text, the stamp gate and its give-up record.
 */

import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { key, latestAssignment, latestReport, liveTicket, maintenanceTicket, MISSING_STAMP, runningAssignment, waitsForPerson } from '../../core/index.ts'
import type { Assignment, Ticket } from '../../core/index.ts'
import { boardSummary } from '../../app/swarm.ts'
import { killJobs, runningJobs, untilQuiet } from '../background.ts'
import { BACKGROUND_LIMIT_MS, RESUME_INTERRUPT_LIMIT, REVIEW_STALL_REDRIVE_MS } from './constants.ts'
import { ExecutorDelivery } from './delivery.ts'
import { deliveryMode, reviewKey, reviewSessionId, workerSessionId } from './ids.ts'
import { STAMP_LIMIT, STAMP_TOOLS, type StampRole } from './stamps.ts'
import { abortedTurns, interrupted, resumeDeliveries, resumeRequestId, resumeText } from './turns.ts'
/** Review-turn, stamp-gate and report-idle handling for the DSH executor. */
export abstract class ExecutorRounds extends ExecutorDelivery {
  /** Tickets whose continuation is being delivered right now: a reload and a stall re-drive must not share one attempt. */
  private readonly delivering = new Set<string>()
  /**
   * The step a ticket's review layer still owes after a reload, or undefined when it owes none: what `pendingReview`
   * reads from the Store's marks, or else the continuation of a turn the reload cut off. A turn is cut off when the
   * durable history's last `turn/end` says `aborted` (the reload aborts the open turns it finds); a review whose turn
   * ended as turns do waited on purpose and is left alone, and so is one already woken after the abort, whose later
   * turn ended normally. A held ticket, or one waiting on a person, keeps waiting: only a person's answer is a step
   * there, as `pendingReview` judges.
   * @param why - 'reload' after a reload or restart, 'stall' for the periodic re-drive of a review nothing wakes any
   * more (see `stallReview`), 'interrupt' for the immediate continuation of an aborted review turn: only the
   * continuation text differs, the delivery is the same one.
   */
  protected async resumeReview(ticket: Ticket, why: 'reload' | 'stall' | 'interrupt' = 'reload'): Promise<void> {
    // 重载续接与周期重叫可能在同一毫秒里各走一条路进来（`resume()` 与蜂群 tick）：只让先到的投一投。否则两次各自算出
    // 的「已投次数」相同、拿到同一个 message id，投递层按 id 去重后留下的那一条文案不一定对得上来源。
    if (this.delivering.has(ticket.id)) return
    this.delivering.add(ticket.id)
    try { await this.deliverContinuation(ticket, why) } finally { this.delivering.delete(ticket.id) }
  }

  /** The continuation delivery itself, once no other one for this ticket is in flight (see `resumeReview`). */
  private async deliverContinuation(ticket: Ticket, why: 'reload' | 'stall' | 'interrupt'): Promise<void> {
    const reviewId = reviewSessionId(ticket.id)
    const agent = this.host.context.agents.get(reviewId as SessionId)
    const pendingStep = this.pendingReview(ticket)
    // 有后继的重载不取消正在跑的 review 轮次：它就是接着处理这张单的同一轮，不是被重载打断的那一轮；
    // 它收尾时新实例的 idle 处理照常接上。没人跑、且确实欠步或历史末尾 aborted 时才续接。
    if (agent && agent.status !== 'idle') return
    if (!pendingStep && !(agent && interrupted(agent))) return
    if ((pendingStep ?? 'continue') !== 'answer' && (ticket.hold || ticket.attention || waitsForPerson(ticket))) return
    // 没有 review 会话又不是欠结论：launch 的路子会建会话并投 review-start，这里不重复。
    if (!agent && pendingStep === 'dispatch') return
    const live = () => { const stored = this.host.store.tickets.get(ticket.id); return stored && liveTicket(stored) ? stored : undefined }
    // 会话不在（宿主重启后未加载、或已归档）时按 startReview 的 ensure 路子恢复；工单在期间结束就收手，
    // 已结束的工单由 `Sessions.ensure`/`prompt` 的门禁拒收并把归档放回，这里不把它当成失败。
    if (!agent && live()) {
      try { await this.ensureReview(ticket) } catch (error) { if (live()) throw error; return }
    }
    const current = this.host.context.agents.get(reviewId as SessionId)
    // ensure 期间有轮次起来（别的唤醒路径）：同上，不取消也不重投。
    if (current && current.status !== 'idle') return
    const stored = live()
    if (!stored || this.host.closing()) return
    const resume = current ?? this.host.context.agents.get(reviewId as SessionId)
    // 历史末尾的 aborted 才是这一轮欠续接的凭据（在它之前没有别的欠步时）。
    const step = pendingStep ?? (resume && interrupted(resume) ? 'continue' : undefined)
    if (!step) return
    // request id 带 stepOf 与已投次数：同一步的每次续接只投一次，工单移动后（新通知、新授权、新 hold）才是新的一步。
    // 2026-12-24（维修单 76cb7ae3，来源工单 3ad2c09d）：次数不再读历史末尾的 aborted 轮数——轮次以模型失败（429）结束时
    // 末尾不是 aborted，轮数回落到 0，下一次续接重建出第一次的 message id 被投递层按会话历史去重，此后再重载也叫不醒
    // review（09:16Z 的续接进过历史，09:28Z 失败后 10:27Z 的重载被吞，工单静默 2.3h）。改读「这一步已投过几次续接」本身
    // （`resumeDeliveries`）：每次续接都自成一投，重载与周期重叫都不会被自己吞掉。
    const stepAt = this.stepOf(stored)
    const attempt = resume ? resumeDeliveries(resume, stored.id, stepAt, step).count : 0
    const text = `${resumeText(step, stored, why, Date.now() - Date.parse(stored.updatedAt))}\n\n当前蜂群看板（重放自本单事件流）：\n${boardSummary(this.host.swarm.board(ticket.id).state, { expand: true, scheduler: this.host.swarm.state(ticket.id) })}`
    // 坏路由校验：重载恢复前若 review 仍钉着已冷却/已不在当前链的模型，先对齐到新链首位活模型再发消息。
    await this.alignSessionRoute(reviewId)
    await this.host.sessions.prompt(reviewId, resumeRequestId(stored.id, stepAt, step, attempt), text, deliveryMode(resume?.status))
  }

  /**
   * Re-drives a review that owes a step and nothing wakes any more (2026-12-24, ticket 3ad2c09d): its turn ended on a
   * model failure, so the durable history has no `aborted` tail for `resumeReview` to continue and no parked relay for
   * the swarm tick to re-deliver, while the board's own review requests are spent after `reviewAttempts`. The ticket then
   * goes silent until a maintenance probe files a repair, although the work is done and only a verdict is missing.
   *
   * The re-drive is the reload's own continuation, at most one per `REVIEW_STALL_REDRIVE_MS`: the gate is the last
   * delivered continuation (read back from the history), so a tick every 30 seconds cannot storm, and a reload cannot
   * swallow it either. Only a ticket nobody else waits on is re-driven: a hold, an attention or a person's answer keeps
   * waiting, exactly as `resumeReview` judges.
   */
  protected async stallReview(ticket: Ticket): Promise<void> {
    const reviewId = reviewSessionId(ticket.id)
    const agent = this.host.context.agents.get(reviewId as SessionId)
    if (!agent || agent.status !== 'idle' || this.host.closing()) return
    if (ticket.hold || ticket.attention || waitsForPerson(ticket)) return
    const step = this.pendingReview(ticket)
    if (!step) return
    const now = Date.now()
    // 对齐两路激活：review 自己刚有过活动（状态切换或工具调用）时，当场由 reviewIdle 的 stamp 门槛打回；
    // 这里的 stall 续接只接真正静默超过窗口的工单，避免同一轮结束被两个不同 message id 各叫醒一次。
    const lastActivity = this.swarmActivity.get(reviewId)
    if (lastActivity !== undefined && now - lastActivity < REVIEW_STALL_REDRIVE_MS) return
    if (!(now - Date.parse(ticket.updatedAt) >= REVIEW_STALL_REDRIVE_MS)) return
    const last = resumeDeliveries(agent, ticket.id, this.stepOf(ticket), step).lastAt
    if (last !== undefined && now - last < REVIEW_STALL_REDRIVE_MS) return
    if (!this.claimReviewWake(ticket.id, now, REVIEW_STALL_REDRIVE_MS)) return
    await this.resumeReview(ticket, 'stall')
  }

  protected async workerIdle(ticket: Ticket, idle: Assignment, agent: Agent): Promise<void> {
    await agent.whenIdle()
    // A turn that failed for a passing reason goes on after its backoff, which is no end of the turn.
    if (this.resuming.has(idle.id) || agent.status !== 'idle') return
    // A turn that ended as turns do starts the count of passing failures again.
    this.transient.delete(idle.id)
    // The ticket while the Assignment that went idle runs it.
    const live = () => {
      const stored = this.host.store.tickets.get(ticket.id)
      return stored && liveTicket(stored) && runningAssignment(stored)?.id === idle.id ? stored : undefined
    }
    // A worker whose last word was its result, a question (to review since 2026-11-16 主人定稿), or a blocked or failed
    // report handed off to its review layer; an Input delivered after that report is new work (2026-11-24：review 的
    // authorize 也算新工作，`waitsForPerson` 不再困住它).
    const handedOff = (stored: Ticket) => {
      const assignment = runningAssignment(stored), report = assignment?.report
      const since = !!assignment?.deliveredAt && !!report && assignment.deliveredAt >= report.at
      return ((report?.state === 'ready' || !!report?.question || !!stored.attention) && !since) || waitsForPerson(stored)
    }
    const before = live()
    if (!before || this.host.closing()) return
    // A turn a person started in the Session is the person's work, which goes on in the background as any turn's does.
    const report = runningAssignment(before)?.report, person = this.personal.get(ticket.id)
    // The worker read what reached it before a turn that ended: one it handed off with, or one whose background work ended.
    if (handedOff(before) && !(report && person && person > report.at)) {
      this.host.engine.turnEnded(ticket.id, idle.id)
      this.handOff(ticket.id, agent)
      return
    }
    // Its turn ends once nothing runs for it in the background, which holds its slot meanwhile: at most for the limit from
    // this idle, and until the worker runs again or the Assignment ends.
    this.settling.get(ticket.id)?.abort()
    const look = new AbortController(), limit = new AbortController()
    this.settling.set(ticket.id, look)
    const timer = setTimeout(() => { limit.abort() }, BACKGROUND_LIMIT_MS)
    timer.unref?.()
    let quiet: boolean
    const left = this.left.get(ticket.id)?.jobs
    try { quiet = await untilQuiet(this.host.context, agent, AbortSignal.any([this.host.lifetime, look.signal, limit.signal]), left) }
    finally { clearTimeout(timer); if (this.settling.get(ticket.id) === look) this.settling.delete(ticket.id) }
    const current = live()
    if (this.host.closing() || look.signal.aborted || (!quiet && !limit.signal.aborted) || !current || this.resuming.has(idle.id)) return
    if (quiet) this.host.engine.turnEnded(ticket.id, idle.id)
    let stopped = ''
    if (!quiet) {
      // Its shell jobs that ran past the limit are killed, which it is told at its next turn; its subagents, whose stop would
      // wake it, go on.
      const sessionId = workerSessionId(ticket.id), minutes = BACKGROUND_LIMIT_MS / 60_000
      const jobs = runningJobs(this.host.context, sessionId, left).map(job => job.name)
      if (jobs.length) {
        void this.background(killJobs(this.host.context, sessionId, 'The job ran past its limit', left))
        const note = `Your background jobs ran ${minutes} minutes after your turn ended and were killed: ${jobs.join(', ')}.`
        void this.background(this.host.sessions.prompt(sessionId, `killed:${jobs.join(',')}`, note, { inject: 'Background jobs killed' }))
      }
      stopped = jobs.length ? `Background jobs ran ${minutes} minutes after the worker's turn ended and were killed: ${jobs.join(', ')}.`
        : `Subagents still ran ${minutes} minutes after the worker's turn ended.`
    }
    // The worker may have reported while its turn ended; a blocked or failed report a person's message or the review
    // layer's instruction has lifted is stale.
    if (handedOff(current)) return
    const last = agent.session.snapshotEvents().filter(event => event.type === 'assistant/message').at(-1)
    const text = last?.type === 'assistant/message'
      ? last.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim() : ''
    const said = [text, stopped].filter(Boolean).join('\n\n')
    // A turn a person started in the Session answers the person, not the ticket chain, and keeps its waiting record
    // rather than talking the gate's words into their conversation; any other turn that ends without a successful
    // orchestrator_report call is sent back to stamp the ticket (2026-11-24 主人：不许靠自觉).
    const personTurn = !!person && (!report || person > report.at)
    if (personTurn) this.personal.delete(ticket.id)
    if (!personTurn && !this.stamped(workerSessionId(ticket.id), 'worker')) {
      // 维修单没有 review 层（2026-12-06 主人定案）：ready 直接交给开单的 orchestrator，也不提它用不了的 dropped。
      const handoff = maintenanceTicket(ticket)
        ? 'ready to hand the result to the orchestrator that opened it, blocked or failed with what stopped it'
        : 'ready to hand the result to review, blocked or failed with what stopped it, or dropped when the ticket needs nothing more'
      this.missed(current, workerSessionId(ticket.id), 'worker', `Call orchestrator_report now with one definite state: progress while the work goes on, ${handoff}. A turn that ends with words alone leaves the ticket with no state at all.`)
      return
    }
    this.host.store.atomic(() => {
      const before = latestReport(current)?.summary ?? ''
      // The waiting status stays inside the ticket chain; a quiet final after orchestrator_report is not a new status.
      this.host.engine.report(ticket.id, { state: 'waiting', summary: said || before })
    })
  }

  /**
   * Sends a review turn back when the ticket has a step waiting for the review layer and the turn got none of its tools
   * back without an error: the chain stops at a review that answers the worker in words it never delivers.
   */
  protected async reviewIdle(ticket: Ticket, agent: Agent): Promise<void> {
    await agent.whenIdle()
    if (agent.status !== 'idle' || this.host.closing()) return
    // A turn that failed for a passing reason goes on after its backoff, which is no end of the turn.
    if (this.resuming.has(reviewKey(ticket.id))) return
    // A turn that ended as turns do starts the count of passing failures again, and settles the re-pin it made.
    // 2026-11-25：此前 review 的 transient 计数按 ticket 累计、成功轮不清零，不同 step 的 429 共用一份预算。
    this.transient.delete(reviewKey(ticket.id)); this.repinned.delete(agent.id)
    this.rounds.set(ticket.id, (this.rounds.get(ticket.id) ?? 0) + 1)
    const stored = this.host.store.tickets.get(ticket.id)
    if (!stored || !liveTicket(stored)) return
    const step = this.pendingReview(stored)
    if (!step) {
      // Nothing is owed: an answer the ticket moved past is dropped, while a completion notice stays for `stepOf` and
      // the next resume.
      this.keepReviewDebt(ticket.id, { settled: this.reviewDebt(ticket.id).settled })
      return
    }
    if (this.stamped(agent.id, 'review')) return
    // 2026-12-19（维修单 a288f82a）：被 abort 的轮次不是 review 的选择。蜂群里它由 `resumeReview` 从落盘历史续接，
    // 门槛既不该记一次漏戳，也不该发那条误导性的打回；正常结束的轮次照旧过 2026-11-24 的硬门槛。
    // 非蜂群没有这条续接，照旧打回，免得工单卡死。
    if (this.swarm() && interrupted(agent)) {
      // 2026-12-27（快速断点续接）：review 轮次被中断时当场续接同一会话，不再静默等 10 分钟的 stall 重叫；
      // 同一 step 的快速续接次数由 RESUME_INTERRUPT_LIMIT 限住，之后交给 stall 节流。
      const attempts = resumeDeliveries(agent, stored.id, this.stepOf(stored), step).count
      if (attempts < RESUME_INTERRUPT_LIMIT) await this.resumeReview(stored, 'interrupt')
      return
    }
    this.missed(stored, agent.id, 'review', this.reviewText(step, stored))
  }

  /**
   * The step a ticket's review layer owes now, or undefined when nothing waits on it: dispatch a ticket that was never
   * authorized, judge a report the worker handed off, or turn a person's answer into the worker's next step. A review
   * that ended its turn with nothing waiting waited on purpose — with the hold it recorded, or on a step it already ended —
   * and is left alone.
   */
  private pendingReview(ticket: Ticket): 'dispatch' | 'verdict' | 'answer' | undefined {
    // Its attention outlives the answer it was raised for, until the review records one: the answer mark is only set for an
    // answer delivered to the review Session, so a cleared attention does not excuse it. The marks live in the Store, so
    // this judgment is the same before and after a reload of dsh-superagent (see `ExecutorReview`).
    const { answer, settled } = this.reviewDebt(ticket.id)
    if (answer && !(ticket.authorizedAt && ticket.authorizedAt > answer)) return 'answer'
    // 预结案已交：review 这一步已经给了结论，工单归 orchestrator 裁决（pendingClose）；
    // 执行体此后到齐的完成通知不再欠一个 verdict。否则门槛会打回已交卷的 review，
    // 而它唯一能盖章的无害工具 authorize 又会撤掉预结案（2026-12-23 工单 0db6d5b3）。
    if (ticket.pendingClose) return undefined
    if (!ticket.authorizedAt) return 'dispatch'
    // 蜂群里执行体的结果由宿主以完成通知送进 review 会话（source kind `subagent-settled`），工单不记那一步：通知在授权
    // 之后到过、且不是 review 已经落过 hold 或已给过结论的那一步，才欠一个 verdict。执行体还在跑的轮次不欠，它的通知会
    // 自己把 review 叫醒（2026-12-12，摘 7afd445 的门槛锚点）。
    // 2026-12-28（review-081e329e）：一个席位先交卷、别的席位还在跑时，review 结束本轮等它们是对这一步的选择——门槛不该
    // 拿先到的完成通知把它打回。最后一个席位收工的通知会再叫醒 review，那时席位不再活跃（`seatsActive` 为假），verdict 才欠。
    if (settled !== undefined && (!ticket.authorizedAt || ticket.authorizedAt <= settled)
      && (!ticket.hold || ticket.hold.at < settled)
      && !(this.swarm() && this.seatsActive(ticket))) return 'verdict'
    // A swarm ticket has no running worker Assignment: a review's own failed report lands on the latest pending one.
    // Without reading it here, the reload and stall re-drive could not see that the review still owes a verdict and the
    // ticket would sit silent after the review's model route failed (2026-12-24 5a9dfb4e).
    const latest = latestAssignment(ticket)
    const assignment = runningAssignment(ticket)
      ?? (this.swarm() && latest?.state === 'pending' && latest.report?.by === 'review' ? latest : undefined)
    const report = assignment?.report
    // An Input delivered after the report is new work the worker has not read yet, not a verdict waiting.
    if (!report || (!!assignment?.deliveredAt && assignment.deliveredAt >= report.at)) return undefined
    // The review layer recorded that it keeps waiting (2026-12-09): the report it decided on needs no verdict, while a later
    // report, authorization or person's answer moves the ticket on and is read as before.
    if (ticket.hold && ticket.hold.at >= report.at) return undefined
    return report.state === 'ready' || report.state === 'blocked' || report.state === 'failed' ? 'verdict' : undefined
  }

  /** What a review turn that ended without acting must do now, in the text sent back. */
  private reviewText(step: 'dispatch' | 'verdict' | 'answer', ticket: Ticket): string {
    // A person's answer is also the one case where "keep waiting" is a real decision: the hold is the orchestrator's to
    // record (2026-12-20), so the route is a blocked review with the suggested hold shape, never words alone.
    if (step === 'answer') return 'A person answered the ticket\'s question: call orchestrator_review_result with passed=false and the instruction the answer means; send_message only hands it to the executors and leaves this step open. 继续等：用 orchestrator_review_result 的 question+attention_check 标 blocked，由 orchestrator 落 hold（形态写法见派工词）；只回文字不算决策。'
    if (step === 'dispatch') {
      return 'The ticket has not been dispatched yet: call subagent to start the executors that do the work (one worktree each, no two on the same files), then end the turn. Analysing in words alone changes nothing for the ticket.'
    }
    const state = runningAssignment(ticket)?.report?.state ?? 'report'
    return `The worker's ${state} report has no verdict: call orchestrator_review_result (passed=true settles it for the orchestrator, passed=false sends the instruction back to the executors), or orchestrator_authorize if the work needs a different step; when something blocks your decision, call orchestrator_review_result with the question and its attention_check instead of answering in words alone.`
  }

  /** Whether the tools of a Session's ended turn hold one the Session's role must call before a turn ends, with a result that came back without an error. */
  private stamped(sessionId: string, role: StampRole): boolean {
    const called = this.turn.get(sessionId)
    return !!called && STAMP_TOOLS[role].some(name => called.has(name))
  }

  /**
   * Whether the step it is in is the one the gate already failed: its last word for that step, which no later turn of the
   * same step chases again, so a review that never calls its tools cannot bounce-loop on its own failure. The step must
   * still be the one the failure ended: a new report, a new Input or a new authorization moves `stepOf` on, which releases
   * it and counts afresh, so a ticket that moved on is never let through on the old failure.
   */
  protected gaveUp(ticket: Ticket, sessionId: string): boolean {
    const written = this.gate(sessionId).gated
    if (written === undefined) return false
    // 蜂群里普通工单没有 running 的 Assignment：结论性报告落在最新的那个 Assignment 上，用 `latestReport` 读它。
    const report = latestReport(ticket)
    if (report?.state === 'failed' && report.at === written.at && this.stepOf(ticket) === written.step) return true
    // 门槛终局也可能不写报告，而在工单上标 review blocked（ended 的 Assignment 落不了 failed，见 `missed`）：
    // 同一 step 里那条 blocked 就是它的最后一句话。
    if (ticket.reviewState?.state === 'blocked' && ticket.reviewState.at === written.at && this.stepOf(ticket) === written.step) return true
    // The step this failure ended is behind the ticket: the whole record is stale, so a reload reads nothing of it back.
    this.keepGate(sessionId, {})
    return false
  }

  /**
   * Sends a turn that ended without a successful stamping call back to stamp the ticket, at most `STAMP_LIMIT` times for one
   * step of it. A miss that passes silently is what 2026-11-24's hard gate forbids; the limit keeps a model that cannot handle
   * the tool from looping forever, and turning the last miss into a `failed` report keeps it visible instead of silent. That
   * report is the step's last word: `gaveUp` stops the next turn of the same step from chasing it again.
   */
  private missed(ticket: Ticket, sessionId: string, role: StampRole, text: string): void {
    if (this.gaveUp(ticket, sessionId)) return
    const record = this.gate(sessionId), stamp = this.stepOf(ticket), previous = record.misses
    const count = previous?.stamp === stamp ? previous.count + 1 : 1
    if (count > STAMP_LIMIT) {
      const summary = role + ' 连续 ' + count + ' 轮结束都没有成功调用 ' + STAMP_TOOLS[role].join(' / ') + '，门槛打回 ' + STAMP_LIMIT + ' 次后停在报告所属的这一轮（2026-11-24 上报门槛）'
      if (role === 'review' && !runningAssignment(ticket)) {
        // 蜂群里 review 常常跑在已经 ended 的 Assignment 上：worker 式 failed 报告没有活 Assignment 可落
        // （`Assignments.report` 抛 assignmentEnded），而且 review 自己的 failed 也不外传（`raiseReview`）。
        // 改走工单级出口：reviewState=blocked 加 ticket.review_settled 让 orchestrator 拿到决策，
        // 并在同一事务里记下门槛已放弃，同一 step 的下一轮不再追打。
        this.host.store.atomic(() => {
          const written = this.host.engine.reviewGateFailed(ticket.id, summary)
          const at = written.reviewState?.at
          this.keepGate(sessionId, at !== undefined ? { gated: { at, step: this.stepOf(written) } } : {})
        })
        return
      }
      // The gate's own failure is the review layer's, so `raiseReview` does not feed it back to the same Session (2026-12-09).
      this.failed(ticket.id, `${role} 连续 ${count} 轮结束都没有成功调用 ${STAMP_TOOLS[role].join(' / ')}，门槛打回 ${STAMP_LIMIT} 次后停在报告所属的这一轮（2026-11-24 上报门槛）`, role === 'review' ? 'review' : undefined, MISSING_STAMP)
      // The step the failure ends is named after it was written, since the report is part of the step, and only that step is
      // the gate's to give up on: `gaveUp` reads both off the ticket.
      const written = this.host.store.tickets.get(ticket.id)
      const at = written && latestReport(written)?.at
      this.keepGate(sessionId, written && at !== undefined ? { gated: { at, step: this.stepOf(written) } } : {})
      return
    }
    this.keepGate(sessionId, { ...record, misses: { stamp, count } })
    void this.background(this.host.sessions.prompt(sessionId, key('stamp', ticket.id, role, stamp, String(count)),
      `Your turn ended without a successful ${STAMP_TOOLS[role].join(' or ')} call, so the ticket has no state from it. ${text}`, 'queue'))
  }
}
