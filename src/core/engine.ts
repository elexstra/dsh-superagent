/** The domain Engine: the single entry point of the core, and the role interfaces its callers receive. */
import { UserError } from './errors.ts'
import type { AnchorRequest } from './authority.ts'
import { isoTime, liveTicket } from './model.ts'
import type { ChannelRef, Decision, FollowupEntry, FollowupNeedsReply, FollowupVerdictInput, HoldRequest, PolicyEffect, ReopenReason, ThreadRef, Ticket, TicketOutcome, Trigger } from './model.ts'
import type { Candidate, Repositories } from './ports.ts'
import type { EngineOptions } from './part.ts'
import type { InterruptionCause } from './reasons.ts'
import { Assignments, type WorkerReport } from './assignments.ts'
import { Evals, type Outcome } from './evals.ts'
import { Intake, type ReceiveResult } from './intake.ts'
import { Replies, type Reply, type ReplyRequest } from './replies.ts'
import { Tickets } from './tickets.ts'

export type { EngineOptions } from './part.ts'
export type { WorkerReport } from './assignments.ts'
export type { Outcome } from './evals.ts'
export type { ReceiveResult } from './intake.ts'
export type { Reply, ReplyRequest } from './replies.ts'

/**
 * Single transactional entry point for mutating Triggers, Threads, Decisions, Tickets, and Assignments.
 * Coordinates Intake, Evals, Tickets, Assignments, and Replies inside synchronous repository transactions while queuing side
 * effects through ports. Callers receive role-scoped `Pick` interfaces rather than the full engine.
 */
export class Engine {
  private readonly repo: Repositories
  private readonly replies: Replies
  private readonly tickets: Tickets
  private readonly assignments: Assignments
  private readonly evals: Evals
  private readonly intake: Intake
  constructor(private readonly options: EngineOptions) {
    this.repo = options.repo
    this.replies = new Replies(options)
    this.tickets = new Tickets(options, this.replies)
    this.assignments = new Assignments(options, this.tickets, this.replies)
    this.evals = new Evals(options, this.tickets)
    this.intake = new Intake(options, this.tickets)
  }

  // Sources

  /**
   * A Source's request to take in a Trigger: store it once, fan it out to the tickets that subscribe to its Threads (to an
   * ended one only a person's message, which resumes it at once unless processing is paused, and to none a person stopped),
   * and queue it for Eval on its primary Thread unless a ticket's worker decides it (see `followupOwners`).
   * Triggers that arrive while an Eval of that Thread runs wait together for the next one.
   */
  receive(trigger: Trigger): ReceiveResult { return this.repo.atomic(() => this.intake.receive(trigger)) }
  /**
   * A review layer that cannot be reached asks a person instead (see `Tickets.askPerson`): the ticket carries the question
   * until a review pass or a person ends it, so a ready report never waits for a verdict that nobody will deliver.
   */
  attention(ticketId: string, question: string): void {
    this.repo.atomic(() => { this.tickets.askPerson(ticketId, question) })
  }
  /** Clears an attention the ticket still carries after its contract settled; the reply Trigger is bound at turn/end. */
  settleAttention(ticketId: string, attentionId: string): Ticket {
    return this.repo.atomic(() => this.tickets.settleAttention(ticketId, attentionId))
  }
  /** Clears stale attention records a later blocked review round superseded (see `Tickets.settleStaleAttention`). */
  settleStaleAttention(): string[] {
    return this.repo.atomic(() => this.tickets.settleStaleAttention())
  }
  /**
   * Ask an open ticket's unanswered question for a person again once a full day passed since it last went out (see
   * `Tickets.attentionDue`), so a question nobody received does not leave the ticket waiting forever.
   */
  attentionDue(): void { this.repo.atomic(() => { this.tickets.attentionDue() }) }
  /**
   * The orchestrator decides a person must answer the question a review's blocked round recorded (see
   * `Tickets.raiseAttention`): the question becomes the ticket's attention, and the answer returns to review.
   */
  raiseAttention(ticketId: string): Ticket {
    return this.repo.atomic(() => this.tickets.raiseAttention(ticketId))
  }
  /**
   * A Source's request to make an open ticket follow one of its Threads, such as a pull request's, `own` when the ticket
   * opened it: the ticket subscribes to it, and a ready report ends it only once `followsDone` holds (see `Tickets.followsDone`).
   * @throws UserError when the ticket is unknown or has ended.
   */
  bindThread(ticketId: string, thread: ThreadRef, own: boolean): Ticket {
    return this.repo.atomic(() => this.tickets.bind(ticketId, thread, own))
  }
  /**
   * A Source's fact that a Thread closed, such as its pull request's merge, at the time it happened. An open ticket that
   * follows it ends once it is done with the Threads it follows, unless work resumed since the close has not finished, or
   * its worker took up a person's message the ticket decides after its latest report.
   */
  threadClosed(thread: ThreadRef, outcome: 'merged' | 'closed', at: string): void {
    // Normalize source timestamps (such as GitHub whole seconds) to canonical ISO form.
    this.repo.atomic(() => { this.tickets.threadClosed(thread, outcome, isoTime(at)) })
  }
  /**
   * A Source's poll round found a subscribed Thread with no live Ticket and no new Trigger within `IDLE_SUBSCRIPTION_MS`:
   * drop every ticket's Subscription to it with `reason`, so the Source stops polling a Thread nobody waits on. A message
   * there still reaches Eval, and a new Decision subscribes a ticket again.
   * @returns whether a Subscription was dropped.
   */
  dropIdleSubscriptions(thread: string, reason: string): boolean {
    return this.repo.atomic(() => this.tickets.dropSubscriptions(thread, 'executor', undefined, reason))
  }

