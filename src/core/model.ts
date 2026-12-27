/** Domain model of a proactive agent: the concepts and their invariants, independent of any source, policy, or executor. */
import type { Reason } from './reasons.ts'

/** Actor identity in the source's own vocabulary; Policy decides which actors may originate work on that Source. */
export interface ActorRef { source: string; id: string }
/** Thread identity; the rule that derives `id` from a native event belongs to the source. */
export interface ThreadRef { source: string; id: string }
/** Write-only address on a thread; the address format belongs to the source. */
export interface ChannelRef { source: string; thread: string; address: Record<string, string> }

/** Stable key of a thread across the whole domain. */
/**
 * `source:id` for a Thread ref, and the empty string when a Trigger belongs to none: a maintenance Trigger is the error
 * itself, not a message on some Thread, and every caller reads an unknown key as "no such Thread".
 */
export const threadKey = (ref: ThreadRef | undefined): string => ref ? `${ref.source}:${ref.id}` : ''
/**
 * Normalizes valid timestamps to `Date#toISOString` form so stored timestamps compare lexicographically in memory and SQL;
 * values that do not parse as a timestamp are returned unchanged.
 */
export function isoTime(value: string): string {
  const time = Date.parse(value)
  return Number.isFinite(time) ? new Date(time).toISOString() : value
}

/** One immutable event produced by a source. `text` and `meta` are untrusted external data. */
export interface Trigger {
  id: string
  source: string
  /** Every thread the trigger belongs to; the first (`threads[0]`) is the primary thread that hosts its evaluation. */
  threads: ThreadRef[]
  actor: ActorRef
  /** Source-declared: the event was written by a person rather than a bot, CI, or this agent. */
  human: boolean
  /** 来自被指定为「主人」的会话：这条 agent 回复按人待，可授权、可被回执、可恢复工单。 */
  owner?: true
  /** Source-declared: the sender addressed the agent, by mentioning it or in a direct message to it. */
  addressed?: 'mention' | 'direct'
  at: string
  text: string
  channel?: ChannelRef
  url?: string
  /** Source-native details for adapters; the core never interprets them. */
  meta: Record<string, unknown>
}

/**
 * 有授权资格的人（2026-12-13）：真正的人，或 owner 会话里的 agent 回复。owner 会话里的回复虽然 `human: false`，
 * 但标成 `owner` 之后，凡「按人待」的判据都读这一个出口，不另写 `human || owner`。
 * 入参只要求带这两个标记：`Trigger` 上是必填的 `human: boolean`，`TicketInput` 的 trigger 成员上是可选的
 * `human?: true` / `owner?: true`——两种形状（一条 trigger，或工单上记下的那条 Input）都读这同一个出口。
 */
export const person = (trigger: { human?: boolean; owner?: true }): boolean => trigger.human === true || trigger.owner === true

/** Where a trigger went after intake; it grants nothing, but decides who decides a person's follow-up (see `followupOwners`). */
export interface TriggerDisposition {
  /** Rejected by the source scope filter before entering the domain, for the Source's reason. */
  filtered?: Reason
  evalId?: string
  decisionId?: string
  /**
   * The tickets it reached, by subscription fan-out or attached by the main Session; a ticket that ended or could not resume
   * without its worker taking it up no longer counts.
   */
  fanout: string[]
  /** The tickets of `fanout` it reached only on a Thread their Executor follows for context, which makes it none of theirs. */
  context?: string[]
  /** A person, or the main Session for a message no ticket decides, sent it to Eval again; a hand-back does not set it. */
  requeued?: true
  /** The tickets whose Executor handed it back as beyond the ticket, each once, with why; it goes to Eval once none decides it. */
  handbacks?: { ticketId: string; reason: string; at: string }[]
  /** The tickets whose Executor acknowledged it or answered it, taking it up as within the ticket. */
  acked?: string[]
  at: string
}
/** What deciding a follow-up's owners reads: the stored tickets, Threads and dispositions, as the Store and the core keep them. */
export interface FollowupRecords {
  tickets: { get(id: string): Ticket | undefined }
  threads: { get(key: string): Thread | undefined }
  triggers: { disposition(id: string): TriggerDisposition | undefined }
}
/**
 * The tickets whose worker decides a person's follow-up: those it reached on their own Threads that can still decide it
 * and did not hand it back. A ticket can while it is live, also once a person dropped its Subscription to the Thread, and
 * while it is ended, not by a person, with the Trigger waiting to resume it. None once a person sent it to Eval, or while
 * an Eval holds it, which an earlier version may have queued. While a ticket owns it, the message goes to no Eval, and the
 * main Session may only stop the work on it.
 */
export function followupOwners(trigger: Pick<Trigger, 'id' | 'human' | 'owner' | 'threads'>, records: FollowupRecords): string[] {
  if (!person(trigger)) return []
  const disposition = records.triggers.disposition(trigger.id)
  if (!disposition || disposition.requeued) return []
  // The disposition alone rules most messages out, so a Thread or a ticket is read only for one that may have an owner.
  const returned = new Set(disposition.handbacks?.map(item => item.ticketId))
  const reached = disposition.fanout.filter(id => !returned.has(id) && !disposition.context?.includes(id))
  if (!reached.length || records.threads.get(threadKey(trigger.threads[0]!))?.evaluating?.triggerIds.includes(trigger.id)) return []
  return reached.filter(id => {
    const ticket = records.tickets.get(id)
    return !!ticket && (liveTicket(ticket) || (ticket.ended?.by !== 'human'
      && ticket.inputs.some(input => input.kind === 'trigger' && input.triggerId === trigger.id && ticket.undelivered.includes(input.id))))
  })
}
/**
 * Whether a Decision settled what a person's message asks for: a stop on it, taken or refused, decides only that ticket's
 * work, routing it to a ticket leaves it to that ticket's worker, and an unavailable one decided nothing.
 */
export const settled = (decision: Pick<Decision, 'kind' | 'reason'>): boolean => !['stop', 'unavailable'].includes(decision.kind)
  && !decision.reason.some(reason => ['stopNotExplicit', 'stopUnknown', 'routed'].includes(reason.code))

export type Strength = 'explicit' | 'inferred'
/** The cells of a receiving scope's row in the admission table, by whether the sender is listed and addresses the agent. */
export type AdmissionCell = 'listedUnaddressed' | 'unlistedAddressed' | 'unlistedUnaddressed'
/**
 * Whether proactive candidates are assessed and accepted (`auto`), still assessed so Decisions record what they would accept
 * (`would_accept`) without accepting (`observe`), or not admitted (`off`).
 */
export type AcceptMode = 'off' | 'observe' | 'auto'
/** Where a Mandate's Trigger was received: its Source, its receiving scope as the Source recorded it, and its admission row. */
interface Received { source?: string; scope?: Record<string, unknown>; row?: string }
/**
 * How the gate admitted the Trigger a Mandate came from, which `revalidate` re-checks (see `docs/002`):
 * - `addressed`: a sender on the Source's list addressed the agent;
 * - `followup`: a message on a Thread that has tickets;
 * - `review-followup`: a new ticket opened for the work a source ticket's review listed outside its mandate, which carries
 *   that ticket's accepted Mandate scoped to the follow-ups rather than an acceptance of its own;
 * - `admission`: the cell of the receiving scope's admission row; `observation` when it made an inferred candidate under
 *   an accept mode;
 * - `listed`: accepted before Mandates recorded their basis, from a sender who must still be on the list; `authority` is
 *   what an earlier version recorded instead;
 * - `maintenance`: a maintenance ticket the orchestrator opened for its own flow error, with no Source and no person
 *   behind it, which holds while the ticket does (2026-12-06 主人定案).
 * - `contract`: 前厅经契约爪（`dragon_decide` / `dragon_command`）交办的内部 Trigger：没有外部来源、也没有人的消息锚点，
 *   依据是这件契约本身（`source` 为 `contract`、`scope` 是 Trigger 的 meta）。与 maintenance 同口径恒真，
 *   但不是维修单（2026-12-23 阶段二）。
 * `sender` names the allowed sender at acceptance time, and `rules` the rules an assessment matched.
 */
