/**
 * The RSI public types and the one view projection: what the loop reads (RsiHost, RsiContext), what it stores
 * (RsiRecord, RsiProposalInput, the verification window pair) and what the panel sees (proposalView, archivedSheet).
 */
import type { Ticket, TicketOutcome, Trigger } from '../../core/index.ts'
import type { ArchitectureRepoClass, ArchitectureSnapshot, MaintenancePerf, MaintenanceSurface } from '../../kv.ts'
import type { Store } from '../../app/store.ts'
import type { MaintenanceAxis, MaintenanceInspectionView, MaintenanceMetricDay, MaintenanceOptimizationPath,
  MaintenanceProposalKind, MaintenanceProposalStatus, MaintenanceProposalVerdict, MaintenanceProposalView,
  MaintenanceSavings, MaintenanceSheetView } from '../../app/views/maintenance.ts'

/** One side of a verification window, as the verdict and its messages print it: the ISO days and the whole-day count. */
export interface RsiWindowSpan { start: string; end: string; days: number }
/**
 * Both sides of one verdict, from the same projection and over windows of the same length, plus what each side
 * needs to be trustworthy: the per-day coverage and where collection started. `windowGapOf` is the one criterion
 * that reads them.
 */
export interface RsiWindowPair {
  baseline: Record<string, number>
  post: Record<string, number>
  /** The equal-length calendar window right before the landing day. */
  baselineSpan: RsiWindowSpan
  /** The whole days after the landing day. */
  postSpan: RsiWindowSpan
  /** The earliest telemetry day row: where collection started, and a half day even when its row looks full. */
  earliest?: string
  /** The first ISO day each metric key was recorded: a count first seen after a window was not collected in it. */
  firstSeen: Record<string, string>
  /** One entry per calendar day of each side: whether a day row exists for it (a missing one would sum as 0). */
  coverage: { baseline: { date: string; row: boolean }[]; post: { date: string; row: boolean }[] }
}
/**
 * Why one verification was skipped or narrowed, kept on the record so a missing reading stays auditable: the
 * criterion's words, both day headers and the metrics left out. Never a 0 standing in for a missing reading.
 */
export interface RsiIncomparable {
  /** The criterion's words per metric, joined (`<name>：<why>`). */
  reason: string
  /** The baseline window that was read. */
  baseline: RsiWindowSpan
  /** The post window it was compared with. */
  post: RsiWindowSpan
  /** The metrics left out of the verdict. */
  metrics: string[]
}
/** A proposal as stored: the contract view plus the bookkeeping of the verification window. */
export interface RsiRecord extends MaintenanceProposalView {
  sentAt?: string; appliedAt?: string; windowEnd?: string; verifiedAt?: string
  /** When the case was settled: the 14-day cool-down and the rollback alignment count from this fixed moment. */
  dismissedAt?: string
  /**
   * The weekly architecture snapshot a path was drawn from (`ArchitectureSnapshot.at`). Records written before it
   * existed lack it and fall back to the ISO week stamp in their fingerprint; with it, two snapshots of one week are
   * told apart, so a re-scan can be proposed while the earlier snapshot's record still holds.
   */
  snapshotAt?: string
  /**
   * Set when metrics could not be compared over the last window read (a missing day, the half-collected collection
   * start, or a gauge with no reading, on either side): why, both day headers and which metrics. The same window
   * yields the same marker, so a repeated verify overwrites it in place; an incomparable metric is never read as 0.
   */
  incomparable?: RsiIncomparable
  /**
   * Set on a rollback proposal: the proposal whose regression it reverts. A rollback is the loop's own conclusion,
   * not another change to verify, so `verify` never draws a verdict on it.
   */
  rollbackOf?: string
  /**
   * Set when this proposal's rollback was closed: the regression conclusion no longer stands. The status and every
   * measured field stay as they are - this marker is the later word, not an overwrite of the evidence.
   */
  withdrawn?: { at: string; rollbackId: string; reason: string }
  /**
   * Set when a person's terminal verdict on the linked assessment overruled this proposal's automatic verdict: the
   * verdict stays readable here while the status moves to `dismissed` - the case is closed, the reading is not erased.
   */
  overruled?: { status: MaintenanceProposalVerdict; by: 'rejected' | 'dismissed'; batchId: string; at: string }
  /**
   * Set when the change came from an external intake assessment: the verdict is the landing ticket's review layer
   * running the proposal's own criteria, so `verify` leaves the record alone instead of opening a 7-day metric window.
   */
  pointer?: 'ticket'
  /** Concrete path fingerprints packed into a dispatched assessment proposal, so post-landing observation avoids coarse target overlap. */
  pathFingerprints?: string[]
  /** The internal Trigger id injected when dispatching an assessment, used to reconcile Eval ignore/fanout outcomes. */
  injectedTriggerId?: string
  /** Machine reason when an assessment proposal is settled automatically (e.g. `eval_ignored`, `trigger_filtered`). */
  settledReason?: string
  /**
   * Set when a static (non-metric) change closed on its landing ticket: the review record's measured before/after
   * evidence and the pruned lines a static reduction landed. The positive verdict is `settledReason: static_ticket_completed`.
   */
  closure?: { at: string; ticketId: string; basis: 'ticket_review' | 'ticket_completed'; note: string; prunedLines?: number }
}
/** What a new proposal needs: everything of the contract view except the fields the loop itself sets. */
export type RsiProposalInput = Omit<MaintenanceProposalView, 'createdAt' | 'status'>
  & { status?: MaintenanceProposalStatus; createdAt?: string; rollbackOf?: string; snapshotAt?: string; pathFingerprints?: string[] }
