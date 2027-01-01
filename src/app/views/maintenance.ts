/** Maintenance page projections: the probe findings of an inspection, telemetry windows, RSI proposals, the maintenance-only ticket list, and the front hall's contract mailbox. */
import { CONTRACT_NEXT, maintenanceTicket, type ContractEnvelope, type ContractStatus, type Ticket, type TicketOutcome } from '../../core/index.ts'
import type { ArchitectureComponent, ArchitectureRepoClass, ArchitectureSnapshot, MaintenanceSurface } from '../../kv.ts'
import { METRICS, metricDirection, windowMetrics, type MetricDirection, type MetricSpec, type RsiDimension } from '../../maintenance/telemetry.ts'
import { newestFirst, page, snapshot, type ViewHost } from './records.ts'
import { ticketRow, type TicketListView } from './tickets.ts'

/**
 * The management API contract of the maintenance module. The panel is a separate line of work and reads these
 * types from here, so their names and shapes are fixed: change them only together with every consumer.
 */
export type MaintenanceProbeCategory = 'config' | 'session' | 'channel' | 'budget' | 'flow'
export type MaintenanceSeverity = 'ok' | 'warn' | 'mismatch'
export interface MaintenanceProbeFinding {
  probeId: string
  category: MaintenanceProbeCategory
  severity: MaintenanceSeverity
  code: string
  summary: string
  evidence: string
  fingerprint: string
  checkedAt: string
}
export interface MaintenanceInspectionView {
  at?: string
  health: MaintenanceSeverity
  findings: MaintenanceProbeFinding[]
  nextAt?: string
  /** The sheet this round stored, so a caller of the inspect route can follow it into the sheet flow. */
  sheetId?: string
}
/** One optimization path a sheet identified: a stable fingerprint, where it hurts, and what to do about it. */
export interface MaintenanceOptimizationPath {
  fingerprint: string
  area: string
  symptom: string
  evidence: string
  suggestedPath: string
  severity: 'warn' | 'mismatch'
}
/** The flow-stall section of a sheet: what the round scanned, what it found, and what it did about it. */
export interface MaintenanceStallCheck {
  /** Open tickets scanned this round. */
  scanned: number
  /** Of those, the ones held. */
  holds: number
  /** Findings of the stall probes (stale and dead hold). */
  stuck: number
  /** Tickets this round un-held and woke, as the repair layer reports them. */
  woken: string[]
  /** Maintenance tickets this round opened. */
  repairs: string[]
  /** Stuck fingerprints no action resolved. */
  unresolved: { fingerprint: string; probeId: string; summary: string }[]
}
/**
 * The terminal state of an inspection sheet (架构 §2.3): `running` while the round is in flight (never stored),
 * `completed` for a fully green round, and `repair_dispatched` when the round found something the repair layer had to
 * take over. Both terminal states archive the round's structured data (`archivedAt`).
 */
export type MaintenanceSheetStatus = 'running' | 'completed' | 'repair_dispatched'
/**
 * One inspection sheet: the structured record of one inspection round (15 minutes by default). Exactly one is stored per round; a probe or a
 * bridge failure lands in `errors` and never keeps the sheet (or the RSI cycle behind it) from running.
 */
export interface MaintenanceSheetView {
  /** `insp-YYYYMMDD-HHmm`, suffixed with the sequence when two rounds fall in the same minute. */
  sheetId: string
  seq: number
  startedAt: string
  finishedAt: string
  durationMs: number
  trigger: 'scheduled' | 'manual'
  health: MaintenanceSeverity
  /**
   * The round's terminal state: `completed` when every probe was healthy and nothing went to repair, `repair_dispatched`
   * when it did. Absent only on sheets stored before the state existed, which were archived as they were written.
   */
  status?: MaintenanceSheetStatus
  /** When the round's structured data entered the archived inspection data set (both terminal states archive). */
  archivedAt?: string
  stallCheck: MaintenanceStallCheck
  findings: MaintenanceProbeFinding[]
  optimizationPaths: MaintenanceOptimizationPath[]
  /** Repair requests this round sent to the orchestrator, by request id (`repair:` family). */
  repairRequestIds?: string[]
  /** Maintenance tickets this round is linked to: opened, appended to, or re-greened by it. */
  repairTicketIds?: string[]
  /** Maintenance tickets this round found ended: their closure was written back before the sheet was archived. */
  repairClosedTicketIds?: string[]
  /** The RSI assessment this sheet merged into; absent (or null) while it waits. */
  rsiBatchId?: string | null
  errors: string[]
}
/**
 * The four stable evaluation axes (卷宗模块 3): code and plugin anti-bloat, runtime performance and cost, flow
 * throughput and waste, and the conversion of external evolution. Every rule and proposal belongs to exactly one.
 */
