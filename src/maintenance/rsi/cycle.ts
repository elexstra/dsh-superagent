/**
 * The assessment lifecycle on top of the ledger: the waiting queue, the front-hall verdicts, external intake,
 * the review reminders and the packaging of one assessment into proposals and Triggers.
 */
import { contractId } from '../../core/index.ts'
import { KV, type MaintenanceRsiCycle } from '../../kv.ts'



import type { MaintenanceBatchPath, MaintenanceDroppedPath, MaintenanceRsiAssessmentStats, MaintenanceRsiAssessmentStatus, MaintenanceRsiBatchView, MaintenanceSheetView } from '../../app/views/maintenance.ts'


import { metricDirection } from '../telemetry.ts'
import { intakeSavingsOf, repoClassOf, savingsTargetOf, type AtomicProposal, type ProposalOrigin } from '../proposal.ts'
import { RSI_BATCH_SHEETS, RSI_REVIEW_REMIND_INTERVAL_MS, RSI_REVIEW_REMIND_MS } from '../thresholds.ts'

import { median } from '../summary.ts'
import { PROPOSAL_DISMISS_COOLDOWN_MS } from './constants.ts'
import { KERNEL_COMPONENT, priorityScoreOf, riskOfPath, type RsiRisk } from './paths.ts'
import { archivedSheet, type RsiRecord, type RsiReviewRequest } from './types.ts'
import { RsiLedger, stamp } from './ledger.ts'

/**
 * The assessment lifecycle over the ledger: queue and cadence state, front-hall verdicts, external intake,
 * reminders and the packaging of one assessment into proposals and Triggers.
 */
export class RsiCycle extends RsiLedger {
  // --- The dynamic assessment cycle -------------------------------------------------------------------------------

  /** How many sheets one batch takes (the host may configure it). */
  sheetBatchSize(): number { return this.host.sheetBatchSize ?? RSI_BATCH_SHEETS }

  /** The unmerged sheet queue, oldest first: the Store rows are the truth, the KV record is their mirror. */
  pendingSheets(): MaintenanceSheetView[] { return this.host.store.maintenance.sheets.pending() }

  /** The persisted cycle state, or its empty value on a fresh database. */
  protected cycleState(): MaintenanceRsiCycle {
    return this.host.store.get(KV.maintenance.rsiCycle) ?? { lastBatchSeq: 0, pendingSheetIds: [] }
  }

  /** Writes the cycle state: the one place the assessment anchor and queue are persisted. */
  protected writeCycle(state: MaintenanceRsiCycle): void { this.host.store.set(KV.maintenance.rsiCycle, state) }

  /**
   * The assessment the front hall still has to answer: at most one is pending review at a time, so a new window never
   * stacks on an unreviewed one.
   */
  awaitingReview(): MaintenanceRsiBatchView | undefined {
    return this.host.store.maintenance.rsiBatches.list().find(record => record.status === 'pending_main_review')
  }

  /**
   * The pending assessment of one lane: a 12-hour RSI window (`rsi`) or an external intake proposal (`external`).
   * Both share the front-hall review entry (`POST maintenance/rsi-assessments/:id/review`) but not a slot, so an
   * external proposal waiting for its verdict never stops the RSI merge, and an RSI window waiting never refuses an
   * external proposal with `busy`.
   */
  protected awaitingOf(lane: 'rsi' | 'external'): MaintenanceRsiBatchView | undefined {
    return this.host.store.maintenance.rsiBatches.list().find(record =>
      record.status === 'pending_main_review' && (record.external !== undefined) === (lane === 'external'))
  }