  // The clock

  /**
   * Requeues overdue Evals up to `REQUEUES` times before recording `unavailable` (undelivered Evals never expire), starts the
   * Evals of Threads whose queued Triggers wait, and resumes ended tickets a person's message reached while processing was
   * paused. While processing is paused, nothing expires: each Eval in progress notes when the pause began, and its deadline
   * moves forward by the pause's length once processing resumes. Each Eval and each ticket update takes one transaction.
   */
  evaluateDue(): void {
    const policy = this.options.policy()
    for (const thread of this.repo.threads.active()) if (thread.evaluating) this.repo.atomic(() => { this.evals.due(thread, policy) })
    if (policy.paused) return
    for (const ticket of this.repo.tickets.active()) {
      if (!liveTicket(ticket) && ticket.undelivered.length) this.repo.atomic(() => { this.tickets.wake(ticket.id) })
    }
    for (const thread of this.repo.threads.active()) {
      if (thread.pending.length && !thread.evaluating) this.repo.atomic(() => { this.evals.start(thread.key, policy) })
    }
  }

  // The main Session

  /** The candidate of the Eval that holds a Trigger, as its assessor sees it; undefined while no Eval holds it. */
  candidate(triggerId: string): Candidate | undefined { return this.evals.candidate(triggerId) }
  /**
   * Decide a Trigger: the Eval that holds it, or a direct Eval of it alone when none does, such as a person's explicit
   * request the main Session routes. A proactive candidate is accepted only in `auto` mode with enabled rules its assessment
   * matched, and a Trigger that already started a ticket returns that ticket's Decision. An invalid stop is recorded as
   * `ignore`; one judged under an older Policy as `unavailable`.
   * @throws UserError when the Trigger is unknown or not admissible, `outcome.evalId` names an Eval that has finished, a
   * ticket's worker still decides the Trigger and the outcome is not a stop, or an inferred candidate is accepted outside `auto`
   * mode or without enabled matching rules.
   */
  decide(triggerId: string, outcome: Outcome): Decision { return this.repo.atomic(() => this.evals.decide(triggerId, outcome)) }
  /**
   * Attach a Trigger to a ticket that the message points at: the ticket follows the Trigger's Threads and receives it as an
   * Input with the routing note, and the Eval that holds the Trigger ends, since the ticket has it now; the other Triggers of
   * its batch wait for a fresh Eval. A note for an Input the worker already received goes out as a new Input, and so does a
   * message the ticket let go, read for context only, or had before it ended. An ended ticket resumes under its Mandate, at
   * once unless processing is paused.
   * @throws UserError for a ticket a person stopped, which withdrew its Mandate, or one whose Mandate the Policy no longer holds.
   */
  attach(ticketId: string, triggerId: string, note?: string): Ticket {
    return this.repo.atomic(() => {
      // A message this ticket's worker handed back is not its work: attached here, no worker would decide it, and it could not be handed back again.
      const handedBack = this.repo.triggers.disposition(triggerId)?.handbacks?.some(item => item.ticketId === ticketId)
      if (handedBack) throw new UserError('handedBackHere')
      const trigger = this.tickets.attachable(ticketId, triggerId)
      this.evals.withdraw(trigger)
      this.tickets.attach(ticketId, trigger, note)
      this.evals.routed(triggerId, ticketId)
      this.tickets.wake(ticketId)
      return this.repo.tickets.get(ticketId)!
    })
  }
  /**
   * Ask a running worker that waits in `waiting` state for its status; any other worker is left alone.
   * @returns whether the worker was asked.
   * @throws UserError when the ticket is unknown.
   */
  requestStatus(ticketId: string): boolean { return this.repo.atomic(() => this.tickets.requestStatus(ticketId)) }
  /**
   * Queue a message for the Channel its purpose names: an acknowledgement or an answer goes where the person's message was
   * written, attention where the message that raised the question was, else, like a result, to the conversation the ticket
   * started in. A message queued before is not queued again (see `Replies.reply`).
   * @throws UserError when the ticket or trigger is unknown or the purpose's rule refuses it, such as a result of a ticket that
   * is not ready, completed, merged, or dropped.
   */
  reply(request: ReplyRequest): Reply { return this.repo.atomic(() => this.replies.reply(request)) }