export type MandateBasis = Received & { sender?: string; rules?: string[] } & (
  | { via: 'addressed'; addressed: 'mention' | 'direct' }
  | { via: 'followup'; authority?: string }
  | { via: 'review-followup' }
  | { via: 'maintenance' }
  | { via: 'contract' }
  | { via: 'admission'; cell: AdmissionCell; addressed?: 'mention' | 'direct'; observation?: { mode: AcceptMode } }
  | { via: 'listed'; addressed?: 'mention' | 'direct'; observation?: { mode?: AcceptMode }; authority?: string }
  /** A message of a bot on its Source's bot list: an inferred candidate at most, never an explicit request or a stop. */
  | { via: 'bot'; addressed?: 'mention' | 'direct'; observation: { mode: AcceptMode } }
)

/** Immutable authorization produced by an accept decision; execution is bounded by it and it never changes. */
export interface Mandate {
  strength: Strength
  policyVersion: string
  /** How the gate admitted it, for re-validation and audit. */
  basis: MandateBasis
  actor: ActorRef
  scope: string
  /**
   * 开单时记录的事实核对（工单 bdbdf04d）：逐条「断言 → 一手来源 → 一致|不符|未核」，纯指令写「无事实断言（纯指令）」。
   * scope 里的每条事实断言都要在这里有可复核的一手来源；转述、摘要、通知与其后的报告都不算来源。旧工单没有这一项。
   */
  facts?: string
}

/** Active trigger evaluation on a thread; at most one exists per thread. */
export interface Evaluation {
  id: string
  threadKey: string
  triggerIds: string[]
  /** The admissible Trigger that gave the batch its strength, which a ticket the Eval starts takes as its origin. */
  primary?: string
  strength: Strength
  /** Actor and gate basis of the strongest admissible trigger; they seed the mandate on accept. */
  actor: ActorRef
  basis: MandateBasis
  policyVersion: string
  startedAt: string
  /** Message id of the candidate card sent to the assessor; the card's user/message starts the deadline. */
  card?: string
  /** Timestamp when the candidate card entered the assessor's Session history; it cannot expire before, and its deadline counts from then. */
  delivered?: string
  /** Expiration timestamp, counted from delivery (or from start until delivered); a processing pause shifts it forward by the pause duration. */
  deadline: string
  /** Timestamp when processing pause began; resuming shifts `deadline` forward by the pause duration; cleared on resume. */
  pausedAt?: string
}

/** Thread aggregate: consistency boundary of eval, holder of subscriptions and decision history. */
export interface Thread {
  key: string
  ref: ThreadRef
  createdAt: string
  /** Time of the newest trigger on the thread. */
  lastAt?: string
  /** Tickets subscribed to this thread; live ones receive every trigger as context through fan-out. */
  subscriptions: string[]
  /**
   * The subscribed tickets whose Executor follows the thread for read-only context, such as an Issue or another pull request
   * it found: its messages reach them, but grant nothing, and a person's message there resumes none of them that ended.
   */
  context?: string[]
  /** Keys of threads that shared a trigger with this one; context only. */
  correlated: string[]
  /** Triggers waiting for the next eval (debounce buffer). */
  pending: string[]
  evaluating?: Evaluation
  /** How many Evals of its queued Triggers expired in a row, each of which queued them again; a Decision clears it. */
  expired?: number
  /**
   * Source-native attributes needed by channels or readers (for example a Feishu thread id). Its Source may also describe
   * the thread for people: `label`, a display name, and `facts`, a {@link ThreadFacts} map.
   */
  meta: Record<string, unknown>
}
/** Text in both interface languages, or the same text in both. */
export type Text = string | { zh: string; en: string }
/** One fact a Source states about its thread, such as an issue number or a CI result; `problem` marks one that needs a person. */
export interface ThreadFact { label?: Text; value: Text; problem?: true }
/** A thread's facts by id, ordered for display; each writer owns its fact ids. */
export type ThreadFacts = Record<string, ThreadFact>

export type DecisionKind = 'ignore' | 'accept' | 'reopen' | 'stop' | 'unavailable'
/** Outcome of one eval, recorded on the thread. */
export interface Decision {
  id: string
  evalId: string
  threadKey: string
  triggerIds: string[]
  policyVersion: string
  at: string
  kind: DecisionKind
  /** Why, by code: one reason, or one for each Trigger of the batch it concerns. */
  reason: Reason[]
  strength: Strength
  ticketId?: string
  /** Every ticket an accept opened, when one message carried several separate requests; `ticketId` is the first. */
  ticketIds?: string[]
  mandate?: Mandate
  /** Assessor-supplied audit data (rule assessments, direction, evidence). */
  audit?: Record<string, unknown>
  /** A person dismissed the problem an unavailable Decision shows. */
  dismissed?: true
}

export type AssignmentState = 'pending' | 'running' | 'ended'
/**
 * What an Assignment reports: work is in progress (`progress`), its worker waits for a Trigger (`waiting`), a result is
 * ready (`ready`), the review layer must decide how to continue (`blocked` or `failed`), or nothing is left to do (`dropped`).
 */
export type ReportState = 'progress' | 'waiting' | 'ready' | 'blocked' | 'failed' | 'dropped'
/** Binding between a ticket and one executor instance. */
export interface Assignment {
  id: string
  state: AssignmentState
  createdAt: string
  startedAt?: string
  endedAt?: string
  endedReason?: string
  /**
   * What ended it, in words, when the code alone does not say: the orchestrator's reason for an `interrupted`
   * Assignment (2026-12-21). Rows stored before it existed have none.
   */
  endedNote?: string
  /**
   * `question` is the worker's ask, handed to review (`assignments.report` writes it); rows stored before it existed have
   * none. `by: 'review'` marks a failure the review layer's own turn wrote, which is not fed back to that same Session.
   * `verification` is the execution oracle a `ready` report of file work carries: the command it ran and its actual
   * output, which review checks instead of trusting a format or structure assertion. `changedFiles` says whether the
   * work touched code or files; `false` is how a ready report without `verification` says it changed neither.
   */
  report?: { state: ReportState; summary: string; at: string; question?: string; by?: 'review'
    verification?: { command: string; output: string }; changedFiles?: boolean
    /** The stable class of a failed report's error (see `processErrorCode`), which repeated failures are counted by. */
    code?: string }
  /** When Inputs last reached the worker; one at or after `report.at` means the worker has been busy with Inputs since that report. */
  deliveredAt?: string
  /**
   * When a turn of its worker last ended with nothing left to run for it and nothing waiting for it: what its Session took
   * into a step before, the worker read.
   */
  idleAt?: string
}

