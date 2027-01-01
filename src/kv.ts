/**
 * Typed key-value store keys and key families grouped by the single component that owns and writes each family.
 * Readers and writers refer to a record by its entry here so each key is spelled once with its value type.
 */
import type { PromptVersion } from './app/prompts.ts'
import type { ProcessErrorOccurrences } from './app/process-errors.ts'
import type { SettingsVersion } from './app/store.ts'
import type { SettingsSave } from './policy.ts'
import type { Retry } from './sources/github.ts'
import type { RepositoryLedger, RepositoryRecord } from './sources/github-repos.ts'
import type { SessionCursor } from './sources/session.ts'
import type { SwarmEvent } from './swarm/board.ts'
import type { SchedulerState } from './swarm/scheduler.ts'

/** Key of a KV record whose value has type `V`; a plain string represents an untyped key. */
export type Key<V> = string & { readonly __value?: V }
/** Family of KV records sharing a prefix: callable to build a key from its name parts, and exposing `prefix` for listing. */
export type Family<V, A extends unknown[]> = ((...name: A) => Key<V>) & { readonly prefix: string }
/** Define a single typed KV key; external Source plugins use `record` and `family` to type their own keys. */
export const record = <V>(key: string) => key as Key<V>
/** Define a KV key family whose keys join `prefix` and name parts with `:` (or a custom `format`). */
export function family<V, A extends unknown[] = [string]>(prefix: string, format = (...name: A) => name.join(':')): Family<V, A> {
  return Object.assign((...name: A) => `${prefix}${format(...name)}` as Key<V>, { prefix })
}

/**
 * The context gate's record of one Session: the turns in a row it bounced on one step of the Session's ticket (`misses`), and
 * the `failed` report the gate itself wrote for that step (`gated`, its report time and the step it names). Kept in the
 * Store so an in-process reload of dsh-superagent reads the same count back instead of chasing the step again.
 */
export interface ExecutorGate { misses?: { stamp: string; count: number }; gated?: { at: string; step: string } }

/** The review layer's pending marks for one ticket: when an executor's completion notice reached its Session
 * (`settled`) and when a person's answer did (`answer`). `DshExecutor.pendingReview` reads them to decide the step a
 * review still owes, so they live in the Store: an in-process reload of dsh-superagent loses the Executor's memory.
 */
export interface ExecutorReview { settled?: string; answer?: string }

/**
 * One failed model route of the executor chain: it is skipped until `until` (ISO time) and the reason is kept for
 * the report and the health text.
 */
export interface ModelCooldownEntry { until: string; reason: string }
/**
 * The executor model chain's cooldown table: the chain signature it was written for (see `chainSignature`), and one
 * entry per route label (`provider/model`). A changed chain reads as an empty table, so an edited chain never
 * inherits another chain's cooldowns; the record survives a reload because it lives in the Store.
 */
export interface ModelCooldowns { chain: string; entries: Record<string, ModelCooldownEntry> }

/**
 * One probe problem the repair bridge follows: how often it recurred, the latest first-hand evidence, the repair
 * ticket the orchestrator opened for it while it ran, and the repair request that asked for it. The fingerprint keys
 * it, so a recurring problem keeps one record.
 */
export interface MaintenanceMismatch {
  probeId: string
  /** The error class the repair request names and the orchestrator dedupes by; a problem keeps it across inspections. */
  code: string
  severity: 'warn' | 'mismatch'
  count: number
  firstAt: string
  lastAt: string
  evidence: string
  /** The maintenance ticket that owns this problem, while it is live or until a re-check clears it. */
  ticketId?: string
  /** When the latest evidence was appended to that ticket, so unchanged evidence is not appended again. */
  appendedAt?: string
  /** When a later inspection found it gone and pushed the re-green credential: it is reported once. */
  greenAt?: string
  /** When the latest repair request for this fingerprint was relayed to the orchestrator. */
  requestedAt?: string
  /** The request id relayed, so the record and the sheet agree on which request is in flight. */
  requestId?: string
  /** When the owning repair ticket ended: the closure written back from the ticket table. */
  closedAt?: string
}
/** Why one fingerprint is not reported again for a while: its repair ticket closed, a person dismissed its RSI proposal, or the front hall rejected its assessment. */
export interface MaintenanceCooldown {
  at: string
  until: string
  reason: 'closed' | 'dismissed' | 'rejected'
  /**
   * The weekly architecture snapshot this cool-down was written for (`RsiRecord.snapshotAt`). Absent on records
   * written before it existed, which fall back to the ISO week stamp in the fingerprint (see `Rsi`'s `sameSnapshot`).
   */
  snapshotAt?: string
}
/**
 * How far a history-scanning probe has already been repaired: records at or before `at` are history and never report a
 * mismatch again (架构 §3.2 的水位线). The repair bridge advances it when a repair ticket of the class closes; a probe
 * reads `max(this, now - 24h)`.
 */
