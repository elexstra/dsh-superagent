/**
 * The engine and the class the maintenance service constructs: the dynamic trigger, one merge, the reconcile
 * projections, the live re-verify gate and the pass hooks (evaluate / due / cycle). The gate, the reconcile
 * projections and the dynamic schedule are composition delegates in `liveness.ts`, `reconcile.ts` and `schedule.ts`.
 */
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { maintenanceTicket, type Ticket } from '../../core/index.ts'
import { KV } from '../../kv.ts'
import type { PrefixRole } from '../../app/tax.ts'
import type { MaintenanceAxis, MaintenanceBatchPath, MaintenanceDroppedPath, MaintenanceOptimizationPath, MaintenanceProposalView, MaintenanceRsiBatchView, MaintenanceSheetView } from '../../app/views/maintenance.ts'
import { metricDay, windowMetrics } from '../telemetry.ts'
import { ARCH_DEAD_EXPORTS, ARCH_DUPLICATE_GROUPS, ARCH_EVENT_LOOP_LAG_P90_MS, ARCH_GROWTH_STREAK, ARCH_LARGE_MODULES,
  ARCH_LARGE_MODULE_LINES, ARCH_MAX_MODULE_LINES, ARCH_NET_LINE_GROWTH, ARCH_ORPHAN_FILES, ARCH_UNUSED_BUNDLES,
  HOLD_ZOMBIE_RECURRENCE, INSPECTION_DURATION_REGRESSION, INSPECTION_SLOW_MS, INTAKE_LANDING_RATE, PERF_DB_MB, PERF_HEAP_MB,
  PERF_RELOAD_MS, PERF_ROUND_MIN_SAMPLES, PERF_ROUND_P90_MS, PERF_RSS_MB, RELOAD_INTERRUPT_MIN, RELOAD_RECOVER_RATE,
  RSI_CLASS_FULL_SAMPLES, RSI_CLASS_MIN_INSTANCES, RSI_EVIDENCE_MIN_OCCURRENCES, RSI_MAX_PATHS, RSI_MIN_SAMPLES,
  SURFACE_ZERO_CALL_MIN, SWARM_NUDGE_HOTSPOT, SWARM_OUTPUT_RATIO, SWARM_RECLAIMS_HOTSPOT } from '../thresholds.ts'
import { yieldTo } from '../scheduling.ts'
import { mean, median, share, SEVERITY_RANK } from '../summary.ts'
import { RSI_BATCH_SIZE } from './constants.ts'
import { AXES, classKeyOf, classOfFingerprint, KERNEL_COMPONENT, pathAliases, riskOfPath, type FingerprintClass } from './paths.ts'
import { currentArchValues } from './dimensions.ts'
import { archivedSheet, type RsiCandidate, type RsiContext, type RsiHost, type RsiRuleOutput, type RsiTrigger, type StillLiveVerdict } from './types.ts'
import { RSI_RULES } from './rules.ts'
import { RsiCycle } from './cycle.ts'
import { stamp } from './ledger.ts'
import { RsiLiveness } from './liveness.ts'
import { RsiReconcile } from './reconcile.ts'
import { RsiSchedule } from './schedule.ts'

/** One bottleneck target of the exported machine-readable sheet (卷宗模块 4). */
export interface RsiBottleneckTarget {
  axis: MaintenanceAxis
  targetComponent: string
  metric: string
  currentValue: number
  threshold: number
  symptom: string
  desiredAction: string
}
/** The exported machine-readable RSI bottleneck sheet: the four axes' health and the top five targets. */
export interface RsiTargetSheet {
  generatedAt: string
  axes: { axis: MaintenanceAxis; health: 'ok' | 'warn' | 'red'; redLines: { metric: string; currentValue: number; threshold: number }[] }[]
  targets: RsiBottleneckTarget[]
}

/**
 * The engine and the one class the maintenance service constructs: dynamic trigger, merge, reconcile projections,
 * live re-verify gate and the pass hooks (`evaluate` / `due` / `cycle`).
 */
export class Rsi extends RsiCycle {
  protected cycling?: Promise<MaintenanceRsiBatchView | undefined>

  /** The live re-verify gate and the weekly architecture disk recheck (composition delegate). */
  private readonly liveness: RsiLiveness

  /** The reconcile projections over assessments and proposals (composition delegate). */
  private readonly reconcileState: RsiReconcile

  /** The dynamic trigger and anomaly-spike detection (composition delegate). */
  private readonly schedule: RsiSchedule

  constructor(host: RsiHost) {
    super(host)
    this.liveness = new RsiLiveness({ rsi: host, now: () => this.now(), records: () => this.records(),
      holding: (record, now) => this.holding(record, now),
      sameSnapshot: (record, fingerprint, snapshotAt) => this.sameSnapshot(record, fingerprint, snapshotAt),
      landingOf: record => this.landingOf(record) })
    this.reconcileState = new RsiReconcile({ rsi: host, now: () => this.now(), records: () => this.records(),
      withdrawnBatch: (batch, withdrawn) => this.withdrawnBatch(batch, withdrawn),
      isStillLive: (candidate, now) => this.liveness.isStillLive(candidate, now),
      sameSnapshot: (record, fingerprint, snapshotAt) => this.sameSnapshot(record, fingerprint, snapshotAt),
      dismiss: (proposalId, settledReason) => this.dismiss(proposalId, settledReason),
      closeSettled: (record, settledReason) => this.closeSettled(record, settledReason),
      settleRollback: (record, settlement) => this.settleRollback(record, settlement),
      bindTicket: (proposalId, ticketId) => this.bindTicket(proposalId, ticketId),
      inject: (assessment, paths, anchor, proposalId) => this.inject(assessment, paths, anchor, proposalId),
      report: matter => this.report(matter), reviewText: assessment => this.reviewText(assessment) })
    this.schedule = new RsiSchedule({ rsi: host, cycleState: () => this.cycleState(), completed: () => this.completed() })
  }