/**
 * Who wrote a text Input (2026-12-23, 维修单 6d1fda14): an instruction the review layer wrote (`review`), one the
 * orchestrator, the main Session, wrote (`orchestrator`), or text the engine itself generated (`internal`: reply
 * context, a status request, a restart note, a follow-up ticket's opening body).
 * A person's own words never arrive as text: they reach a ticket as a trigger Input carrying `human`/`owner` (see
 * `person`), and that is the path the answer gate keeps. A text Input stored before the marker existed has none, and
 * is read as `internal`: every producer in this tree writes engine words or an agent's instruction. Reading an
 * unmarked text as a person's answer is exactly the misjudgment this marker repairs.
 */
export type TextBy = 'review' | 'orchestrator' | 'internal'
export type TicketInput =
  /** A Trigger on one of its Threads, or attached to it; `human` when a person wrote it, `owner` when the owner's Session did. */
  | { id: string; kind: 'trigger'; triggerId: string; at: string; note?: string; human?: true
    /** 来自 owner 会话的回复：它是 agent 发出的，但同样按人待（见 `person`）。 */
    owner?: true
    /** It reached the ticket only on a Thread its Executor follows for context. */
    context?: true
    /**
     * When the worker's Session took the message that carried it into a step, from which its model reads it; `null` while
     * it waits in the Session. One delivered before reads were recorded has none, and counts as read from `deliveredAt`.
     */
    readAt?: string | null
    /** The Assignment it was last delivered to. */
    deliveredTo?: string
    /** When an earlier version handed it to the worker. */
    deliveredAt?: string }
  /** The Policy changed in a way that bears on the ticket, as `effect` says; Inputs written before effects have none. */
  | { id: string; kind: 'policy-changed'; from: string; to: string; at: string; effect?: PolicyEffect }
  /** A Decision reopened the ticket; written before ended tickets resumed on their own. */
  | { id: string; kind: 'reopen'; decisionId: string; at: string }
  /** A human's message on one of its Threads resumed the ended ticket under its unchanged Mandate. */
  | { id: string; kind: 'resumed'; triggerId: string; at: string }
  /**
   * `toReview` makes the Executor hand this text to the ticket's review layer first: the fix a failed verification owes
   * its review (see `Tickets.verify`), so the main Session's correction never lands on the worker past the review.
   */
  | { id: string; kind: 'text'; text: string; at: string; toReview?: true
    /** Who wrote it (see `TextBy`); absent on Inputs stored before 2026-12-23, which read as `internal`. */
    by?: TextBy }
  /** A fact the main Session gave the ticket from other work: context, which asks for nothing and grants nothing. */
  | { id: string; kind: 'note'; text: string; at: string }
  /**
   * The person's message an instruction's claim that a person confirmed, approved, authorized, commanded or asked for the
   * work is anchored to, with its words and who relayed it (2026-12-05: an instruction said the owner had confirmed a store
   * was cleared, and no such message existed). Written by `Tickets.authorize` before the instruction it anchors.
   */
  | { id: string; kind: 'authority'; triggerId: string; excerpt: string; by: 'human' | 'review'; at: string }

/**
 * How a Policy change bears on a ticket: the rules it was accepted under that changed, with their instruction now, or no
 * longer apply; `proactive: false` once inferred work is no longer accepted, as when the accept mode leaves `auto`; and
 * `requesterAllowed: false` once the sender it is for, `requester`, a person or a bot, may no longer start work there.
 */
export interface PolicyEffect {
  rules?: { id: string; name: string; change: 'changed' | 'disabled'; instruction?: string }[]
  proactive?: false
  requesterAllowed?: false
  requester?: ActorRef
}

export type TicketEndBy = 'executor' | 'orchestrator' | 'human'
/** How a ticket ended: with its result, with its pull request merged or closed unmerged, with nothing to do, or stopped by a person. */
export type TicketOutcome = 'completed' | 'merged' | 'closed' | 'dropped' | 'stopped'
/** A question for a person; `triggerId` is the human message that raised it, whose conversation it goes back to. */
export interface Attention {
  id: string
  question: string
  triggerId?: string
  /** When review first asked, and the last time it asked: equal at first, then a day apart while nobody answers. */
  askedAt?: string
  lastAskedAt?: string
  /**
   * The real-time re-check review did before raising the question (2026-12-06): one line per assertion as
   * "assertion → first-hand source → conclusion", ending with `→ 仍在` or `→ 无阻塞` (see `core/attention.ts`).
   * `checkedAt` is when the host recorded it, at the ask. Records written before these fields existed have neither.
   */
  check?: string
  checkedAt?: string
  /**
   * How many times the question went out, the first ask included: 1 until a re-ask names it. Records written before it
   * existed have none, and their times fall back to the ticket's last change (see `Tickets.attentionDue`).
   */
  askCount?: number
}
/**
 * 一条 follow-up 与它的标签（2026-12-12 主人定稿第 1、2 条）：review 列出超范围事项时逐条归档，每条至少一个标签。
 * `text` 是对那一行的逐字引用（`Ticket.followups` 仍是主键，全树按它比较），`tags` 里每一个都必须正是设置里那份
 * 标签集中的一个，逐字相等，不做大小写折叠或近似合并。
 */
export interface FollowupEntry { text: string; tags: string[] }
/**
 * 迁移标记（第 8、10 条）：标签体系运转之前就在池里的条目一次性补成这个标签；它不参与聚合，新条目也不再用它
 * （`Tickets.review` 以 `followupTagReserved` 拒）。
 */
export const UNTAGGED_FOLLOWUP = '未分类'
/**
 * 默认标签集（第 2 条：一个标签是能定义性质的单词）。设置里可增删，`src/policy.ts` 的 `FollowupConfigSchema` 用它作默认值，
 * 引擎侧在没有设置时（core 单测）也按它判。
 */
export const DEFAULT_FOLLOWUP_TAGS: readonly string[] = ['维护', '角色扮演', '世界书', '构建', '文档', '测试']
/**
 * 同一来源工单在池里有这么多条已判 confirmed、还没被接手的条目，引擎就开一张单把它们整套接走（2026-12-18）。
 * 2 条就是「不止一件活」：逐条开单从此是例外，单条也不额外包一层，仍留在池里等手工开单或标签聚合。
 */
export const FOLLOWUP_SOURCE_AGGREGATE_SIZE = 2
/**
 * 一个标签的跨来源池攒够这么多条，引擎就开一张单接走该标签**全部**未接手条目（2026-12-12 主人定稿第 3 条，阈值
 * 2026-12-18 重定）。满额优先于链深（第 5 条）：聚合单不受 `FOLLOWUP_CHAIN_DEPTH` 限制，可以突破两代。
 * 取 5 的依据见 `src/CHANGELOG.md` 2026-12-18 那条：原来要凑 10 条，比任何一次真实批都大，机制从来没生效。
 */
export const FOLLOWUP_TAG_AGGREGATE_SIZE = 5
/**
 * 来源单最后一次写之后，它的 follow-up 要等这么久才进可聚合池（2026-12-18，工单 c6f93b6c）：每 2 秒一次的 pass 会在
 * 条目判完的瞬间把整池接走，此后主会话的 close 只记录决定、收不回已开的聚合单。窗口从来源单的 `updatedAt` 算起：
 * `verify`、`close`、`review`、`end` 都会写它，所以主会话每做一次 followup 决策都重新得到一整个窗口，这段时间里的
 * close 照旧把条目移出池（`unclaimedFollowups` 的语义不变）。取 120000 是一个回合的量级：主会话收到 followup 决策后
 * 要读完条目、查一手来源、再决定开还是关；再短赶不上一轮，再长则让正常聚合无谓地等。
 */
