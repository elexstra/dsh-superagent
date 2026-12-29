/** Ports the core depends on. Sources, policies, assessors, executors, and channels are project-specific. */
import type { Assignment, ChannelRef, Decision, DecisionKind, Mandate, MandateBasis, ReopenReason, Strength, Thread, Ticket, TicketEndBy, TicketOutcome, Trigger }
  from './model.ts'
import type { Reason } from './reasons.ts'

/** Gate admission result: either inadmissible with a reason code, or admissible with strength and MandateBasis. */
export type GateResult = { admissible: false; reason: string } | { admissible: true; strength: Strength; basis: MandateBasis }

/** Whether a Source receives a Trigger; `observed` when it also receives messages not addressed to the agent, and `row` the receiving scope the Policy's admission table names, such as a chat. */
export type ScopeResult = { listened: true; observed: boolean; row?: string } | { listened: false; reason: string }
/** Source configuration as the domain sees it: listening scope per trigger or per recorded Mandate basis. */
export interface SourceScope {
  scope(input: { source: string; meta: Record<string, unknown> }): ScopeResult
}

/** Versioned rules; `gate` decides who may originate work. Source scope is not part of Policy. */
export interface Policy {
  version: string
  paused: boolean
  /** Whether a ticket's review layer dispatches through its own subagents instead of authorizing a worker Session. */
  swarm: boolean
  gate(trigger: Trigger, thread: Thread, tickets: Ticket[]): GateResult
  /** Re-check a mandate's gate-layer basis under this policy, such as before an ended ticket resumes. */
  revalidate(mandate: Mandate): boolean
  /** Whether an inferred candidate may be accepted on the rules its assessment matched: assessments accept, and each rule is enabled. */
  admitsInferred(rules: readonly string[]): boolean
  /** How long an assessor may take before an eval is recorded as unavailable. */
  evalTimeoutMs: number
}

/** What the assessor receives: bounded facts, never authority. */
export interface Candidate {
  evalId: string
  thread: Thread
  triggers: Trigger[]
  strength: Strength
  policyVersion: string
  /** Every ticket on the thread, including ended ones, for duplicate judgement. */
  tickets: Ticket[]
}

/** One request of an acceptance that carries several: each becomes its own ticket, all from the same Triggers. */
export interface SplitRequest { title: string; scope: string; name?: string; workspace?: string }

export type AssessmentOutcome =
  | { kind: 'ignore'; reason: string | Reason; audit?: Record<string, unknown> }
  | { kind: 'unavailable'; reason: string | Reason; audit?: Record<string, unknown> }
  /** An accept: `rules` the assessment matched, `name` the ticket's requested short name, `workspace` the directory under the ticket root to work in, and `note` a routing note for its worker. `split` names the separate requests one message carries, each opening its own ticket. */
  | { kind: 'accept'; title: string; scope: string; reason: string | Reason; acknowledgement?: string; rules?: string[]; audit?: Record<string, unknown>;
    name?: string; workspace?: string; facts?: string; note?: string; split?: SplitRequest[] }
  | { kind: 'stop'; ticketId: string; reason: string | Reason; audit?: Record<string, unknown> }

/** Semantic judgement. `request` queues the assessment, idempotently per `evalId`; the outcome returns through `Engine.decide`. */
export interface Assessor {
  request(candidate: Candidate): void
  /** Called whenever an eval ends, decided or not, so the assessor drops what it kept for it. */
  release?(evalId: string): void
}

/**
 * Executes assignments; concurrency and workspace management are its own concern. The Engine calls it inside its
 * commands, so each method only queues work, which reports back through the Engine's callbacks.
 */
