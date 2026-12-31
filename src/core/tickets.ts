/** Tickets: their lifecycle from an accept to their end, their Subscriptions and their Inputs. */
import { key } from './ids.ts'
import { UserError } from './errors.ts'
import { latestAssignment, liveMaintenance, liveTicket, MAINTENANCE_OCCURRENCES, person, readUntil, runningAssignment, settled, threadKey,
  waitsForPerson } from './model.ts'
import { REASONS } from './reasons.ts'
import { anchorOf, authorityInput, humanClaim, type AnchorRequest } from './authority.ts'
import type { Assignment, ChannelRef, Evaluation, Follow, FollowupEntry, FollowupNeedsReply, FollowupVerdictInput, HoldRequest, MaintenanceProblem, Mandate,
  PolicyEffect, ReopenReason, ThreadRef, Ticket, TicketEndBy, TicketInput, TicketOutcome, Trigger, TriggerDisposition } from './model.ts'
import type { AssessmentOutcome, DomainEvents } from './ports.ts'
import { EnginePart, type EngineOptions } from './part.ts'
import type { Replies } from './replies.ts'
import { canRetry, holdCovers, ticketIdMatches } from './stage.ts'
import { TicketAttention } from './tickets-attention.ts'
import { TicketClose } from './tickets-close.ts'
import { TicketFollowups } from './tickets-followups.ts'

const sameChannel = (a: ChannelRef, b: ChannelRef): boolean => JSON.stringify(a) === JSON.stringify(b)
/** Whether an Input is a message no person wrote, such as CI's, a bot's, or the main Session's note; the owner Session's reply counts as a person's (`person`). */
export const automatic = (input: TicketInput | undefined): boolean => input?.kind === 'note' || (input?.kind === 'trigger' && !person(input))
/**
 * Whether a ticket's worker read a Trigger Input before `until`, its latest report or turn end: its Session took the message
 * into a step before then. One delivered before reads were recorded counts as read once it reached the worker by then.
 */
const readBefore = (input: Extract<TicketInput, { kind: 'trigger' }>, until: string): boolean => input.readAt === undefined
  ? (input.deliveredAt && input.deliveredAt > input.at ? input.deliveredAt : input.at) <= until : !!input.readAt && input.readAt < until
const STATUS_REQUEST = 'Report the current ticket status with orchestrator_report. This is a status-only request: do not resume implementation or perform external actions.'

/** The maintenance worktree name's fixed first word, and the longest name the Executor's WorktreeNameSchema takes. */
const MAINTENANCE_WORKTREE = 'maintenance', WORKTREE_NAME_LIMIT = 32
/**
 * The worktree name a maintenance ticket's directory takes: `maintenance` plus the error class as up to three kebab words,
 * since the Executor validates a directory name as 1–4 short English words (at most 32 characters) and the class may
 * arrive in any script. A class that does not fit whole keeps its leading words and ends with a digest of the complete
 * code instead, so two classes that read alike (`session.*` all used to start `maintenance-maintenance-probe-session`)
 * still get different directories; the digest's six hex characters leave thirteen for those leading words.
 * 导出给 tests/maintenance.spec.ts 钉名字形状（同 STAMP_TOOLS 的先例）。
 */
export const maintenanceWorktree = (code: string): string => {
  const words = code.toLowerCase().replace(/[^a-z0-9]+/g, '-').split('-').filter(Boolean)
  // 名字本身已以 maintenance 开头，错误码的第一段再写一遍只是重复。
  if (words[0] === MAINTENANCE_WORKTREE) words.shift()
  const digest = key(code).slice(0, 6)
  if (!words.length) return [MAINTENANCE_WORKTREE, 'code', digest].join('-')
  const whole = [MAINTENANCE_WORKTREE, ...words.slice(0, 3)].join('-')
  if (words.length <= 3 && whole.length <= WORKTREE_NAME_LIMIT) return whole
  // 截断：前导词最多两个（加摘要仍不超过 WorktreeNameSchema 的四个词），最后一个词由完整 code 决定。
  const room = WORKTREE_NAME_LIMIT - MAINTENANCE_WORKTREE.length - 1 - 1 - digest.length
  const lead: string[] = []
  for (const word of words) {
    if (lead.length === 2 || [...lead, word].join('-').length > room) break
    lead.push(word)
  }
  if (!lead.length) lead.push(words[0]!.slice(0, room))
  return [MAINTENANCE_WORKTREE, ...lead, digest].join('-')
}

/**
 * Manages each ticket's lifecycle: creates the ticket for an accept decision with its Mandate, Subscriptions, and first
 * Assignment, binds and attaches Threads, adds Inputs, resumes, retries, restarts, and ends tickets, and drops Subscriptions.
 * Coordinates with Replies for the acknowledgement an accept carries and with Executor to start, deliver to, and stop
 * assignments. Intake, Evals, Assignments, and Engine delegate ticket and subscription mutations here. The follow-up,
 * attention and review/close lifecycles are composition delegates in `tickets-followups.ts`, `tickets-attention.ts` and
 * `tickets-close.ts`.
 */
export class Tickets extends EnginePart {
  /** Follow-up ticket creation, aggregation and closing (composition delegate). */
  private readonly followups: TicketFollowups

  /** Attention lifecycle: a person's question, its re-asks and its settlement (composition delegate). */
  private readonly attentionState: TicketAttention

  /** The review, close, verification and revocation lifecycle (composition delegate). */
  private readonly closeState: TicketClose

  constructor(options: EngineOptions, private readonly replies: Replies) {
    super(options)
    const now = (): string => this.now()
    const require = (ticketId: string): Ticket => this.require(ticketId)
    const emit = <K extends keyof DomainEvents>(type: K, data: DomainEvents[K]): void => this.emit(type, data)
    const authorize = (ticketId: string, instruction: string, request?: AnchorRequest, toReview?: boolean, reopenReason?: ReopenReason,
      internal?: boolean, by?: 'review' | 'orchestrator' | 'internal'): Ticket =>
      this.authorize(ticketId, instruction, request, toReview, reopenReason, internal, by)
    this.followups = new TicketFollowups({ repo: options.repo, now, policy: () => this.policy(), require, emit,
      addInput: (ticket, input) => this.addInput(ticket, input), authorize, open: ticket => this.open(ticket),
      prepareFollowup: options.prepareFollowup })
    this.attentionState = new TicketAttention({ repo: options.repo, replies: this.replies, now, require, emit })
    this.closeState = new TicketClose({ repo: options.repo, options: this.options, replies: this.replies, now, require, emit,
      followsDone: ticket => this.followsDone(ticket), authorize,
      end: (ticketId, by, outcome, at, reason) => this.end(ticketId, by, outcome, at, reason) })
  }