export const FOLLOWUP_AGGREGATE_SETTLE_MS = 120000
/**
 * 主会话手工开单被层数闸住时得到的答复（第 6 条）：这一层不开、不抛错、也不留 hold——条目还在池里
 * （`unclaimedFollowups` 照旧欠着主会话）。这一层随即写成 `followup_tail` 契约，由契约总线直达前厅信箱，前厅用
 * `dragon_decide` 决定说回来源会话、另开普通单还是关掉；禁止再调 `orchestrator_reply` 向前厅主会话发同一层纯文本
 * （闸门命中即落 `dropped`/`contractBusDuplicate`，2026-12-24 工单 3ad2c09d）。
 * `needsReply` 是这份答复的判别式；`depth`/`limit` 是这一层的层数与闸门，`items` 是它本来会接的条目。
 */
export interface FollowupNeedsReply { needsReply: true; depth: number; limit: number; items: readonly string[] }
/**
 * Follow-ups a ticket's review listed that the main Session decided against taking up (2026-12-01): when it decided, the
 * items it closed, and the reason it gave in place of the work — the chain ends there rather than opening one more layer.
 */
export interface FollowupClosure { at: string; reason: string; items: string[] }
/**
 * One item's verdict from the main Session's check of a follow-up demand (2026-12-07 主人定案：orchestrator 负责单据而
 * 不是工作，follow-up 是建单入口，进池前必须核过). `confirmed` puts the item in the pool; `rejected` (the claim's
 * entity or symptom cannot be read at all), `invalid` (the symptom is real but the behaviour is how it is meant to work —
 * `design` cites where that is written) and `unverified` (no first-hand source yet) keep it out. `facts` carries the
 * check the verdict rests on, one claim per line as `what holds → first-hand source → conclusion`.
 */
export interface FollowupVerdict {
  at: string
  state: 'confirmed' | 'rejected' | 'invalid' | 'unverified'
  facts: string
  reason: string
  /** For `invalid`: the design decision the demand contradicts, as `path:line` and the words quoted from it. */
  design?: string
  items: string[]
}
/** What the main Session submits for one verdict: the stored fields less the time `Tickets.verify` records it at. */
export type FollowupVerdictInput = Omit<FollowupVerdict, 'at'>
/**
 * The runtime process error a maintenance ticket is opened for (2026-12-06 主人定案：维修工单只用于修复 orchestrator 的同类
 * 流程错误). `code` names the class of failure, so the same error recurring aggregates instead of opening a second ticket;
 * `detail` is the observation that made it count, kept on the ticket for the repair agent and the panel.
 */
export interface MaintenanceProblem { code: string; detail: string }
/**
 * An end's verdict under the 2026-12-06 check, kept only as history: 2026-12-07 定案把核查改成判 follow-up 的建单需求
 * （见 `FollowupVerdict`），新的结束不再写这个字段，`legacyFollowups` 只用它认出旧数据并放行。
 */
export interface Verification { state: 'pending' | 'passed' | 'rejected'; at: string; reason?: string }
/**
 * What an older hold record may name it waits for (2026-12-19, hold-wake). Since 2026-12-27 a hold is only allowed when
 * it names the tickets that activate it (`watchTickets`): an unconditional wait is no longer accepted, so the
 * authorize tool has no `hold_kind` field any more. The list stays the vocabulary for reading earlier records.
 */
export const HOLD_KINDS = ['waiting_workers', 'waiting_tickets', 'waiting_schedule', 'waiting_external'] as const
export type HoldKind = typeof HOLD_KINDS[number]
/** The default recheck period for a `waiting_external` hold, and the cap exponential backoff grows to. */
export const HOLD_EXTERNAL_RECHECK_MS = 2 * 3_600_000
export const HOLD_EXTERNAL_RECHECK_MAX_MS = 24 * 3_600_000
/** One slice of a scheduled hold check: Node.js `setTimeout` stores the delay as a 32-bit signed int, so a wait longer than 2^31-1 ms (~24.8 days) fires at once; splitting at 6 h keeps every arm far under the cap. */
export const HOLD_RECHECK_TIMER_SLICE_MS = 6 * 3_600_000
/** Silence after which a blocked ticket with no hold and no attention is resubmitted to the orchestrator once. */
export const BLOCKED_REVIEW_RESUBMIT_MS = 30 * 60_000

/**
 * What a caller may set on a hold beyond the stamp and reason `Tickets.hold` writes. A hold now waits on prerequisite
 * tickets only: `watchTickets` is required, must name live tickets (not this ticket), and all of them ending is what
 * activates the held ticket. The remaining fields stay as the record vocabulary of holds written before that rule.
 */
export interface HoldRequest {
  kind?: HoldKind
  /** The live tickets whose end activates this ticket; required, at least one. */
  watchTickets?: readonly string[]
  /** Legacy record field: when an old scheduled wait should be re-checked (ISO 8601). */
  wakeAt?: string
  /** Legacy record field: silence after which an old hold counted as abandoned. */
  staleAfterMs?: number
  /** Legacy record field: how often an old external wait was re-checked. */
  recheckEveryMs?: number
  /** Legacy record field: when an old hold was last checked (ISO 8601). */
  lastCheckedAt?: string
  /** Legacy record field: when the next re-check of an old hold should run (ISO 8601). */
  nextCheckAt?: string
}
/**
 * 受控重开的原因（2026-12-20，工单 ba989c31）：`leftover` 收尾遗漏、`rework` 验收返工、`recurrence` 复测复发。
 * 新需求、原单范围外的扩展不在其中，仍走新单 / 池聚合。
 */
export const REOPEN_REASONS = ['leftover', 'rework', 'recurrence'] as const
export type ReopenReason = typeof REOPEN_REASONS[number]
/** 一张工单最多重开这么多次：再多就该拆新单或查根因，工具答复会告警（2026-12-20）。 */
export const REOPEN_LIMIT = 3
/**
 * A controlled reopen of an ended ticket (2026-12-20): why it continues (one of `REOPEN_REASONS`) and how many times this
 * ticket was reopened. The count survives later ends, so a ticket reopened over the limit is flagged instead of silently
 * growing into every new need.
 */
export interface Reopen { count: number; at: string; reason: ReopenReason }
/** One automatic release of a hold, kept on its ticket so idempotency and the streak survive a reload (see `releasedHold`). */
export interface HoldRelease { at: string; holdAt: string; kind?: HoldKind; why: string }
/**
 * 这一轮 review 的状态（2026-12-20，工单 ba989c31）：review 只改这一项，不改订单本体的生命周期。
 * `completed` 已交卷（配合 `pendingClose`），`reworking` 已退回 worker 继续，`blocked` 遇到无法自解的阻塞或需拍板事项，
 * 只回传 orchestrator 裁决。`check` 是 `blocked` 时的一手核实依据（与 attention 的同一条判据）。
 */
export interface ReviewState {
  state: 'completed' | 'reworking' | 'blocked'
  at: string
  summary?: string
  check?: string
  /** When the host re-submitted this unchanged blocked round because the orchestrator had not acted; it makes the decision a fresh message without changing the round's own time. */
  resubmitAt?: string
}
/**
 * 预结案（2026-12-20，工单 ba989c31）：review 通过后不再自己关单，只提交这份待关单记录，由 orchestrator 正式关单或退回。
 * 工单仍是 open（不写 `ended`、不归档会话），`ticketStage` 读成「待关单」（见 `Ticket.pendingClose`）。
 */