  /**
   * One full RSI round: generates the proposals the rules support from the current telemetry, draws the posterior
   * verdicts, records the cadence, and returns every proposal. The management route and the pass cycle share it.
   */
  async evaluate(tickets?: readonly Ticket[]): Promise<MaintenanceProposalView[]> {
    await this.generate(tickets)
    await this.verify()
    this.reconcile()
    this.markEvaluated()
    // 每次 RSI 周期评估结束后导出机器可读的瓶颈靶标单（卷宗模块 4）；写失败不影响评估。
    this.exportTargets()
    return this.list()
  }

  /**
   * The pass-cycle hook: runs `evaluate` when the daily tick (the KV time is from another day) or the completed-ticket
   * batch (default `RSI_BATCH_SIZE`, configurable) says so. Between those cadence points it still settles proposals
   * whose observation window has elapsed: a lightweight `verify()` (plus `reconcile()` only when it changed a row)
   * with no rule generation and no cadence write, returning undefined like any other off-cadence pass. It rides the
   * maintenance pass, so there is no second scheduler.
   */
  async due(): Promise<MaintenanceProposalView[] | undefined> {
    const now = this.now()
    const state = this.host.store.get<{ at: string; completed: number }>(KV.maintenance.evaluation)
    // One ticket table for the cadence and the evaluation it may start: the whole round judges the same moment.
    const tickets = this.host.store.tickets.list()
    const completed = this.completed(tickets)
    const daily = !state || metricDay(state.at) !== metricDay(now)
    const batched = !state || completed - state.completed >= (this.host.batchSize ?? RSI_BATCH_SIZE)
    if (daily || batched) return await this.evaluate(tickets)
    // An elapsed observation window must not wait for the next daily tick: settle it now, without generating rules,
    // without recording a cadence tick and without changing the pass hook's return contract.
    const verified = await this.verify()
    if (verified.length) this.reconcile()
    return undefined
  }

  /** Records this evaluation's time and completed-ticket count, the cadence's only state. */
  protected markEvaluated(): void {
    this.host.store.set(KV.maintenance.evaluation, { at: this.now().toISOString(), completed: this.completed() })
  }

  /**
   * How many business tickets ended completed: the batch counter both the evaluation and the assessment cadence
   * advance on. Maintenance tickets are the system repairing itself, not work throughput, so they are not counted.
   */
  protected completed(tickets: readonly Ticket[] = this.host.store.tickets.list()): number {
    return tickets.filter(ticket => ticket.ended?.outcome === 'completed' && !maintenanceTicket(ticket)).length
  }

  /** Reads the rules' whole context once: telemetry days, inspection history, tickets and failing replies. */
  protected context(tickets?: readonly Ticket[]): RsiContext {
    const { store } = this.host
    const perf = store.get(KV.maintenance.perf)
    const surface = store.get(KV.maintenance.surface)
    return { now: this.now(), days: store.maintenance.metrics.list(), inspections: store.maintenance.inspections.list(),
      tickets: tickets ?? store.tickets.list(), outbox: store.read.replyEffects().filter(effect => effect.attempts > 0),
      architecture: store.get(KV.maintenance.architecture), ...perf === undefined ? {} : { perf }, ...surface === undefined ? {} : { surface } }
  }

  /** Runs every rule and stores what it proposes; `add` keeps a fingerprint from being proposed twice. */
  protected async generate(tickets?: readonly Ticket[]): Promise<void> {
    const context = this.context(tickets)
    const stamp = context.now.toISOString()
    const covered = this.coveredPaths()
    for (const rule of RSI_RULES) {
      for (const output of rule.run(context)) {
        if (this.covered(covered, output)) continue
        this.add({ ...output, proposalId: `${output.fingerprint}@${stamp}` })
      }
      await yieldTo()
    }
  }

  /**
   * The paths an active assessment already owns: the paths of pending, approved and dispatched assessments plus the
   * fingerprint list of sent/accepted assessment proposals. A rule output matching one of them is the same problem
   * already being worked, so `generate` skips it instead of piling another orphan draft on top of the assessment.
   */
  protected coveredPaths(): { fingerprint: string; snapshotAt?: string }[] {
    const covered: { fingerprint: string; snapshotAt?: string }[] = []
    for (const batch of this.host.store.maintenance.rsiBatches.list()) {
      if (batch.status !== 'pending_main_review' && batch.status !== 'approved' && batch.status !== 'dispatched') continue
      for (const path of batch.paths) covered.push({ fingerprint: path.fingerprint, ...path.snapshotAt ? { snapshotAt: path.snapshotAt } : {} })
    }
    for (const record of this.records()) {
      if (record.fingerprint.startsWith('rsi:assessment:') && (record.status === 'sent' || record.status === 'accepted'))
        for (const fingerprint of record.pathFingerprints ?? []) covered.push({ fingerprint })
    }
    return covered
  }

  /** Whether a rule output names the same problem as one covered path: same class or fingerprint, same snapshot. */
  protected covered(covered: readonly { fingerprint: string; snapshotAt?: string }[], output: RsiRuleOutput): boolean {
    const key = classKeyOf(output.fingerprint)
    return covered.some(path => (path.fingerprint === output.fingerprint || classKeyOf(path.fingerprint) === key)
      && this.sameSnapshot(path, output.fingerprint, output.snapshotAt) !== false)
  }

  /**
   * One maintenance pass over the assessment ledger, in a fixed order: settle dispatched triggers that Eval already
   * ignored or routed (`reconcileDispatched`), legacy re-handling (`reconcileLegacy`), rollback proposals whose
   * contract or ticket decided them (`reconcileRollbacks`), proposals whose ticket ended without completing
   * (`reconcileClosedTickets`), zombie drafts (`reconcileDrafts`), projection between each assessment and its linked
   * proposal (`reconcileMirror`), then freshness of pending assessments (`reconcileStale`). The mirror runs before
   * the freshness pass so an assessment closed in this round is never left open by it.
   */
  reconcile(): void {
    this.reconcileDispatched()
    this.reconcileState.reconcileLegacy()
    this.reconcileState.reconcileRollbacks()
    this.reconcileState.reconcileClosedTickets()
    this.reconcileState.reconcileDrafts()
    this.reconcileState.reconcileMirror()
    this.reconcileStale()
  }