export type MaintenanceAxis = 'anti_bloat' | 'perf_cost' | 'flow_waste' | 'external_conversion'
/** The four axes in display order: the one list the projections and the RSI rules both read. */
export const MAINTENANCE_AXES: readonly MaintenanceAxis[] = ['anti_bloat', 'perf_cost', 'flow_waste', 'external_conversion']
/** The component health summary the maintenance page reads (卷宗模块 1): the snapshot's ranking and subtraction sums. */
export interface MaintenanceComponentsView {
  at: string
  /** Components measured before the Top ranking cap. */
  total: number
  /** The heaviest components by source lines (at most `ARCH_COMPONENT_TOP`). */
  items: ArchitectureComponent[]
  deadExports: number
  orphanFiles: number
  unusedBundles?: number
  netLineDelta?: number
  truncated?: boolean
  deadExportSamples?: { file: string; symbol: string }[]
  orphanFileSamples?: string[]
  unusedBundleSamples?: string[]
}
/** One of the four stable axes as the page projects it (卷宗模块 3). */
export interface MaintenanceAxisView {
  axis: MaintenanceAxis
  /** Proposals under this axis, open and settled alike (an older record without an axis belongs to none). */
  proposals: number
  /** Proposals still in flight (`draft` / `sent` / `accepted`). */
  open: number
  verifiedGain: number
  verifiedRegress: number
  /** The heaviest open proposals' fingerprints, highest priority first (at most five). */
  redLines: { fingerprint: string; priorityScore?: number; targetComponent?: string; risk: 'low' | 'medium' | 'high' }[]
}
/** The component health summary projected from the architecture snapshot, or undefined when none is stored. */
export function componentsView(snapshot: ArchitectureSnapshot | undefined): MaintenanceComponentsView | undefined {
  if (!snapshot) return undefined
  return { at: snapshot.at, total: snapshot.componentsTotal ?? snapshot.components?.length ?? 0, items: [...snapshot.components ?? []],
    deadExports: snapshot.deadExports ?? 0, orphanFiles: snapshot.orphanFiles ?? 0,
    ...snapshot.unusedBundles === undefined ? {} : { unusedBundles: snapshot.unusedBundles },
    ...snapshot.netLineDelta === undefined ? {} : { netLineDelta: snapshot.netLineDelta },
    ...snapshot.truncated ? { truncated: true } : {},
    ...snapshot.deadExportSamples?.length ? { deadExportSamples: snapshot.deadExportSamples } : {},
    ...snapshot.orphanFileSamples?.length ? { orphanFileSamples: snapshot.orphanFileSamples } : {},
    ...snapshot.unusedBundleSamples?.length ? { unusedBundleSamples: snapshot.unusedBundleSamples } : {} }
}
/** The four axes aggregated from the proposals' own metadata: counts, measured outcomes and the open red lines. */
export function axisViews(proposals: readonly MaintenanceProposalView[]): MaintenanceAxisView[] {
  return MAINTENANCE_AXES.map(axis => {
    const mine = proposals.filter(item => item.axis === axis)
    const open = mine.filter(item => item.status === 'draft' || item.status === 'sent' || item.status === 'accepted')
    return { axis, proposals: mine.length, open: open.length,
      verifiedGain: mine.filter(item => item.status === 'verified_gain').length,
      verifiedRegress: mine.filter(item => item.status === 'verified_regress').length,
      redLines: [...open].sort((left, right) => (right.priorityScore ?? 0) - (left.priorityScore ?? 0)
        || right.createdAt.localeCompare(left.createdAt)).slice(0, 5).map(item => ({ fingerprint: item.fingerprint,
        ...item.priorityScore === undefined ? {} : { priorityScore: item.priorityScore },
        ...item.targetComponent === undefined ? {} : { targetComponent: item.targetComponent }, risk: item.risk })) }
  })
}
/** What kind of change one proposal asks for. */
export type MaintenanceProposalKind = 'perf_optimize' | 'code_prune' | 'plugin_slim' | 'flow_fix'
/** The unit of a quantified reduction target. */
export type MaintenanceSavingKind = 'lines' | 'ms' | 'chars' | 'count' | 'mb'
/** One quantified reduction target: the reading a change moves and the hard numbers before and after it. */
export interface MaintenanceSavings {
  kind: MaintenanceSavingKind
  /** The telemetry or snapshot reading it moves (a `METRICS` key when there is one). */
  metric?: string
  /** The reading now and the target after the change. */
  from: number
  to: number
  /** How much the change is expected to save (the non-negative reduction `from - to`). */
  amount: number
}
/** The saving an external intake proposal declares: the observable metric key (a `METRICS` key) and hard numbers. */
export interface MaintenanceExpectedSavings { metric?: string; kind?: MaintenanceSavingKind; current?: number; target?: number; amount?: number; targetDelta?: string | number; verifyCmd?: string }
/** Phase 2 cleanup contract (new-format proposals); old proposals may carry a plain string. */
export type MaintenanceCleanup = string | { replaces: string; removeTargets: string[]; rationale?: string }
/** One path as a batch merged it: how many sheets hit it, which ones, the baseline its rule read, and how it is trending. */
export interface MaintenanceBatchPath extends MaintenanceOptimizationPath {
  occurrences: number
  /** The sheets that hit it: its impact scope. */
  sheets: string[]
  baselineMetrics?: Record<string, number>
  /** Hits in the second half of the batch against the first: more (`rising`), fewer (`falling`) or the same. */
  trend?: 'rising' | 'flat' | 'falling'
  /** Risk grade of this path (卷宗 §2.4.2): high paths need the front hall, low and medium dispatch by themselves. */
  risk?: 'low' | 'medium' | 'high'
  /** The weekly architecture snapshot a path was drawn from, when it has one: its cool-down is scoped by it. */
  snapshotAt?: string
  /** The stable evaluation axis the path belongs to (卷宗模块 3). */
  axis?: MaintenanceAxis
  /** What kind of change the path asks for. */
  proposalKind?: MaintenanceProposalKind
  /** The component the change would land in: the kernel name or a scanned component's name. */
  targetComponent?: string
  /** How that component may be changed (`own_public` / `local_bundle` / `upstream_pr_eligible` / `third_party_readonly`). */
  repoClass?: ArchitectureRepoClass
  /** The quantified reduction target, when the path can state one. */
  savings?: MaintenanceSavings
  /** Deterministic net-yield priority: severity x over-line x component weight x saving yield. */
  priorityScore?: number
}
/** One path an assessment left out, and why: the audit trail that keeps a missing path explainable. */
export interface MaintenanceDroppedPath {
  fingerprint: string
  /** The ticket the path named, when it named one. */
  ticketId?: string
  reason: string
}
/**
 * The RSI assessment's state machine (架构 §2.4): a quiet window is `no_action`; a window with proposals waits in
 * `pending_main_review` for the front-hall main Session; its verdict moves it to `approved` and then `dispatched`
 * (the approved package handed to the orchestrator), or `rejected`; a pending window whose every path recovered or
 * expired exits silently as `obsolete` (no verdict, no cool-down); the observation window ends in `verified_gain`,
 * `verified_regress`, `verified_flat` (measured, inside the tolerance) or `verified_inconclusive` (nothing
 * comparable to measure); a proposal dismissed after its assessment was dispatched or written as a verdict ends it as
 * `dismissed` - the case is closed, so no verdict of that proposal stands (see `Rsi.reconcile`); and a
 * `verified_regress` whose rollback was closed ends as `withdrawn` - the conclusion is retracted, the reading kept.
 */