export interface PendingClose {
  /** 结束事实的时间：正式关单时写进 `ended.at` 的就是它（review 通过的那一刻）。 */
  at: string
  /**
   * 谁提的预结案，与 text 输入的来源同一套（`TextBy`）：`review` 是 review 层，`orchestrator` 是 orchestrator 主会话，
   * `internal` 是引擎内部没有自己会话的调用（例如 Forge 变更请求观察者）。旧记录一律带 `review`。
   */
  by: TextBy
  /** 正式关单将记录的结局：completed；跟随的 Thread 都已关闭时是 merged 或 closed（PR 未合并关闭，与 `followsDone` 一致）。 */
  outcome: Extract<TicketOutcome, 'completed' | 'merged' | 'closed'>
  /** review 的交付摘要，随待关单通知交给 orchestrator。 */
  summary: string
  /** review 这次列出的 follow-up 及标签（与 `Ticket.followups` / `followupTags` 同一份），orchestrator 关单前一并裁决。 */
  followups?: FollowupEntry[]
  /** 这份记录写入的时刻；与 `at` 相同，除非记录被重写过。 */
  proposedAt: string
}
/**
 * 关单门卫拒收记录（2026-12-27，工单 a18b06dd）：review 预结案或正式 close 被 swarmNotSettled 拦下时写一条，
 * 只保留最近 5 条。让只读窗口能事后复核「谁在什么时刻被拒、阻塞的是哪些卡/席位」；放行路径不写。
 */
export interface CloseGuardRefusal {
  at: string
  entry: 'review' | 'close'
  blocking: string
  code: 'swarmNotSettled'
}
/** Ticket aggregate: an authorized work item with its assignments, channels, thread bindings, and inputs. */
export interface Ticket {
  id: string
  title: string
  decisionId: string
  mandate: Mandate
  /** The Channels of the messages it was accepted from, which its replies go to. */
  channels: ChannelRef[]
  /** When, by whom, and how the ticket ended, with a person's or the host's reason beyond the outcome; an open ticket has none. */
  ended?: { at: string; by: TicketEndBy; outcome: TicketOutcome; reason?: string }
  /**
   * review 已交卷、等 orchestrator 正式关单（2026-12-20，工单 ba989c31）：工单还没结束，会话不归档，也不外发结案通知；
   * orchestrator 可以正式关单（写 `ended`），也可以退回让它继续收尾（清掉本字段）。见 `PendingClose`。
   */
  pendingClose?: PendingClose
  /**
   * 关单门卫最近的拒收记录（2026-12-27，工单 a18b06dd）：review 预结案或正式 close 命中 swarmNotSettled 时写入，
   * 只保留最近 5 条；放行路径不写。供 review-history 等只读窗口事后复核真实拦截。
   */
  closeGuard?: CloseGuardRefusal[]
  /**
   * review 这一轮的状态（2026-12-20）：它只改这一项，订单是否继续、挂起、中断或关单由 orchestrator 裁决（见 `ReviewState`）。
   */
  reviewState?: ReviewState
  /**
   * 受控重开的记录（2026-12-20，工单 ba989c31）：最近一次重开的原因、时刻与累计次数。超过 `REOPEN_LIMIT` 次时答复里告警，
   * 提醒拆新单或查根因；人停止（human stopped）与注销单仍不能重开。
   */
  reopen?: Reopen
  /**
   * The orchestrator's verdict on a review's end, from the review_verification decision it received (see `Verification`).
   * Legacy only since 2026-12-07: what the main Session checks now is each follow-up (`FollowupVerdict`), not the end.
   */
  verification?: Verification
  /**
   * Revoked by the orchestrator (2026-12-06 主人定案：注销过期或与新通过工单矛盾的旧工单): the ticket is a historical
   * reference only, its evidence is no longer checked, and its records stay where they were. `supersededBy` names the
   * verified ticket whose end contradicts this one, so the record says what it was replaced by. A person's stop cannot be
   * revoked, and a revoked ticket takes nothing more (see `Tickets.wake` and `Tickets.authorize`).
   */
  revoked?: { at: string; reason: string; supersededBy?: string }
  /**
   * A maintenance ticket (2026-12-06 主人定案): opened by the orchestrator itself for one class of runtime process errors that
   * stopped it working `MAINTENANCE_OCCURRENCES` times or more, handed to the repair agent outside the ordinary worker/review
   * flow, and closed by the orchestrator once the repair holds. `closed` carries the re-check behind that closure. This field
   * is the single criterion `maintenanceTicket` reads; such a ticket has two states only, running and completed.
   */
  maintenance?: { problem: MaintenanceProblem; occurrences: number; at: string; closed?: { at: string; recheck: string } }
  /** Work the review layer found outside this ticket's mandate when it passed the report: a follow-up must take it up. */
  followups?: string[]
  /**
   * 这些条目各自的标签（2026-12-12 主人定稿第 1、2 条）：`followups` 仍是主键——全树按逐字相等比较它——标签旁挂在这里，
   * 逐条按 `text` 对上 `followups` 里那一行。没有这一条记录的旧条目按 `UNTAGGED_FOLLOWUP` 读（见 `followupTagsOf`）。
   */
  followupTags?: FollowupEntry[]
  /**
   * The follow-ups the main Session decided against, with what it said in place of the work (2026-12-01). The record stays on
   * the ticket that listed them, whose end is untouched: `unclaimedFollowups` then stops owing them to the main Session, so a
   * restart does not ask again and the chain closes there. Nothing is deleted — a later `Tickets.createFollowup` still opens
   * one, and says what the decision against it was.
   */
  followupClosures?: FollowupClosure[]
  /**
   * 这一层 follow-up 被链深闸住（2026-12-12 主人定稿第 6 条）：`Tickets.createFollowup` 在层数超过 `FOLLOWUP_CHAIN_DEPTH`
   * 时不开单，把条目留在池里并在这里记下这一刻；这一层随之写成 `followup_tail` 契约、由契约总线直达前厅信箱，
   * 前厅用 `dragon_decide` 决定说回、另开单还是关掉。它也是 `Engine.reply` 那道 followup 门禁的全部判据：
   * 工单已结束且这里有记录，才有可发回的层。
   */
  followupNeedsReply?: { at: string; depth: number; limit: number; items: string[] }
  /**
   * The main Session's verdicts on the follow-ups above (2026-12-07): only a `confirmed` item enters the pool, so a wrong
   * demand dies here instead of becoming a ticket. A ticket whose review pass predates the check (`verification` is set,
   * see `legacyFollowups`) keeps its items in the pool unreviewed.
   */
  followupVerdicts?: FollowupVerdict[]
  /** Open question for a person; cleared by the executor or when the ticket ends. */
  attention?: Attention
  assignments: Assignment[]
  inputs: TicketInput[]
  /** Inputs not yet handed to a running assignment. */
  undelivered: string[]
  /**
   * Threads a Source made the ticket follow, such as its pull requests': a `ready` report ends the ticket only once
   * `followsDone` holds; the close that makes it hold ends the ticket with that outcome unless its work has not finished (see
   * `Tickets.unfinished`), and then its next `ready` or `dropped` report ends it.
   */
  follows?: Follow[]
  /** People's questions the worker answered, whose answers the main Session may send. */
  answers?: string[]
  /**
   * When the ticket's next step was authorized (`orchestrator_authorize`, or the same path for a person's approval).
   * An open review Session alone is not a dispatched one: this is the only signal that the review layer has
   * actually handed work to the worker, which `startReview` uses to let a queued launch through and `waitsForPerson`
   * to see that a blocked or failed ticket has new work.
   */
  authorizedAt?: string
  /**
   * The orchestrator's decision to leave the ticket waiting for prerequisite tickets (`orchestrator_authorize` with
   * `hold`, 2026-12-09; rewritten 2026-12-27): nothing reached the worker from it and the report it answers needs no
   * verdict. `at` names the step it covers, so a later report, Input or authorization moves the ticket on and is judged
   * as before. `watchTickets` names the live tickets that activate it: all of them ending releases the hold.
   * Unconditional holds (no prerequisite named) are no longer accepted; `kind` / `wakeAt` / the recheck fields stay as
   * the vocabulary of records written before that rule (see `judgeHold` in `src/core/stage.ts`).
   * `sinceAt` is the start of a continuous stretch and is not reset when the same hold is rewritten.
   */
  hold?: { at: string; sinceAt?: string; reason: string; kind?: HoldKind; watchTickets?: string[]; wakeAt?: string; staleAfterMs?: number
    recheckEveryMs?: number; lastCheckedAt?: string; nextCheckAt?: string }
  /**
   * The holds released automatically (2026-12-19, hold-wake), oldest first, capped: each entry names the `hold.at` it
   * ended, which is what makes a release idempotent across reloads, and the streak of entries close in time is what
   * stops waking a ticket that keeps falling back into holds (`holdReleaseStreak` in `src/core/stage.ts`).
   */
  holdReleases?: HoldRelease[]
  /**
   * The Forge change request of this ticket's worktree branch, when a Forge provider serves it (2026-12-16): `url` is the
   * canonical change-request address the review layer reads in its prompt, `branch` the branch it was found on. Written
   * once a provider binds it to the worker or review Session; a provider that is absent or serves no local checkout
   * leaves it undefined and nothing else changes.
   */
  forgeCr?: { url: string; branch: string }
  createdAt: string
  updatedAt: string
  /**
   * When the processing pause was first seen on this ticket, whose health window then stops running: on resume
   * `updatedAt` moves past the pause, as an Eval's deadline does (`Evals.due`). Absent while processing runs.
   */
  pausedAt?: string
  /**
   * The Triggers it was accepted from: the one that started it, and the batch its Eval held. A follow-up ticket was accepted
   * from no Trigger: it names the ticket whose review listed its work in `followupOf`, and the conversation that ticket
   * belongs to in `triggerId`.
   */
  origin: {
    triggerId: string
    triggerIds: string[]
    /** The one ticket whose follow-up this one continues: the chain it is the next layer of (see `followupChain`). */
    followupOf?: string
    /**
     * The other finished tickets whose follow-ups this one takes up as well (2026-12-01): `followupOf` names the single
     * chain it goes on with, and these are the tails joined into it, so several chains end in one ticket instead of one
     * ticket per chain. Only a ticket whose review listed follow-ups appears, and only while it had any left to take up
     * (see `unclaimedFollowups`): an id here means this ticket carries that ticket's work.
     */
    links?: string[]
    /**
     * 这张单是池里的聚合单（2026-12-12 主人定稿第 3、9 条；2026-12-18 起也按来源聚合）：`tag` 是它接走的那个标签的
     * 跨来源池，`source` 是它接走的那个来源工单的整池。同一组同时只允许一张在办（见 `Tickets.aggregateFollowups`）。
     */
    aggregate?: { tag: string } | { source: string }
  }
  /** What its Executor chose: its short name, directory and assignment text. */
  execution?: Execution
  /** The latest failed delivery of an Input to its worker, until a delivery succeeds. */
  delivery?: { error: string; at: string }
}
/**
 * A Thread a ticket follows, by its key: `own` when the ticket opened it, such as its own pull request, and when and how it
 * closed. `followsDone` holds once no Thread of its own is open, or, when the ticket has no `own` Thread, once every followed
 * Thread closed; the ticket then ends unless its work has not finished (see `Tickets.unfinished`).
 */