  /** Reconciles dispatched assessment proposals against their Trigger's disposition and Eval decision (see `RsiReconcile`). */
  reconcileDispatched(): string[] {
    return this.reconcileState.reconcileDispatched()
  }

  /** Whether the candidate is still evidenced now and not already being worked (see `RsiLiveness`). */
  isStillLive(candidate: RsiCandidate, now: Date = this.now()): StillLiveVerdict {
    return this.liveness.isStillLive(candidate, now)
  }

  /** Re-judges every pending assessment's paths and settles the stale ones (see `RsiReconcile`). */
  reconcileStale(): string[] {
    return this.reconcileState.reconcileStale()
  }

  /**
   * The dynamic assessment trigger (卷宗 §4.1), run after every stored sheet and on every maintenance pass (and by the
   * management route with `force`). The fixed batch of 24 sheets and the 12-hour clock are gone; the sliding window
   * decides:
   * - an anomaly spike (a cause class across ≥3 instances in 24 h, or the rework rate over the last tickets),
   *   debounced by 30 minutes;
   * - the active cadence: 8 completed business tickets since the last assessment, at least 4 hours after it;
   * - the idle floor: 12 hours with a waiting queue, and a rule scan at 24 hours even with nothing waiting;
   * - a manual trigger.
   * One merge runs at a time; calls without `force` join the running one.
   */
  cycle(options: { force?: boolean } = {}): Promise<MaintenanceRsiBatchView | undefined> {
    if (this.cycling) {
      if (!options.force) return this.cycling
      return this.cycling.catch(() => undefined).then(() => this.startCycle(options))
    }
    return this.startCycle(options)
  }

  protected startCycle(options: { force?: boolean }): Promise<MaintenanceRsiBatchView | undefined> {
    this.reconcile()
    const running = this.merge(options).finally(() => { if (this.cycling === running) this.cycling = undefined })
    this.cycling = running
    return running
  }

  /** Waits for a running merge; shutdown calls it after the inspection round settled. */
  async settle(): Promise<void> {
    await this.cycling?.catch(() => { /* A failed merge is reported by its caller; shutdown does not fail on it. */ })
  }