export type MaintenanceRsiAssessmentStatus = 'no_action' | 'pending_main_review' | 'approved' | 'dispatched' | 'rejected' | 'obsolete'
  | 'verified_gain' | 'verified_regress' | 'verified_flat' | 'verified_inconclusive' | 'dismissed'
  /** The regression conclusion was withdrawn when its rollback was closed; the reading stays on the batch. */
  | 'withdrawn'
/** The stall and anomaly statistics of one assessment over its source sheets. */
export interface MaintenanceRsiAssessmentStats {
  /** Source sheets covered. */
  sheets: number
  /** Of those, the ones that ended completed and the ones that dispatched a repair. */
  completed: number
  repairDispatched: number
  /** Stall events over the source sheets: unresolved fingerprints, released holds and linked repair tickets. */
  stallEvents: number
  /** The fingerprints that recurred across the sheets, most frequent first. */
  byFingerprint: { fingerprint: string; count: number }[]
  /** Round duration of the source sheets: the median and the worst. */
  medianDurationMs: number
  worstDurationMs: number
}
/** The front-hall main Session's verdict on one assessment. */
export interface MaintenanceRsiReview {
  verdict: 'approved' | 'revise' | 'partial' | 'rejected'
  at: string
  /** Where the verdict came from: `panel:<time>` for a panel click, or the main Session's own message id. */
  anchor: string
  /** The reviewer's additional constraints on the approved package. */
  constraints?: string
  /** Paths a partial verdict did not dispatch, with the reason the reviewer gave. */
  returned?: { fingerprint: string; reason: string }[]
}
/**
 * The RSI assessment over one sliding assessment window (formerly the 24-to-1 batch): the archived sheets it covers, the
 * statistics of their anomalies, the baseline snapshot, the ranked optimization paths with their evidence, and the
 * state machine with the front-hall review that decides whether it is dispatched to the orchestrator.
 */
