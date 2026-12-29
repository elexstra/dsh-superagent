/** Shared base class and configuration for Engine domain parts. */
import { UserError } from './errors.ts'
import { followupOwners, reached, threadKey } from './model.ts'
import type { ChannelRef, Thread, ThreadRef, Ticket, Trigger } from './model.ts'
import type { Assessor, AssessmentOutcome, DomainEvent, DomainEvents, Executor, OutboundMessage, Outbox, Policy, Repositories, SourceScope } from './ports.ts'
import type { BoardState } from '../swarm/board.ts'

export interface EngineOptions {
  repo: Repositories
  policy: () => Policy
  /** Decides whether a Source listens to a trigger; one it does not listen to is stored with a `filtered` disposition. */
  scope: SourceScope
  assessor: Assessor
  executor: Executor
  outbox: Outbox
  prepareTicket?: (ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>) => Ticket
  /**
   * Build a follow-up ticket's Execution beside its source ticket's directory, instead of the accept path's fresh
   * directory: the follow-up continues the source's work and may need its artifacts.
   */
  prepareFollowup?: (ticket: Ticket, source: Ticket) => Ticket
  /**
   * 标签集（2026-12-12 主人定稿第 1、2 条）：review 列出的每条 follow-up 都按它精确匹配归档，设置块 `followup` 拥有它
   * （`Runtime` 从这里接进引擎）。不给时按 `DEFAULT_FOLLOWUP_TAGS` 判，core 单测因此不必先建设置。
   */
  followupTags?: () => readonly string[]
  /**
   * 蜂群看板（2026-12-23，工单 2d820e5a）：这张工单的看板投影，关单门卫据此判断看板是否收束、席位是否还忙。
   * 由宿主运行时注入（src/app/runtime.ts 用 SwarmRuntime），core 不 import app；不注入时门卫放行，普通工单不受影响。
   */
  swarmBoard?: (ticketId: string) => BoardState | undefined
  /** The Trigger a message replies to, as its Source names it: a Session's reply id or a Lark message's parent id. */
  repliesTo?: (trigger: Trigger) => Trigger | undefined
  /**
   * The front hall Session's Channel (replySessionId || masterId, see `frontSession`): where an internal
   * attention/followup reply is routed when the conversation it was meant for is a public GitHub repository or absent.
   * Router (masterId) is unattended and must not be this target when a front hall exists.
   */
  mainChannel?: () => ChannelRef | undefined
  /**
   * The Session conversations the person reads the chain in (masterId and replySessionId): a followup or attention
   * whose contract is already on the bus must not be delivered here as plain text too.
   */
  mainConversations: () => ReadonlySet<string>
  /**
   * Whether a contract of this kind exists for the ticket, in any status. For `attention`, `ref` is the current
   * attention id and the check is exact (one contract per attention id), so a later fresh attention is not masked.
   */
  hasContract?: (ticketId: string, kind: 'followup_tail' | 'attention', ref?: string) => boolean
  /**
   * The receipt a review pass's completion owes the ticket's non-session channels (GitHub, Feishu), which have no Session
   * to read the chain from. The app layer writes their words and trims the title and summary to the IM word limit that the
   * Feishu channel enforces on delivery; `Tickets.review` queues them through `outbox` (see `reviewEndNotices`).
   */
  reviewEndNotices?: (ticket: Ticket) => readonly OutboundMessage[]
  now?: () => string
  emit?: (event: DomainEvent) => void
}

/**
 * Base class for Intake, Evals, Tickets, Assignments, and Replies providing shared access to repositories, policy, clock, and event emission.
 * Each subclass mutates its own domain aggregates and delegates cross-aggregate changes to sibling parts within the transaction opened by Engine.
 */
export abstract class EnginePart {
  protected readonly repo: Repositories
  constructor(protected readonly options: EngineOptions) { this.repo = options.repo }
  protected now(): string { return this.options.now?.() ?? new Date().toISOString() }
  protected policy(): Policy { return this.options.policy() }
  /** The tickets whose worker decides a person's follow-up: see `followupOwners`. */
  protected owners(trigger: Trigger): string[] { return followupOwners(trigger, this.repo) }
  /** Refuse a main-Session routing of a follow-up a ticket's worker still decides. */
  protected leftToWorkers(trigger: Trigger): void {
    const owners = this.owners(trigger)
    if (owners.length) throw new UserError('workerDecides', { tickets: owners.join(', ') })
  }
  /**
   * Record that a ticket's worker hands back a Trigger that reached the ticket, with why, and queue it for Eval when the
   * ticket decided it and no other ticket still does. One the ticket did not decide, such as a bot's, one a person sent to
   * Eval or one on a Thread it follows for context, went to Eval without it.
   * @returns whether it was queued.
   */
  protected handBack(ticketId: string, trigger: Trigger, reason: string): boolean {
    const decided = this.owners(trigger).includes(ticketId)
    const disposition = this.repo.triggers.disposition(trigger.id) ?? { fanout: [], at: this.now() }
    const handbacks = [...disposition.handbacks ?? [], { ticketId, reason, at: this.now() }]
    this.repo.triggers.saveDisposition(trigger.id, { ...disposition, handbacks })
    return decided && !this.owners(trigger).length && this.queueForEval(trigger)
  }
  /** Record that a ticket's worker took a person's message up as within the ticket, by acknowledging or answering it. */
  protected takeUp(ticketId: string, triggerId: string): void {
    const disposition = this.repo.triggers.disposition(triggerId)
    if (disposition && !disposition.acked?.includes(ticketId)) {
      this.repo.triggers.saveDisposition(triggerId, { ...disposition, acked: [...disposition.acked ?? [], ticketId] })
    }
  }
  /** Queue a Trigger on its primary Thread for the next Eval, unless it waits there already or an Eval holds it. */
  protected queueForEval(trigger: Trigger): boolean {
    const primary = this.thread(trigger.threads[0]!)
    if (primary.pending.includes(trigger.id) || primary.evaluating?.triggerIds.includes(trigger.id)) return false
    primary.pending.push(trigger.id)
    this.repo.threads.save(primary)
    return true
  }
  protected emit<K extends keyof DomainEvents>(type: K, data: DomainEvents[K]): void {
    this.options.emit?.({ type, at: this.now(), data } as DomainEvent)
  }
  protected require(ticketId: string): Ticket { const ticket = this.repo.tickets.get(ticketId); if (!ticket) throw new UserError('unknownTicket'); return ticket }
  /** Returns the stored Thread or an unsaved empty Thread aggregate. */
  protected thread(ref: ThreadRef): Thread {
    const k = threadKey(ref)
    return this.repo.threads.get(k) ?? { key: k, ref: { source: ref.source, id: ref.id }, createdAt: this.now(), subscriptions: [], correlated: [], pending: [], meta: {} }
  }
  protected ticketsOnThread(thread: Thread): Ticket[] {
    return thread.subscriptions.flatMap(id => { const ticket = this.repo.tickets.get(id); return ticket ? [ticket] : [] })
  }
  protected source(ticket: Ticket): Trigger | undefined { return this.repo.triggers.get(ticket.origin.triggerId) }
  protected reaches(ticket: Ticket, trigger: Trigger, context = true): boolean {
    return reached(ticket, trigger, k => this.repo.threads.get(k), context)
  }
}