  /**
   * One merge: takes the oldest archived pending sheets (up to the batch size), merges their stall events, anomaly
   * statistics and optimization paths by fingerprint together with the rule proposals of the moment, and - when the
   * dynamic schedule fired on an anomaly spike - the spike's own class paths. It filters dismissed fingerprints, ranks
   * by severity and frequency, and keeps at most `RSI_MAX_PATHS`. With at least one path over the evidence floor it
   * stores an assessment for the front hall or the automatic pipeline; with none it stores a `no_action` window and
   * sends nothing. Either way the source sheets are marked merged and the cycle anchor advances.
   */
  protected async merge(options: { force?: boolean }): Promise<MaintenanceRsiBatchView | undefined> {
    const now = this.now()
    const state = this.cycleState()
    // Only archived rounds enter an assessment: a sheet still running has nothing settled to read.
    const pending = this.pendingSheets().filter(archivedSheet)
    const trigger: RsiTrigger = options.force ? { due: true, reason: 'manual' } : this.schedule.triggerOf(now, pending)
    if (!trigger.due) {
      // Nothing due: keep the queue mirror in step with the Store and leave the anchor alone.
      const mirror = pending.map(sheet => sheet.sheetId)
      if (mirror.length !== state.pendingSheetIds.length || mirror.some((id, index) => id !== state.pendingSheetIds[index]))
        this.writeCycle({ ...state, pendingSheetIds: mirror })
      return undefined
    }
    // A spike is the one reason that runs without waiting sheets; a bare manual or idle call with nothing to read stays quiet.
    if (!pending.length && !trigger.spikes?.length && trigger.reason !== 'max' && trigger.reason !== 'active') {
      if (state.pendingSheetIds.length) this.writeCycle({ ...state, pendingSheetIds: [] })
      return undefined
    }
    // The debounce is recorded only when the spike actually turns into an assessment, so a failed merge retries at once.
    if (trigger.reason === 'spike') this.host.store.set(KV.maintenance.spike, { at: now.toISOString(), keys: trigger.spikes!.map(spike => spike.key).sort() })
    // 队列不互锁（卷宗 §4.1）：一张高风险待审只冷却它自己的同类指纹（isStillLive 的 held），绝不挡住其他维度的合并。
    const batchSize = this.sheetBatchSize()
    const batchSheets = pending.slice(0, batchSize)
    const sheetIds = batchSheets.map(sheet => sheet.sheetId)
    const seq = state.lastBatchSeq + 1
    const at = now.toISOString()
    const { paths, fromRule } = this.pathsOf(batchSheets)
    // 突增类是类级 path（不含实例 id），与规则提案走同一条通道：与巡检单里的同名 path 合并，不相加。
    for (const path of this.schedule.spikePaths(trigger.spikes ?? [])) {
      fromRule.add(path.fingerprint)
      const existing = paths.get(path.fingerprint)
      paths.set(path.fingerprint, existing
        ? { ...existing, severity: 'mismatch', evidence: existing.evidence.includes(path.evidence) ? existing.evidence : `${existing.evidence}；${path.evidence}` }
        : { ...path, occurrences: 1, sheets: [] })
    }
    // A path that names a ticket is judged against the ticket's state now (see `staleReasonOf`): an old round's
    // stall must not enter a new assessment once its ticket ended, is being worked or is legitimately waiting. The
    // drops travel with the assessment, so a missing path stays explainable instead of vanishing silently.
    const dropped: MaintenanceDroppedPath[] = []
    // 卷宗 §4.2 门禁一：实例级指纹不进 RSI。仍活的实例按 (area, cause_class) 聚合成一条类级 path，
    // 类级 path 的指纹里绝不出现单个 ticketId / triggerId / sessionId；不够格的整类落 droppedPaths 留理由。
    const classes = new Map<string, { name: FingerprintClass; members: MaintenanceBatchPath[] }>()
    for (const [fingerprint, path] of [...paths]) {
      const name = classOfFingerprint(fingerprint)
      if (!name) continue
      paths.delete(fingerprint)
      const stale = this.liveness.staleReasonOf(fingerprint, now)
      if (stale) { dropped.push({ fingerprint, ...stale }); continue }
      const entry = classes.get(name.key) ?? { name, members: [] }
      entry.members.push(path)
      classes.set(name.key, entry)
    }
    for (const [key, entry] of classes) {
      const aggregated = this.classPathOf(entry.name, entry.members, batchSheets)
      if (aggregated) { paths.set(key, aggregated); continue }
      const instances = new Set(entry.members.map(member => classOfFingerprint(member.fingerprint)!.id))
      dropped.push({ fingerprint: key, reason: `类级门禁：聚合后只有 ${instances.size} 个不同${entry.name.kind === 'ticket' ? '工单' : '触发'}，`
        + `未达 ≥${RSI_CLASS_MIN_INSTANCES} 个实例，也没有连续近窗全量样本` })
    }
    // 落单前先按磁盘实时复核第七维：快照点名的模块已拆完时重扫一次并改指新快照，之后门禁才判它。
    // 重扫真的刷新了快照时，同一趟再跑一次同步的 reconcileStale：待审单里「快照待重扫」的 path 按刚写回的新快照
    // 收口（复绿即 obsolete、仍越线即保留），不必等下一趟；判据仍是 reconcileStale/isStillLive 那一套，不另开。
    if (await this.liveness.refreshArch([...paths.values()])) this.reconcileStale()
    // 门禁二：落成评估单前统一验活。已复绿的候选丢弃；同类/同落点已在办、刚部署、同类待审的挂起避让，不重复开单。
    for (const [fingerprint, path] of [...paths]) {
      const verdict = this.isStillLive(path, now)
      if (verdict.state === 'live') continue
      paths.delete(fingerprint)
      dropped.push({ fingerprint, reason: verdict.reason })
    }
    // Trend: whether a path hit more often in the second half of the batch than in the first.
    for (const path of paths.values()) {
      const half = sheetIds.length / 2
      const positions = path.sheets.map(sheetId => sheetIds.indexOf(sheetId)).filter(index => index >= 0)
      const first = positions.filter(index => index < half).length, second = positions.filter(index => index >= half).length
      path.trend = second > first ? 'rising' : second < first ? 'falling' : 'flat'
    }
    const ranked = [...paths.values()].filter(path => {
      // A dismissed finding stays quiet under every name it was proposed as: the canonical path or its zombie alias.
      if (pathAliases(path.fingerprint).some(fingerprint => this.cooldownOf(fingerprint, path.snapshotAt, at) !== undefined)) return false
      // The evidence floor: a one-off warn is noise; a mismatch, a recurrence, or a rule that already gated passes.
      return path.severity === 'mismatch' || path.occurrences >= RSI_EVIDENCE_MIN_OCCURRENCES || fromRule.has(path.fingerprint)
    }).sort((left, right) => (right.priorityScore ?? 0) - (left.priorityScore ?? 0)
      || SEVERITY_RANK[right.severity] - SEVERITY_RANK[left.severity]
      || right.occurrences - left.occurrences || left.fingerprint.localeCompare(right.fingerprint)).slice(0, RSI_MAX_PATHS)
    await yieldTo()
    const stats = this.statsOf(batchSheets)
    const graded: MaintenanceBatchPath[] = ranked.map(path => ({ ...path, risk: riskOfPath(path) }))
    if (!graded.length) {
      const batchId = `rsi-${stamp(now)}-${seq}`
      const window: MaintenanceRsiBatchView = { batchId, seq, at, status: 'no_action', sheetIds, paths: [], stats, baselineMetrics: {},
        expectedDelta: '无达标项：本窗口全绿，不发空单', risk: 'low', ...dropped.length ? { droppedPaths: dropped } : {} }
      this.host.store.maintenance.rsiBatches.save(window)
      this.closeSheets(sheetIds, batchId, seq, now)
      return window
    }
    // 按风险拆流（卷宗 §2.4.3，2026-12-20）：中低风险不惊动前厅，直接进调度层的 Trigger/评估管道；只有高风险截留进
    // pending_main_review。两拨各有自己的单号与状态，互不阻塞。
    const auto = graded.filter(path => path.risk !== 'high')
    const high = graded.filter(path => path.risk === 'high')
    if (!auto.length && !high.length) {
      // 每个候选都被实态验活挡下（已复绿 / 在办 / 刚部署 / 同类待审）：静默收口，不开重复单。
      const batchId = `rsi-${stamp(now)}-${seq}`
      const window: MaintenanceRsiBatchView = { batchId, seq, at, status: 'no_action', sheetIds, paths: [], stats, baselineMetrics: {},
        expectedDelta: '无达标项：候选均未通过实态验活，不发重复单', risk: 'low', ...dropped.length ? { droppedPaths: dropped } : {} }
      this.host.store.maintenance.rsiBatches.save(window)
      this.closeSheets(sheetIds, batchId, seq, now)
      return window
    }
    let last = seq
    let assessment: MaintenanceRsiBatchView | undefined
    if (auto.length) {
      const dispatched = this.storeAssessment({ seq, at, sheetIds, stats, paths: auto, status: 'dispatched', dropped,
        risk: auto.some(path => path.risk === 'medium') ? 'medium' : 'low' })
      this.dispatchAssessment(dispatched, auto, 'auto:risk')
      assessment = dispatched
      last = seq
    }
    if (high.length) {
      const reviewed = this.storeAssessment({ seq: seq + (auto.length ? 1 : 0), at, sheetIds, stats, paths: high, status: 'pending_main_review', risk: 'high', dropped })
      this.report({ dedupeKey: `rsi-review:${reviewed.batchId}`, kind: 'rsi_review', assessmentId: reviewed.batchId,
        summary: `RSI 高风险评估单 ${reviewed.batchId}（${reviewed.paths.length} 条路径）待裁决`,
        facts: this.reviewText(reviewed), options: ['approve', 'reject', 'hold'] })
      assessment = reviewed
      last = reviewed.seq
    }
    this.closeSheets(sheetIds, assessment!.batchId, last, now)
    return assessment
  }