export interface MaintenanceWatermark { at: string; reason: 'closed' | 'deployed'; probeId: string; ticketId?: string }
/**
 * The inspection cadence's persisted anchor: when the last round started and when the next one is due. Both are written
 * after every round (scheduled or manual), so a reload or a host restart never resets the 30-minute countdown, and an
 * anchor already in the past runs one catch-up round at once.
 */
export interface MaintenanceSchedule { lastRunAt: string; nextRunAt: string }
/**
 * The RSI assessment cycle's persisted state: when an assessment last ran (the idle floor and the active cadence count
 * from it), the last batch number (the next batch id continues it), the sheets waiting to merge (a reload between two
 * merges loses none), and how many tickets had completed then (the active cadence counts new ones from it).
 */
export interface MaintenanceRsiCycle { lastMergedAt?: string; lastBatchSeq: number; pendingSheetIds: string[]; lastCompleted?: number }
/**
 * The anomaly-spike debounce (卷宗 §4.1): the cause classes that last triggered an immediate assessment and when. The
 * same class set inside `RSI_SPIKE_DEBOUNCE_MS` does not trigger another one.
 */
export interface MaintenanceSpike { at: string; keys: string[] }
/**
 * How a scanned component may be changed: a public repository of our own, a locally mounted bundle, an upstream
 * component we may contribute a pull request to, or third-party code we only read (never propose a change to).
 */
export type ArchitectureRepoClass = 'own_public' | 'local_bundle' | 'upstream_pr_eligible' | 'third_party_readonly'
/**
 * One component's static health: its class (see `ArchitectureRepoClass`), size, and the two subtraction readings of
 * its own code (named exports nothing else mentions, source files nothing else imports).
 */
export interface ArchitectureComponent {
  name: string
  repoClass: ArchitectureRepoClass
  files: number
  lines: number
  maxModuleLines: number
  deadExports: number
  orphanFiles: number
}
/**
 * The weekly architecture snapshot (see `src/maintenance/architecture.ts`): one bounded scan of the deployment's own
 * source, the components the installed profile mounts and any configured component roots, kept so a week of daily
 * rows read the same numbers instead of rescanning. The growth streak is how many consecutive weekly scans only grew;
 * the samples name real files for a proposal's target. Every field added after the first shape is optional, so an old
 * stored snapshot still reads.
 */
export interface ArchitectureSnapshot {
  /** When the scan ran: the weekly gate and the snapshot's freshness are read from it. */
  at: string
  sourceFiles: number
  sourceLines: number
  maxModuleLines: number
  /** The biggest module, the landing a split proposal names. */
  largestModule?: string
  largeModules: number
  duplicateGroups: number
  duplicateSample?: { name: string; files: string[]; lines: number }
  /** Consecutive weekly scans where lines grew and files did not shrink. */
  growthStreak: number
  /** Files an I/O error kept from being read: the totals are a lower bound when it is set. */
  unreadableFiles?: number
  /** A cap (the shared scan budget or a per-root one) cut this scan short: the totals are a lower bound. */
  truncated?: boolean
  /**
   * The source-configuration fingerprint the scan ran with (the configured roots, exclusions, catalog and archive
   * directory, normalized and sorted): a snapshot written under another configuration is stale even inside the week,
   * so a changed configuration rescans once. Absent on snapshots written before the field existed (also stale).
   */
  sources?: string
  /** The heaviest components by source lines, at most `ARCH_COMPONENT_TOP` of them. */
  components?: ArchitectureComponent[]
  /** How many components the scan measured in total, the ranking above being only its top. */
  componentsTotal?: number
  /** Named exports no other source file of the same component mentions, tests/entries/declarations excluded. */
  deadExports?: number
  deadExportSamples?: { file: string; symbol: string }[]
  /** Source files a component's entries and configs do not point at and no other file imports. */
  orphanFiles?: number
  orphanFileSamples?: string[]
  /**
   * Actionable subtraction readings: only components whose `repoClass` is modifiable (`own_public` / `local_bundle` /
   * `upstream_pr_eligible`) are counted and sampled. The global `deadExports` / `orphanFiles` fields remain the full
   * observation panorama (including third-party read-only components). Old snapshots may lack these fields.
   */
  actionableDeadExports?: number
  actionableDeadExportSamples?: { file: string; symbol: string }[]
  actionableOrphanFiles?: number
  actionableOrphanFileSamples?: string[]
  /** Subdirectories of the configured bundle archive that the installed profile does not mount (never deleted). */
  unusedBundles?: number
  unusedBundleSamples?: string[]
  /** Files skipped because they exceed the per-file scan cap: not read, not counted, and never a reason to truncate the scan. */
  oversizedFiles?: number
  oversizedFileSamples?: string[]
  /** Lines this full scan added to (positive) or removed from (negative) the previous snapshot's sourceLines. */
  netLineDelta?: number
}