  /**
   * Create the ticket an accept decided, under `mandate`, with the Channels and Threads of the Eval's Triggers, its first
   * Assignment, and the acknowledgement the accept carries, and queue its launch. Its origin is the admissible Trigger that
   * gave the Eval its strength, or the Eval's last Trigger for an Eval recorded before `primary` existed; a maintenance
   * ticket carries the error Trigger `createMaintenance` stored for it.
   */
  create(id: string, decisionId: string, mandate: Mandate, evaluation: Pick<Evaluation, 'triggerIds' | 'primary'>,
    outcome: Extract<AssessmentOutcome, { kind: 'accept' }>, at: string): void {
    const { triggerIds } = evaluation
    // Fall back to the last trigger for Evals recorded before `primary` existed.
    const primary = evaluation.primary ? this.repo.triggers.get(evaluation.primary) : triggerIds.length ? this.repo.triggers.get(triggerIds.at(-1)!) : undefined
    const origin = { triggerId: primary?.id ?? triggerIds[0] ?? 'maintenance', triggerIds }
    let ticket: Ticket = { id, title: outcome.title, decisionId, mandate, channels: [], assignments: [], inputs: [], undelivered: [],
      createdAt: at, updatedAt: at, origin }
    for (const triggerId of triggerIds) {
      const channel = this.repo.triggers.get(triggerId)?.channel
      if (channel && !ticket.channels.some(item => sameChannel(item, channel))) ticket.channels.push(channel)
    }
    // An Execution says where a worker works: a started ticket gets one, which is also where a follow-up would sit.
    ticket = this.options.prepareTicket?.(ticket, outcome) ?? ticket
    // 这条消息回的是哪句话，也交给 worker：人说「按你说的做」时，「你说的」是上面那条 agent 回复，
    // worker 读不到它，就只能照自己的理解做——交流错层就出在这里。来源自己说它回的是哪条（session 的 reply id、
    // 飞书消息的 parent id），见 `replied`。
    const parent = primary ? this.replied(primary) : undefined
    if (parent?.text) {
      const input: TicketInput = { id: key('input', id, 'reply', parent.id), kind: 'text', text: `It replies to this message:\n${parent.text}`, at, by: 'internal' }
      ticket.inputs.push(input)
      ticket.undelivered = [input.id]
    }
    this.open(ticket, () => {
      for (const triggerId of triggerIds) for (const ref of this.repo.triggers.get(triggerId)?.threads ?? []) this.subscribe(id, ref)
      if (outcome.acknowledgement && primary) this.replies.acknowledgeAccepted(id, primary, outcome.acknowledgement)
    })
  }
  /**
   * Open the one kind of ticket the orchestrator opens for itself (2026-12-06 主人定案：维修工单的唯一用途): a ticket for
   * `problem`, a class of runtime process errors that stopped it working `occurrences` times, at least
   * `MAINTENANCE_OCCURRENCES` — fewer is an occasional anomaly, not a broken flow. It starts at once for the repair agent
   * that handles it outside the ordinary worker/review flow, and the orchestrator closes it with `closeMaintenance` once
   * the repair holds, so it has two states only, running and completed. One class has one ticket at a time: a repeat while
   * that ticket is still running returns it instead of opening a second one.
   * @throws UserError when `occurrences` is below the threshold.
   */
  createMaintenance(problem: MaintenanceProblem, occurrences: number): Ticket {
    if (occurrences < MAINTENANCE_OCCURRENCES) throw new UserError('maintenanceOccurrences', { limit: String(MAINTENANCE_OCCURRENCES) })
    const at = this.now()
    // 同一类错误只兑现一张正在跑的单（重试、同一轮里多调一次都算）；修完关单后再犯才是新的一轮，另开一张。
    const running = liveMaintenance(this.repo.tickets.list(), problem.code)
    if (running) return running
    const id = key('ticket', 'maintenance', problem.code, at)
    const decisionId = key('decision', 'maintenance', id)
    // 主人原话「以该错误为 trigger 创建维护工单」：这条错误本身入库成一条真 Trigger（source=maintenance、不是人发的、
    // 没有 IM channel），工单的 origin 与启动派工都指向它，完整错误详情留在这条记录里，可经 orchestrator_read 回查。
    const triggerId = key('trigger', 'maintenance', problem.code, at)
    const trigger: Trigger = {
      id: triggerId,
      source: 'maintenance',
      threads: [],
      actor: { source: 'maintenance', id: 'ops' },
      human: false,
      at,
      text: `流程错误 ${problem.code}（同类已发生 ${occurrences} 次）：${problem.detail}`,
      meta: { kind: 'maintenance', ticket: id, error_code: problem.code, occurrences, error_detail: problem.detail },
    }
    this.repo.triggers.save(trigger)
    const mandate: Mandate = {
      strength: 'explicit',
      policyVersion: this.policy().version,
      // 没有来源、也没有人的批准：唯一依据是这条流程错误本身（`Policy.revalidate` 认 `via`）。
      basis: { via: 'maintenance' },
      actor: { source: 'maintenance', id: 'ops' },
      scope: `维修：${problem.detail}`,
    }
    this.create(id, decisionId, mandate, { triggerIds: [triggerId], primary: triggerId },
      { kind: 'accept', title: `维修：${problem.detail.slice(0, 80)}`, scope: mandate.scope, reason: 'orchestrator 的维修单：同类流程错误',
        name: maintenanceWorktree(problem.code), workspace: 'maintenance' }, at)
    // `create` 已开单并排队派工，派工的 launch 在下一个效果窗口才读工单，这里紧接着把维修字段落库。
    const ticket = this.require(id)
    ticket.maintenance = { problem, occurrences, at }
    this.repo.tickets.save(ticket)
    return this.require(id)
  }

  /** Open a follow-up ticket for the work a ticket's review listed outside its mandate (see `TicketFollowups`). */
  createFollowup(sourceId: string, followups: readonly string[], title?: string, links?: readonly string[]): Ticket | FollowupNeedsReply {
    return this.followups.createFollowup(sourceId, followups, title, links)
  }

  /** Open every aggregate ticket a source or tag pool reached its threshold for (see `TicketFollowups`). */
  aggregateFollowups(): Ticket[] {
    return this.followups.aggregateFollowups()
  }

  /** Close the follow-ups a ticket's review listed instead of opening a ticket for them (see `TicketFollowups`). */
  closeFollowups(sourceId: string, followups?: readonly string[], reason?: string): Ticket {
    return this.followups.closeFollowups(sourceId, followups, reason)
  }