export interface MaintenanceRsiBatchView {
  batchId: string
  seq: number
  at: string
  status: MaintenanceRsiAssessmentStatus
  sheetIds: string[]
  paths: MaintenanceBatchPath[]
  stats?: MaintenanceRsiAssessmentStats
  baselineMetrics: Record<string, number>
  expectedDelta: string
  /** Risk grading: a landing that touches permissions, core settings or deletion is high and needs approval first. */
  risk?: 'low' | 'medium' | 'high'
  proposalId?: string
  ticketId?: string
  /** The internal Trigger that put this assessment into the main pipeline, when it was dispatched that way (2026-12-20). */
  injectedTriggerId?: string
  /** When the Eval's ticket was written back onto this assessment, and the proposal it also bound. */
  boundAt?: string
  /** Legacy reconciliation: when an old text-relayed assessment was re-handled, and how. */
  legacyAt?: string
  legacyOutcome?: 'injected' | 'to-review' | 'settled'
  postMetrics?: Record<string, number>
  /** When the review package reached the front-hall main conversation. */
  deliveredAt?: string
  /** The front-hall verdict, once there is one. */
  review?: MaintenanceRsiReview
  /** Paths left out of this assessment (stale tickets) or ended with it, and the reason: not a silent drop. */
  droppedPaths?: MaintenanceDroppedPath[]
  /** The overdue-review reminders: the first ask time, the latest one, and how many were sent (see `Rsi.remind`). */
  reviewAskedAt?: string
  reviewLastAskedAt?: string
  reviewAskCount?: number
  /** When the approved package was handed to the orchestrator. */
  dispatchedAt?: string
  /** The request id the approved package was sent under. */
  dispatchRequestId?: string
  /** When the observation window drew its verdict. */
  verifiedAt?: string
  /** When the landing was recorded: the observation window starts here (projected from the linked proposal). */
  appliedAt?: string
  /** When the observation window ends (projected from the linked proposal). */
  windowEnd?: string
  /** The linked ticket's terminal outcome, when it already ended (projected from the linked proposal's ticket). */
  ticketOutcome?: TicketOutcome
  /** When the linked proposal was dismissed and this assessment followed it into `dismissed` (see `Rsi.reconcile`). */
  dismissedAt?: string
  /** When the regression conclusion was withdrawn because its rollback was closed (`status` is then `withdrawn`). */
  withdrawnAt?: string
  /** The rollback proposal whose closure withdrew it. */
  withdrawnBy?: string
  /** Why the conclusion was withdrawn, as the proposal recorded it. */
  withdrawnReason?: string
  /**
   * The external atomic proposal this assessment came from (the intake route): its identity and the plan the worker
   * must still see after approval, since no inspection sheet carries them. Absent on an RSI assessment.
   */
  external?: { atomId: string; fingerprint: string; origin?: { file?: string; script?: string }
    plan: { steps: string[]; verify: string; backup: string; rollback: string }
    /** Optional metadata the intake proposal declared: target component, cleanup, class and expected savings. */
    targetComponent?: string; cleanup?: MaintenanceCleanup; repoClass?: ArchitectureRepoClass; expectedSavings?: MaintenanceExpectedSavings }
  /** The stable evaluation axis of the case (卷宗模块 3): set on external intake cases and rule-derived assessments. */
  axis?: MaintenanceAxis
  proposalKind?: MaintenanceProposalKind
  targetComponent?: string
  repoClass?: ArchitectureRepoClass
  expectedSavings?: MaintenanceExpectedSavings
  cleanup?: MaintenanceCleanup
  priorityScore?: number
  /** Where the case came from: `intake` for the external bridge, `rsi` for a rule window. */
  source?: string
  /** When every path of a pending assessment naturally recovered or expired, so it left the queue silently (see `Rsi.reconcileStale`). */
  obsoletedAt?: string
  /** The anchor of that automatic exit (`maintenance:obsolete:<at>`): never a person's verdict or a panel click. */
  obsoletedBy?: string
}
/** One day of sheets trimmed out of the detail table, compressed to counts and the ids it held. */
export interface MaintenanceSheetArchive {
  day: string
  sheets: number
  merged: number
  paths: number
  errors: number
  health: MaintenanceSeverity
  sheetIds: string[]
}
/** The inspection page header: the 15-minute countdown, the sheets of the current cycle and the next merge time. */
export interface MaintenanceCycleView {
  lastRunAt?: string
  nextRunAt?: string
  pending: number
  batchSize: number
  nextMergeAt?: string
  activeBatchId?: string
  /** Inspection sheets archived in the stored data set: both terminal states archive at once. */
  archived?: number
  /** The assessment waiting for the front hall's review, if any: at most one is ever pending. */
  pendingReviewId?: string
}
/**
 * One fast-channel round as the panel shows (fast: the event-driven subset of the probes). A fast round stores no
 * inspection sheet and no metric row, so this bounded projection is its only record: the reasons the runtime events
 * gave, the problems the targeted probes saw and what the repair layer did about them. It never carries the full
 * evidence text; that belongs to a sheet.
 */