  // People, through the panel or the main Session

  /**
   * The assessor's card for an Eval went out to the main Session as message `card`; the Eval's deadline counts from when
   * that message enters the Session history, which `candidateSeen` reports.
   */
  candidateSent(evalId: string, card: string): void { this.repo.atomic(() => { this.evals.sent(evalId, card) }) }
  /** The main Session took the card `card` into its history at `at`: the Evals it carried count their deadline from then. */
  candidateSeen(card: string, at: string): void { this.repo.atomic(() => { this.evals.seen(card, at, this.options.policy()) }) }
  /** The card `card` can never reach the main Session, so its Evals are requeued within `REQUEUES` instead of waiting forever. */
  candidateLost(card: string): void { this.repo.atomic(() => { this.evals.lost(card) }) }
  /**
   * Queue a stored Trigger for a fresh Eval, such as a person's replay; returns false while an Eval holds it.
   * @throws UserError when the trigger is unknown.
   */
  reevaluate(triggerId: string): boolean { return this.repo.atomic(() => this.evals.reevaluate(triggerId)) }
  /**
   * A person dismisses the problem an unavailable Decision shows: the overview lists it no more.
   * @throws UserError for a Decision that is unknown or not unavailable.
   */
  dismiss(decisionId: string): Decision { return this.repo.atomic(() => this.evals.dismiss(decisionId)) }
  /**
   * Drop every ticket's Subscription to a Thread, until a new Decision subscribes one again.
   * @returns whether a Subscription was dropped.
   */
  unsubscribe(thread: string): boolean { return this.repo.atomic(() => this.tickets.dropSubscriptions(thread, 'person')) }
  /**
   * A person stops a ticket, which withdraws its Mandate: it ends and receives nothing more.
   * @throws UserError when the ticket is unknown.
   */
  stopTicket(ticketId: string, reason?: string): Ticket { return this.repo.atomic(() => this.tickets.stop(ticketId, reason)) }
  /**
   * A person retries a ticket whose worker reported failed or blocked (or whose input delivery failed): the stalled
   * Assignment ends and a new one starts under the same Mandate.
   * @throws UserError when the ticket is unknown, has ended, or is not retryable.
   */
  retryTicket(ticketId: string): Ticket { return this.repo.atomic(() => this.tickets.retry(ticketId)) }
  /**
   * The orchestrator interrupts a ticket's latest unfinished Assignment without ending the ticket (2026-12-21): its
   * worker or review turn, subagents and background jobs stop, the Trigger Inputs it never took up wait again, and the
   * ticket stays open for the next authorization. It never overrides a person's stop: an ended ticket is refused.
   * @throws UserError when the ticket is unknown, has ended, or has no unfinished Assignment.
   */
  interruptTicket(ticketId: string, reason?: string): Ticket { return this.repo.atomic(() => this.tickets.interrupt(ticketId, reason)) }
  /**
   * A delegate authorizes a ticket's next step in the person's place: the ticket resumes with `instruction` as its Input, so
   * the worker works on what was approved. A person's stop stays final. An instruction that claims a person confirmed or
   * authorized it needs `request`, the person's message it is anchored to (see `Tickets.authorize`). `toReview` hands the
   * instruction to the ticket's review layer first: the main Session's authorizations carry it, the review layer's own
   * dispatch does not. Reopening an ended ticket needs `reopenReason` (leftover / rework / recurrence, 2026-12-20), which
   * the ticket counts; the runtime restores its archived Sessions on the `ticket.resumed` this emits.
   * @throws UserError when the ticket is unknown, a person stopped it, it was revoked, a reopen names no reason, or a claim
   * of a person's approval has no anchor.
   */
  authorizeTicket(ticketId: string, instruction: string, request?: AnchorRequest, toReview = false, reopenReason?: ReopenReason,
    by: 'review' | 'orchestrator' | 'internal' = 'internal'): Ticket {
    return this.repo.atomic(() => this.tickets.authorize(ticketId, instruction, request, toReview, reopenReason, false, by))
  }
  /**
   * A review layer leaves an open ticket waiting where it is: the decision goes on the ticket as its `hold`, without an Input
   * to the worker, a new Assignment or an authorization (see `Tickets.hold`, 2026-12-09).
   * @throws UserError when the ticket is unknown or has ended.
   */
  hold(ticketId: string, reason: string, request: HoldRequest = {}): Ticket { return this.repo.atomic(() => this.tickets.hold(ticketId, reason, request)) }
  /**
   * Open the maintenance ticket for `code`, a class of runtime process errors that stopped the orchestrator working
   * `occurrences` times (see `Tickets.createMaintenance`, 2026-12-06 主人定案：维修工单的唯一用途).
   * @throws UserError when `occurrences` is below the threshold, or the ticket cannot be opened.
   */
  maintenanceTicket(code: string, detail: string, occurrences: number): Ticket {
    return this.repo.atomic(() => this.tickets.createMaintenance({ code, detail }, occurrences))
  }
  /**
   * Close a maintenance ticket once its repair holds, `recheck` being the re-check behind it, and record the out-of-scope
   * gaps found along the way as tagged `followups`, which ordinary follow-up tickets then take up (see `Tickets.closeMaintenance`).
   * @throws UserError when the ticket is unknown, not a maintenance ticket, its repair is not reported ready, or an entry
   * carries no tag, a tag outside the set, or the migration marker.
   */
  closeMaintenance(ticketId: string, recheck: string, followups?: readonly FollowupEntry[]): Ticket {
    return this.repo.atomic(() => this.tickets.closeMaintenance(ticketId, recheck, followups))
  }
  /**
   * Take up the follow-ups a ticket's review listed when it passed by opening a new ticket for them; the source ticket
   * stays ended, with its Sessions archived (see `Tickets.createFollowup`). `links` joins the tails of several finished
   * tickets in that one ticket, each lending the follow-ups nothing has taken up yet.
   * The chain's own depth bounds it: a layer past `FOLLOWUP_CHAIN_DEPTH` is not opened at all, and the call answers with a
   * `FollowupNeedsReply` instead — the items stay in the pool, and no reason opens them (2026-12-12 主人定稿第 6 条).
   * @throws UserError when the ticket is unknown, nothing is left to take up, it is still open, it has no execution
   * directory (a maintenance ticket among them), or a linked ticket is unknown or still open.
   */
  followupTicket(ticketId: string, followups: readonly string[], title?: string, links?: readonly string[]): Ticket | FollowupNeedsReply {
    return this.repo.atomic(() => this.tickets.createFollowup(ticketId, followups, title, links))
  }
  /**
   * 引擎每轮的聚合（2026-12-12 主人定稿第 3、5、7、9 条；2026-12-18 加了按来源）：同一来源有
   * `FOLLOWUP_SOURCE_AGGREGATE_SIZE` 条以上已判 confirmed 的未接手条目时收成一张，某个标签的跨来源池攒够
   * `FOLLOWUP_TAG_AGGREGATE_SIZE` 条时也收成一张，直接下发（见 `Tickets.aggregateFollowups`）。来源还有未判条目、或
   * 最后一次写还没过 `FOLLOWUP_AGGREGATE_SETTLE_MS` 时整张等着；满额优先于链深，所以聚合单可以突破
   * `FOLLOWUP_CHAIN_DEPTH`；不满额不开兜底单。
   * @returns the tickets it opened this pass.
   */
  aggregateFollowups(): Ticket[] { return this.repo.atomic(() => this.tickets.aggregateFollowups()) }
  /**
   * Decide against the follow-ups a ticket's review listed, without opening a ticket for them: the chain ends there. The
   * decision and its reason stay on the source ticket (see `Tickets.closeFollowups`).
   * @throws UserError when the ticket is unknown, lists no follow-up, is still open, or the call gives no reason.
   */
  closeFollowups(ticketId: string, followups: readonly string[] | undefined, reason: string): Ticket {
    return this.repo.atomic(() => this.tickets.closeFollowups(ticketId, followups, reason))
  }
  /**
   * The review layer's verdict on a ready report: pass ends the ticket (completed, or with the followed Threads'
   * outcome), fail resumes it with the reviewer's instruction as the worker's next Input. `followups` on a pass lists
   * the work the review found outside this ticket's mandate, each item with the tags it is filed under, which the ticket
   * records for a follow-up to take up.
   * `question` asks a person instead (attention), for the one case review cannot decide by itself, and must carry
   * `check`, the real-time re-check behind it (see `core/attention.ts`): a question without one, or one whose blocker
   * has cleared, is refused there. A failing instruction that claims a person confirmed it needs `request`, the
   * person's message it is anchored to, as `authorizeTicket` does.
   */
  reviewResult(ticketId: string, passed: boolean, instruction?: string, followups?: readonly FollowupEntry[], question?: string,
    check?: string, request?: AnchorRequest, by: 'review' | 'orchestrator' | 'internal' = 'internal'): Ticket {
    try {
      return this.repo.atomic(() => this.tickets.review(ticketId, passed, instruction, followups, question, check, request, by))
    } catch (error) {
      if (error instanceof UserError && error.code === 'swarmNotSettled') {
        this.tickets.recordCloseGuardRefusal(ticketId, 'review', String(error.values.blocking ?? ''))
      }
      throw error
    }
  }
  /**
   * Records the stamp gate's last word at ticket level and hands it to the orchestrator: the review stopped concluding,
   * and in the swarm its Assignment may already have ended, where a worker-style report has nowhere to go (see
   * `Tickets.reviewGateFailed`).
   */
  reviewGateFailed(ticketId: string, summary: string): Ticket { return this.repo.atomic(() => this.tickets.reviewGateFailed(ticketId, summary)) }
  /**
   * Re-emit `ticket.review_settled` for a stuck blocked ticket (no hold, no attention) so the orchestrator can pick it up
   * again. Idempotent in effect only by the caller's throttle; it does not change state.
   * @returns whether the event was emitted.
   */
  resubmitReviewSettled(ticketId: string): boolean { return this.repo.atomic(() => this.tickets.resubmitReviewSettled(ticketId)) }
  /**
   * The orchestrator's formal close of a review's pre-close (2026-12-20，工单 ba989c31）：工单真正结束、最终结案通知外发、
   * 会话归档。`outcome` 缺省用 review 预结案记下的结局，`reason` 缺省用它的交付摘要（见 `Tickets.close`）。
   * @throws UserError when the ticket is unknown, has no pre-close, or was revoked.
   */
  closeTicket(ticketId: string, outcome?: TicketOutcome, reason?: string): Ticket {
    try {
      return this.repo.atomic(() => this.tickets.close(ticketId, outcome, reason))
    } catch (error) {
      if (error instanceof UserError && error.code === 'swarmNotSettled') {
        this.tickets.recordCloseGuardRefusal(ticketId, 'close', String(error.values.blocking ?? ''))
      }
      throw error
    }
  }
  /**
   * The main Session's verdicts on the follow-ups a ticket's review listed: each item is confirmed into the pool, or kept
   * out as rejected, invalid or unverified (see `Tickets.verify`, 2026-12-07 主人定案：follow-up 是建单入口，进池前必须核过).
   * @throws UserError when the ticket is unknown, still open, names an item it does not list, or leaves a verdict unsourced.
   */
  verifyTicket(ticketId: string, verdicts: readonly FollowupVerdictInput[]): Ticket {
    return this.repo.atomic(() => this.tickets.verify(ticketId, verdicts))
  }
  /**
   * Revoke an ended ticket to a historical reference, its records kept and its evidence no longer checked: see
   * `Tickets.revoke`. `supersededBy` is the verified ticket its end contradicts.
   * @throws UserError when the ticket is unknown, still open, stopped by a person, or `supersededBy` has not passed.
   */
  revokeTicket(ticketId: string, reason: string, supersededBy?: string): Ticket {
    return this.repo.atomic(() => this.tickets.revoke(ticketId, reason, supersededBy))
  }