  /**
   * Subscribes an open ticket to `thread` and records it in `ticket.follows` (`own` when opened by the ticket).
   * @throws UserError when the ticket is unknown or has ended.
   */
  bind(ticketId: string, thread: ThreadRef, own: boolean): Ticket {
    if (!liveTicket(this.require(ticketId))) throw new UserError('ticketEnded')
    this.subscribe(ticketId, thread)
    const ticket = this.require(ticketId)
    const followed = threadKey(thread)
    const follow = ticket.follows?.find(item => item.thread === followed)
    // Re-binding a thread reopens it if previously closed; `own` remains true once set.
    if (follow) { follow.own ||= own; delete follow.closed } else ticket.follows = [...ticket.follows ?? [], { thread: followed, own }]
    ticket.updatedAt = this.now()
    this.repo.tickets.save(ticket)
    return ticket
  }
  /**
   * Record that a Thread open tickets follow closed. A ticket done with its Threads (see `followsDone`) ends here only while
   * its work has finished (see `unfinished`); one whose latest report is ready waits for the review layer's pass, which ends
   * it as the closed Threads did.
   */
  threadClosed(thread: ThreadRef, outcome: 'merged' | 'closed', at: string): void {
    const closed = threadKey(thread)
    for (const ticket of this.repo.tickets.open()) {
      const follow = ticket.follows?.find(item => item.thread === closed && !item.closed)
      if (!follow) continue
      follow.closed = { at, outcome }
      this.repo.tickets.save(ticket)
      // 2026-12-20：review 已交预结案的单只由 orchestrator 关（`close`），Thread 的结局先记着，不在这里抢先结束它。
      if (ticket.pendingClose) continue
      const done = this.followsDone(ticket)
      if (!done || this.unfinished(ticket, at)) continue
      this.end(ticket.id, 'executor', done.outcome, done.at)
    }
  }

  /** Ask a person the question a review could not settle (see `TicketAttention`). */
  askPerson(ticketId: string, question: string): void {
    this.attentionState.askPerson(ticketId, question)
  }

  /** Turn the blocked question of a ticket's review into its attention (see `TicketAttention`). */
  raiseAttention(ticketId: string): Ticket {
    return this.attentionState.raiseAttention(ticketId)
  }

  /** Ask an open ticket's unanswered question again once a full day passed since it last went out (see `TicketAttention`). */
  attentionDue(): void {
    this.attentionState.attentionDue()
  }

  /** Validate the ticket's current attention and clear it when its contract settles (see `TicketAttention`). */
  settleAttention(ticketId: string, attentionId: string): Ticket {
    return this.attentionState.settleAttention(ticketId, attentionId)
  }

  /** Clear a legacy attention a later blocked review round already superseded (see `TicketAttention`). */
  settleStaleAttention(): string[] {
    return this.attentionState.settleStaleAttention()
  }

  /** Re-emit the blocked review verdict for a stuck ticket (see `TicketAttention`). */
  resubmitReviewSettled(ticketId: string): boolean {
    return this.attentionState.resubmitReviewSettled(ticketId)
  }