  /**
   * Re-asks the front hall about every assessment it still has to answer, oldest first: the first reminder 12 hours
   * after it entered `pending_main_review` (`RSI_REVIEW_REMIND_MS`), then one every 24 hours
   * (`RSI_REVIEW_REMIND_INTERVAL_MS`). The wait counts from `legacyAt` for a reconciled old batch (that is when it
   * became pending) and from `at` otherwise. Each ask is delivered under its own request id
   * `rsi-assessment:<batchId>:remind:<n>` and only then recorded on the assessment, so a crash between the two
   * replays the same id instead of asking twice; a delivery failure is retried by `Effects` under that same id. A
   * reviewed or obsoleted assessment is no longer pending and is not reminded.
   */
  remind(): void {
    const now = this.now()
    const records = this.host.store.maintenance.rsiBatches.list().filter(record => record.status === 'pending_main_review')
      .sort((left, right) => Date.parse(left.legacyAt ?? left.at) - Date.parse(right.legacyAt ?? right.at))
    for (const record of records) {
      const since = Date.parse(record.legacyAt ?? record.at)
      if (!Number.isFinite(since)) continue
      const count = record.reviewAskCount !== undefined && Number.isInteger(record.reviewAskCount) && record.reviewAskCount > 0
        ? record.reviewAskCount : 0
      const lastAt = Date.parse(record.reviewLastAskedAt ?? record.reviewAskedAt ?? '')
      const dueAt = count === 0 ? since + RSI_REVIEW_REMIND_MS
        : Number.isFinite(lastAt) ? lastAt + RSI_REVIEW_REMIND_INTERVAL_MS : since + RSI_REVIEW_REMIND_MS + count * RSI_REVIEW_REMIND_INTERVAL_MS
      if (now.getTime() < dueAt) continue
      const ask = count + 1
      const at = now.toISOString()
      const waitedHours = Math.max(0, Math.floor((now.getTime() - since) / 3_600_000))
      const blocked = this.pendingSheets().filter(archivedSheet).length
      // 同一张评估单不再发第二份长文：证据进契约台账（旧版本留下的待审单在这里补进去），已经报过的只补一条极简提醒。
      const saved = this.report({ dedupeKey: `rsi-review:${record.batchId}`, kind: 'rsi_review', assessmentId: record.batchId,
        summary: `RSI 评估单 ${record.batchId} 待裁决`, facts: this.reviewText(record), options: ['approve', 'reject', 'hold'] })
      if (!saved.created) {
        this.deliver(`contract:${saved.contract.id}:remind:${ask}`,
          `【契约 ${saved.contract.id}】RSI 评估单 ${record.batchId} 自 ${record.legacyAt ?? record.at} 起待你裁决（第 ${ask} 次提醒，已等 ${waitedHours} 小时，${blocked} 张已存档巡检单待归档）。读 dragon_inbox 取全量证据。`)
      }
      this.host.store.maintenance.rsiBatches.save({ ...record, reviewAskedAt: record.reviewAskedAt ?? at, reviewLastAskedAt: at, reviewAskCount: ask })
    }
  }

  /**
   * The assessment still open for the panel: one waiting for the front hall, one approved but not yet handed over, or
   * a dispatched one whose proposal has not been verified or dismissed and whose ticket, when linked, has not ended.
   */
  activeAssessment(): MaintenanceRsiBatchView | undefined {
    return this.host.store.maintenance.rsiBatches.list().find(record => {
      if (record.status === 'pending_main_review' || record.status === 'approved') return true
      if (record.status !== 'dispatched') return false
      if (record.ticketId && this.host.store.tickets.get(record.ticketId)?.ended) return false
      const proposal = record.proposalId ? this.host.store.maintenance.proposals.get(record.proposalId) : undefined
      return proposal === undefined || proposal.status === 'draft' || proposal.status === 'sent' || proposal.status === 'accepted'
    })
  }