export interface MaintenanceFastRoundFinding {
  code: string
  fingerprint: string
  severity: 'warn' | 'mismatch'
}
/** What a fast round asked the repair layer for: requests relayed, holds woken, repair tickets closed, re-tests run. */
export interface MaintenanceFastRoundRepair { requested: number; woken: number; closed: number; recheck: number }
export interface MaintenanceFastRound {
  at: string
  /** The runtime event types that requested the round, deduplicated; `timer` when the debounce fired without one. */
  reasons: string[]
  /** The non-ok findings, capped per round: the projection stays bounded whatever a probe reports. */
  findings: MaintenanceFastRoundFinding[]
  /** Non-ok findings beyond the per-round cap, counted so the truncation is visible. */
  findingsMore: number
  repair: MaintenanceFastRoundRepair
}
/** The stored projection: oldest first, at most `FAST_ROUND_LIMITS.rounds` entries within `FAST_ROUND_LIMITS.days`. */
export interface MaintenanceFastRounds { rounds: MaintenanceFastRound[] }
/**
 * Hard bounds of the fast-round projection, fixed in code: the ring keeps the newest 20 rounds and nothing older than
 * 7 days, and one round lists at most 10 findings. The fast channel can fire many times a day, so an unbounded record
 * would grow without limit in the host's KV store.
 */