/** Everything the RSI loop reads and writes. */
export interface RsiHost {
  store: Pick<Store, 'maintenance' | 'tickets' | 'get' | 'set' | 'keys' | 'read' | 'contracts'>
    & Partial<Pick<Store, 'triggers' | 'decisions'>>
  /** Queues a message to the main Session (`Sessions.relay`), delivered once per request id. */
  relay: (requestId: string, text: string) => void
  /**
   * Delivers a message to the front-hall main conversation (the person's Session) instead of the orchestrator's main
   * Session. Absent falls back to `relay`; the deployment wires it to the Session source's concentrated reply channel.
   */
  front?: (requestId: string, text: string) => void
  /**
   * Injects one standard internal Trigger into the main pipeline (`Passes.receive`): the only way an assessment is
   * handed to the scheduling layer (2026-12-20, 卷宗 §2.4.3). Absent falls back to the text relay for an old host.
   */
  receive?: (trigger: Trigger) => void
  now?: () => Date
  /** Completed tickets between two automatic evaluations; defaults to `RSI_BATCH_SIZE`. */
  batchSize?: number
  /** Inspection sheets merged into one RSI assessment; defaults to `RSI_BATCH_SHEETS`. */
  sheetBatchSize?: number
  /** Silence after which a ticket still counts as stalled; defaults to the inspector's `STALE_TICKET_MS`. */
  staleMs?: number
  /** Whether the ticket has a live executor Session right now: a working executor leaves the ticket row silent. */
  executorLive?: (ticketId: string) => boolean
  /**
   * One module's current line count, read synchronously: the live recheck of a weekly arch path before it is proposed.
   * It must be synchronous because `livenessOf` is also called from the synchronous `reconcileStale`. Absent skips
   * the recheck, exactly as before it existed.
   */
  fileLines?: (path: string) => number | undefined
  /**
   * Forces one fresh architecture snapshot and stores it in KV, returning it: the re-scan a suspect weekly path
   * triggers. Absent (or a scan that reads nothing) leaves the stored snapshot as it is, and the gate then holds the
   * path instead of proposing it.
   */
  rescanArchitecture?: () => Promise<ArchitectureSnapshot | undefined>
  /** Where the machine-readable RSI bottleneck target sheet is written; empty (or absent) uses `stateDir`. */
  exportTargetsPath?: string
  /** The state directory the default target sheet path sits in (`<stateDir>/rsi-bottleneck-targets.json`). */
  stateDir?: string
}

/** The four terminal verdicts the observation window draws: no other status is final for a landed change. */
export const isVerdictStatus = (status: MaintenanceProposalStatus): status is MaintenanceProposalVerdict =>
  status === 'verified_gain' || status === 'verified_regress' || status === 'verified_flat' || status === 'verified_inconclusive'

/** How one rollback proposal closed outside verify: its ticket completed (the revert landed) or its case closed. */
export type RollbackSettlement = { kind: 'completed'; endedAt: string } | { kind: 'dismissed'; reason: string }

/** Projects a stored record onto the fixed API contract, dropping the loop's own bookkeeping fields. */
export function proposalView(record: RsiRecord, ticketOutcome?: TicketOutcome): MaintenanceProposalView {
  return { proposalId: record.proposalId, fingerprint: record.fingerprint, target: record.target, hypothesis: record.hypothesis,
    evidence: record.evidence, expectedDelta: record.expectedDelta, risk: record.risk, status: record.status,
    baselineMetrics: record.baselineMetrics, ...record.postMetrics ? { postMetrics: record.postMetrics } : {},
    ...record.ticketId ? { ticketId: record.ticketId } : {}, createdAt: record.createdAt,
    ...record.appliedAt ? { appliedAt: record.appliedAt } : {}, ...record.windowEnd ? { windowEnd: record.windowEnd } : {},
    ...record.verifiedAt ? { verifiedAt: record.verifiedAt } : {}, ...ticketOutcome ? { ticketOutcome } : {},
    ...record.withdrawn ? { withdrawn: record.withdrawn } : {}, ...record.overruled ? { overruled: record.overruled } : {},
    ...record.axis === undefined ? {} : { axis: record.axis },
    ...record.proposalKind === undefined ? {} : { proposalKind: record.proposalKind },
    ...record.targetComponent === undefined ? {} : { targetComponent: record.targetComponent },
    ...record.repoClass === undefined ? {} : { repoClass: record.repoClass },
    ...record.savings === undefined ? {} : { savings: record.savings },
    ...record.priorityScore === undefined ? {} : { priorityScore: record.priorityScore },
    ...record.source === undefined ? {} : { source: record.source },
    ...record.atomId === undefined ? {} : { atomId: record.atomId },
    ...record.cleanup === undefined ? {} : { cleanup: record.cleanup },
    ...record.expectedSavings === undefined ? {} : { expectedSavings: record.expectedSavings },
    ...record.settledReason === undefined ? {} : { settledReason: record.settledReason },
    ...record.closure === undefined ? {} : { closure: record.closure } }
}