  /**
   * The front-hall verdict on one pending assessment:
   * - `approved`: every path (or the selected ones) is packaged and handed to the orchestrator, ending `dispatched`;
   * - `partial`: only the selected paths are dispatched, the rest are returned with the reviewer's reason;
   * - `revise`: nothing is dispatched; the assessment stays pending with the reviewer's constraints recorded;
   * - `rejected`: the assessment is rejected and every fingerprint cools down for 14 days, so it is not re-proposed.
   * Undefined when there is no such assessment or it is not awaiting review.
   */
  review(batchId: string, request: RsiReviewRequest): MaintenanceRsiBatchView | undefined {
    const record = this.host.store.maintenance.rsiBatches.get(batchId)
    if (!record || record.status !== 'pending_main_review') return undefined
    const now = this.now()
    const at = now.toISOString()
    // The anchor says where the approval came from; a panel click is stamped as such instead of passing for a message.
    const anchor = request.anchor?.trim() || `panel:${at}`
    const constraints = request.constraints?.trim() || undefined
    if (request.verdict === 'rejected') {
      for (const path of record.paths) this.cool(path.fingerprint, path.snapshotAt,
        { at, until: new Date(now.getTime() + PROPOSAL_DISMISS_COOLDOWN_MS).toISOString(), reason: 'rejected' })
      const next: MaintenanceRsiBatchView = { ...record, status: 'rejected',
        review: { verdict: 'rejected', at, anchor, ...constraints ? { constraints } : {} } }
      this.host.store.maintenance.rsiBatches.save(next)
      this.settleRejected(record)
      return next
    }
    if (request.verdict === 'revise') {
      const next: MaintenanceRsiBatchView = { ...record,
        review: { verdict: 'revise', at, anchor, ...constraints ? { constraints } : {} } }
      this.host.store.maintenance.rsiBatches.save(next)
      return next
    }
    const selected = request.pathFingerprints?.length ? record.paths.filter(path => request.pathFingerprints!.includes(path.fingerprint)) : record.paths
    const returned = record.paths.filter(path => !selected.includes(path))
    const review = { verdict: request.verdict, at, anchor, ...constraints ? { constraints } : {},
      ...returned.length ? { returned: returned.map(path => ({ fingerprint: path.fingerprint, reason: request.reason?.trim() || '主会话未批准该项' })) } : {} }
    const approvedRecord: MaintenanceRsiBatchView = { ...record, status: 'approved', review }
    this.host.store.maintenance.rsiBatches.save(approvedRecord)
    // 2026-12-20（卷宗 §2.4.3）：批准后与中低风险直通走同一条正式 Trigger/Eval 管道，不再只发纯文本 relay。
    const injectedTriggerId = this.dispatchAssessment(approvedRecord, selected, anchor, constraints)
    // 重读已落库的记录：dispatchAssessment 写了 proposalId 与下发时间，不能被手里这份旧记录盖掉。
    const next: MaintenanceRsiBatchView = { ...this.host.store.maintenance.rsiBatches.get(batchId)!, review,
      ...injectedTriggerId ? { injectedTriggerId } : {} }
    this.host.store.maintenance.rsiBatches.save(next)
    return next
  }

  /**
   * Settles what a rejected assessment leaves behind: the proposals its paths name (and the proposal bound to it),
   * plus their rollback proposals. Without this a rejected case kept its proposal - and a rollback built on its post
   * reading - in flight, so `verify` kept drawing verdicts on a case the front hall had already closed.
   */
  protected settleRejected(record: MaintenanceRsiBatchView): void {
    const named = new Set([...record.paths.map(path => path.fingerprint), `rsi:assessment:${record.batchId}`])
    for (const proposal of this.records()) {
      if (!named.has(proposal.fingerprint) && proposal.proposalId !== record.proposalId) continue
      if (proposal.status === 'draft' || proposal.status === 'sent' || proposal.status === 'accepted') this.settleRecord(proposal)
      this.settleRollbacks(proposal)
    }
  }