export const FAST_ROUND_LIMITS = { rounds: 20, days: 7, findings: 10 } as const
/** Applies both bounds to a stored ring: drops rounds outside the retention window, then keeps the newest ones. */
export function trimFastRounds(rounds: readonly MaintenanceFastRound[], now: number): MaintenanceFastRound[] {
  const cutoff = now - FAST_ROUND_LIMITS.days * 86_400_000
  return rounds.filter(round => Date.parse(round.at) >= cutoff).slice(-FAST_ROUND_LIMITS.rounds)
}
export interface MaintenanceMetricDay { date: string; metrics: Record<string, number> }
/** One metric of a diagnostic dimension: its key, which way is better, and its 7/30-day readings (absent: no reading). */
export interface MaintenanceDimensionMetric {
  key: string
  direction: MetricDirection
  window7?: number
  window30?: number
}
/**
 * One of the seven diagnostic dimensions (卷宗 §4.3) as the panel shows it: its number and every `METRICS` key that
 * belongs to it. The grouping is defined in `METRICS` alone; this projection only reads it.
 */
export interface MaintenanceDimensionView {
  dimension: RsiDimension
  metrics: MaintenanceDimensionMetric[]
  /** Metrics with at least one reading in the 7- or 30-day window: 0 is a reading, absence is not. */
  readings: number
}
export interface MaintenanceTelemetryView {
  days: MaintenanceMetricDay[]
  window7: Record<string, number>
  window30: Record<string, number>
  /** The seven diagnostic dimensions over the same windows: the RSI tab's hotspot summary. Optional so a panel built before the projection still typechecks. */
  dimensions?: MaintenanceDimensionView[]
}
export type MaintenanceProposalStatus = 'draft' | 'sent' | 'accepted' | 'verified_gain' | 'verified_regress' | 'verified_flat'
  | 'verified_inconclusive' | 'dismissed'
/** Every terminal verdict the observation window can draw: the positive, the regression, the flat one and the incomparable one. */
export type MaintenanceProposalVerdict = 'verified_gain' | 'verified_regress' | 'verified_flat' | 'verified_inconclusive'
export interface MaintenanceProposalView {
  proposalId: string
  fingerprint: string
  target: string
  hypothesis: string
  evidence: string
  expectedDelta: string
  risk: 'low' | 'medium' | 'high'
  status: MaintenanceProposalStatus
  baselineMetrics: Record<string, number>
  postMetrics?: Record<string, number>
  ticketId?: string
  createdAt: string
  /** When the landing was recorded: the observation window starts here. */
  appliedAt?: string
  /** When the observation window ends: the record holds its fingerprint until then. */
  windowEnd?: string
  /** When the observation window drew its verdict. */
  verifiedAt?: string
  /** The linked ticket's terminal outcome, when it already ended (`completed`, `dropped`, `stopped`, ...). */
  ticketOutcome?: TicketOutcome
  /** Set when this proposal's rollback was closed: the regression conclusion is withdrawn, the reading kept. */
  withdrawn?: { at: string; rollbackId: string; reason: string }
  /** Set when a person's terminal verdict on the assessment overruled this proposal's automatic one (kept as history). */
  overruled?: { status: MaintenanceProposalVerdict; by: 'rejected' | 'dismissed'; batchId: string; at: string }
  /** The stable evaluation axis the proposal belongs to (卷宗模块 3). */
  axis?: MaintenanceAxis
  /** What kind of change the proposal asks for. */
  proposalKind?: MaintenanceProposalKind
  /** The component the change lands in: the kernel name or a scanned component's name. */
  targetComponent?: string
  /** How that component may be changed (`own_public` / `local_bundle` / `upstream_pr_eligible` / `third_party_readonly`). */
  repoClass?: ArchitectureRepoClass
  /** The quantified reduction target, when the proposal can state one. */
  savings?: MaintenanceSavings
  /** Deterministic net-yield priority: severity x over-line x component weight x saving yield. */
  priorityScore?: number
  /** Where the record came from: a rule id, `intake` for the external bridge, or another source id. */
  source?: string
  /** The external atom id of an intake proposal: the funnel dedupes one submission by it across its ledger rows. */
  atomId?: string
  /** What the change can remove (static pruning / cleanup), when it is a subtraction proposal. */
  cleanup?: MaintenanceCleanup
  /** The savings the proposal declares: the observable metric key and the expected amount (external intake uses it too). */
  expectedSavings?: MaintenanceExpectedSavings
  /** Machine reason when a case settled automatically or closed through its landing ticket. */
  settledReason?: string
  /** The closure of a static intake change: the landing ticket's review evidence and the pruned lines. */
  closure?: { at: string; ticketId: string; basis: 'ticket_review' | 'ticket_completed'; note: string; prunedLines?: number }
}
/**
 * 契约状态的分组顺序：直接取状态迁移表的键序（open → awaiting_owner → answered → expired → superseded），
 * 不另维护第二份状态清单。
 */