  // The Executor

  /**
   * The Executor's fact that an Assignment runs; the Inputs that wait for it go out.
   * @throws UserError when the ticket is unknown.
   */
  assignmentStarted(ticketId: string, assignmentId: string): void {
    this.repo.atomic(() => { this.assignments.started(ticketId, assignmentId) })
  }
  /**
   * The Executor's fact that Inputs reached the Assignment that runs the ticket, which clears a failed delivery. A fact about
   * an Assignment that no longer runs is dropped. Its worker reads each once its Session takes it into a step (`inputsRead`).
   */
  inputsDelivered(ticketId: string, assignmentId: string, inputIds: string[]): void {
    this.repo.atomic(() => { this.assignments.delivered(ticketId, assignmentId, inputIds) })
  }
  /**
   * The Executor's fact that the worker's Session of an open ticket took the messages that carried Inputs into a step, from
   * which its model reads them: a report or the end of a turn after that counts them as read at the ticket's end.
   * @throws UserError when the ticket is unknown.
   */
  inputsRead(ticketId: string, inputIds: string[]): void {
    this.repo.atomic(() => { this.assignments.read(ticketId, inputIds) })
  }
  /** The Executor's fact that a turn of the worker of the Assignment that runs the ticket ended, after a report too. */
  turnEnded(ticketId: string, assignmentId: string): void {
    this.repo.atomic(() => { this.assignments.turnEnded(ticketId, assignmentId) })
  }
  /** The Executor's fact that delivering Inputs to the Assignment that runs the ticket failed; the ticket shows it until a delivery succeeds. */
  deliveryFailed(ticketId: string, assignmentId: string, error: string): void {
    this.repo.atomic(() => { this.assignments.deliveryFailed(ticketId, assignmentId, error) })
  }
  /**
   * A worker's request, through its Executor, to mark a Thread attached to its ticket unrelated, for `reason`: only that
   * ticket's Subscription drops, until a new Decision subscribes it again.
   * @throws UserError when the ticket is unknown, or for the Thread the ticket started on, one a Source bound it to (such as
   * its pull request's), or one it does not follow.
   */
  markUnrelated(ticketId: string, thread: string, reason: string): void {
    this.repo.atomic(() => { this.tickets.markUnrelated(ticketId, thread, reason) })
  }
  /**
   * An Executor's Subscription to a Thread it found related, for context: see `Tickets.followForContext` and `Thread.context`.
   * @returns false when the ticket already follows the Thread.
   * @throws UserError when the ticket is unknown or has ended.
   */
  followForContext(ticketId: string, thread: ThreadRef): boolean {
    return this.repo.atomic(() => this.tickets.followForContext(ticketId, thread))
  }
  /**
   * A fact the main Session gives an open ticket's Executor: see `Tickets.note`.
   * @throws UserError when the ticket is unknown or has ended.
   */
  note(ticketId: string, text: string): Ticket { return this.repo.atomic(() => this.tickets.note(ticketId, text)) }
  /**
   * An Executor's hand-back of a message that reached its ticket but asks for more than it: see `Evals.handback`.
   * @returns whether it was queued for Eval: false while another ticket still decides it, and for one this ticket did not decide (see `Evals.handback`).
   * @throws UserError when the ticket or trigger is unknown, the trigger did not reach the ticket, or the ticket already handed it back.
   */
  handback(ticketId: string, triggerId: string, reason: string): boolean {
    return this.repo.atomic(() => this.evals.handback(ticketId, triggerId, reason))
  }
  /**
   * Record a report on an open ticket's current Assignment. A `ready`, `blocked` or `failed` report wakes the ticket's review
   * layer (`ticket.review`); its question, if any, stays on the report for review to judge and never asks a person on its own.
   * A `blocked` or `failed` report holds back automated inputs until a person or the review layer answers it. A `dropped`
   * report ends the ticket, and a `ready` report ends it: `completed` without followed Threads, else with the `followsDone`
   * outcome once `followsDone` holds.
   * @throws UserError for an unknown or ended ticket, an ended assignment, a question that comes with a ready result or an
   * answer, or a question or answer that names a message that is not a person's or did not reach the ticket.
   */
  report(ticketId: string, report: WorkerReport): Ticket { return this.repo.atomic(() => this.assignments.report(ticketId, report)) }
  /**
   * Handles an assignment that was running when the host restarted or dsh-superagent was reloaded inside it: restarts it with
   * the recovery note for `cause` unless its latest report is `waiting`, `ready`, `blocked`, or `failed` and no Input reached
   * its worker after that report, in which case it keeps its Session and state and gets the Inputs that wait for it.
   */
  assignmentInterrupted(ticketId: string, assignmentId: string, cause: InterruptionCause): void {
    this.repo.atomic(() => { this.assignments.interrupted(ticketId, assignmentId, cause) })
  }
  /** Marks running Assignments failed when their workers stopped without a report for long (see `Assignments.healthCheck`). */
  assignmentHealth(): void {
    this.repo.atomic(() => { this.assignments.healthCheck() })
  }