  /**
   * One class path from its live instances (卷宗 §4.2 门禁一): the ids are counted, never listed, and the class
   * qualifies with at least `RSI_CLASS_MIN_INSTANCES` different instances or a full continuous recent window.
   * Undefined when it does not qualify - the caller records the gate reason.
   */
  protected classPathOf(name: FingerprintClass, members: readonly MaintenanceBatchPath[], sheets: readonly MaintenanceSheetView[]): MaintenanceBatchPath | undefined {
    const instances = new Set(members.map(member => classOfFingerprint(member.fingerprint)?.id).filter((id): id is string => id !== undefined))
    const full = this.fullWindow(name.key, sheets)
    if (instances.size < RSI_CLASS_MIN_INSTANCES && !full) return undefined
    const representative = [...members].sort((left, right) => SEVERITY_RANK[right.severity] - SEVERITY_RANK[left.severity]
      || right.occurrences - left.occurrences)[0]!
    const severity = members.reduce<'warn' | 'mismatch'>((worst, member) => SEVERITY_RANK[member.severity] > SEVERITY_RANK[worst] ? member.severity : worst, 'warn')
    const kind = name.kind === 'ticket' ? '工单' : '触发'
    return { ...representative, fingerprint: name.key, area: name.area, severity, occurrences: instances.size,
      sheets: [...new Set(members.flatMap(member => member.sheets))],
      evidence: `类级聚合 ${name.key}：${instances.size} 个不同${kind}命中${full ? '，且连续近窗全量样本达标' : ''}；代表一手证据：${representative.evidence}` }
  }

  /** Whether the latest `RSI_CLASS_FULL_SAMPLES` sheets all carry the class as a mismatch: a continuous recent window. */
  protected fullWindow(key: string, sheets: readonly MaintenanceSheetView[]): boolean {
    const ordered = [...sheets].sort((left, right) => left.seq - right.seq)
    const window = ordered.slice(-RSI_CLASS_FULL_SAMPLES)
    if (window.length < RSI_CLASS_FULL_SAMPLES) return false
    return window.every(sheet => sheet.optimizationPaths.some(path => classOfFingerprint(path.fingerprint)?.key === key && path.severity === 'mismatch'))
  }

  /** Marks the assessment's sheets merged and advances the cycle anchor, keeping the sheets not taken yet in the queue. */
  protected closeSheets(sheetIds: readonly string[], batchId: string, seq: number, now: Date): void {
    this.host.store.maintenance.sheets.markMerged(sheetIds, batchId)
    const taken = new Set(sheetIds)
    const rest = this.host.store.maintenance.sheets.pending().filter(sheet => !taken.has(sheet.sheetId)).map(sheet => sheet.sheetId)
    this.writeCycle({ lastMergedAt: now.toISOString(), lastBatchSeq: seq, pendingSheetIds: rest, lastCompleted: this.completed() })
  }