export interface Follow { thread: string; own: boolean; closed?: { at: string; outcome: 'merged' | 'closed' } }
export interface Execution { name: string; directory: string; assignment: string }
/**
 * A ticket's execution name: the worktree name the accept asked for plus the ticket id's first 12 characters, which
 * `DshExecutor.prepare` appends so no two tickets share a directory. It lives in core because the duplicate check in
 * `Evals.accept` compares the requested name against a ticket whose `execution.name` already carries the suffix.
 */
export const executionName = (worktree: string, ticketId: string): string => `${worktree}-${ticketId.slice(0, 12)}`
/** The worktree name an execution name was built from, for that comparison (`executionName` reversed). */
export const worktreeOf = (name: string): string => name.replace(/-[0-9a-f]{12}$/, '')

/** Whether a ticket is open: it has not ended. */
export const liveTicket = (ticket: Pick<Ticket, 'ended'>): boolean => !ticket.ended
/**
 * How many times one class of runtime process error must stop the orchestrator before it opens a maintenance ticket: fewer
 * is an occasional anomaly, not a broken flow (2026-12-06 主人定案).
 */
export const MAINTENANCE_OCCURRENCES = 3
/** Whether a ticket is a maintenance ticket: the one criterion every reader uses, never the scope or basis (see `Ticket.maintenance`). */
export const maintenanceTicket = (ticket: Pick<Ticket, 'maintenance'>): boolean => ticket.maintenance !== undefined
/** The live maintenance ticket of one error class, if any: one class has one ticket at a time (see `Tickets.createMaintenance`). */
export const liveMaintenance = (tickets: readonly Ticket[], code: string): Ticket | undefined =>
  tickets.find(ticket => liveTicket(ticket) && maintenanceTicket(ticket) && ticket.maintenance!.problem.code === code)
/** How a ticket ended. */
export const ticketOutcome = (ticket: Pick<Ticket, 'ended'>): TicketOutcome | undefined => ticket.ended?.outcome
export const runningAssignment = (ticket: Ticket): Assignment | undefined => ticket.assignments.find(assignment => assignment.state === 'running')
/**
 * Whether a Trigger reached a ticket: it started the ticket, came to it as an Input, or is on a Thread the ticket subscribes
 * to; with `context` false, not a Thread the ticket follows only for context, where its worker may read but not write.
 */
export function reached(ticket: Ticket, trigger: Trigger, thread: (key: string) => Thread | undefined, context = true): boolean {
  if (ticket.origin.triggerId === trigger.id) return true
  const input = ticket.inputs.some(item => item.kind === 'trigger' && item.triggerId === trigger.id)
  return trigger.threads.some(ref => {
    const current = thread(threadKey(ref))
    return current?.subscriptions.includes(ticket.id) === true && (context || !current.context?.includes(ticket.id))
  }) || (input && (context || !trigger.threads.every(ref => thread(threadKey(ref))?.context?.includes(ticket.id))))
}
export const latestAssignment = (ticket: Ticket): Assignment | undefined => ticket.assignments.at(-1)
/** The latest report any of a ticket's Assignments made, which is what the ticket last said. */
export const latestReport = (ticket: Pick<Ticket, 'assignments'>): Assignment['report'] => ticket.assignments.findLast(assignment => assignment.report)?.report
/**
 * Until when a ticket's worker had a turn to read what reached it: its latest report, but a progress report when `progress`
 * is false, or the end of its latest turn, whichever is later.
 */