  /**
   * One atomic proposal from the external intake bridge, already graded by the route: it waits in the external lane's
   * own review slot instead of entering the pipeline. The same fingerprint already pending or dispatched returns that
   * assessment as a duplicate; another external proposal waiting is busy (an RSI window never is); a fingerprint
   * rejected inside its cool-down is refused. The front hall's verdict reuses `review`, so an approved proposal is
   * dispatched as a Trigger, and the landing ticket's review layer takes the place of the 7-day metric window.
   */
  submitExternal(proposal: AtomicProposal, origin: ProposalOrigin | undefined, at = this.now(), risk: RsiRisk = 'high'):
    { status: 'pending' | 'duplicate'; assessment: MaintenanceRsiBatchView }
    | { status: 'busy'; pendingId: string } | { status: 'cooldown'; until: string } {
    const stampAt = at.toISOString()
    const same = this.host.store.maintenance.rsiBatches.list().find(record =>
      ['pending_main_review', 'approved', 'dispatched'].includes(record.status)
      && record.paths.some(path => path.fingerprint === proposal.fingerprint))
    if (same) return { status: 'duplicate', assessment: same }
    const waiting = this.awaitingOf('external')
    if (waiting) return { status: 'busy', pendingId: waiting.batchId }
    const cooldown = this.cooldownOf(proposal.fingerprint, undefined, stampAt)
    if (cooldown) return { status: 'cooldown', until: cooldown.until }
    const seq = Math.max(0, ...this.host.store.maintenance.rsiBatches.list().map(record => record.seq)) + 1
    // 卷宗模块 5：进件随附的目标组件、清理项、组件归类与预期收益随评估单一起留存，结案时按它判后可观测。
    const expectedSavings = intakeSavingsOf(proposal.expectedSavings)
    const savings = savingsTargetOf(expectedSavings)
    const repoClass = repoClassOf(proposal.repoClass)
    const priorityScore = priorityScoreOf({ severity: 'warn', repoClass, ...savings === undefined ? {} : { savings } })
    const assessment: MaintenanceRsiBatchView = { batchId: `rsi-ext-${stamp(at)}-${seq}`, seq, at: stampAt,
      status: 'pending_main_review', sheetIds: [],
      paths: [{ fingerprint: proposal.fingerprint, area: proposal.actionKind,
        symptom: `${proposal.localTarget.pain}（${proposal.atomId}）`,
        evidence: `${origin?.file ? `原文 ${origin.file}；` : ''}${proposal.upstream.repo}；许可证 ${proposal.upstream.license}；`
          + `验活 ${proposal.planAndRollback.verify}；回滚 ${proposal.planAndRollback.rollback}`,
        suggestedPath: proposal.localTarget.target, severity: 'warn', occurrences: 1, sheets: [], trend: 'flat', risk,
        axis: 'external_conversion', proposalKind: 'flow_fix', targetComponent: proposal.targetComponent ?? KERNEL_COMPONENT,
        repoClass, priorityScore, ...savings === undefined ? {} : { savings } }],
      baselineMetrics: {}, expectedDelta: `验活由落地工单复核层按提案判据实跑（${proposal.planAndRollback.verify}）；`
        + (expectedSavings?.metric !== undefined ? `声明可观测指标 ${expectedSavings.metric}，落地后按标准观察窗前后对照`
          : '静态减负/功能增强，按落地工单复核记录的实测前后对照结案'), risk,
      axis: 'external_conversion', proposalKind: 'flow_fix', targetComponent: proposal.targetComponent ?? KERNEL_COMPONENT,
      repoClass, priorityScore, source: 'intake', ...proposal.cleanup ? { cleanup: proposal.cleanup } : {},
      ...expectedSavings === undefined ? {} : { expectedSavings },
      external: { atomId: proposal.atomId, fingerprint: proposal.fingerprint, ...origin ? { origin } : {},
        plan: proposal.planAndRollback, repoClass, ...proposal.targetComponent ? { targetComponent: proposal.targetComponent } : {},
        ...proposal.cleanup ? { cleanup: proposal.cleanup } : {}, ...expectedSavings === undefined ? {} : { expectedSavings } } }
    this.host.store.maintenance.rsiBatches.save(assessment)
    this.report({ dedupeKey: `rsi-review:${assessment.batchId}`, kind: 'rsi_review', assessmentId: assessment.batchId,
      summary: `外部原子提案 ${proposal.atomId} 待裁决（${proposal.actionKind}，风险 ${risk}）`,
      facts: this.externalReviewText(assessment, proposal, origin), options: ['approve', 'reject', 'hold'] })
    return { status: 'pending', assessment }
  }

  /** The review package the front hall reads for an external proposal: the proposal itself plus the verdict actions. */
  protected externalReviewText(assessment: MaintenanceRsiBatchView, proposal: AtomicProposal, origin: ProposalOrigin | undefined): string {
    return [`【外部原子提案】${proposal.atomId}（待前厅裁决；${assessment.at}）`,
      `指纹：${proposal.fingerprint}；风险：${assessment.risk}（提案自评 ${proposal.risk}${assessment.risk === proposal.risk ? '' : '，按落点影响面升档'}；落地前须前厅裁决）`,
      `动作类型：${proposal.actionKind}`,
      `上游：${proposal.upstream.repo}${proposal.upstream.path ? ` 路径 ${proposal.upstream.path}` : ''}`
        + `${proposal.upstream.commit ? ` commit ${proposal.upstream.commit}` : ''}；许可证 ${proposal.upstream.license}`,
      `本机痛点：${proposal.localTarget.pain}`,
      `落点：${proposal.localTarget.target}`,
      '最小可行改动：',
      ...proposal.planAndRollback.steps.map((step, index) => `${index + 1}. ${step}`),
      `验活判据：${proposal.planAndRollback.verify}`,
      `旧件备份：${proposal.planAndRollback.backup}`,
      `一键回滚：${proposal.planAndRollback.rollback}`,
      ...origin?.file ? [`提案原文：${origin.file}`] : [],
      '验活：由落地工单复核层按上述判据实跑，结果落回工单；本评估单只保留工单指针，不开 7 天指标观察窗。',
      `裁决方式：前厅对契约 ${contractId(`rsi-review:${assessment.batchId}`)} 调 dragon_decide（approve / reject / hold）；或维护页 RSI 子页选 批准 / 部分批准 / 退回修改 / 驳回，或 POST maintenance/rsi-assessments/${assessment.batchId}/review。`,
      '批准后系统会把该提案经正式 Trigger/Eval 管道下发给 orchestrator 落地。'].join('\n')
  }