  /**
   * Merges one batch's evidence by fingerprint: its sheets' optimization paths and unresolved stall events, plus the
   * existing rules and the cycle-only ones (hold zombies, reload resume, inspection duration). A stuck fingerprint is
   * one finding, so its probe path and its zombie judgement converge into one path, and the zombie recurrence gate
   * counts sheets, never the two copies added up. `fromRule` remembers the fingerprints a rule already gated, so the
   * evidence floor does not count them again.
   */
  protected pathsOf(sheets: readonly MaintenanceSheetView[]): { paths: Map<string, MaintenanceBatchPath>; fromRule: Set<string> } {
    const paths = new Map<string, MaintenanceBatchPath>()
    const fromRule = new Set<string>()
    const merge = (path: MaintenanceOptimizationPath & Partial<Pick<MaintenanceBatchPath, 'snapshotAt' | 'axis' | 'proposalKind'
      | 'targetComponent' | 'repoClass' | 'savings' | 'priorityScore'>>, sheetId?: string, baseline?: Record<string, number>): void => {
      const existing = paths.get(path.fingerprint)
      if (!existing) {
        paths.set(path.fingerprint, { ...path, occurrences: 1, sheets: sheetId ? [sheetId] : [],
          ...baseline ? { baselineMetrics: baseline } : {} })
        return
      }
      existing.occurrences += 1
      if (path.snapshotAt) existing.snapshotAt = path.snapshotAt
      if (path.axis !== undefined) existing.axis = path.axis
      if (path.proposalKind !== undefined) existing.proposalKind = path.proposalKind
      if (path.targetComponent !== undefined) existing.targetComponent = path.targetComponent
      if (path.repoClass !== undefined) existing.repoClass = path.repoClass
      if (path.savings !== undefined) existing.savings = path.savings
      if (path.priorityScore !== undefined) existing.priorityScore = Math.max(existing.priorityScore ?? 0, path.priorityScore)
      if (sheetId && !existing.sheets.includes(sheetId)) existing.sheets.push(sheetId)
      if (SEVERITY_RANK[path.severity] > SEVERITY_RANK[existing.severity]) existing.severity = path.severity
      if (!existing.evidence.includes(path.evidence)) existing.evidence = `${existing.evidence}；${path.evidence}`
      if (baseline) existing.baselineMetrics = { ...existing.baselineMetrics, ...baseline }
    }
    const days = this.host.store.maintenance.metrics.list()
    const recent = windowMetrics(days, 7, this.now().getTime())
    // The stuck fingerprint arrives twice per sheet: as its probe path and as the zombie judgement of the
    // unresolved stall. It is counted apart, once per sheet, and folded into that one path below.
    const zombies = new Map<string, { occurrences: number; sheets: string[]; evidence: string[] }>()
    for (const sheet of sheets) {
      for (const path of sheet.optimizationPaths) merge(path, sheet.sheetId, this.baselineOf(path.fingerprint, recent))
      for (const item of sheet.stallCheck.unresolved) {
        const fingerprint = `probe:${item.fingerprint}`
        const entry = zombies.get(fingerprint) ?? { occurrences: 0, sheets: [], evidence: [] }
        if (!entry.sheets.includes(sheet.sheetId)) { entry.sheets.push(sheet.sheetId); entry.occurrences += 1 }
        const evidence = `${item.summary}；最近一张 ${sheet.sheetId}`
        if (!entry.evidence.includes(evidence)) entry.evidence.push(evidence)
        zombies.set(fingerprint, entry)
      }
    }
    const context = this.context()
    for (const rule of RSI_RULES) for (const output of rule.run(context)) {
      fromRule.add(output.fingerprint)
      merge({ fingerprint: output.fingerprint, area: rule.id.split('.')[0]!, symptom: output.hypothesis, evidence: output.evidence,
        suggestedPath: output.target, severity: output.fingerprint.startsWith('probe:recurring') ? 'mismatch' : 'warn',
        ...output.snapshotAt ? { snapshotAt: output.snapshotAt } : {},
        ...output.axis === undefined ? {} : { axis: output.axis }, ...output.proposalKind === undefined ? {} : { proposalKind: output.proposalKind },
        ...output.targetComponent === undefined ? {} : { targetComponent: output.targetComponent },
        ...output.repoClass === undefined ? {} : { repoClass: output.repoClass }, ...output.savings === undefined ? {} : { savings: output.savings },
        ...output.priorityScore === undefined ? {} : { priorityScore: output.priorityScore } }, undefined, output.baselineMetrics)
    }
    // The two cycle-only judgements live here and only here: a sheet keeps their raw observations (durationMs, the
    // reload counters in telemetry) instead of judging them a second time with its own thresholds.
    const reloadWindow = windowMetrics(context.days, 7, context.now.getTime())
    const reload = this.reloadResumePath(reloadWindow['reload.interrupted'] ?? 0, reloadWindow['reload.recovered'] ?? 0,
      reloadWindow['reload.events'], reloadWindow['reload.advanced'])
    if (reload) { fromRule.add(reload.fingerprint); merge(reload) }
    const duration = this.inspectionDurationPath(sheets.map(sheet => sheet.durationMs))
    if (duration) { fromRule.add(duration.fingerprint); merge(duration) }
    // A zombie is a conclusion only once the same fingerprint survived HOLD_ZOMBIE_RECURRENCE sheets: below it the
    // judgement stays out (a probe copy, if any, keeps its own occurrences and evidence).
    for (const [fingerprint, zombie] of zombies) {
      if (zombie.occurrences < HOLD_ZOMBIE_RECURRENCE) continue
      const evidence = `复发：${zombie.evidence.join('；')}`
      const existing = paths.get(fingerprint)
      if (!existing) {
        paths.set(fingerprint, { fingerprint, area: 'session',
          symptom: `卡死指纹 ${fingerprint.slice('probe:'.length)} 连续 ${zombie.occurrences} 张巡检单未解决`,
          evidence, suggestedPath: 'src/core/tickets.ts 的 hold 与 src/executor/dsh.ts 的 resume', severity: 'mismatch',
          occurrences: zombie.occurrences, sheets: [...zombie.sheets] })
        continue
      }
      existing.severity = 'mismatch'
      for (const sheetId of zombie.sheets) if (!existing.sheets.includes(sheetId)) existing.sheets.push(sheetId)
      existing.occurrences = Math.max(existing.occurrences, existing.sheets.length)
      if (!existing.evidence.includes(evidence)) existing.evidence = `${existing.evidence}；${evidence}`
    }
    return { paths, fromRule }
  }

  /**
   * The reload-resume judgement: interrupted Assignments at or above the hotspot count. The threshold stays on the
   * Assignment count, because one reload can cut several Assignments at once; `events` (the same interruptions
   * clustered by their endedAt second) is how many reloads that really was, and `advanced` how many of the resumed
   * ones actually moved the work on. The resume rate decides the severity - too few recovered means resume itself
   * failed, otherwise it is a hotspot to watch. The two newer readings are optional: a row written before they
   * existed has no value, and the evidence says so instead of reading it as 0.
   */
  protected reloadResumePath(interrupted: number, recovered: number, events?: number, advanced?: number): MaintenanceOptimizationPath | undefined {
    if (interrupted < RELOAD_INTERRUPT_MIN) return undefined
    const rate = recovered / interrupted
    return { fingerprint: 'reload:resume', area: 'executor',
      symptom: `近 7 日重载中断 ${interrupted} 个 Assignment${events === undefined ? '' : `（${events} 次重载）`}、续接率 ${share(rate)}`,
      evidence: `reload.interrupted=${interrupted}、reload.events=${events ?? '未记'}、reload.recovered=${recovered}、reload.advanced=${advanced ?? '未记'}（中断阈值 ${RELOAD_INTERRUPT_MIN} 按 Assignment 计，续接率阈值 ${share(RELOAD_RECOVER_RATE)}）`,
      suggestedPath: 'src/executor/dsh.ts 的 resume 与 KV.executor.review', severity: rate < RELOAD_RECOVER_RATE ? 'mismatch' : 'warn' }
  }