  // Settings

  /**
   * The Policy changed: each open ticket in `effects` is told how the change bears on it, and Evals in progress start again
   * under the new version.
   */
  policyChanged(from: string, to: string, effects: ReadonlyMap<string, PolicyEffect> = new Map()): void {
    this.repo.atomic(() => { this.tickets.policyChanged(from, to, effects); this.evals.policyChanged(from, to) })
  }
}

/** What Sources ask and tell the Engine. */
export type EngineForSources = Pick<Engine, 'receive' | 'bindThread' | 'threadClosed' | 'dropIdleSubscriptions'>
/** What the main Session asks of the Engine. */
export type EngineForMainSession = Pick<Engine, 'candidate' | 'candidateSeen' | 'decide' | 'attach' | 'reply' | 'raiseAttention' | 'settleAttention' | 'requestStatus' | 'note' | 'authorizeTicket' | 'hold' | 'followupTicket' | 'closeFollowups' | 'reviewResult' | 'maintenanceTicket' | 'closeMaintenance' | 'verifyTicket' | 'closeTicket' | 'revokeTicket' | 'interruptTicket'>
/** What people ask of the Engine, through the panel or the main Session. */
export type EngineForPeople = Pick<Engine, 'stopTicket' | 'retryTicket' | 'reevaluate' | 'unsubscribe' | 'dismiss'>
/** What Settings tells the Engine. */
export type EngineForSettings = Pick<Engine, 'policyChanged'>
/** What the Executor tells the Engine, and what its workers ask of it. */
export type EngineForExecutor = Pick<Engine, 'assignmentStarted' | 'inputsDelivered' | 'inputsRead' | 'turnEnded' | 'deliveryFailed'
  | 'assignmentInterrupted' | 'report' | 'markUnrelated' | 'handback' | 'followForContext' | 'reply' | 'resubmitReviewSettled'>