  /** Builds and stores one assessment over a risk stream, with its own batch id and the metrics of its own paths. */
  protected storeAssessment(input: { seq: number; at: string; sheetIds: string[]; stats: MaintenanceRsiAssessmentStats;
    paths: MaintenanceBatchPath[]; status: MaintenanceRsiAssessmentStatus; risk: 'low' | 'medium' | 'high';
    dropped?: MaintenanceDroppedPath[] }): MaintenanceRsiBatchView {
    const batchId = `rsi-${stamp(new Date(input.at))}-${input.seq}`
    const top = input.paths.find(path => path.priorityScore !== undefined) ?? input.paths[0]
    const baselineMetrics = Object.assign({}, ...input.paths.map(path => path.baselineMetrics ?? {}))
    const expectedDelta = Object.keys(baselineMetrics).length
      ? Object.keys(baselineMetrics).map(name => `${name} ${metricDirection(name) === 'lower' ? '下降' : '上升'}`).join('、')
      : '卡死与优化路径数量下降'
    const assessment: MaintenanceRsiBatchView = { batchId, seq: input.seq, at: input.at, status: input.status, sheetIds: input.sheetIds,
      paths: input.paths, stats: input.stats, baselineMetrics, expectedDelta, risk: input.risk, source: 'rsi',
      ...top === undefined ? {} : { ...top.axis === undefined ? {} : { axis: top.axis },
        ...top.priorityScore === undefined ? {} : { priorityScore: top.priorityScore } },
      ...input.dropped?.length ? { droppedPaths: input.dropped } : {} }
    this.host.store.maintenance.rsiBatches.save(assessment)
    return assessment
  }

  /**
   * Hands one risk stream to the scheduling layer: a proposal for the 7-day window, then the standard internal Trigger.
   * 中低风险不需要前厅批准（状态直接 dispatched）；高风险在 review 批准后走同一条（卷宗 §2.4.3）。
   */
  protected dispatchAssessment(assessment: MaintenanceRsiBatchView, paths: readonly MaintenanceBatchPath[], anchor: string, constraints?: string): string | undefined {
    const at = this.now().toISOString()
    const proposalId = `rsi-assessment:${assessment.batchId}@${at}`
    const pathFingerprints = [...new Set(paths.map(path => path.fingerprint))]
    const injectedTriggerId = this.inject(assessment, paths, anchor, proposalId, constraints)
    const proposal: RsiRecord = { proposalId, fingerprint: `rsi:assessment:${assessment.batchId}`,
      target: [...new Set(paths.map(path => path.suggestedPath))].slice(0, 5).join('；'),
      hypothesis: `${assessment.sheetIds.length} 张已存档巡检单里识别出 ${paths.length} 条可落地优化路径（${anchor}），打包成一张 RSI 任务包。`,
      evidence: paths.map(path => `[${path.severity}${path.risk ? `/${path.risk}` : ''}] ${path.fingerprint} 命中 ${path.occurrences}/${assessment.sheetIds.length}：${path.evidence}`).join('\n'),
      expectedDelta: assessment.expectedDelta, risk: assessment.risk ?? 'low', status: 'sent', baselineMetrics: assessment.baselineMetrics,
      createdAt: at, sentAt: at, ...pathFingerprints.length ? { pathFingerprints } : {},
      source: assessment.source ?? (assessment.external ? 'intake' : 'rsi'),
      ...assessment.axis === undefined ? {} : { axis: assessment.axis },
      ...assessment.proposalKind === undefined ? {} : { proposalKind: assessment.proposalKind },
      ...assessment.targetComponent === undefined ? {} : { targetComponent: assessment.targetComponent },
      ...assessment.repoClass === undefined ? {} : { repoClass: assessment.repoClass },
      ...assessment.expectedSavings === undefined ? {} : { expectedSavings: assessment.expectedSavings },
      ...assessment.cleanup === undefined ? {} : { cleanup: assessment.cleanup },
      ...paths.some(path => path.priorityScore !== undefined)
        ? { priorityScore: Math.max(...paths.map(path => path.priorityScore ?? 0)) } : {},
      ...injectedTriggerId ? { injectedTriggerId } : {},
      ...assessment.external ? { pointer: 'ticket' as const, atomId: assessment.external.atomId } : {} }
    this.host.store.maintenance.proposals.save(proposal)
    this.host.store.maintenance.rsiBatches.save({ ...assessment, status: 'dispatched', proposalId, dispatchedAt: at,
      ...injectedTriggerId ? { injectedTriggerId } : {} })
    return injectedTriggerId
  }