const CONTRACT_STATUS_ORDER = Object.keys(CONTRACT_NEXT) as ContractStatus[]
/** 契约信箱一次读取的默认上限，与 `Store.contracts.list` 的默认值一致。 */
export const CONTRACT_INBOX_LIMIT = 50
/** 契约信箱里的一个状态组：状态与它名下的契约件（与存储列表同序，最新在前）。 */
export interface MaintenanceContractGroup {
  status: ContractStatus
  items: ContractEnvelope[]
}
/**
 * 前厅的契约信箱（架构卷宗 §2.1、§三阶段二）：只读投影。这里没有、也不得加入任何迁移、写入或裁决入口；
 * 裁决只在前厅的契约爪里发生，面板只供人工抽检。
 */
export interface MaintenanceContractInbox {
  /** 按生命周期顺序的五个状态组：空组也保留，界面因此有稳定的分组顺序。 */
  groups: MaintenanceContractGroup[]
  /** 本次读取的契约件数（状态收窄与上限之后）。 */
  total: number
  /** 本次读取的条数上限：界面用它说明只显示最近多少件。 */
  limit: number
  /** 收窄到的状态；未收窄时没有这个字段。 */
  status?: ContractStatus
}
/**
 * 读取契约信箱：唯一的数据源是 `store.contracts.list`（可带状态收窄与上限），取回完整的
 * `ContractEnvelope` 后按状态分组。这是纯读：不产生事件，也不改任何一行。
 */
export function contractInbox(host: Pick<ViewHost, 'store'>, options: { status?: ContractStatus; limit?: number } = {}
): MaintenanceContractInbox {
  const limit = options.limit ?? CONTRACT_INBOX_LIMIT
  const contracts = host.store.contracts.list({ ...options.status ? { status: options.status } : {}, limit })
  return { groups: CONTRACT_STATUS_ORDER.map(status => ({ status, items: contracts.filter(contract => contract.status === status) })),
    total: contracts.length, limit, ...options.status ? { status: options.status } : {} }
}
export interface MaintenanceView {
  inspection: MaintenanceInspectionView
  tickets: TicketListView
  telemetry: MaintenanceTelemetryView
  proposals: MaintenanceProposalView[]
  /** 前厅的契约信箱（只读）；可选，好让早于它构建的面板仍然类型通过。 */
  contracts?: MaintenanceContractInbox
  /** The inspection sheet flow, newest first (recent page); optional so a panel built before the flow still typechecks. */
  sheets?: MaintenanceSheetView[]
  /** The inspection anchor, the pending sheets and the next merge time. */
  cycle?: MaintenanceCycleView
  /** The fast channel's bounded projection, oldest first: the only record of rounds that store no sheet. */
  fastRounds?: MaintenanceFastRound[]
  /** The RSI assessments, newest first, with their source sheets and posterior metrics. */
  rsiBatches?: MaintenanceRsiBatchView[]
  /** The component health summary from the weekly architecture snapshot (卷宗模块 1); omitted when none is stored. */
  components?: MaintenanceComponentsView
  /** The four stable axes aggregated from the proposals (卷宗模块 3). */
  axes?: MaintenanceAxisView[]
  /** The zero-call injected tool and skill names (卷宗模块 2/5), omitted when no surface read was stored. */
  surface?: MaintenanceSurface
}