export interface Executor {
  /** Queue a pending assignment for launch; reports back through `Engine.assignmentStarted` or a `failed` report. */
  start(ticket: Ticket, assignment: Assignment): void
  /**
   * Queue delivery of the ticket's waiting Inputs to its running assignment; reports back through `Engine.inputsDelivered`
   * or `Engine.deliveryFailed`, and through `Engine.inputsRead` once its worker's Session takes them into a step.
   */
  deliver(ticket: Ticket, assignment: Assignment): void
  /** End an assignment's work, such as cancelling its Session's turn; called after the ticket or assignment has already ended in the domain. */
  stop(ticket: Ticket, assignment: Assignment, reason: string): void
  /**
   * The ticket resumed after its end, from a person's message (`wake`) or the orchestrator's controlled reopen (`authorize`,
   * 2026-12-20): the runtime calls it on `ticket.resumed` after restoring the archived Sessions. In the swarm it reopens
   * the board projection and scheduling and hands the reopen instruction to review; elsewhere it may do nothing.
   */
  resumed?(ticket: Ticket): void
  /**
   * The ticket formally ended (2026-12-20): the runtime calls it on `ticket.ended` after the end is stored. In the swarm it
   * writes the board's closing record and drops the ticket's timer and projection.
   */
  closed?(ticket: Ticket): void
}

/**
 * A message for a Channel; `ticketId` names the Ticket it is for, when there is one. `lifecycle` marks the chain's own
 * state — a ticket opened or ended — rather than an answer to the person, so a conversation the person reads the chain in
 * takes its decisions only. `attentionId` names the exact attention the message asks about, so a front-hall duplicate gate
 * can match that attention's contract without masking a later fresh attention on the same ticket.
 */
export interface OutboundMessage { id: string; channel: ChannelRef; text: string; kind: 'acknowledgement' | 'reply' | 'notice'; ticketId?: string; lifecycle?: true; purpose?: 'acknowledgement' | 'answer' | 'result' | 'attention' | 'followup'; attentionId?: string }
/** A queued message waits (`pending`), went out (`sent`), or was dropped because its conversation can never receive it (`dropped`). */
export type ReplyStatus = 'pending' | 'sent' | 'dropped'
/** The messages queued for Channels; the Engine queues them inside its commands, and a sender delivers them later. */
export interface Outbox {
  /** Queue a message idempotently; an id queued before keeps its first message. */
  send(message: OutboundMessage): void
  /** Whether a message was queued, and what became of it. */
  status(id: string): ReplyStatus | undefined
  /** Withdraw a message that has not gone out. */
  withdraw(id: string): void
}