  /**
   * The inspection-duration judgement over a list of rounds (a whole batch here): a slow median, or a tail that got
   * slower than the beginning. One fingerprint names the problem, so a batch counts it once however it was spotted.
   */
  protected inspectionDurationPath(durations: readonly number[]): MaintenanceOptimizationPath | undefined {
    if (!durations.length) return undefined
    const middle = median(durations)
    const third = Math.max(1, Math.floor(durations.length / 3))
    const earlier = mean(durations.slice(0, third)), latest = mean(durations.slice(-third))
    if (middle < INSPECTION_SLOW_MS && !(earlier > 0 && latest > earlier * INSPECTION_DURATION_REGRESSION)) return undefined
    return { fingerprint: 'inspection:duration', area: 'maintenance',
      symptom: `巡检耗时中位数 ${(middle / 60_000).toFixed(1)} 分钟，后段 ${(latest / 60_000).toFixed(1)} / 前段 ${(earlier / 60_000).toFixed(1)}`,
      evidence: `${durations.length} 轮耗时：前段均值 ${earlier.toFixed(0)}ms，后段 ${latest.toFixed(0)}ms，中位数 ${middle}ms（阈值 ${INSPECTION_SLOW_MS}ms / ${INSPECTION_DURATION_REGRESSION}×）`,
      suggestedPath: 'src/maintenance/inspector.ts 的探针读取与 src/app/store.ts 的查询', severity: 'warn' }
  }

  /**
   * The baseline a sheet path is verified against: the metrics its symptom names, projected from the same window the
   * panel uses. A path with no matching metric gets none, and its proposal is judged on its evidence instead.
   */
  /**
   * Builds the machine-readable RSI bottleneck target sheet (卷宗模块 4): each of the four axes' health and red lines,
   * and the five heaviest targets (axis, component, metric, current reading, threshold, symptom, desired action)
   * ordered by how far over its line the reading is. Deterministic: only the stored day readings, the current
   * snapshot, the round record and the surface record are read; nothing calls a model.
   */
  protected targetsSheet(): RsiTargetSheet {
    const now = this.now()
    const { store } = this.host
    const days = store.maintenance.metrics.list()
    const snapshot = store.get(KV.maintenance.architecture)
    const values = currentArchValues(snapshot, days, now)
    const perf = store.get(KV.maintenance.perf)
    const surface = store.get(KV.maintenance.surface)
    const candidates: (RsiBottleneckTarget & { weight: number })[] = []
    const over = (axis: MaintenanceAxis, metric: string, threshold: number, desiredAction: string, symptom: string, targetComponent: string): void => {
      const value = values[metric]
      if (value === undefined || threshold <= 0 || value < threshold) return
      candidates.push({ axis, targetComponent, metric, currentValue: value, threshold, symptom, desiredAction, weight: value / threshold })
    }
    const componentOf = (field: 'lines' | 'deadExports' | 'orphanFiles'): string =>
      [...snapshot?.components ?? []].sort((left, right) => right[field] - left[field] || left.name.localeCompare(right.name))[0]?.name ?? KERNEL_COMPONENT
    over('anti_bloat', 'arch.maxModuleLines', ARCH_MAX_MODULE_LINES, 'split_large_module',
      `最大模块 ${values['arch.maxModuleLines'] ?? 0} 行超过 ${ARCH_MAX_MODULE_LINES} 行线`, componentOf('lines'))
    over('anti_bloat', 'arch.largeModules', ARCH_LARGE_MODULES, 'split_large_module',
      `${values['arch.largeModules'] ?? 0} 个模块超过 ${ARCH_LARGE_MODULE_LINES} 行`, componentOf('lines'))
    over('anti_bloat', 'arch.duplicateGroups', ARCH_DUPLICATE_GROUPS, 'dedupe_exports', `重复实现 ${values['arch.duplicateGroups'] ?? 0} 组`, KERNEL_COMPONENT)
    over('anti_bloat', 'arch.deadExports', ARCH_DEAD_EXPORTS, 'prune_dead_code', `死导出 ${values['arch.deadExports'] ?? 0} 个`, componentOf('deadExports'))
    over('anti_bloat', 'arch.orphanFiles', ARCH_ORPHAN_FILES, 'prune_dead_code', `孤儿文件 ${values['arch.orphanFiles'] ?? 0} 个`, componentOf('orphanFiles'))
    over('anti_bloat', 'arch.unusedBundles', ARCH_UNUSED_BUNDLES, 'prune_unused_plugins',
      `闲置未挂载包 ${values['arch.unusedBundles'] ?? 0} 个`, snapshot?.unusedBundleSamples?.[0] ?? KERNEL_COMPONENT)
    over('anti_bloat', 'arch.netLineDelta', ARCH_NET_LINE_GROWTH, 'prune_dead_code',
      `相对上一份快照净增 ${values['arch.netLineDelta'] ?? 0} 行`, KERNEL_COMPONENT)
    over('anti_bloat', 'arch.growthStreak', ARCH_GROWTH_STREAK, 'prune_dead_code',
      `源码连续 ${values['arch.growthStreak'] ?? 0} 期只增不减`, KERNEL_COMPONENT)
    over('anti_bloat', 'surface.zeroCallTools', SURFACE_ZERO_CALL_MIN, 'trim_cold_surface',
      `零调用工具 ${values['surface.zeroCallTools'] ?? 0} 个（Top：${surface?.zeroCallTools.join('、') ?? '无'}）`, KERNEL_COMPONENT)
    over('anti_bloat', 'surface.zeroCallSkills', SURFACE_ZERO_CALL_MIN, 'trim_cold_surface',
      `零调用技能 ${values['surface.zeroCallSkills'] ?? 0} 个（Top：${surface?.zeroCallSkills.join('、') ?? '无'}）`, KERNEL_COMPONENT)
    // 维护轮耗时只在当日样本够数时进靶标：样本少的分位数是毛刺。
    if ((values['perf.roundSamples'] ?? 0) >= PERF_ROUND_MIN_SAMPLES) {
      const stage = perf?.slowestStage
      const stageMs = stage === undefined ? undefined : perf?.stages?.[stage]
      over('perf_cost', 'perf.roundP90Ms', PERF_ROUND_P90_MS, 'cut_round_latency',
        `维护轮 P90 ${values['perf.roundP90Ms'] ?? 0}ms（${stage === undefined ? '阶段未记录' : `${stage}=${Math.round(stageMs ?? 0)}ms`}）`, KERNEL_COMPONENT)
    }
    over('perf_cost', 'arch.eventLoopLagP90Ms', ARCH_EVENT_LOOP_LAG_P90_MS, 'cut_round_latency',
      `事件循环延迟 P90 ${values['arch.eventLoopLagP90Ms'] ?? 0}ms`, KERNEL_COMPONENT)
    over('perf_cost', 'perf.rssMb', PERF_RSS_MB, 'reduce_memory', `常驻内存 ${values['perf.rssMb'] ?? 0}MB`, KERNEL_COMPONENT)
    over('perf_cost', 'perf.heapUsedMb', PERF_HEAP_MB, 'reduce_memory', `堆占用 ${values['perf.heapUsedMb'] ?? 0}MB`, KERNEL_COMPONENT)
    over('perf_cost', 'perf.dbSizeMb', PERF_DB_MB, 'reduce_memory', `SQLite 体积 ${values['perf.dbSizeMb'] ?? 0}MB`, KERNEL_COMPONENT)
    over('perf_cost', 'perf.reloadMs', PERF_RELOAD_MS, 'cut_round_latency', `插件启动到 ready ${values['perf.reloadMs'] ?? 0}ms`, KERNEL_COMPONENT)
    over('flow_waste', 'swarm.reclaims', SWARM_RECLAIMS_HOTSPOT, 'reduce_swarm_reclaims',
      `蜂群重试回收 ${values['swarm.reclaims'] ?? 0} 次`, KERNEL_COMPONENT)
    over('flow_waste', 'swarm.nudges', SWARM_NUDGE_HOTSPOT, 'reduce_swarm_reclaims', `续跑提醒 ${values['swarm.nudges'] ?? 0} 次`, KERNEL_COMPONENT)
    const ratio = values['swarm.outputRatio']
    if (ratio !== undefined && ratio > 0 && ratio < SWARM_OUTPUT_RATIO) {
      candidates.push({ axis: 'flow_waste', targetComponent: KERNEL_COMPONENT, metric: 'swarm.outputRatio', currentValue: ratio,
        threshold: SWARM_OUTPUT_RATIO, symptom: `产出比 ${share(ratio)} 低于 ${share(SWARM_OUTPUT_RATIO)}`,
        desiredAction: 'improve_swarm_throughput', weight: SWARM_OUTPUT_RATIO / ratio })
    }
    // 外部进件转化：投递样本够数且落地率低于线时才进靶标。
    const submitted = values['intake.submitted'] ?? 0
    if (submitted >= RSI_MIN_SAMPLES) {
      const landed = values['intake.landed'] ?? 0
      const expected = Math.ceil(submitted * INTAKE_LANDING_RATE)
      if (landed < expected) {
        candidates.push({ axis: 'external_conversion', targetComponent: KERNEL_COMPONENT, metric: 'intake.landed',
          currentValue: landed, threshold: expected, symptom: `外部进件 ${submitted} 条只落地 ${landed} 条`,
          desiredAction: 'improve_intake_conversion', weight: expected / Math.max(landed, 1) })
      }
    }
    candidates.sort((left, right) => right.weight - left.weight || left.metric.localeCompare(right.metric))
    const axes = AXES.map(axis => {
      const fired = candidates.filter(item => item.axis === axis)
      const peak = fired.reduce((max, item) => Math.max(max, item.weight), 0)
      return { axis, health: fired.length ? peak >= 2 ? 'red' as const : 'warn' as const : 'ok' as const,
        redLines: fired.map(item => ({ metric: item.metric, currentValue: item.currentValue, threshold: item.threshold })) }
    })
    return { generatedAt: now.toISOString(), axes, targets: candidates.slice(0, 5).map(({ weight: _weight, ...target }) => target) }
  }