  /**
   * How a ticket that follows Threads is done with them: once no Thread it opened (`own`) is still open, or, when it opened none,
   * once every one it follows closed. It ends as the latest close among those Threads did; undefined while it is not done.
   */
  followsDone(ticket: Ticket): Follow['closed'] {
    const follows = ticket.follows ?? []
    const own = follows.filter(item => item.own)
    const counted = own.length ? own : follows
    if (!counted.length || counted.some(item => !item.closed)) return undefined
    return counted.map(item => item.closed!).sort((a, b) => a.at.localeCompare(b.at)).at(-1)
  }
  /**
   * The Trigger to attach to a ticket, once the ticket may take it.
   * @throws UserError when the trigger or ticket is unknown, a ticket's worker still decides the trigger, a person stopped the ticket, or an ended ticket's Mandate no longer revalidates.
   */
  attachable(ticketId: string, triggerId: string): Trigger {
    const trigger = this.repo.triggers.get(triggerId)
    if (!trigger) throw new UserError('unknownTrigger')
    // A follow-up that reached a ticket goes elsewhere only once the workers that decide it hand it back.
    this.leftToWorkers(trigger)
    const current = this.require(ticketId)
    if (current.ended?.by === 'human') throw new UserError('ticketStopped')
    if (current.revoked) throw new UserError('ticketRevoked')
    if (!liveTicket(current) && !this.policy().revalidate(current.mandate)) throw new UserError('mandateRevoked')
    return trigger
  }
  /**
   * Subscribe a ticket to an attached Trigger's Threads and add the Trigger as an Input, with its note. The ticket's worker
   * then decides it, as it decides a message that reached the ticket on its own Thread; a worker that does not hold the
   * message as its ticket's takes it as a new Input, which wakes an ended ticket as any attached message does.
   */
  attach(ticketId: string, trigger: Trigger, note?: string): void {
    for (const ref of trigger.threads) this.subscribe(ticketId, ref)
    // A person's sending it to Eval, which routed it here, is over, and so is the ticket's reading it for context only.
    const current: TriggerDisposition = this.repo.triggers.disposition(trigger.id) ?? { fanout: [], at: this.now() }
    const { context, requeued, ...disposition } = current
    const followed = context?.filter(id => id !== ticketId)
    this.repo.triggers.saveDisposition(trigger.id, { ...disposition, fanout: [...new Set([...disposition.fanout, ticketId])],
      ...followed?.length ? { context: followed } : {} })
    const ticket = this.require(ticketId)
    const id = key('input', ticketId, 'trigger', trigger.id)
    const existing = ticket.inputs.find(input => input.id === id)
    const at = this.now()
    const input = (inputId: string): TicketInput => ({ id: inputId, kind: 'trigger', triggerId: trigger.id, at, ...(note ? { note } : {}),
      ...trigger.human ? { human: true } : {}, ...trigger.owner ? { owner: true } : {} })
    if (existing?.kind !== 'trigger') this.addInput(ticket, input(id))
    else if (note && ticket.undelivered.includes(id)) { existing.note = note; ticket.updatedAt = at; this.repo.tickets.save(ticket) }
    // A person sent it to Eval, or the ticket let it go before its worker took it up, read it for context only, or ended after
    // its worker had it, so the worker gets it again.
    else if (requeued || !current.fanout.includes(ticketId) || context?.includes(ticketId) || !liveTicket(ticket)) {
      this.addInput(ticket, input(key('input', ticketId, 'trigger', trigger.id, 'attached', at)))
    }
    // The worker has the message already, so the note comes with it again.
    else if (note) this.addInput(ticket, input(key('input', ticketId, 'trigger', trigger.id, 'note', note)))
    // 同样把「这条消息回的是哪一句」交给 worker，已开的工单也读得到「你说的」。父消息就是工单来源时 worker 早已读过，
    // 不再重复投。
    const parent = this.replied(trigger)
    if (parent?.text && parent.id !== ticket.origin.triggerId) this.addInput(ticket, { id: key('input', ticketId, 'reply', parent.id), kind: 'text', by: 'internal',
      text: `It replies to this message:\n${parent.text}`, at })
  }
  /**
   * Ask a running worker whose latest report is `waiting` for a status report; leaves any other ticket alone.
   * @returns whether the status request input was queued.
   * @throws UserError when the ticket is unknown.
   */
  requestStatus(ticketId: string): boolean {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket) || runningAssignment(ticket)?.report?.state !== 'waiting') return false
    this.addInput(ticket, { id: `status:${ticketId}:${ticket.updatedAt}`, kind: 'text', text: STATUS_REQUEST, at: this.now(), by: 'internal' })
    return true
  }
  /**
   * Stops a ticket on behalf of a human, ending any active assignments.
   * @throws UserError when the ticket is unknown.
   */
  stop(ticketId: string, reason?: string): Ticket {
    this.end(ticketId, 'human', 'stopped', this.now(), reason)
    return this.require(ticketId)
  }
  /**
   * Ends the stalled assignment of a retryable open ticket (`failed`, `blocked`, or failed input delivery) and starts a new one.
   * @throws UserError when the ticket is unknown or not retryable.
   */
  retry(ticketId: string): Ticket {
    const ticket = this.require(ticketId)
    const latest = latestAssignment(ticket)
    if (!canRetry(ticket) || !latest) throw new UserError('notRetryable')
    this.endAssignment(ticket, latest, 'retried')
    this.requeueUntaken(ticket, latest)
    const assignment = this.newAssignment(ticket)
    ticket.updatedAt = this.now()
    this.repo.tickets.save(ticket)
    this.options.executor.stop(ticket, latest, 'retried')
    this.options.executor.start(ticket, assignment)
    return ticket
  }
  /**
   * Ends the latest unfinished Assignment of an open ticket without ending the ticket (2026-12-21): the worker or review
   * turn and its subagents and background jobs stop, the Trigger Inputs it never took up go back to `undelivered`, and the
   * ticket stays open for the next authorization. A person's stop is never overridden: an ended ticket, one a person
   * stopped included, is refused as ended.
   * @throws UserError when the ticket is unknown, has ended, or has no unfinished Assignment.
   */
  interrupt(ticketId: string, reason?: string): Ticket {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket)) throw new UserError('ticketEnded')
    const latest = latestAssignment(ticket)
    if (!latest || latest.state === 'ended') throw new UserError('notInterruptible')
    const note = reason?.trim() || REASONS.interrupted
    this.endAssignment(ticket, latest, 'interrupted', note)
    this.requeueUntaken(ticket, latest)
    ticket.updatedAt = this.now()
    this.repo.tickets.save(ticket)
    this.options.executor.stop(ticket, latest, note)
    return this.require(ticketId)
  }
  /**
   * Drops a ticket's Subscription to a Thread its worker found unrelated, and hands back, with `reason`, the person's messages there that the ticket decides.
   * @throws UserError when the ticket is unknown, or `thread` is an origin thread, a bound `follows` thread, or not subscribed.
   */
  markUnrelated(ticketId: string, thread: string, reason: string): void {
    const ticket = this.require(ticketId)
    if (this.source(ticket)?.threads.some(ref => threadKey(ref) === thread)) throw new UserError('sourceThread')
    if (ticket.follows?.some(item => item.thread === thread)) throw new UserError('followedThread')
    if (!this.repo.threads.get(thread)?.subscriptions.includes(ticketId)) throw new UserError('notFollowing')
    this.dropSubscriptions(thread, 'executor', ticketId, reason)
    // Its worker found the Thread is not its ticket's: it hands back, with its reason, the person's messages there it decides.
    for (const trigger of this.triggersOf(ticket)) {
      if (trigger.threads.some(ref => threadKey(ref) === thread) && this.owners(trigger).includes(ticketId)) this.handBack(ticketId, trigger, reason)
    }
  }
  /**
   * Tell each open ticket a Policy change bears on how it does, oldest first, so their deliveries queue in the order they
   * were accepted; the others are left alone.
   */
  policyChanged(from: string, to: string, effects: ReadonlyMap<string, PolicyEffect>): void {
    const at = this.now()
    // Iterate tickets oldest first so deliveries queue in acceptance order.
    for (const ticket of this.repo.tickets.open().sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
      const effect = effects.get(ticket.id)
      // Include `at` in the input key so repeated transitions between the same policy versions still record a new input.
      if (effect) this.addInput(ticket, { id: key('input', ticket.id, 'policy', from, to, at), kind: 'policy-changed', from, to, at, effect })
    }
  }
  /**
   * Drop a Thread's Subscriptions, every ticket's or only `ticketId`'s, and say so; false when none dropped. A ticket that
   * followed the Thread follows it no more, so its close no longer ends the ticket. Each ticket keeps deciding the messages
   * it received from the Thread; one that read it for context no longer does.
   */
  dropSubscriptions(thread: string, by: 'person' | 'executor', ticketId?: string, reason?: string): boolean {
    const current = this.repo.threads.get(thread)
    const tickets = current?.subscriptions.filter(id => ticketId === undefined || id === ticketId) ?? []
    if (!current || !tickets.length) return false
    current.subscriptions = current.subscriptions.filter(id => !tickets.includes(id))
    // A ticket dropped from the Thread reads it for context no more.
    if (current.context?.some(id => tickets.includes(id))) current.context = current.context.filter(id => !tickets.includes(id))
    this.repo.threads.save(current)
    for (const id of tickets) {
      const ticket = this.repo.tickets.get(id)
      if (!ticket?.follows?.some(item => item.thread === thread)) continue
      const { follows: before, ...rest } = ticket
      const follows = before.filter(item => item.thread !== thread)
      this.repo.tickets.save(follows.length ? { ...rest, follows } : rest)
    }
    for (const id of tickets) this.emit('thread.unsubscribed', { threadKey: current.key, ticketId: id, by, ...(reason ? { reason } : {}) })
    return true
  }
  /**
   * Add an Input once (idempotently) and ask the Executor to deliver it, or to launch again a pending Assignment whose launch
   * failed once no person is waited for: a Policy change alone does not launch it again.
   */
  addInput(ticket: Ticket, input: TicketInput): void {
    if (ticket.inputs.some(existing => existing.id === input.id)) return
    ticket.inputs.push(input); ticket.updatedAt = this.now()
    // Hold back automated inputs while the worker is waiting on a person.
    const held = liveTicket(ticket) && automatic(input) && waitsForPerson(ticket)
    const latest = latestAssignment(ticket)
    // 2026-12-23（维修单 6d1fda14）：review 写过本轮状态（reworking / blocked / completed）后，它自己写下的 text
    // instruction 不再排进投递队列。蜂群里普通工单的输入都投给 review 层，不管最新 Assignment 是 running、pending
    // 还是 ended（decided / interrupted / completed），投回去都只让它自问自答一步（2026-12-23T05:05Z 实测）。
    // 首轮例外：没有 reviewState 时，review 的 authorize 指令是它领取工作的入口，必须投递（tests/review-gate-ended.spec.ts）。
    // 它仍作为工单记录留在 `inputs` 里；不留在 undelivered，是因为之后任何一次投递都会把它冲回 review；orchestrator
    // 的批复照旧投递（2026-12-21 的原意）。
    const selfInstruction = this.policy().swarm && input.kind === 'text' && input.by === 'review' && ticket.reviewState !== undefined
    if (!held && !selfInstruction) ticket.undelivered.push(input.id)
    this.repo.tickets.save(ticket)
    if (!liveTicket(ticket) || held) return
    const running = runningAssignment(ticket)
    // 2026-12-07 蜂群：review 层自己派发执行体时没有 worker 会话可投，输入直接交给 Executor 送到 review（见 `DshExecutor.deliverQueued`）。
    if (running) this.options.executor.deliver(ticket, running)
    else if (latest?.state === 'pending' && !waitsForPerson(ticket)) {
      if (this.policy().swarm) this.options.executor.deliver(ticket, latest)
      else this.options.executor.start(ticket, latest)
    }
    // 2026-12-21：蜂群里 orchestrator 批复后折叠成「已决」的 Assignment 仍是这条链的记录，新输入照样投给 review。
    // 2026-12-23：review 自己的 instruction 不排进队列（`selfInstruction`），这里投的是 orchestrator 的批复与其他输入。
    else if (this.policy().swarm && latest?.state === 'ended' && latest.endedReason === 'decided' && !waitsForPerson(ticket)) {
      this.options.executor.deliver(ticket, latest)
    }
  }
  /**
   * Resume an ended ticket under its unchanged Mandate when a person's message on one of its Threads waits for it: no Eval
   * and no Decision, since nothing new is authorized. One whose Mandate the current Policy no longer holds stays ended and
   * takes nothing (see `refuse`). While processing is paused the message waits, and the first pass after the pause resumes
   * the ticket under the Policy then. Reads the ticket afresh, so it is idempotent and leaves an already-resumed ticket alone.
   */
  wake(ticketId: string): void {
    const ticket = this.repo.tickets.get(ticketId)
    if (!ticket || liveTicket(ticket) || ticket.ended?.by === 'human' || ticket.revoked || !ticket.undelivered.length) return
    const policy = this.policy()
    if (policy.paused) return
    if (!policy.revalidate(ticket.mandate)) { this.refuse(ticket); return }
    // Only a person's message resumes an ended ticket — the owner Session's reply counts as one (`person`); bot/CI triggers
    // wait alongside inputs from before the ticket ended.
    const first = ticket.undelivered.map(id => ticket.inputs.find(input => input.id === id)).find(input => input?.kind === 'trigger' && (input.human || input.owner))
    if (first?.kind !== 'trigger') return
    const at = this.now()
    delete ticket.ended; ticket.updatedAt = at
    const assignment = this.newAssignment(ticket)
    // Prepend the resumed marker so it is delivered ahead of the waiting messages.
    const resumed: TicketInput = { id: key('input', ticket.id, 'resumed', first.triggerId), kind: 'resumed', triggerId: first.triggerId, at }
    ticket.inputs.push(resumed); ticket.undelivered.unshift(resumed.id)
    this.repo.tickets.save(ticket)
    this.options.executor.start(ticket, assignment)
    this.emit('ticket.resumed', { ticketId, triggerId: first.triggerId })
  }

  /** Close a maintenance ticket once its repair holds (see `TicketClose`). */
  closeMaintenance(ticketId: string, recheck: string, followups?: readonly FollowupEntry[]): Ticket {
    return this.closeState.closeMaintenance(ticketId, recheck, followups)
  }

  /** The review layer's verdict on a ready report (see `TicketClose`). */
  review(ticketId: string, passed: boolean, instruction?: string, followups?: readonly FollowupEntry[], question?: string,
    check?: string, request?: AnchorRequest, by: 'review' | 'orchestrator' | 'internal' = 'internal'): Ticket {
    return this.closeState.review(ticketId, passed, instruction, followups, question, check, request, by)
  }

  /** Record the stamp gate's own last word on a review (see `TicketClose`). */
  reviewGateFailed(ticketId: string, summary: string): Ticket {
    return this.closeState.reviewGateFailed(ticketId, summary)
  }

  /** Record a close-guard refusal after the failed transaction rolled back (see `TicketClose`). */
  recordCloseGuardRefusal(ticketId: string, entry: 'review' | 'close', blocking: string): void {
    this.closeState.recordCloseGuardRefusal(ticketId, entry, blocking)
  }

  /** The orchestrator's formal close of a review's pre-close (see `TicketClose`). */
  close(ticketId: string, outcome?: TicketOutcome, reason?: string): Ticket {
    return this.closeState.close(ticketId, outcome, reason)
  }

  /** The main Session's verdict on a ticket's follow-ups (see `TicketClose`). */
  verify(ticketId: string, verdicts: readonly FollowupVerdictInput[]): Ticket {
    return this.closeState.verify(ticketId, verdicts)
  }

  /** Revoke an ended ticket to a historical reference (see `TicketClose`). */
  revoke(ticketId: string, reason: string, supersededBy?: string): Ticket {
    return this.closeState.revoke(ticketId, reason, supersededBy)
  }

  /**
   * Resume an ended ticket on a delegated authorization, with `instruction` as the Input the next Assignment works from. A
   * delegate's approval is spoken, never a person's message, so it cannot reach the ticket through `wake`; this is the way
   * it arrives. A ticket still open takes the instruction as an Input instead, and one a person stopped takes nothing.
   * `toReview` marks the instruction as the review layer's to read first (a failed check that still owes a source sends its
   * fix that way), so the Executor hands it to the review Session rather than the worker (see `TicketInput`). On a ticket
   * whose review submitted a pre-close it also withdraws that pre-close (2026-12-20)：退回续收尾，工单不归档。
   * Reopening an ended ticket needs `reopenReason` (收尾遗漏 / 验收返工 / 复测复发), counts on `Ticket.reopen`, and emits
   * `ticket.resumed` so the runtime restores the archived Sessions and the swarm scheduling.
   * @throws UserError when the ticket is unknown, a person stopped it, it was revoked, a reopen names no reason, or a
   * reason is given for a ticket that has not ended.
   */
  authorize(ticketId: string, instruction: string, request?: AnchorRequest, toReview = false, reopenReason?: ReopenReason,
    internal = false, by: 'review' | 'orchestrator' | 'internal' = 'internal'): Ticket {
    const ticket = this.require(ticketId)
    if (ticket.ended?.by === 'human' && ticket.ended.outcome === 'stopped') throw new UserError('ticketStopped')
    // 注销是终态：那张单只是历史参考，重新开工要另开一张（见 `revoke`）。
    if (ticket.revoked) throw new UserError('ticketRevoked')
    // 人令溯源（工单 2071a2083）：指令若把人抬出来当依据（人已确认/批准/授权，或人要求/让我/要/需要/决定/交代），就必须带一条人的原话锚点。没有锚点的声称不落成
    // worker 的下一步；有锚点就把来源（哪条 trigger、原话摘录、谁转述）写进 Input，worker 与 review 都读得到依据。
    if (humanClaim(instruction) && !request) throw new UserError('authorityAnchor')
    const anchor = request ? anchorOf(ticket, this.repo.triggers.get(request.triggerId), request.by,
      key => this.repo.threads.get(key)) : undefined
    const at = this.now()
    // Recorded before either branch saves the ticket: `startReview` only lets a queued launch through once this is set.
    ticket.authorizedAt = at
    const { id, repeated } = this.authorization(ticket, instruction, at)
    const anchored = anchor ? authorityInput(ticket.id, anchor, at) : undefined
    if (liveTicket(ticket)) {
      // 重开原因只属于一次真正的重开：在办的单给它是误用，不当成静默忽略。
      if (reopenReason) throw new UserError('reopenLive')
      // 2026-12-20：任何授权都是新的一步，待关单的预结案不再描述这张单，退回续收尾时就此作废。
      // toReview 的指令还要送回 review 层（orchestrator 的退回路径），工单从未结束，也就没有归档可恢复。
      if (ticket.pendingClose) {
        delete ticket.pendingClose
        ticket.updatedAt = at
        this.repo.tickets.save(ticket)
      }
      // 授权就是恢复执行：旧 hold 到此为止，下一次挂起重新起算 sinceAt（2026-12-20）。
      if (ticket.hold) {
        delete ticket.hold
        ticket.updatedAt = at
        this.repo.tickets.save(ticket)
      }
      // A person's answer, or a review's continuation, supersedes the current question. Clear the old attention here:
      // leaving it mounted used to hide the next blocked question and keep a resolved question on the board forever.
      if (ticket.attention) {
        const stale = ticket.attention
        delete ticket.attention
        this.replies.withdrawAttention(stale)
        ticket.updatedAt = at
        this.repo.tickets.save(ticket)
      }
      // 2026-12-26（维修单 7e9a7600）：orchestrator / internal 授权是新的一步，旧 reviewState（尤其 gate-blocked / review-blocked）
      // 到此为止，不能留在工单上让 review 看起来仍 blocked。review 自己的 authorize（by=review）不清：selfInstruction 守卫
      // 依赖 reviewState 非空来阻止 swarm 里 review 指令自投回 review 会话（tests/swarm-review.spec.ts:196-208）。
      if (ticket.reviewState && by !== 'review') {
        delete ticket.reviewState
        ticket.updatedAt = at
        this.repo.tickets.save(ticket)
      }
      // 2026-12-21（主人口径）：orchestrator 批复（这条授权）之后，上一段的等待态到此已决——pending 的 Assignment
      // 一并折叠成历史，不再按「排队等口子」显示或拦路；再次激活（新的授权 / 输入 / 重开）由那条路自己建新的记录。
      const waiting = this.policy().swarm ? ticket.assignments.filter(assignment => assignment.state === 'pending') : []
      if (waiting.length) {
        for (const assignment of waiting) { assignment.state = 'ended'; assignment.endedAt = at; assignment.endedReason = 'decided' }
        ticket.updatedAt = at
        this.repo.tickets.save(ticket)
      }
      // 2026-12-21：中断结束的那段 Assignment 是历史，工单仍开着：授权是下一段工作，给它一个新的 Assignment 接住
      // 这条指令。interrupted 不是 `decided`，`addInput` 不会把它投给任何人，指令会永远留在 undelivered。
      const interrupted = latestAssignment(ticket)
      if (interrupted?.state === 'ended' && interrupted.endedReason === 'interrupted') {
        const assignment = this.newAssignment(ticket)
        ticket.updatedAt = at
        this.repo.tickets.save(ticket)
        // 同一句授权还在等投递时 `addInput` 不重复记录、也不投递：这一段工作由这里接手（与它的 pending 分支同一做法）。
        if (repeated) {
          if (this.policy().swarm) this.options.executor.deliver(ticket, assignment)
          else this.options.executor.start(ticket, assignment)
        }
      }
      // 上一条 authorize 还在等投递：同一句再调用一次是重试，不新增记录（见 `authorization`）。
      if (!repeated) {
        if (anchored) this.addInput(ticket, anchored)
        this.addInput(ticket, { id, kind: 'text', text: instruction, at, by, ...(toReview ? { toReview: true } : {}) })
      }
      return this.require(ticketId)
    }
    // A resumed ticket works under the Policy as it is now, as `wake` requires.
    if (!this.policy().revalidate(ticket.mandate)) throw new UserError('mandateRevoked')
    // 重开必须有明确原因（2026-12-20）：没有原因就不是「同一张单继续」，而是新需求，应当另开新单。
    // `internal` 是引擎自己的续做（follow-up 并单），不是一次重开：它不记原因与次数，护栏只管外部重开入口。
    if (!reopenReason && !internal) throw new UserError('reopenReason')
    // 次数护栏：超过 REOPEN_LIMIT 不再拦（工具答复会告警），但记录必须留全，让人看到这张单被重开了几次。
    if (reopenReason) ticket.reopen = { count: (ticket.reopen?.count ?? 0) + 1, at, reason: reopenReason }
    delete ticket.ended
    ticket.undelivered = []
    // 重开就是恢复执行：旧 hold 到此为止（2026-12-20）。
    delete ticket.hold
    ticket.updatedAt = at
    const assignment = this.newAssignment(ticket)
    // 同一句已记过（worker 读过它、工单又结束了）：这次是再授权，把那条 Input 再投一次，记录不重复。
    const known = ticket.inputs.find(item => item.id === id)
    const input: TicketInput = known ?? { id, kind: 'text', text: instruction, at, by }
    if (toReview && input.kind === 'text') input.toReview = true
    // 锚点排在指令之前：worker 先读到授权来源，再读被授权的下一步。
    if (anchored && !ticket.inputs.some(item => item.id === anchored.id)) { ticket.inputs.push(anchored); ticket.undelivered.push(anchored.id) }
    if (!known) ticket.inputs.push(input)
    ticket.undelivered.push(input.id)
    this.repo.tickets.save(ticket)
    this.options.executor.start(ticket, assignment)
    // 复活必须补发 resumed（2026-12-20）：runtime 据此 restoreTicket 恢复归档会话，蜂群据此重建看板与调度。
    // 此前只有 `wake` 发，authorize 复活了单却不通知，归档会话与蜂群状态都停在旧处。
    this.emit('ticket.resumed', { ticketId, ...(reopenReason ? { reopened: { reason: reopenReason, count: ticket.reopen!.count } } : {}) })
    return this.require(ticketId)
  }
  /**
   * The Input id authorizing `instruction` takes, and whether it repeats an authorization still waiting for delivery. The
   * id names the instruction alone, so a call retried before the worker took the last one adds nothing (`repeated`). Once
   * the worker took it, the same words authorize again — a review may fail a ticket on the same words twice — under an id
   * of their own.
   */
  private authorization(ticket: Ticket, instruction: string, at: string): { id: string; repeated: boolean } {
    const text = instruction.trim()
    const id = key('input', ticket.id, 'authorize', text)
    if (!ticket.inputs.some(input => input.id === id)) return { id, repeated: false }
    return ticket.undelivered.includes(id) ? { id, repeated: true } : { id: key('input', ticket.id, 'authorize', text, at), repeated: false }
  }
  /** The Triggers of a ticket's trigger Inputs, or of those of them whose Input ids are `ids`. */
  private triggersOf(ticket: Ticket, ids?: readonly string[]): Trigger[] {
    return ticket.inputs.flatMap(input => input.kind === 'trigger' && (!ids || ids.includes(input.id))
      ? this.repo.triggers.get(input.triggerId) ?? [] : [])
  }
  /**
   * Whether a ticket's worker took a person's message up, by acknowledging or answering it. A message acknowledged before
   * acknowledgements were recorded on it has only the acknowledgement's message in the outbox.
   */
  private takenUp(ticket: Ticket, trigger: Trigger): boolean {
    const acked = this.repo.triggers.disposition(trigger.id)?.acked
    return acked ? acked.includes(ticket.id) : this.options.outbox.status(key('ack', trigger.id)) !== undefined
  }
  /** The person's messages among a ticket's Inputs `ids` that it decides and its worker did not take up. */
  private untaken(ticket: Ticket, ids: readonly string[]): Trigger[] {
    return this.triggersOf(ticket, ids).filter(trigger => this.owners(trigger).includes(ticket.id) && !this.takenUp(ticket, trigger))
  }
  /**
   * A ticket that ended, or cannot resume, lets go of the messages its worker never received, `waiting`, and of the person's
   * messages it decided but may not have taken up, `left`: it no longer counts as having reached them, and each of `left`
   * that no other ticket decides goes to Eval, as a person's message that reached no ticket does, unless a ticket took it
   * up, a Decision settled it, or it is the message a stop ended this ticket on.
   */
  private letGo(ticketId: string, waiting: readonly Trigger[], left: readonly Trigger[]): void {
    for (const trigger of [...waiting, ...left]) {
      const disposition = this.repo.triggers.disposition(trigger.id)
      if (disposition?.fanout.includes(ticketId)) {
        this.repo.triggers.saveDisposition(trigger.id, { ...disposition, fanout: disposition.fanout.filter(id => id !== ticketId) })
      }
    }
    for (const trigger of left) {
      const disposition = this.repo.triggers.disposition(trigger.id)
      const decision = disposition?.decisionId ? this.repo.decisions.get(disposition.decisionId) : undefined
      // The main Session that stopped this ticket on the message decides the rest of it itself, unless a ticket handed it back.
      const stopped = decision?.kind === 'stop' && decision.ticketId === ticketId && !disposition?.handbacks?.length
      const decided = !!decision && (settled(decision) || stopped)
      if (!this.owners(trigger).length && !disposition?.acked?.length && !decided) this.queueForEval(trigger)
    }
  }
  /** An ended ticket that cannot resume takes none of the messages that waited for it (see `letGo`). */
  private refuse(ticket: Ticket): void {
    const waiting = this.triggersOf(ticket, ticket.undelivered), left = this.untaken(ticket, ticket.undelivered)
    ticket.undelivered = []
    this.repo.tickets.save(ticket)
    this.letGo(ticket.id, waiting, left)
  }
  /** Replace a ticket's running Assignment with a new one that receives `note` first, and queue it for launch. */
  restart(ticket: Ticket, running: Assignment, reason: string, note: string): void {
    this.endAssignment(ticket, running, reason)
    this.requeueUntaken(ticket, running)
    const assignment = this.newAssignment(ticket)
    const at = this.now()
    const input: TicketInput = { id: key('input', ticket.id, 'restart', assignment.id), kind: 'text', text: note, at, by: 'internal' }
    ticket.inputs.push(input); ticket.undelivered.push(input.id); ticket.updatedAt = at
    this.repo.tickets.save(ticket)
    this.options.executor.start(ticket, assignment)
  }
  /**
   * Put back, ahead of what waits, the Trigger Inputs delivered to `replaced` that no step of its worker took: a cancel may
   * have dropped them, or a step that claimed them was cut off, and the new Assignment's launch takes a copy still waiting
   * in the Session out, so its delivery is the only one. An earlier end let go of what earlier Assignments left.
   */
  private requeueUntaken(ticket: Ticket, replaced: Assignment): void {
    const untaken = ticket.inputs.filter(input => input.kind === 'trigger' && input.readAt === null && input.deliveredTo === replaced.id
      && !ticket.undelivered.includes(input.id))
    ticket.undelivered.unshift(...untaken.map(input => input.id))
  }
  /**
   * End a ticket with its outcome. `at` records when the ending fact happened, such as a PR merge, and `reason` says
   * why in words, by default the outcome. The ticket lets go (see `letGo`) of the messages its worker never received, and of
   * the person's messages it decides that its worker did not read before its latest report or turn end, the report that
   * ends the ticket included (see `readBefore`), and neither acknowledged, answered nor handed back: one may have come while
   * the worker wrote the report that ends the ticket, or after its turn ended, and either way it can no longer hand it back.
   */
  end(ticketId: string, by: TicketEndBy, outcome: TicketOutcome, at = this.now(), reason?: string): void {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket)) return
    const stopping = ticket.assignments.filter(assignment => assignment.state !== 'ended')
    const why = reason && reason !== outcome ? { reason } : {}
    const until = readUntil(ticket)
    const waiting = this.triggersOf(ticket, ticket.undelivered)
    const left = this.untaken(ticket, ticket.inputs.flatMap(input => input.kind === 'trigger'
      && (!readBefore(input, until) || ticket.undelivered.includes(input.id)) ? [input.id] : []))
    // An end dated earlier, such as a PR's merge, does not move the ticket's last change back.
    ticket.ended = { at, by, outcome, ...why }; ticket.undelivered = []; ticket.updatedAt = this.now()
    // 预结案随结束一起了结：正式关单读完了它的结局与摘要，人工停止也不再留着待关单的记录。
    delete ticket.pendingClose
    delete ticket.attention; delete ticket.delivery
    // The Assignments the end stops end with it; the ticket's end says why.
    for (const assignment of stopping) { assignment.state = 'ended'; assignment.endedAt = at }
    this.repo.tickets.save(ticket)
    this.letGo(ticketId, waiting, left)
    this.emit('ticket.ended', { ticketId, by, outcome, ...why, ...ticket.followups?.length ? { followups: ticket.followups } : {} })
    for (const assignment of stopping) this.options.executor.stop(ticket, assignment, reason ?? outcome)
  }
  /**
   * Whether a ticket's work has not finished at a close at `at`: its worker took up a person's message the ticket decides and
   * has not reported other than progress, or ended a turn, since its Session took that message into a step, or its latest
   * report is ready and the ticket still waits for the review layer's pass, or work resumed after the close, whose Assignment
   * started after it, likewise waits for that pass; a Policy change asks for no work.
   */
  private unfinished(ticket: Ticket, at: string): boolean {
    const until = readUntil(ticket, false)
    const taken = this.triggersOf(ticket, ticket.inputs.flatMap(input => input.kind === 'trigger' && !readBefore(input, until) ? [input.id] : []))
      .some(trigger => this.owners(trigger).includes(ticket.id) && this.takenUp(ticket, trigger))
    const latest = latestAssignment(ticket)
    // A ready report ends only through the review layer's pass (`Tickets.review` ends the ticket there, as `followsDone`
    // says); a fail delivers the reviewer's instruction as an Input, which keeps the ticket unfinished by itself.
    return taken || latest?.report?.state === 'ready' || Date.parse(latest?.createdAt ?? '') > Date.parse(at)
  }
  /** The Trigger the message replies to, by its Source: a Session's reply id or a Lark message's parent id. */
  private replied(trigger: Trigger): Trigger | undefined {
    return this.options.repliesTo?.(trigger)
      ?? (typeof trigger.meta.replyTo === 'string' ? this.repo.triggers.get(trigger.meta.replyTo) : undefined)
  }
  /**
   * Save a new ticket with its first Assignment and start it, emitting `ticket.created`: the one path an accept, a
   * maintenance ticket, and a review follow-up all take, so a further kind cannot drift from the others. `beforeStart` runs
   * once the ticket is stored and before its worker is launched, for what an accept carries.
   */
  private open(ticket: Ticket, beforeStart?: () => void): Ticket {
    const assignment = this.newAssignment(ticket)
    this.repo.tickets.save(ticket)
    beforeStart?.()
    this.options.executor.start(this.require(ticket.id), assignment)
    this.emit('ticket.created', { ticketId: ticket.id, decisionId: ticket.decisionId, strength: ticket.mandate.strength })
    return this.require(ticket.id)
  }
  /** Add a pending Assignment; a failed delivery to the one before it no longer concerns the ticket. */
  private newAssignment(ticket: Ticket): Assignment {
    const assignment: Assignment = { id: key('assignment', ticket.id, String(ticket.assignments.length)), state: 'pending', createdAt: this.now() }
    ticket.assignments.push(assignment)
    delete ticket.delivery
    return assignment
  }
  private endAssignment(ticket: Ticket, assignment: Assignment, reason: string, note?: string): void {
    assignment.state = 'ended'; assignment.endedAt = this.now(); assignment.endedReason = reason
    if (note) assignment.endedNote = note
    this.emit('assignment.ended', { ticketId: ticket.id, assignmentId: assignment.id, reason })
  }
  /**
   * Give an open ticket's Executor a fact as a note Input, such as what another ticket found; it grants nothing (see `TicketInput`).
   * @throws UserError when the ticket is unknown or has ended.
   */
  note(ticketId: string, text: string): Ticket {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket)) throw new UserError('ticketEnded')
    const at = this.now()
    this.addInput(ticket, { id: key('input', ticketId, 'note', at, text), kind: 'note', text, at })
    return this.require(ticketId)
  }
  /**
   * Record the orchestrator's decision that an open ticket waits for prerequisite tickets (`orchestrator_authorize` with
   * `hold`, 2026-12-09; rewritten 2026-12-27). A hold only ever waits for live tickets: `watchTickets` is required,
   * names other tickets that have not ended, and ending all of them activates this ticket. Unconditional holds (no
   * prerequisite) and the old worker / schedule / external waits are refused. Nothing is delivered to the worker, no
   * Assignment starts and `authorizedAt` stays, so the report the decision answered needs no verdict (see
   * `DshExecutor.pendingReview`). The review layer cannot call this (see `orchestrator_authorize`).
   * `sinceAt` is the start of the continuous stretch and is kept while the same step is still covered.
   * @throws UserError when the ticket is unknown or has ended, the request is unconditional, or a watched ticket is
   * unknown, this ticket itself, or already ended.
   */
  hold(ticketId: string, reason: string, request: HoldRequest = {}): Ticket {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket)) throw new UserError('ticketEnded')
    if (request.kind !== undefined && request.kind !== 'waiting_tickets') throw new UserError('holdPrerequisite')
    const ids = [...new Set((request.watchTickets ?? []).map(id => id.trim()).filter(Boolean))]
    if (!ids.length) throw new UserError('holdPrerequisite')
    const all = this.repo.tickets.list()
    const watchTickets = ids.map(id => {
      const watched = all.find(item => ticketIdMatches(id, item.id))
      if (!watched) throw new UserError('unknownTicket')
      if (watched.id === ticketId) throw new UserError('holdSelf', { ticket: id })
      if (watched.ended) throw new UserError('holdWatchEnded', { ticket: watched.id })
      return watched.id
    })
    const at = this.now()
    // 2026-12-20：sinceAt 是首次连续进入 hold 的起点。旧 hold 仍覆盖当前这一步时沿用（刷新 / 续写不重置）；
    // 被新报告、Input 或授权推进过（等于已恢复执行），或根本没有旧 hold 时，从这一刻重新起算。
    const sinceAt = ticket.hold && holdCovers(ticket) ? ticket.hold.sinceAt ?? ticket.hold.at : at
    ticket.hold = { at, sinceAt, reason, kind: 'waiting_tickets', watchTickets: [...new Set(watchTickets)] }
    ticket.updatedAt = at
    this.repo.tickets.save(ticket)
    return this.require(ticketId)
  }

  /**
   * Subscribe an open ticket to a Thread its Executor found related, for context: see `Thread.context`.
   * @returns false when the ticket follows the Thread already.
   * @throws UserError when the ticket is unknown or has ended.
   */
  followForContext(ticketId: string, ref: ThreadRef): boolean {
    if (!liveTicket(this.require(ticketId))) throw new UserError('ticketEnded')
    if (this.thread(ref).subscriptions.includes(ticketId)) return false
    this.subscribe(ticketId, ref)
    const thread = this.thread(ref)
    thread.context = [...thread.context ?? [], ticketId]
    this.repo.threads.save(thread)
    return true
  }
  /** Subscribe a ticket to a Thread; later Triggers on it reach the ticket as Inputs, as the ticket's own once it was for context. */
  private subscribe(ticketId: string, ref: ThreadRef): void {
    const thread = this.thread(ref)
    if (!thread.subscriptions.includes(ticketId)) { thread.subscriptions.push(ticketId); this.emit('thread.subscribed', { threadKey: thread.key, ticketId }) }
    if (thread.context?.includes(ticketId)) thread.context = thread.context.filter(id => id !== ticketId)
    this.repo.threads.save(thread)
  }
}