  /**
   * Injects the standard internal Trigger of one risk stream into the main pipeline (卷宗 §2.4.3): it names the
   * assessment, the anchor (a front-hall approval or the automatic risk pass), the source sheets and every path with
   * its risk. Without a receive seam it falls back to the old text relay, so an older host still hears of it.
   */
  protected inject(assessment: MaintenanceRsiBatchView, paths: readonly MaintenanceBatchPath[], anchor: string, proposalId: string, constraints?: string): string | undefined {
    const at = this.now().toISOString()
    const id = `rsi-assessment:${assessment.batchId}:${anchor}`
    if (!this.host.receive) {
      this.deliver(`rsi-dispatch:${assessment.batchId}:${anchor}`, this.taskText(assessment, paths, { anchor, proposalId, ...(constraints ? { constraints } : {}) }))
      return undefined
    }
    const grades = paths.map(path => path.risk ?? riskOfPath(path))
    const risk: RsiRisk = grades.includes('high') ? 'high' : grades.includes('medium') ? 'medium' : 'low'
    this.host.receive({
      id, source: 'maintenance', threads: [{ source: 'maintenance', id: assessment.batchId }],
      actor: { source: 'maintenance', id: 'rsi' }, human: false, at,
      text: [`RSI 优化任务包：评估单 ${assessment.batchId}（${anchor === 'auto:risk' ? '中低风险自动直通' : `前厅审批锚点 ${anchor}`}）`,
        `风险分级：${risk}；源已存档巡检单 ${assessment.sheetIds.length} 张。`,
        '这是内部维护来源的正式 Trigger：请走评估与建单，按下面的方案开一张优化工单交给蜂群落地，7 天观察窗后自动验效。',
        this.taskText(assessment, paths, { anchor, proposalId, ...(constraints ? { constraints } : {}) })].join('\n'),
      meta: { kind: 'rsi_assessment', rsi_assessment_id: assessment.batchId, anchor, proposal_id: proposalId, risk,
        ...(constraints ? { constraints } : {}),
        sheet_ids: assessment.sheetIds,
        paths: paths.map(path => ({ fingerprint: path.fingerprint, risk: path.risk ?? riskOfPath(path), target: path.suggestedPath,
          symptom: path.symptom, evidence: path.evidence.slice(0, 400) })) },
    })
    return id
  }

  /** The anomaly statistics of one window: terminal states, stall events, recurring fingerprints and round durations. */
  protected statsOf(sheets: readonly MaintenanceSheetView[]): MaintenanceRsiAssessmentStats {
    const counts = new Map<string, number>()
    let stallEvents = 0
    for (const sheet of sheets) {
      stallEvents += sheet.stallCheck.stuck
      for (const item of sheet.findings) {
        if (item.severity !== 'mismatch') continue
        counts.set(item.fingerprint, (counts.get(item.fingerprint) ?? 0) + 1)
      }
    }
    const durations = sheets.map(sheet => sheet.durationMs)
    return { sheets: sheets.length, completed: sheets.filter(sheet => sheet.status !== 'repair_dispatched').length,
      repairDispatched: sheets.filter(sheet => sheet.status === 'repair_dispatched').length, stallEvents,
      byFingerprint: [...counts.entries()].map(([fingerprint, count]) => ({ fingerprint, count }))
        .sort((left, right) => right.count - left.count || left.fingerprint.localeCompare(right.fingerprint)).slice(0, 10),
      medianDurationMs: median(durations), worstDurationMs: Math.max(0, ...durations) }
  }