export function readUntil(ticket: Pick<Ticket, 'assignments'>, progress = true): string {
  const report = ticket.assignments.findLast(assignment => assignment.report && (progress || assignment.report.state !== 'progress'))?.report
  return [report?.at ?? '', ...ticket.assignments.map(assignment => assignment.idleAt ?? '')].reduce((a, b) => a > b ? a : b)
}
/**
 * Whether a ticket waits for a decision: its latest Assignment reported blocked or failed, and neither a person's nor the
 * owner Session's message (`person`) nor the review layer's authorization (`authorizedAt`, an instruction that reached the
 * worker) came since. A later report that is neither state, or a retry, which starts a new Assignment, lifts it too.
 */
export function waitsForPerson(ticket: Ticket): boolean {
  const report = latestAssignment(ticket)?.report
  // A review's own failed turn is not a worker block waiting for a person: its review chain still owes the verdict.
  if (report?.by === 'review') return false
  if (report?.state !== 'blocked' && report?.state !== 'failed') return false
  // 2026-11-24：review 用 orchestrator_authorize 下发 instruction 之后 worker 已有新工作，不再算等人。
  if (ticket.authorizedAt && ticket.authorizedAt > report.at) return false
  return !ticket.inputs.some(input => input.kind === 'trigger' && person(input) && !input.context && input.at > report.at)
}
/**
 * The items a follow-up ticket's Mandate scope carries: its review's list, one per line (see `Tickets.createFollowup`), so an
 * item that itself spans lines is compared by its lines.
 */
export const scopeItems = (scope: string): string[] => scope.split('\n').map(text => text.trim()).filter(Boolean)
/**
 * Whether `child` took up `id`'s follow-ups: it is the ticket `followupOf` names, or one that joined it with others
 * (`links`). Both are read wherever a source asks who carries its tails.
 */
export const tookUp = (child: Pick<Ticket, 'origin'>, id: string): boolean => child.origin.followupOf === id || child.origin.links?.includes(id) === true
/**
 * The follow-ups `ticket` listed that no ticket has taken up yet, which are the ones an end still owes the main Session. A
 * follow-up ticket's Mandate scope is exactly the items it took up (`Tickets.createFollowup`, and `takeUpFollowup` for the
 * ones it takes later), so an item is taken up once any ticket this one's follow-up opened, or that linked it with others
 * (`origin.links`), carries it word for word — the same comparison `createFollowup` itself makes, with no topic similarity.
 * Two children carrying the item still count as one: the second call takes them up on the first rather than opening beside
 * it. The items the main Session decided against (`followupClosures`) are settled too: they owe it nothing more, however
 * often a restart replays the end.
 * Only an item the main Session confirmed enters the pool (2026-12-07): a demand it judged `rejected`, `invalid` or
 * `unverified` stays out, so a wrong follow-up dies before a ticket is opened for it. A ticket whose review pass predates
 * the check (`legacyFollowups`) owes its items no verdict — they were in the pool before there was a gate — and they read
 * as confirmed.
 */
export function unclaimedFollowups(ticket: Ticket, tickets: readonly Ticket[]): string[] {
  return pooled(ticket, takenItems(tickets).get(ticket.id) ?? new Set())
}
/**
 * The unclaimed follow-ups of every ticket, from one table-wide scan: a caller asking about many tickets at once
 * (the maintenance probe) pays the scan once instead of once per ticket.
 */
export function unclaimedFollowupsOf(tickets: readonly Ticket[]): Map<string, string[]> {
  const taken = takenItems(tickets)
  return new Map(tickets.map(ticket => [ticket.id, pooled(ticket, taken.get(ticket.id) ?? new Set())]))
}
/**
 * The items the tickets that took up each ticket's follow-ups carry, by the ticket they took them from: one scan for a whole
 * table, because asking per ticket made a full scan quadratic (546 tickets: 58.9 s measured on the 2026-12-09 store, and the
 * pass that aggregates the pool runs this every few seconds). `tookUp` is the relation either way — `followupOf` names the one
 * chain a ticket continues and `links` the tails it joined.
 */
export function takenItems(tickets: readonly Ticket[]): Map<string, Set<string>> {
  const taken = new Map<string, Set<string>>()
  for (const child of tickets) {
    const carried = scopeItems(child.mandate.scope)
    if (!carried.length) continue
    for (const id of [child.origin.followupOf, ...child.origin.links ?? []]) {
      if (!id) continue
      const items = taken.get(id) ?? new Set<string>()
      for (const text of carried) items.add(text)
      taken.set(id, items)
    }
  }
  return taken
}
/** The items `ticket` still owes under `taken`: the rule `unclaimedFollowups` documents, over a table-wide scan. */
function pooled(ticket: Ticket, taken: ReadonlySet<string>): string[] {
  // 注销的工单是历史参考：它的证据链不再核对，它列的 follow-up 也不再欠主会话一条决策。
  if (ticket.revoked) return []
  const items = (ticket.followups ?? []).map(text => text.trim()).filter(Boolean)
  if (!items.length) return []
  const closed = new Set((ticket.followupClosures ?? []).flatMap(closure => closure.items.map(text => text.trim())))
  const judged = new Set((ticket.followupVerdicts ?? []).filter(verdict => verdict.state !== 'confirmed')
    .flatMap(verdict => verdict.items.map(text => text.trim())))
  const legacy = legacyFollowups(ticket)
  return items.filter(text => !taken.has(text) && !closed.has(text) && !judged.has(text)
    && (legacy || verdictOf(ticket, text)?.state === 'confirmed'))
}
/** The tags `text` is filed under on `ticket`; an item recorded before tags existed reads as the migration marker `未分类`. */
export function followupTagsOf(ticket: Pick<Ticket, 'followupTags'>, text: string): string[] {
  const entry = (ticket.followupTags ?? []).find(item => item.text.trim() === text.trim())
  return entry?.tags.length ? entry.tags : [UNTAGGED_FOLLOWUP]
}
/** One pooled follow-up: its words, the tags it is filed under, and the ticket whose review listed it. */
export interface FollowupPoolItem { ticketId: string; text: string; tags: string[] }
/** One tag's pool: the tag, and the pooled items filed under it. */
export interface FollowupGroup { tag: string; items: FollowupPoolItem[] }
/** One source ticket's pool: the ticket that listed the items, and the ones no ticket carried yet. */
export interface FollowupSourceGroup { ticketId: string; items: FollowupPoolItem[] }
/**
 * 池里所有还没被接手的条目，逐条带出它的标签与来源单（2026-12-12 主人定稿第 3、11 条）。计数口径就是
 * `unclaimedFollowups`：已被别的单接走的不算，于是一条条目被某张单接走之后就不再出现在任何标签的池里。逐字相同的一条
 * 只留一条——同一段话即使被两张单都列过也只有一处可开，重复列出不该把某个标签的计数推过阈值。
 */
export function followupPool(tickets: readonly Ticket[]): FollowupPoolItem[] {
  const taken = takenItems(tickets), seen = new Set<string>(), pool: FollowupPoolItem[] = []
  for (const ticket of tickets) for (const text of pooled(ticket, taken.get(ticket.id) ?? new Set())) {
    if (seen.has(text)) continue
    seen.add(text)
    pool.push({ ticketId: ticket.id, text, tags: followupTagsOf(ticket, text) })
  }
  return pool
}
/**
 * 可以聚合的池：来源单的每条 follow-up 都判过了的那部分（`unjudgedFollowups` 为空），且它最后一次写已过去
 * `FOLLOWUP_AGGREGATE_SETTLE_MS`（`now` 是 ISO 时间，缺省为当前时间）。边核边开会把同一来源拆成几张单、越开越多，所以
 * 还有未判条目的来源整张等着，一条也不进；刚写完的来源同理，给主会话留出 close 的窗口。已被接走、被关掉、被判死的
 * 照旧不在池里（`followupPool`）。
 */