/** The `METRICS` table read loosely: the dimension grouping reads it, and it stays the one definition of the keys. */
const metricSpecs = METRICS as Record<string, MetricSpec>
/**
 * The seven diagnostic dimensions over one pair of windows: every dimension `METRICS` defines, every metric of it, and
 * only the readings that exist. A metric with no stored value keeps no key at all, so the panel can never show a fake
 * 0 for it; the grouping comes from `METRICS.dimension`, never from a second list here or in the client.
 */
export function dimensionViews(window7: Record<string, number>, window30: Record<string, number>): MaintenanceDimensionView[] {
  const dimensions = [...new Set(Object.values(metricSpecs).flatMap(spec => spec.dimension === undefined ? [] : [spec.dimension]))]
    .sort((left, right) => left - right)
  return dimensions.map(dimension => {
    const metrics = Object.entries(metricSpecs).filter(([, spec]) => spec.dimension === dimension).map(([key]): MaintenanceDimensionMetric => {
      const value7 = window7[key], value30 = window30[key]
      return { key, direction: metricDirection(key), ...value7 === undefined ? {} : { window7: value7 },
        ...value30 === undefined ? {} : { window30: value30 } }
    })
    return { dimension, metrics, readings: metrics.filter(metric => metric.window7 !== undefined || metric.window30 !== undefined).length }
  })
}
/** The telemetry block: the stored days (newest 30), the 7/30-day windows the panel shows, and the seven dimensions over them. */
export function telemetryView(days: readonly MaintenanceMetricDay[], now = Date.now()): MaintenanceTelemetryView {
  const sorted = [...days].sort((a, b) => a.date.localeCompare(b.date))
  const window7 = windowMetrics(sorted, 7, now), window30 = windowMetrics(sorted, 30, now)
  return { days: sorted.slice(-30), window7, window30, dimensions: dimensionViews(window7, window30) }
}
/**
 * Every ticket the maintenance page owns: live, waiting for a re-check, closed, and the historical maintenance
 * records written before `Ticket.maintenance` existed (their mandate basis names the maintenance route).
 */
export function maintenanceTickets(tickets: readonly Ticket[]): Ticket[] {
  return tickets.filter(ticket => maintenanceTicket(ticket) || ticket.mandate.basis.source === 'maintenance').sort(newestFirst)
}
/** The maintenance-only ticket list: all maintenance records, newest first, projected through the same row as the ticket list. */
export function maintenanceTicketList(host: ViewHost, offset: number, limit: number): TicketListView {
  const view = snapshot(host)
  const result = page(maintenanceTickets(view.tickets()), offset, limit)
  return { ...result, items: result.items.map(ticket => ticketRow(view, ticket)) }
}
/** Builds the `GET maintenance` response from stored records and the ticket page it was asked for. */
export function maintenanceView(host: ViewHost, data: { inspection?: MaintenanceInspectionView; days: readonly MaintenanceMetricDay[];
  proposals: readonly MaintenanceProposalView[]; sheets?: readonly MaintenanceSheetView[]; cycle?: MaintenanceCycleView;
  fastRounds?: readonly MaintenanceFastRound[]; rsiBatches?: readonly MaintenanceRsiBatchView[];
  architecture?: ArchitectureSnapshot; surface?: MaintenanceSurface }, offset: number, limit: number,
  now = Date.now()): MaintenanceView {
  const components = componentsView(data.architecture)
  return { inspection: data.inspection ?? { health: 'ok', findings: [] }, tickets: maintenanceTicketList(host, offset, limit),
    telemetry: telemetryView(data.days, now), proposals: [...data.proposals], sheets: [...data.sheets ?? []],
    cycle: data.cycle ?? { pending: 0, batchSize: 0 },
    // The ring is trimmed again on read: a round older than the window disappears even if no new round rewrote it.
    fastRounds: trimFastRounds(data.fastRounds ?? [], now), rsiBatches: [...data.rsiBatches ?? []],
    axes: axisViews(data.proposals),
    ...components === undefined ? {} : { components }, ...data.surface === undefined ? {} : { surface: data.surface } }
}