/**
 * The stage timings of one slow maintenance round, in milliseconds: the probes, the architecture scan inside the
 * telemetry pass, the metrics roll-up itself and the RSI cycle that runs after the sheet is stored.
 */
export interface MaintenanceRoundStages {
  inspectProbesMs?: number
  archScanMs?: number
  metricsMs?: number
  rsiCycleMs?: number
}
/**
 * The day's slow-channel round durations and the latest round's stage timings (KV, bounded by `PERF_ROUND_SAMPLES_MAX`
 * per day): a new day starts a fresh distribution, and the row reads P50/P90 from here instead of one last reading.
 */
export interface MaintenancePerf {
  /** The ISO day the `rounds` belong to. */
  date: string
  /** The day's slow-round durations in ms, oldest first. */
  rounds: number[]
  /** The latest slow round's stage timings in ms (a stage that did not run that round is absent). */
  stages?: MaintenanceRoundStages
  /** The stage of the latest round that took the longest, for attribution; a key of `MaintenanceRoundStages`. */
  slowestStage?: keyof MaintenanceRoundStages
}
/** The last plugin start / reload from construction to ready: written by the Runtime and read for `perf.reloadMs`. */
export interface MaintenanceReload { at: string; ms: number }
/** Per-name last call time (ISO) of the tools and skills the event stream has reported (max-folded, idempotent). */
export interface SurfaceCalls { tools: Record<string, string>; skills: Record<string, string> }
/**
 * The static-surface reading: which injected tools and skills the event stream did not call in the window, heaviest
 * registration line first (at most `SURFACE_TOP` of each), plus how many of each were measured in total.
 */
export interface MaintenanceSurface {
  at: string
  windowDays: number
  zeroCallTools: string[]
  zeroCallSkills: string[]
  tools: number
  skills: number
  /** Coverage is insufficient to treat zero-call as strong evidence (first baseline / thin event window). */
  coverageInsufficient?: boolean
  /** Human-readable coverage note (scan boundaries / possible misses). */
  coverageNote?: string
}

/** Per-scheduler cumulative swarm retry totals cursor: used to compute per-day reclaim deltas. */
export interface SwarmReclaimCursor {
  /** ISO day this baseline belongs to. */
  date: string
  /** Per-scheduler cumulative retry total at the start of `date` (or at first observation). */
  baselines: Record<string, number>
  /** Last observed per-scheduler cumulative retry total (carried across days to seed next day's baseline). */
  totals: Record<string, number>
}

/** One attention contract a front-hall turn settled; its non-human assistant reply Trigger is bound at turn/end. */
export interface AttentionReplyBinding { contractId: string; ticketId: string; attentionId: string }
/** Runtime: the bindings waiting for one front-hall turn's final assistant reply (KV value). */
export interface AttentionReplyPending { sessionId: string; turn: number; bindings: AttentionReplyBinding[] }