/** What the Engine reports after a change, by event type. */
export interface DomainEvents {
  'trigger.received': { triggerId: string; threads: string[] }
  'eval.started': { evalId: string; threadKey: string; triggerIds: string[]; strength: Strength }
  'decision.recorded': { decisionId: string; kind: DecisionKind; threadKey: string }
  'ticket.created': { ticketId: string; decisionId: string; strength: Strength }
  /** A report that waits for the review layer's decision: a `ready` result needs its verdict, a `blocked` or `failed` one its
   *  next step. `at` tells two reports of the same assignment apart; `by: 'review'` is the review layer's own failure, which
   *  is not fed back to that same Session. */
  'ticket.review': { ticketId: string; assignmentId: string; state: 'ready' | 'blocked' | 'failed'; summary: string; at: string; by?: 'review' }
  /** A worker's report asks a question: its review layer decides it before any person is asked, so the ticket never
   *  stacks questions onto the human pipeline on its own. `at` tells two questions of the same assignment apart. */
  'ticket.question': { ticketId: string; assignmentId: string; question: string; at: string }
  /**
   * A failed report carrying its error class (see `processErrorCode`): the main Session counts these by `code` and
   * hands one to itself as a maintenance candidate once a class repeats (see `ProcessErrors`). `at` is the report's time,
   * which with `assignmentId` identifies the one failure, so a replayed event counts once.
   */
  'process.error': { code: string; detail: string; ticketId: string; assignmentId: string; at: string }
  /**
   * A queued channel message failed to deliver: the Outbox's send threw a real error, not a `Later` wait (a paused
   * Outbox, an off Source or an earlier message of the same conversation are waits, not failures). The runtime feeds
   * it to the maintenance fast channel, whose `channel.outbox` probe is already in `FAST_PROBES`, so a failing reply
   * is noticed within seconds instead of waiting for the 15-minute slow round. `error` is the capped failure text;
   * the receipt keeps its own attempt count.
   */
  'outbox.failed': { messageId: string; error: string }
  /** The review layer could not decide and asks a person: the main Session relays it, and the answer returns to review.
   *  `ask` counts the asks, the first included, so a re-ask after a day reaches the person as a new message. */
  'ticket.attention': { ticketId: string; question: string; at: string; ask?: number }
  /**
   * 已结束的工单复活（2026-12-20）：`triggerId` 是人的消息唤醒它时的那条 trigger（`wake`）；`reopened` 是 orchestrator 的
   * 受控重开（`authorize`），带原因与累计次数。两者都会让 runtime 恢复归档会话、蜂群重建调度。
   */
  'ticket.resumed': { ticketId: string; triggerId?: string; reopened?: { reason: ReopenReason; count: number } }
  /**
   * 一张工单的 review 结了（2026-12-20，工单 ba989c31）：`completed` 是交卷、等 orchestrator 正式关单或退回（`outcome`
   * 是关单将记录的结局，`summary` 是交付摘要）；`blocked` 是 review 遇到无法自解的阻塞或需拍板事项（`summary` 是问题原文），
   * 由 orchestrator 决定是否转人工、挂起或中断。订单本体的生命周期状态不因它改变（见 `Tickets.review`、`Ticket.reviewState`）。
   */
  'ticket.review_settled': { ticketId: string; review: 'completed' | 'blocked'; outcome?: TicketOutcome; summary: string }
  /** The main Session verified a review's end, or sent it back with `passed: false` (see `Tickets.verify`). */
  'ticket.verified': { ticketId: string }
  /**
   * 一次手工开单被链深闸住（2026-12-12 主人定稿第 6 条）：条目留在池里，这一层写成 `followup_tail` 契约、由契约总线
   * 直达前厅信箱，前厅用 `dragon_decide` 的 `approve` 决定是否说回去（见 `src/core/contracts.ts` 的 `followupTailMatter`）。
   * 2026-12-24（工单 3ad2c09d）起禁止再调 `orchestrator_reply` 向前厅主会话发同一层纯文本：闸门
   * （`src/app/outbox.ts` 的 `contractBusDuplicate`）命中即落 `dropped`/`contractBusDuplicate`，不重试。
   */
  'followup.needsReply': { ticketId: string }
  /** The main Session revoked an ended ticket to a historical reference (see `Tickets.revoke`). */
  'ticket.revoked': { ticketId: string }
  'ticket.ended': { ticketId: string; by: TicketEndBy; outcome: TicketOutcome; reason?: string }
  'assignment.started': { ticketId: string; assignmentId: string }
  'assignment.ended': { ticketId: string; assignmentId: string; reason: string }
  'thread.subscribed': { threadKey: string; ticketId: string }
  /** A person dropped every ticket's Subscription, or a ticket's Executor its own, for `reason`. */
  'thread.unsubscribed': { threadKey: string; ticketId: string; by: 'person' | 'executor'; reason?: string }
  'trigger.requeued': { triggerId: string }
  /** A person's follow-up that reached tickets and that an earlier version also queued for Eval left the queue. */
  'trigger.followup': { triggerId: string }
  'policy.changed': { from: string; to: string }
}
export type DomainEvent = { [K in keyof DomainEvents]: { type: K; at: string; data: DomainEvents[K] } }[keyof DomainEvents]

/** Durable state. Every method is synchronous so `atomic` can wrap a unit of work. */
export interface Repositories {
  atomic<T>(work: () => T): T
  triggers: {
    get(id: string): Trigger | undefined
    save(trigger: Trigger): void
    disposition(id: string): import('./model.ts').TriggerDisposition | undefined
    saveDisposition(id: string, value: import('./model.ts').TriggerDisposition): void
  }
  threads: {
    get(key: string): Thread | undefined
    save(thread: Thread): void
    list(): Thread[]
    /** Threads with Triggers queued for Eval or an Eval in progress. */
    active(): Thread[]
  }
  tickets: {
    get(id: string): Ticket | undefined
    save(ticket: Ticket): void
    list(): Ticket[]
    open(): Ticket[]
    /** Tickets with undelivered Inputs or a pending or running Assignment, which is always the latest. */
    active(): Ticket[]
  }
  decisions: {
    get(id: string): Decision | undefined
    save(decision: Decision): void
    byThread(key: string): Decision[]
  }
}