export function aggregatablePool(tickets: readonly Ticket[], now: string = new Date().toISOString()): FollowupPoolItem[] {
  const pool = followupPool(tickets), byId = new Map(tickets.map(ticket => [ticket.id, ticket])), pending = new Set<string>()
  const at = Date.parse(now)
  for (const id of new Set(pool.map(item => item.ticketId))) {
    const ticket = byId.get(id)
    if (ticket && (unjudgedFollowups(ticket, tickets).length || stillSettling(ticket, at))) pending.add(id)
  }
  return pool.filter(item => !pending.has(item.ticketId))
}
/** Whether `ticket` was written so recently that the main Session may still be deciding on its follow-ups. */
function stillSettling(ticket: Pick<Ticket, 'updatedAt'>, at: number): boolean {
  const written = Date.parse(ticket.updatedAt)
  // 时间读不出来时不压着：一条坏时间戳不该让池永远不开。
  return Number.isFinite(at) && Number.isFinite(written) && at - written < FOLLOWUP_AGGREGATE_SETTLE_MS
}
/**
 * 按标签分组的可聚合池（第 3、9、10、11 条）：`未分类` 是迁移标记，不参与聚合；其余每个标签一组，组里是池内还没被接手的
 * 条目。一条带两个标签的条目同时出现在两组里，但它在组内只算一条；被某张单接走之后它退出两组，所以两个标签不会把它各数一次。
 * `now` 透传给 `aggregatablePool`：同一个时间判据，不另起一套池视图。
 */
export function followupGroups(tickets: readonly Ticket[], now?: string): FollowupGroup[] {
  const groups = new Map<string, FollowupPoolItem[]>()
  for (const item of aggregatablePool(tickets, now)) {
    for (const tag of new Set(item.tags)) {
      if (tag === UNTAGGED_FOLLOWUP) continue
      groups.set(tag, [...groups.get(tag) ?? [], item])
    }
  }
  return [...groups].map(([tag, items]) => ({ tag, items }))
}
/** 按来源工单分组的同一个可聚合池：单条也成组，开不开由阈值判（见 `Tickets.aggregateFollowups`）；`now` 同 `followupGroups`。 */
export function followupSourceGroups(tickets: readonly Ticket[], now?: string): FollowupSourceGroup[] {
  const groups = new Map<string, FollowupPoolItem[]>()
  for (const item of aggregatablePool(tickets, now)) groups.set(item.ticketId, [...groups.get(item.ticketId) ?? [], item])
  return [...groups].map(([ticketId, items]) => ({ ticketId, items }))
}
/** The pool an aggregate ticket took up, as one key (`tag:<tag>` or `source:<ticketId>`), or undefined for every other ticket. */
export function aggregateKeyOf(ticket: Pick<Ticket, 'origin'>): string | undefined {
  const aggregate = ticket.origin.aggregate
  if (!aggregate) return undefined
  return 'tag' in aggregate ? `tag:${aggregate.tag}` : `source:${aggregate.source}`
}
/**
 * The items no verdict covers yet, which the main Session still owes a check: the ones it has to judge before the pool
 * holds them. A ticket whose review pass predates the check owes nothing here — its items never passed a gate to begin
 * with, and re-judging them would hand the main Session every follow-up the store already carries.
 */
export function unjudgedFollowups(ticket: Ticket, tickets: readonly Ticket[]): string[] {
  if (ticket.revoked || legacyFollowups(ticket)) return []
  const items = (ticket.followups ?? []).map(text => text.trim()).filter(Boolean)
  if (!items.length) return []
  const taken = new Set(tickets.filter(other => tookUp(other, ticket.id)).flatMap(other => scopeItems(other.mandate.scope)))
  const closed = new Set((ticket.followupClosures ?? []).flatMap(closure => closure.items.map(text => text.trim())))
  return items.filter(text => !taken.has(text) && !closed.has(text) && !verdictOf(ticket, text))
}
/**
 * Whether the ticket's review pass happened before the follow-up check existed: `Tickets.review` wrote its own
 * `verification` then and nothing about its items (2026-12-07 moved that verdict to the items themselves).
 */
export const legacyFollowups = (ticket: Pick<Ticket, 'verification'>): boolean => ticket.verification !== undefined
/** The verdict that settled `text` on `ticket`, if any. */
export const verdictOf = (ticket: Pick<Ticket, 'followupVerdicts'>, text: string): FollowupVerdict | undefined =>
  (ticket.followupVerdicts ?? []).find(verdict => verdict.items.some(item => item.trim() === text.trim()))
/** Whether `text` sits in the pool, which is what a ticket may be opened for: confirmed, and not already taken. */
export const inPool = (ticket: Ticket, tickets: readonly Ticket[], text: string): boolean =>
  unclaimedFollowups(ticket, tickets).includes(text.trim())
/**
 * The tickets that took up `ticket`'s follow-ups, as the ticket list holds them: its own follow-up ticket, and the tickets
 * that linked it with others (`origin.links`). The other direction of `origin.followupOf` and `origin.links`, read from the
 * list rather than stored twice, so an old ticket can be asked whose tails carry its work.
 */
export function takenUpBy(id: string, tickets: readonly Ticket[]): string[] {
  return tickets.filter(other => tookUp(other, id)).map(other => other.id)
}
/**
 * How deep in its chain a ticket sits: `depth` 0 for a ticket a person's request started, 1 for the follow-up ticket its
 * review opened, and so on, with `root` naming the ticket the chain started on and `sources` the tickets above it, nearest
 * first. `followupOf` names the one chain a ticket continues and `links` the other tickets whose tails it joined, so a
 * ticket that joins several chains sits one layer past the deepest of them: the walk follows the deepest parent, and
 * linking can no more bypass the layer limit than a follow-up can (see `FOLLOWUP_CHAIN_DEPTH`). The walk stops on a repeat
 * (an id cannot name itself, so this is only a guard against a stored record that came loose) and on a source that is no
 * longer stored.
 */
export function followupChain(ticket: Pick<Ticket, 'id' | 'origin'>, tickets: readonly Ticket[]): { depth: number; root: string; sources: string[] } {
  const byId = new Map<string, Pick<Ticket, 'id' | 'origin'>>(tickets.map(item => [item.id, item]))
  // The ticket itself is read even when the list does not hold it, as a run that only has the record at hand still asks.
  byId.set(ticket.id, ticket)
  /** The longest chain above `id`, nearest first. */
  const above = (id: string, seen: readonly string[]): string[] => {
    const item = byId.get(id)
    if (!item) return []
    let deepest: string[] = []
    for (const parent of [item.origin.followupOf, ...item.origin.links ?? []]) {
      if (!parent || seen.includes(parent)) continue
      const chain = [parent, ...above(parent, [...seen, parent])]
      if (chain.length > deepest.length) deepest = chain
    }
    return deepest
  }
  const sources = above(ticket.id, [ticket.id])
  return { depth: sources.length, root: sources.at(-1) ?? ticket.id, sources }
}