/** Everything the rules read in one evaluation, taken once from the Store so every rule judges the same moment. */
export interface RsiContext {
  now: Date
  /** Telemetry days, oldest first, as the Store keeps them. */
  days: MaintenanceMetricDay[]
  /** Kept inspections, newest first. */
  inspections: MaintenanceInspectionView[]
  /** Every ticket in the Store. */
  tickets: readonly Ticket[]
  /** Reply effects that failed at least once, with their consecutive failure count and last error. */
  outbox: { key: string; attempts: number; error: string }[]
  /** The weekly architecture snapshot, when one was stored: the arch rule's only source of module level detail. */
  architecture?: ArchitectureSnapshot
  /** The day's slow-round samples and the latest round's stage timings (`KV.maintenance.perf`), for the perf rule. */
  perf?: MaintenancePerf
  /** The zero-call injected tool and skill names (`KV.maintenance.surface`), for the cold-surface rule. */
  surface?: MaintenanceSurface
}
/**
 * What one rule produced: the proposal fields it knows, before the loop stamps the id, status and time. `overLine` is
 * the draft's own over-line ratio (reading / line, clamped by the priority formula at scoring time) and is not stored
 * on the record.
 */
export type RsiRuleOutput = Omit<MaintenanceProposalView, 'proposalId' | 'status' | 'createdAt'> & { snapshotAt?: string; overLine?: number }
/** The metadata one rule stamps on every proposal it produces: its axis, change kind, component and class. */
export interface RsiRuleMeta { axis: MaintenanceAxis
  proposalKind: MaintenanceProposalKind
  targetComponent: string
  repoClass: ArchitectureRepoClass }
/** A savings declaration a rule may state; kept beside the view type so rule code does not import it twice. */
export type RsiSavings = MaintenanceSavings
/** One deterministic heuristic: it reads the context and returns proposals only when its evidence is enough. */
export interface RsiRule { readonly id: string; run(context: RsiContext): RsiRuleOutput[] }

/**
 * Whether a sheet's round data is archived: both terminal states archive at once, and sheets stored before the field
 * existed were archived as they were written.
 */
export const archivedSheet = (sheet: MaintenanceSheetView): boolean => sheet.archivedAt !== undefined || sheet.status === undefined

/** What the live re-verify gate says about one candidate (卷宗 §4.2 门禁二). */
export type StillLiveVerdict = { state: 'live' } | { state: 'obsolete'; reason: string } | { state: 'held'; reason: string }
/** The least a path must carry for the gate: its fingerprint, where it would land, and the snapshot a weekly arch path came from. */
export type RsiCandidate = Pick<MaintenanceOptimizationPath, 'fingerprint' | 'suggestedPath'> & { symptom?: string; snapshotAt?: string }

/** Why a dynamic assessment runs (卷宗 §4.1): an anomaly spike, the active cadence, the idle floor or its 24-hour bound, or a person. */
export type RsiTriggerReason = 'spike' | 'active' | 'idle' | 'max' | 'manual'
/**
 * One anomaly spike: a cause class that recurred across several different instances inside the 24-hour window (or the
 * rework rate over the last tickets), with the evidence the assessment carries.
 */
export interface RsiSpike { key: string; instances: number; at: string; evidence: string }
/** The dynamic schedule's decision for one moment: whether an assessment is due, why, and the spikes behind it. */
export interface RsiTrigger { due: boolean; reason?: RsiTriggerReason; spikes?: RsiSpike[] }

/** A front-hall verdict on one assessment, as the review route and `Rsi.review` take it. */
export interface RsiReviewRequest {
  verdict: 'approved' | 'revise' | 'partial' | 'rejected'
  /** Where the verdict came from: the main Session's message id; a panel click is stamped as `panel:<time>`. */
  anchor?: string
  /** Additional constraints the main Session puts on the approved package. */
  constraints?: string
  /** For `partial`: the path fingerprints that passed. Empty means every path. */
  pathFingerprints?: string[]
  /** Why the paths that did not pass were returned. */
  reason?: string
}