export const KV = {
  /** Store: current database schema version. */
  store: { schema: record<number>('schema') },
  /** Settings: current revision, per-block revision, and saved settings snapshots (including the current one). */
  settings: { revision: record<number>('settings-revision'),
    block: family<number, [block: SettingsSave]>('settings-block-revision:'),
    version: family<SettingsVersion, [revision: number]>('settings-version:') },
  /** Prompts: current revision and saved prompt versions. */
  prompts: { revision: record<number>('prompt-revision'), version: family<PromptVersion, [revision: number]>('prompt-version:'),
    /** The built-in text of a prompt part an override was edited from, by its `base`, which shows what an upgrade changed. */
    builtIn: family<string, [base: string]>('prompt-built-in:') },
  /** Runtime: the main Session's ID, and when a decision's delivery went out, by its request id (see `Runtime`); a candidate card keeps its own record on its Eval (`Evaluation.card`). */
  runtime: { masterId: record<string>('master-id'),
    decisionDelivered: family<string, [requestId: string]>('decision-delivered:'),
    /** Attention contracts a front-hall turn settled, waiting for that turn's non-human assistant reply to bind (see Runtime). */
    attentionReply: family<AttentionReplyPending, [session: string, turn: number]>('attention-reply:') },
  /** Sessions: prompt revisions each Session has worked under, ordered oldest first; the last entry (`.at(-1)`) is its active revision. */
  sessions: { prompts: family<number[], [session: string]>('session-prompts:'),
    /** Session Source: the next event seq to read per watched Session (see `SessionCursor`); advanced only after a turn is handled. */
    cursor: family<SessionCursor, [session: string]>('session-cursor:'),
    /** archiveTicket() 已对该 session 完成过一次归档尝试（成功归档或确认从未启动）。用于区分“首次归档/never launched”（未见过）与“用户在既有归档后全量 unarchive 的重入”（见过但当前不在归档集合）（2026-12-27，工单 7cef2475 scope-5）。 */
    archiveSeen: family<boolean, [session: string]>('session-ticket-archive-seen:') },
  /**
   * Executor: the host process (its pid) that last ran `resume()`. It outlives both an in-process reload of dsh-superagent
   * and a host restart, so the next apply can tell the two apart (see `DshExecutor.interruptionCause`); the pid of the
   * process whose unload kept the executors for a successor instance, which `resume()` reads once and clears (see
   * `DshExecutor.shutdown`); the context gate's record per Session, by Session (see `ExecutorGate`); the review
   * layer's pending marks per ticket, which `resume()` continues from after a reload (see `ExecutorReview`); and the
   * model chain's cooldowns (see `ModelCooldowns`).
   */
  executor: { hostPid: record<number>('executor-host-pid'), kept: record<number>('executor-kept-for-reload'),
    gate: family<ExecutorGate, [session: string]>('executor-gate:'),
    review: family<ExecutorReview, [ticket: string]>('executor-review:'),
    cooldowns: record<ModelCooldowns>('executor-model-cooldowns') },
  /** Process errors: one class's occurrences since its last repair, by error code (see `ProcessErrors`). */
  processErrors: { occurrences: family<ProcessErrorOccurrences, [code: string]>('process-error:') },
  /**
   * Maintenance: the repair bridge's record per problem fingerprint (see `MaintenanceMismatch`), the cool-down after
   * its ticket closed, the 14-day cool-down of a dismissed RSI proposal, the RSI cadence's last evaluation (when,
   * and how many tickets had completed then), the inspection cadence's anchor (see `MaintenanceSchedule`), and the
   * 24-to-1 RSI cycle's state (see `MaintenanceRsiCycle`). Inspection history, inspection sheets, telemetry days,
   * RSI proposals and RSI batches are rows of their own tables in the Store, not KV records.
   */
  maintenance: { mismatch: family<MaintenanceMismatch, [fingerprint: string]>('maintenance-mismatch:'),
    cooldown: family<MaintenanceCooldown, [fingerprint: string]>('maintenance-cooldown:'),
    /** The last closed repair per probe class: history probes never scan before it (see `MaintenanceWatermark`). */
    watermark: family<MaintenanceWatermark, [probeId: string]>('maintenance-watermark:'),
    /** One cool-down per problem: a weekly arch path is scoped by its snapshot, so a newer snapshot is not blocked by an older one's. */
    proposalCooldown: family<MaintenanceCooldown, [fingerprint: string, snapshotAt?: string]>('maintenance-proposal-cooldown:',
      (fingerprint, snapshotAt) => snapshotAt ? `${fingerprint}@${snapshotAt}` : fingerprint),
    /** The last RSI evaluation, so one pass cycle can tell when the daily tick or the completed-ticket batch is due. */
    evaluation: record<{ at: string; completed: number }>('maintenance-evaluation'),
    /** The inspection anchor: a reload reads it back instead of restarting the countdown. */
    schedule: record<MaintenanceSchedule>('maintenance-schedule'),
    /** The dynamic RSI cycle: last assessment, last batch number, the unmerged sheet queue and its completed-ticket mark. */
    rsiCycle: record<MaintenanceRsiCycle>('maintenance-rsi-cycle'),
    /** The anomaly-spike debounce: the classes that last triggered an immediate assessment, and when (see `MaintenanceSpike`). */
    spike: record<MaintenanceSpike>('maintenance-spike'),
    /** The telemetry event-stream cursor: the last event seq folded into the day's metric row (see `recordMetrics`). */
    metricCursor: record<{ seq: number; at: string }>('maintenance-metric-cursor'),
    /** The weekly architecture snapshot the arch metrics read: one scan per week, with its growth streak (see `ArchitectureSnapshot`). */
    architecture: record<ArchitectureSnapshot>('maintenance-architecture'),
    /** The day's slow-round durations and the latest round's stage timings (see `MaintenancePerf`). */
    perf: record<MaintenancePerf>('maintenance-perf'),
    /** The last plugin start / reload from construction to ready (see `MaintenanceReload`). */
    reload: record<MaintenanceReload>('maintenance-reload'),
    /** The last call time per tool and skill name, for the zero-call surface reading (see `SurfaceCalls`). */
    surfaceCalls: record<SurfaceCalls>('maintenance-surface-calls'),
    /** The injected tools and skills with no call in the window, heaviest first (see `MaintenanceSurface`). */
    surface: record<MaintenanceSurface>('maintenance-surface'),
    /** Per-scheduler cumulative retry totals baseline/cursor for per-day swarm.reclaims delta. */
    swarmReclaimCursor: record<SwarmReclaimCursor>('maintenance-swarm-reclaim-cursor') },
  /** Schema 11 migration: legacy main-Session queues imported into the effect table. */
  queues: { relays: record<{ id: string; text: string }[]>('relay-queue'), unsubscribed: record<string[]>('subscription-results'),
    prompts: record<number | null>('prompt-notification'), settings: record<number | null>('settings-notification') },
  /** Per-Source resolved display names mapping a named ID (such as a Feishu chat ID) to its display name. */
  sources: { labels: family<Record<string, string>, [source: string]>('source-labels:') },
  /**
   * GitHub Source: notification cursor and pending retries; per-Issue/PR read cursor shared by notification and polled reads,
   * keyed by the Thread's id (the number in the configured repository, `owner/name#number` elsewhere) because numbers repeat
   * across repositories; per-stream cursor, start times by kind, and ETag (the anchor repository keeps `stream(stream.id)`,
   * any other watched repository uses `stream(`${stream.id}@${repository}`)`); default-branch CI state (the anchor keeps
   * `branchCi`, other watched repositories use `branchCiByRepository(repository)`); and per-PR CI fingerprint
   * and revision (`revision` counts reported CI changes so each produces a distinct Trigger ID).
   */
  github: { since: record<string>('github-since'), retries: record<Record<string, Retry>>('github-retry'),
    cursor: family<string, [thread: string]>('github-cursor:'),
    stream: family<{ since: string; started: Record<string, string>; etag?: string }, [stream: string]>('github-stream:'),
    branchCi: record<{ branch?: string; failures?: string[]; revision: number }>('github-branch-ci'),
    branchCiByRepository: family<{ branch?: string; failures?: string[]; revision: number }, [repository: string]>('github-branch-ci:'),
    ci: family<{ fingerprint: string; revision: number }, [thread: string]>('github-ci:'),
    /** Review queue: the fingerprint last emitted per list and Thread, so an unchanged entry emits no second Trigger. */
    reviewQueue: family<{ fingerprint: string; at: string; sha?: string }, [list: string, thread: string]>('github-review-queue:'),
    /**
     * Repository lifecycle: the ledger of known repositories by owner/name (source, pinned, timestamps, archived and
     * accessible flags), the last read-only account scan (with its error, if it failed), and the plan it produced
     * (mounted, evicted with reasons, deferred) as the maintenance ledger.
     */
    repositories: record<Record<string, RepositoryRecord>>('github-repositories'),
    repositorySync: record<{ at: string; error?: string }>('github-repository-sync'),
    repositoryPlan: record<RepositoryLedger>('github-repository-plan'),
  },
  /**
   * Feishu Source: known chats (`true` for direct messages); per-chat history cursor and active topics mapped from topic ID
   * to last-seen timestamp; and per-polled-thread seen message IDs and initialization flag.
   */
  feishu: { chats: record<Record<string, boolean>>('feishu-chats'), history: family<string, [chat: string]>('feishu-history:'),
    topics: family<Record<string, string>, [chat: string]>('feishu-history-threads:'),
    seen: family<string[], [thread: string]>('thread-seen:'), initialized: family<boolean, [thread: string]>('thread-initialized:') },
  /**
   * Swarm: one ticket's appended event stream, which the board replays after a reload, and the scheduler state saved
   * after each tick (holds, nudges, retries, budget, pause). Both share the `swarm:<ticketId>` family; the scheduler is
   * its `:scheduler` member so a ticket's whole swarm record lists under one prefix.
   */
  swarm: { events: family<SwarmEvent[], [ticket: string]>('swarm:'),
    scheduler: family<SchedulerState, [ticket: string]>('swarm:', (ticket: string) => `${ticket}:scheduler`) },
}