  /**
   * Writes the RSI bottleneck target sheet (卷宗模块 4) atomically (temp file then rename) to the configured export
   * path, or to `<stateDir>/rsi-bottleneck-targets.json` when none is configured. A write failure leaves the round
   * untouched and returns undefined; otherwise the path written is returned.
   */
  exportTargets(): string | undefined {
    const target = this.host.exportTargetsPath?.trim()
    const path = target !== undefined && target !== '' ? target
      : this.host.stateDir !== undefined ? join(this.host.stateDir, 'rsi-bottleneck-targets.json') : undefined
    if (path === undefined) return undefined
    try {
      mkdirSync(dirname(path), { recursive: true })
      const temporary = `${path}.${process.pid}.tmp`
      writeFileSync(temporary, `${JSON.stringify(this.targetsSheet(), null, 2)}\n`, 'utf8')
      renameSync(temporary, path)
      return path
    } catch { return undefined }
  }

  protected baselineOf(fingerprint: string, values: Record<string, number>): Record<string, number> | undefined {
    if (fingerprint.startsWith('tax:pressure:')) {
      const role = fingerprint.slice('tax:pressure:'.length) as PrefixRole
      return { [`tax.${role}Chars`]: values[`tax.${role}Chars`] ?? 0, [`tax.${role}Bytes`]: values[`tax.${role}Bytes`] ?? 0 }
    }
    if (fingerprint === 'followup:backlog') return { 'followup.pool': values['followup.pool'] ?? 0 }
    if (fingerprint === 'reload:resume') return { 'reload.interrupted': values['reload.interrupted'] ?? 0, 'reload.recovered': values['reload.recovered'] ?? 0,
      'reload.events': values['reload.events'] ?? 0, 'reload.advanced': values['reload.advanced'] ?? 0 }
    if (fingerprint.startsWith('probe:')) return { 'probes.mismatch': values['probes.mismatch'] ?? 0 }
    return undefined
  }
}