  /** The review package the front-hall main conversation reads: the assessment, its statistics and each path's evidence. */
  protected reviewText(assessment: MaintenanceRsiBatchView): string {
    const metrics = Object.entries(assessment.baselineMetrics).map(([name, value]) => `${name}=${value}`).join(', ') || '（无基线指标）'
    const stats = assessment.stats
    const recurrence = stats?.byFingerprint.slice(0, 5).map(item => `${item.fingerprint}×${item.count}`).join('、') || '无'
    return [`【RSI 评估单】${assessment.batchId}（待前厅裁决；${assessment.at}）`,
      `覆盖已存档巡检单 ${assessment.sheetIds.length} 张：正常完成 ${stats?.completed ?? 0}、异常派修 ${stats?.repairDispatched ?? 0}`,
      `卡死/异常统计：卡死事件 ${stats?.stallEvents ?? 0} 起，复发指纹 ${recurrence}；轮次耗时中位数 ${stats?.medianDurationMs ?? 0}ms、最差 ${stats?.worstDurationMs ?? 0}ms`,
      `基线快照：${metrics}`,
      `预期改善：${assessment.expectedDelta}`,
      `风险分级：${assessment.risk === 'high' ? '高（动核心设定/权限/删除策略，落地前须主会话/负责人或 owner 批准）'
        : assessment.risk === 'medium' ? '中（常规模块内部调整，可逆；批准后派蜂群落地）' : '低'}`,
      '优化方案（按严重度与频次排序，最多 5 条）：',
      ...assessment.paths.map((path, index) => `${index + 1}. [${path.severity}] ${path.area}｜${path.symptom}\n`
        + `   落点：${path.suggestedPath}\n`
        + `   命中 ${path.occurrences}/${assessment.sheetIds.length} 张（趋势 ${path.trend ?? 'flat'}）\n`
        + `   一手证据：${path.evidence.slice(0, 400)}`),
      `裁决方式：前厅对契约 ${contractId(`rsi-review:${assessment.batchId}`)} 调 dragon_decide（approve / reject / hold）；或维护页 RSI 子页选 批准 / 部分批准 / 退回修改 / 驳回，或 POST maintenance/rsi-assessments/${assessment.batchId}/review。`,
      '批准后系统会把通过的方案打包下发给 orchestrator 落地，并在 7 天观察窗后自动前后对照验效。'].join('\n')
  }

  /** The task package the orchestrator receives once the main Session approved it. */
  protected taskText(assessment: MaintenanceRsiBatchView, paths: readonly MaintenanceBatchPath[],
    meta: { anchor: string; constraints?: string; proposalId: string }): string {
    const metrics = Object.entries(assessment.baselineMetrics).map(([name, value]) => `${name}=${value}`).join(', ') || '（无基线指标）'
    return [`【RSI 优化任务包】评估单 ${assessment.batchId}（前厅主会话已批准，锚点 ${meta.anchor}）`,
      `源已存档巡检单 ${assessment.sheetIds.length} 张：${assessment.sheetIds.join('、')}`,
      `基线快照：${metrics}`,
      `预期改善：${assessment.expectedDelta}`,
      `风险分级：${assessment.risk === 'high' ? '高（动核心设定/权限/删除策略，落地前须主会话/负责人或 owner 批准）'
        : assessment.risk === 'medium' ? '中（常规模块内部调整，可逆；批准后派蜂群落地）' : '低'}`,
      ...meta.constraints ? [`主会话附加约束：${meta.constraints}`] : [],
      '改动清单（只含已批准的项）：',
      ...paths.map((path, index) => `${index + 1}. [${path.severity}] ${path.area}｜${path.symptom}\n`
        + `   落点：${path.suggestedPath}\n`
        + `   一手证据：${path.evidence.slice(0, 400)}`),
      ...assessment.external ? ['外部原子提案（进件桥）：' + assessment.external.atomId,
        ...assessment.external.origin?.file ? [`提案原文：${assessment.external.origin.file}`] : [],
        ...assessment.external.plan.steps.map((step, index) => `${index + 1}. ${step}`),
        `验活判据：${assessment.external.plan.verify}`,
        '验活由落地工单复核层按上述判据实跑，结果落回工单；评估单只保留工单指针，不开 7 天指标观察窗。',
        `旧件备份：${assessment.external.plan.backup}`,
        `一键回滚：${assessment.external.plan.rollback}`] : [],
      `回写锚点：评估单 ${assessment.batchId}，提案 ${meta.proposalId}。`,
      '下一步：按正常工单派蜂群落地；完成后把工单号回写该评估单，7 天观察窗到期会自动前后对照，退化即告警回退。'].join('\n')
  }
}
