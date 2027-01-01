/**
 * The proposal ledger, its cool-downs and the after-the-fact verification: the base of the Rsi chain. It owns the
 * stored records (RsiRecord), the one holding/cooldown criterion, the graded observation window and the front-hall
 * delivery every layer above it reuses.
 */
import { contractOf, contractWake, type ContractEnvelope, type ContractMatter } from '../../core/index.ts'
import { KV, type MaintenanceCooldown } from '../../kv.ts'



import type { MaintenanceProposalStatus, MaintenanceProposalView, MaintenanceRsiBatchView } from '../../app/views/maintenance.ts'


import { METRICS, metricDay, projectMetrics } from '../telemetry.ts'

import { RSI_VERIFY_FAST_MAX_MS, RSI_VERIFY_FAST_MS, RSI_VERIFY_FAST_SAMPLES, RSI_VERIFY_LONG_MS } from '../thresholds.ts'
import { yieldTo } from '../scheduling.ts'
import { DAY_MS } from '../summary.ts'
import { OBSERVATION_DAYS, PROPOSAL_DISMISS_COOLDOWN_MS } from './constants.ts'
import { weekOfArch } from './paths.ts'
import { isVerdictStatus, proposalView, type RollbackSettlement, type RsiHost, type RsiIncomparable, type RsiProposalInput, type RsiRecord, type RsiWindowPair, type RsiWindowSpan } from './types.ts'
import { moveOf, spanText, verifyClassOf, windowGapOf } from './dimensions.ts'

/** `YYYYMMDD-HHmm` in local time, the readable half of a sheet or assessment id. */
export const stamp = (at: Date): string => {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}`
}

/**
 * The proposal ledger, cool-down and verification layer: the base every other Rsi layer extends. One instance
 * carries the host and the shared criteria; the maintenance service constructs the final `Rsi`.
 */
export class RsiLedger {
  constructor(protected readonly host: RsiHost) {}

  protected now(): Date { return this.host.now?.() ?? new Date() }

  protected records(): RsiRecord[] { return this.host.store.maintenance.proposals.list() as RsiRecord[] }

  /** One record as the panel reads it: with the linked ticket's terminal outcome when it has already ended. */
  protected viewOf(record: RsiRecord): MaintenanceProposalView {
    const linked = record.ticketId === undefined ? undefined : this.host.store.tickets.get(record.ticketId)
    return proposalView(record, linked?.ended?.outcome)
  }

  /** Every proposal, highest net-yield priority first, then newest first: the focus is the top one to three. */
  list(): MaintenanceProposalView[] {
    return this.records().map(record => this.viewOf(record))
      .sort((left, right) => (right.priorityScore ?? 0) - (left.priorityScore ?? 0) || right.createdAt.localeCompare(left.createdAt))
  }

  /** One proposal by id, or undefined. */
  get(proposalId: string): MaintenanceProposalView | undefined {
    const record = this.host.store.maintenance.proposals.get<RsiRecord>(proposalId)
    return record ? this.viewOf(record) : undefined
  }

  /**
   * Stores a new proposal. A fingerprint an open record still holds returns that proposal - `holding` is the one
   * criterion, so an observation window is not released early by its ticket ending - and one cooling down after a
   * dismissal stores nothing: the same problem is not proposed again inside the cool-down. A weekly arch path is
   * judged by the snapshot it came from (`sameProblem`), so a newer snapshot is a new proposal even in the same ISO week.
   */
  add(input: RsiProposalInput): MaintenanceProposalView | undefined {
    const now = this.now()
    const existing = this.records().find(record => this.holding(record, now) && this.sameProblem(record, input.fingerprint, input.snapshotAt))
    if (existing) return this.viewOf(existing)
    if (this.cooldownOf(input.fingerprint, input.snapshotAt, now.toISOString())) return undefined
    const record: RsiRecord = { ...input, proposalId: input.proposalId, status: input.status ?? 'draft', createdAt: input.createdAt ?? now.toISOString() }
    this.host.store.maintenance.proposals.save(record)
    return this.viewOf(record)
  }

  /**
   * Sends a proposal back to the main Session: marks it `sent` and relays it once, under a request id derived from the
   * proposal id, so a retried dispatch is idempotent. A dismissed or already verified proposal is returned unchanged
   * and not sent again. `ticketId` links the change's ticket, which starts the after-window when it completes.
   */
  dispatch(proposalId: string, ticketId?: string): MaintenanceProposalView | undefined {
    const record = this.host.store.maintenance.proposals.get<RsiRecord>(proposalId)
    if (!record) return undefined
    if (record.status === 'dismissed' || isVerdictStatus(record.status)) return this.viewOf(record)
    const now = this.now().toISOString()
    const linked = ticketId ?? record.ticketId
    const next: RsiRecord = { ...record, status: record.status === 'accepted' ? 'accepted' : 'sent', sentAt: record.sentAt ?? now,
      ...linked ? { ticketId: linked } : {} }
    // One relay per proposal: the request id names it, and a retried dispatch sends nothing twice.
    if (!record.sentAt) this.host.relay(`rsi-proposal:${record.proposalId}`, this.dispatchText(next))
    this.host.store.maintenance.proposals.save(next)
    return this.viewOf(next)
  }

  /**
   * Links a ticket to one proposal without sending it again: the ticket was opened elsewhere (a rollback contract
   * answered by the front hall), so this is a bookkeeping write, never a relay. Idempotent: the first binding wins.
   */
  bindTicket(proposalId: string, ticketId: string): MaintenanceProposalView | undefined {
    const record = this.host.store.maintenance.proposals.get<RsiRecord>(proposalId)
    if (!record) return undefined
    if (record.ticketId) return this.viewOf(record)
    const next: RsiRecord = { ...record, ticketId }
    this.host.store.maintenance.proposals.save(next)
    return this.viewOf(next)
  }

  /** The message the main Session reads: the proposal, its first-hand evidence, and what to do with it. */
  protected dispatchText(record: RsiRecord): string {
    const metrics = Object.entries(record.baselineMetrics).map(([name, value]) => `${name}=${value}`).join(', ') || '（无基线指标）'
    return [`RSI 提案 ${record.proposalId}（风险：${record.risk === 'high' ? '高，动核心设定或权限前须经审批' : record.risk === 'medium' ? '中，可逆的模块内调整' : '低'}）`,
      `落点：${record.target}`, `假设：${record.hypothesis}`, `一手依据：${record.evidence}`, `预期改善：${record.expectedDelta}`, `基线指标：${metrics}`,
      ...record.ticketId ? [`关联工单：${record.ticketId}`] : [],
      '下一步：先按一手来源核实依据，再按正常工单派蜂群落地（高风险先经审批）；落地后把工单号关联到该提案，观察窗到期会自动前后对照。'].join('\n')
  }

  /**
   * Marks a proposal dismissed and cools its fingerprint down for 14 days, so the same problem is not proposed again.
   * Its rollback proposals are settled with it: a case that is closed is not verified through its revert either.
   *
   * A record already dismissed is returned untouched: no row is rewritten and, above all, no cool-down is stretched.
   * Closing a rollback also withdraws the regression conclusion of its parent - the marker is added, the status and
   * the measured fields are kept, and the parent fingerprint gets no cool-down of its own (that would silence a whole
   * rule class for a conclusion that was withdrawn, not re-proposed). An optional reason is recorded on the row
   * (the machine cause, e.g. `contract_rejected`); the cool-down itself stays the same.
   */
  dismiss(proposalId: string, settledReason?: string): MaintenanceProposalView | undefined {
    const record = this.host.store.maintenance.proposals.get<RsiRecord>(proposalId)
    if (!record) return undefined
    if (record.status === 'dismissed') return this.viewOf(record)
    const next = this.settleRecord(record, settledReason)
    this.settleRollbacks(next)
    if (record.rollbackOf !== undefined || record.fingerprint.startsWith('rollback:')) this.withdrawParent(record, next)
    return this.viewOf(next)
  }

  /** Marks one record dismissed and cools its fingerprint down for 14 days, unless a cool-down is already running. */
  protected settleRecord(record: RsiRecord, settledReason?: string): RsiRecord {
    // Settling is idempotent: an already dismissed record is not saved again and gets no new cool-down.
    if (record.status === 'dismissed') return record
    const now = this.now().toISOString()
    const next: RsiRecord = { ...record, status: 'dismissed', dismissedAt: record.dismissedAt ?? now,
      ...settledReason ? { settledReason } : {} }
    this.host.store.maintenance.proposals.save(next)
    if (!this.cooldownOf(record.fingerprint, record.snapshotAt, now)) this.cool(record.fingerprint, record.snapshotAt,
      { at: now, until: new Date(Date.parse(now) + PROPOSAL_DISMISS_COOLDOWN_MS).toISOString(), reason: 'dismissed' })
    return next
  }

  /**
   * Closes one record as dismissed without any cool-down: the case settled itself (its ticket ended without
   * completing, its draft went stale, its rollback ticket ended elsewhere), so the fingerprint is not silenced - a
   * real recurrence must still be proposed. Already dismissed rows are returned untouched.
   */
  protected closeSettled(record: RsiRecord, settledReason: string): RsiRecord {
    if (record.status === 'dismissed') return record
    const now = this.now().toISOString()
    const next: RsiRecord = { ...record, status: 'dismissed', dismissedAt: record.dismissedAt ?? now, settledReason }
    this.host.store.maintenance.proposals.save(next)
    return next
  }

  /**
   * Closes a rollback proposal whose ticket completed: the revert is the change that landed, so the rollback gets a
   * positive terminal verdict anchored at the ticket's own end and the machine reason `rollback_completed`.
   */
  protected completeRollback(record: RsiRecord, endedAt: string): RsiRecord {
    const next: RsiRecord = { ...record, status: 'verified_gain', appliedAt: endedAt, verifiedAt: this.now().toISOString(),
      settledReason: 'rollback_completed' }
    this.host.store.maintenance.proposals.save(next)
    return next
  }

  /**
   * Settles one rollback proposal outside `verify` (its contract or its ticket already decided it) and withdraws the
   * parent's regression conclusion in the same pass: `completed` closes the revert as landed, `dismissed` closes the
   * case without a cool-down. Idempotent: the reconcile self-heal calls it on every pass.
   */
  protected settleRollback(record: RsiRecord, settlement: RollbackSettlement): RsiRecord {
    const next = settlement.kind === 'completed' ? this.completeRollback(record, settlement.endedAt)
      : this.closeSettled(record, settlement.reason)
    this.withdrawParent(record, next)
    return next
  }

  /** The rollback proposals hanging off one record: by the id they open under, the field they carry, or the fingerprint. */
  protected rollbacksOf(record: RsiRecord): RsiRecord[] {
    return this.records().filter(item => item.proposalId !== record.proposalId
      && (item.rollbackOf === record.proposalId || item.proposalId === `rollback:${record.proposalId}`
        || item.fingerprint === `rollback:${record.fingerprint}`))
  }

  /**
   * Settles the rollback proposals of a closed case: the ones still in flight are dismissed with it, and the cool-down
   * of one already dismissed is aligned to the parent's settlement - never shortened, never stretched twice.
   *
   * Why align: a rollback and its parent are one case, so their quiet periods must not disagree. A rollback dismissed
   * days before its parent kept its own 14 days from that earlier moment and could expire while the parent is still
   * cooling; the same fingerprint could then be proposed again as a fresh rollback of a case that is still closed.
   * The anchor is the parent's fixed `dismissedAt`, not "now", so a repeated pass computes the same end and extends
   * the cool-down at most once - never by 14 more days per call.
   */
  protected settleRollbacks(record: RsiRecord): void {
    for (const rollback of this.rollbacksOf(record)) {
      if (rollback.status === 'draft' || rollback.status === 'sent' || rollback.status === 'accepted') {
        this.settleRecord(rollback)
        continue
      }
      if (rollback.status !== 'dismissed') continue
      const now = this.now().toISOString()
      const horizon = record.dismissedAt
        ? new Date(Date.parse(record.dismissedAt) + PROPOSAL_DISMISS_COOLDOWN_MS).toISOString()
        : this.cooldownOf(record.fingerprint, record.snapshotAt, now)?.until
      if (!horizon) continue
      const cooling = this.cooldownOf(rollback.fingerprint, rollback.snapshotAt, now)
      if (cooling && cooling.until >= horizon) continue
      this.cool(rollback.fingerprint, rollback.snapshotAt,
        { at: cooling?.at ?? record.dismissedAt ?? now, until: horizon, reason: cooling?.reason ?? 'dismissed' })
    }
  }

  /**
   * Withdraws the regression conclusion of the parent when its rollback is closed (REPORT-suppression §8, conservative
   * form): the parent keeps its status, verdict, window and metrics and gains a `withdrawn` marker naming this
   * rollback. Nothing is written when the parent is already dismissed (the case is closed anyway) or already
   * withdrawn by another rollback (the first marker stays); the assessment projection is still repaired if a crash
   * left it behind.
   */
  protected withdrawParent(rollback: RsiRecord, settled: RsiRecord): void {
    const parent = this.parentOf(rollback)
    if (!parent || parent.status === 'dismissed') return
    if (!parent.withdrawn) {
      const at = settled.dismissedAt ?? this.now().toISOString()
      this.host.store.maintenance.proposals.save({ ...parent, withdrawn: { at, rollbackId: rollback.proposalId,
        reason: `回退提案 ${rollback.proposalId} 已结案，退化结论撤回` } })
    } else if (parent.withdrawn.rollbackId !== rollback.proposalId) return
    this.projectWithdrawal(parent.proposalId)
  }

  /** The proposal a rollback hangs off: the id it was opened for, or the fingerprint it reverts. */
  protected parentOf(rollback: RsiRecord): RsiRecord | undefined {
    if (rollback.rollbackOf) return this.host.store.maintenance.proposals.get<RsiRecord>(rollback.rollbackOf)
    const byId = rollback.proposalId.startsWith('rollback:')
      ? this.host.store.maintenance.proposals.get<RsiRecord>(rollback.proposalId.slice('rollback:'.length)) : undefined
    if (byId) return byId
    const fingerprint = rollback.fingerprint.startsWith('rollback:') ? rollback.fingerprint.slice('rollback:'.length) : undefined
    return fingerprint ? this.records().find(item => item.fingerprint === fingerprint) : undefined
  }

  /**
   * The projection of a withdrawal onto an assessment, or undefined when the batch must stay as it is: only a
   * `verified_regress` (the conclusion being withdrawn) or a `dispatched` one (no verdict yet) follows it; a batch a
   * person already decided (`rejected` / `dismissed`) or one that measured a gain keeps its status. Every evidence
   * field stays - the withdrawal adds its time, the rollback and the reason.
   */
  protected withdrawnBatch(batch: MaintenanceRsiBatchView, withdrawn: NonNullable<RsiRecord['withdrawn']>): MaintenanceRsiBatchView | undefined {
    if (batch.status !== 'verified_regress' && batch.status !== 'dispatched') return undefined
    return { ...batch, status: 'withdrawn', withdrawnAt: withdrawn.at, withdrawnBy: withdrawn.rollbackId, withdrawnReason: withdrawn.reason }
  }

  /** Writes the withdrawal of one parent onto every assessment linked to it. */
  protected projectWithdrawal(proposalId: string): void {
    const parent = this.host.store.maintenance.proposals.get<RsiRecord>(proposalId)
    if (!parent?.withdrawn) return
    for (const batch of this.host.store.maintenance.rsiBatches.list()) {
      if (batch.proposalId !== proposalId) continue
      const next = this.withdrawnBatch(batch, parent.withdrawn)
      if (next) this.host.store.maintenance.rsiBatches.save(next)
    }
  }

  /**
   * Draws the after-the-fact verdict for proposals whose change landed: the window starts at the landing time
   * (`appliedAt`, or the end of the completed ticket the proposal is linked to), never at dispatch. Without landing
   * evidence the record keeps waiting - past the window too - and draws no verdict and opens no rollback. The window
   * is graded (卷宗 §4.4, see `windowOf`) and read as whole days after the landing, against an equal-length baseline
   * from the same projection (see `windowPair`). A metric whose window is incomplete on either side is left out
   * (`windowGapOf`); when every metric is, the closed window settles as `verified_inconclusive` (the `incomparable`
   * marker stays on the row), with no alert, no rollback and no cool-down. Any comparable metric that regressed
   * beyond the tolerance marks `verified_regress`, raises one alert to the main Session and opens a rollback
   * proposal; an improvement with no regression marks `verified_gain`; a comparable reading inside the tolerance
   * settles as `verified_flat`. Every verdict is terminal: a later pass reads only `sent`/`accepted` records, so a
   * settled row is never rewritten and holds no fingerprint. A rollback proposal is the loop's own conclusion,
   * never a change to verify again.
   */
  async verify(): Promise<MaintenanceProposalView[]> {
    const now = this.now()
    const changed: RsiRecord[] = []
    const records = this.records()
    for (let index = 0; index < records.length; index++) {
      const record = records[index]!
      if ((index + 1) % 25 === 0) await yieldTo()
      if (record.status !== 'sent' && record.status !== 'accepted') continue
      // 回退提案是循环对一次退化的结论，不是又一个待验的改动：再验它只会生出 rollback:rollback:*。
      if (record.rollbackOf || record.fingerprint.startsWith('rollback:')) continue
      const appliedAt = this.landingOf(record)
      // 没有落地证据就不开后验：观察窗从落地时刻起算，而不是从发单时刻起算；窗口到期也不得生成回退单。
      // 到期仍未落地的记录保持 sent/accepted 等待（不自动销案、不冷却），落地工单完成并关联后会自己开窗。
      if (!appliedAt) continue
      // 外部进件（卷宗模块 5）：声明了可观测遥测指标（expectedSavings.metric ∈ METRICS）的提案在落地工单完成后
      // 照标准观察窗验效（下方与规则提案同一条路，不造假基线）；没有可观测指标的静态减负/功能增强按落地工单的
      // 复核记录结案，不走指标窗。不再因为 pointer 就永远跳过。
      const declared = this.declaredMetricOf(record)
      if (record.pointer === 'ticket' && declared === undefined) {
        const closed = this.closeStaticIntake(record, appliedAt, now)
        if (closed) { this.host.store.maintenance.proposals.save(closed); changed.push(closed) }
        continue
      }
      const start = appliedAt
      // 旧记录可能带着按 sentAt 或旧分级算出的 windowEnd：落地时刻变了、或跨度超过该分级最长窗口加守门 1 天，就重算；
      // 未超上限的持久值（含整日边界守门顺延的）必须沿用。
      let windowEnd = record.appliedAt === appliedAt && record.windowEnd && this.withinWindowCeiling(record, start, record.windowEnd)
        ? record.windowEnd : this.windowOf(record, start, now)
      if (now.toISOString() < windowEnd) {
        // The window is re-read every pass until it is reached (a fast one shrinks once its samples arrive), so only
        // the applied time is persisted while waiting - never a provisional end.
        if (appliedAt !== record.appliedAt) {
          const next = { ...record, appliedAt }
          this.host.store.maintenance.proposals.save(next); changed.push(next)
        }
        continue
      }
      const names = this.metricNamesOf(record)
      let pair = this.windowPair(start, windowEnd)
      if (!pair) {
        // A fast window that closes exactly on a day boundary leaves no whole day after the landing to read.
        // Move its end to the first readable day and keep it, instead of waiting forever on an empty window.
        windowEnd = new Date(Date.parse(windowEnd) + DAY_MS).toISOString()
        pair = this.windowPair(start, windowEnd)
        if (!pair) continue
        if (now.toISOString() < windowEnd) {
          const next = { ...record, appliedAt, windowEnd }
          this.host.store.maintenance.proposals.save(next); changed.push(next)
          continue
        }
      }
      // The one criterion decides what may be compared on either side; a gap is recorded, never read as a 0.
      const gaps = names.map(name => ({ name, reason: windowGapOf(name, pair) }))
        .filter((gap): gap is { name: string; reason: string } => gap.reason !== undefined)
      const comparable = names.filter(name => !gaps.some(gap => gap.name === name))
      const incomparable = gaps.length ? this.incomparableOf(pair, gaps) : undefined
      if (!comparable.length && gaps.length) {
        // Nothing is comparable: the observation window has closed, so the case is settled as inconclusive instead of
        // holding its fingerprint forever. No alert, no rollback, no cool-down; the marker stays auditable.
        const next: RsiRecord = { ...record, status: 'verified_inconclusive', appliedAt, windowEnd, verifiedAt: now.toISOString(),
          ...incomparable ? { incomparable } : {} }
        this.host.store.maintenance.proposals.save(next); changed.push(next)
        continue
      }
      const baseline = Object.fromEntries(comparable.map(name => [name, pair.baseline[name] ?? 0]))
      const post = Object.fromEntries(comparable.map(name => [name, pair.post[name] ?? 0]))
      const moves = comparable.map(name => ({ name, move: moveOf(name, baseline[name]!, post[name]!) }))
      const regressed = moves.filter(item => item.move === 'regressed')
      const improved = moves.some(item => item.move === 'improved')
      const status: MaintenanceProposalStatus = regressed.length ? 'verified_regress' : improved ? 'verified_gain' : 'verified_flat'
      if (status === 'verified_regress') {
        // The rollback proposal is opened first, so the alert that follows is the last word on the regression.
        this.rollback(record, { baseline, post, baselineSpan: pair.baselineSpan, postSpan: pair.postSpan, incomparable })
        this.host.relay(`rsi-regress:${record.proposalId}:${windowEnd}`, `RSI 后验退化告警：提案 ${record.proposalId}（落点 ${record.target}）\n`
          + `基线窗 ${spanText(pair.baselineSpan)}；后验窗 ${spanText(pair.postSpan)}\n`
          + `指标比基线更差：${regressed.map(item => `${item.name} ${baseline[item.name]} → ${post[item.name] ?? 0}`).join('；')}`
          + `${incomparable ? `\n不可比、未参与判定：${incomparable.reason}` : ''}\n`
          + `已生成回退提案 rollback:${record.proposalId}；建议回退这次改动，或先核实指标变差是否由它引起：${record.evidence}`)
      }
      const next: RsiRecord = { ...record, status, postMetrics: post, appliedAt, windowEnd, verifiedAt: now.toISOString() }
      if (incomparable) next.incomparable = incomparable
      else delete next.incomparable
      this.host.store.maintenance.proposals.save(next); changed.push(next)
    }
    return changed.map(record => this.viewOf(record))
  }

  /**
   * The observable telemetry metric an intake record declares: `expectedSavings.metric` only counts when it names a
   * key of `METRICS`. Undefined means the change is static (code pruning or a feature) and closes on its ticket.
   */
  protected declaredMetricOf(record: RsiRecord): string | undefined {
    const metric = record.expectedSavings?.metric
    return metric !== undefined && Object.hasOwn(METRICS, metric) ? metric : undefined
  }

  /** The metric names a record is verified on: its stored baseline keys plus the observable metric an intake declared. */
  protected metricNamesOf(record: RsiRecord): string[] {
    const declared = this.declaredMetricOf(record)
    return [...new Set([...Object.keys(record.baselineMetrics), ...declared === undefined ? [] : [declared]])]
  }

  /**
   * Closes one static (non-metric) intake change on its landing ticket: the ticket ended `completed`. When the review
   * record the ticket keeps carries a measured before/after verification (non-empty command and output), the case is
   * `verified_gain` with the review text and the pruned lines of a static reduction in its closure; without a
   * measured output the case closes as `verified_inconclusive` (the same `static_ticket_completed` reason, the closure
   * records `basis: 'ticket_completed'` and no pruned lines) - "not measured" is never written as a verified gain. No
   * metric window is opened, no baseline is invented and no cool-down is written. Returns undefined while the ticket is
   * still running or ended with another outcome (that one closes as `dismissed` in `reconcileClosedTickets`).
   */
  protected closeStaticIntake(record: RsiRecord, appliedAt: string, now: Date): RsiRecord | undefined {
    const ticketId = record.ticketId
    if (ticketId === undefined) return undefined
    const ticket = this.host.store.tickets.get(ticketId)
    const ended = ticket?.ended
    if (!ticket || !ended || ended.outcome !== 'completed') return undefined
    const verification = [...ticket.assignments].reverse()
      .flatMap(assignment => assignment.report?.verification ? [assignment.report.verification] : [])[0]
    // 只有复核记录里有实测前后对照（命令与输出都非空）才算验证出收益：没测不等于改善。
    const measured = verification !== undefined && verification.command.trim() !== '' && verification.output.trim() !== ''
    const savings = record.expectedSavings
    const prunedLines = measured && savings?.kind === 'lines'
      ? Math.max(0, savings.amount ?? ((savings.current ?? 0) - (savings.target ?? 0))) : undefined
    const note = measured
      ? `实测前后对照（工单 ${ticketId} 复核记录）：${verification!.command} → ${verification!.output}`.slice(0, 600)
      : `工单 ${ticketId} 以 completed 结案，无复核实测输出；按工单完成结案，收益未测`
    return { ...record, status: measured ? 'verified_gain' : 'verified_inconclusive', appliedAt, verifiedAt: now.toISOString(),
      settledReason: 'static_ticket_completed',
      closure: { at: now.toISOString(), ticketId, basis: measured ? 'ticket_review' : 'ticket_completed', note,
        ...prunedLines === undefined ? {} : { prunedLines } } }
  }

  /**
   * 卷宗 §4.4: a verified regression does not only alert - it opens a rollback proposal for the change and delivers it
   * to the front hall. A revert touches deployed code, so it is graded high and a person decides it; this loop never
   * reverts anything by itself. Its evidence is the same first-hand reading the alert prints: the effective baseline,
   * the post values and both day headers, never the proposal's stored baseline.
   */
  protected rollback(record: RsiRecord, verdict: { baseline: Record<string, number>; post: Record<string, number>;
    baselineSpan: RsiWindowSpan; postSpan: RsiWindowSpan; incomparable?: RsiIncomparable }): void {
    const proposalId = `rollback:${record.proposalId}`
    // One rollback per regression: the same related-record judgement that settles them is the one that opens them.
    if (this.rollbacksOf(record).length) return
    const stored = this.add({ proposalId, fingerprint: `rollback:${record.fingerprint}`, status: 'sent', rollbackOf: record.proposalId,
      target: `回退 ${record.proposalId} 的改动（${record.target}）`,
      hypothesis: `提案 ${record.proposalId} 的改动在后验窗里让指标变差：先回退，再查根因。`,
      evidence: `后验读数：基线窗 ${spanText(verdict.baselineSpan)}，后验窗 ${spanText(verdict.postSpan)}；`
        + Object.entries(verdict.post).map(([name, value]) => `${name} ${verdict.baseline[name] ?? 0} → ${value}`).join('；')
        + (verdict.incomparable ? `；不可比、未参与判定：${verdict.incomparable.reason}` : ''),
      expectedDelta: '回到提案前的基线', risk: 'high', baselineMetrics: verdict.post })
    if (!stored) return
    // 回退提案也是一件要前厅裁决的契约：进契约台账，前厅从 dragon_inbox 一处读到，不再走第二条纯文本通道。
    this.report({ dedupeKey: `rsi-rollback:${record.proposalId}`, kind: 'rsi_review',
      summary: `RSI 回退提案 ${stored.proposalId}：${stored.target}`,
      facts: `一手依据：${stored.evidence}\n风险：高（回退已部署的改动），须前厅主会话或主人批准后按正常工单落地；批准即开普通单。`,
      options: ['approve（开普通单落地回退）', 'reject', 'hold'] })
  }

  /**
   * When this proposal's change can be judged (卷宗 §4.4): a fast one at 24 hours once `RSI_VERIFY_FAST_SAMPLES` new
   * rounds arrived (48 hours at the latest), a long one at 5 days once every baseline metric has a reading (7 days at
   * the latest), and anything unclassified at the 7-day default.
   */
  protected windowOf(record: RsiRecord, start: string, now: Date): string {
    const end = (span: number): string => new Date(Date.parse(start) + span).toISOString()
    const grade = verifyClassOf(this.metricNamesOf(record), record.fingerprint)
    if (grade === 'fast') return end(this.samplesSince(start) >= RSI_VERIFY_FAST_SAMPLES ? RSI_VERIFY_FAST_MS : RSI_VERIFY_FAST_MAX_MS)
    if (grade === 'long' && this.readingsSince(start, this.metricNamesOf(record), now)) return end(RSI_VERIFY_LONG_MS)
    return end(OBSERVATION_DAYS * DAY_MS)
  }

  /**
   * Whether a stored window end is still within what this record's grade can justify: the grade's longest window
   * (fast 48 hours, every other grade the 7-day default) plus the one day the day-boundary guard carries over.
   * A longer end was written by an older rule and is recomputed; a shorter one - the guard's persisted end
   * included - is kept as it is.
   */
  protected withinWindowCeiling(record: RsiRecord, start: string, windowEnd: string): boolean {
    const grade = verifyClassOf(this.metricNamesOf(record), record.fingerprint)
    const ceiling = (grade === 'fast' ? RSI_VERIFY_FAST_MAX_MS : OBSERVATION_DAYS * DAY_MS) + DAY_MS
    const span = Date.parse(windowEnd) - Date.parse(start)
    return Number.isFinite(span) && span <= ceiling
  }

  /** The inspection rounds archived since `start`: one round is one new sample of a fast verification. */
  protected samplesSince(start: string): number {
    return this.host.store.maintenance.sheets.list().filter(sheet => sheet.startedAt >= start).length
  }

  /** Whether every baseline metric has a reading since `start`: a long window waits until it does (same post projection). */
  protected readingsSince(start: string, names: readonly string[], now: Date): boolean {
    if (!names.length) return false
    const values = this.postValues(start, now.toISOString())
    return names.every(name => values[name] !== undefined)
  }

  /**
   * The ISO days of a post window, oldest first: the whole days after the landing day whose start is before `to`.
   * The landing day is left out because its row adds the pre-change share of that day to the post-change one, and a
   * daily row carries no event timestamp to split it with: the first full day after it is the first honest day.
   * The range is the calendar's, not the stored rows', so a day without a row still counts as a day of the window.
   */
  protected postDayRange(appliedAt: string, to: string): string[] {
    const landing = Date.parse(`${metricDay(appliedAt)}T00:00:00.000Z`)
    const end = Date.parse(to)
    if (!Number.isFinite(end)) return []
    const days: string[] = []
    for (let at = landing + DAY_MS; at < end; at += DAY_MS) days.push(new Date(at).toISOString().slice(0, 10))
    return days
  }

  /** The post window's value per metric, from the same projection the panel uses (counts summed, gauges latest). */
  protected postValues(appliedAt: string, to: string): Record<string, number> {
    const days = this.postDayRange(appliedAt, to)
    if (!days.length) return {}
    return projectMetrics(this.host.store.maintenance.metrics.list(), days[0]!, days.at(-1)!)
  }

  /**
   * Both sides of one verdict from the same projection and windows of the same length: the post days after the
   * landing, and as many days right before it as the baseline. Comparing the stored baseline (a 30-day count for the
   * rules) with a shorter post window would call a flat problem an improvement.
   * The pair carries both day headers and each side's per-day coverage, because a count summed over a window with a
   * missing day (or over the half-collected collection start) is not that window's real total: `windowGapOf` is the
   * one criterion that reads them.
   * Undefined when the landing left no whole day to read yet.
   */
  protected windowPair(appliedAt: string, to: string): RsiWindowPair | undefined {
    const days = this.postDayRange(appliedAt, to)
    if (!days.length) return undefined
    const all = this.host.store.maintenance.metrics.list()
    const landing = Date.parse(`${metricDay(appliedAt)}T00:00:00.000Z`)
    const end = new Date(landing - DAY_MS).toISOString().slice(0, 10)
    const start = new Date(landing - days.length * DAY_MS).toISOString().slice(0, 10)
    const recorded = new Set(all.map(day => day.date))
    const coverageOf = (from: string, until: string): { date: string; row: boolean }[] => {
      const rows: { date: string; row: boolean }[] = []
      for (let at = Date.parse(`${from}T00:00:00.000Z`); at <= Date.parse(`${until}T00:00:00.000Z`); at += DAY_MS) {
        const date = new Date(at).toISOString().slice(0, 10)
        rows.push({ date, row: recorded.has(date) })
      }
      return rows
    }
    // The first day each metric was recorded, not just the first day overall: a metric added later (a new probe's
    // keys, or a stream that only starts emitting) has no baseline before its own first day.
    const firstSeen: Record<string, string> = {}
    for (const day of [...all].sort((left, right) => left.date.localeCompare(right.date)))
      for (const name of Object.keys(day.metrics)) if (firstSeen[name] === undefined) firstSeen[name] = day.date
    const earliest = all.length ? all.map(day => day.date).sort()[0] : undefined
    return { baseline: projectMetrics(all, start, end), post: projectMetrics(all, days[0]!, days.at(-1)!),
      baselineSpan: { start, end, days: days.length }, postSpan: { start: days[0]!, end: days.at(-1)!, days: days.length },
      ...earliest === undefined ? {} : { earliest }, firstSeen,
      coverage: { baseline: coverageOf(start, end), post: coverageOf(days[0]!, days.at(-1)!) } }
  }

  /**
   * The marker one window's gaps leave on the record: the criterion's words, both day headers and the metric names.
   * The same window yields the same marker, so a repeated verify overwrites it instead of stacking a new one.
   */
  protected incomparableOf(pair: RsiWindowPair, gaps: readonly { name: string; reason: string }[]): RsiIncomparable {
    return { reason: gaps.map(gap => `${gap.name}：${gap.reason}`).join('；'), baseline: pair.baselineSpan, post: pair.postSpan,
      metrics: gaps.map(gap => gap.name) }
  }

  /**
   * The landing time a record's observation window starts at: its stored `appliedAt`, or the end of the completed
   * ticket it is linked to. Undefined when no change landed (the record keeps waiting; see `verify`).
   */
  protected landingOf(record: RsiRecord): string | undefined {
    if (record.appliedAt) return record.appliedAt
    const linked = record.ticketId ? this.host.store.tickets.get(record.ticketId) : undefined
    return linked?.ended?.outcome === 'completed' ? linked.ended.at : undefined
  }

  /**
   * The end of a record's observation window in milliseconds, or undefined when it never landed. The stored
   * `windowEnd` is read only while it is consistent with the landing time and the record's grade
   * (`withinWindowCeiling`); a record that predates the field derives it from the landing plus its graded window
   * (fast 48 hours at most, the 7-day default for the rest), so a missing field never reads as "no window".
   */
  protected observationEndOf(record: RsiRecord): number | undefined {
    const start = this.landingOf(record)
    const from = Date.parse(start ?? '')
    if (!start || !Number.isFinite(from)) return undefined
    if (record.windowEnd && this.withinWindowCeiling(record, start, record.windowEnd)) {
      const end = Date.parse(record.windowEnd)
      if (Number.isFinite(end) && end > from) return end
    }
    const grade = verifyClassOf(this.metricNamesOf(record), record.fingerprint)
    return from + (grade === 'fast' ? RSI_VERIFY_FAST_MAX_MS : OBSERVATION_DAYS * DAY_MS)
  }

  /**
   * Whether one stored proposal still holds its fingerprint at `now`: the one criterion `add` and `avoidanceOf`
   * read. A record in flight with no landing evidence holds (the change is still being worked). Once it landed it
   * holds only until its observation window ends - an ended ticket is not a reason to release it early, because the
   * window its landing opened is exactly what has to run out first. A record whose linked ticket ended without a
   * completed landing is a closed case, and a settled record never holds.
   */
  protected holding(record: RsiRecord, now: Date): boolean {
    if (record.status !== 'draft' && record.status !== 'sent' && record.status !== 'accepted') return false
    const end = this.observationEndOf(record)
    if (end !== undefined) return now.getTime() < end
    const linked = record.ticketId ? this.host.store.tickets.get(record.ticketId) : undefined
    return linked?.ended === undefined
  }

  /**
   * Whether a record and an arch fingerprint come from the same weekly snapshot: true or false when the candidate is
   * an arch path, undefined for anything else (the ordinary fingerprint judgement applies then). A structured
   * `snapshotAt` on the record is compared exactly; an old record without it falls back to the ISO week stamp the
   * fingerprints carry, so one snapshot is never proposed twice and a newer one is never blocked by an old record.
   */
  protected sameSnapshot(record: { fingerprint: string; snapshotAt?: string }, fingerprint: string, snapshotAt?: string): boolean | undefined {
    const candidateWeek = weekOfArch(fingerprint)
    if (candidateWeek === undefined) return undefined
    if (record.snapshotAt && snapshotAt) return record.snapshotAt === snapshotAt
    const recordWeek = weekOfArch(record.fingerprint)
    return recordWeek === undefined ? undefined : recordWeek === candidateWeek
  }

  /**
   * Whether a record names the same problem as a fingerprint: the same fingerprint, and for a weekly arch path the
   * same snapshot (`sameSnapshot`). `add` reads this instead of bare string equality, so a re-scan can be proposed
   * while a record of an earlier snapshot still holds.
   */
  protected sameProblem(record: RsiRecord, fingerprint: string, snapshotAt?: string): boolean {
    return record.fingerprint === fingerprint && this.sameSnapshot(record, fingerprint, snapshotAt) !== false
  }

  /**
   * The snapshot a cool-down for this fingerprint is scoped to: only a weekly arch path has one. Any other
   * fingerprint keeps the one bare key it always had, so its behaviour does not change.
   */
  protected snapshotScope(fingerprint: string, snapshotAt?: string): string | undefined {
    return snapshotAt && weekOfArch(fingerprint) !== undefined ? snapshotAt : undefined
  }

  /**
   * Whether a cool-down written for `recordSnapshot` still names the same problem as `snapshotAt`: two known
   * snapshots are compared exactly, otherwise the ISO week stamp decides (`sameSnapshot`'s fallback; both keys here
   * carry the same fingerprint, so they are the same week by construction).
   */
  protected sameSnapshotOf(recordSnapshot: string | undefined, snapshotAt: string | undefined): boolean {
    return recordSnapshot && snapshotAt ? recordSnapshot === snapshotAt : true
  }

  /**
   * The cool-down still running for (fingerprint, snapshotAt), read across the snapshot-scoped key and the bare key
   * older records wrote. One read for `add`, `submitExternal`, the merge filter and `settleRecord`, so all four
   * judge a cool-down the same way `sameSnapshot` judges a proposal record.
   */
  protected cooldownOf(fingerprint: string, snapshotAt: string | undefined, now: string): MaintenanceCooldown | undefined {
    const own = KV.maintenance.proposalCooldown(fingerprint)
    let found: MaintenanceCooldown | undefined
    for (const key of this.host.store.keys(own)) {
      if (key !== own && !key.startsWith(`${own}@`)) continue
      const value = this.host.store.get<MaintenanceCooldown>(key)
      if (!value || value.until <= now) continue
      if (!this.sameSnapshotOf(value.snapshotAt, this.snapshotScope(fingerprint, snapshotAt))) continue
      if (!found || value.until > found.until) found = value
    }
    return found
  }

  /**
   * Writes a cool-down under the snapshot's own key when there is one, so a newer snapshot of the same arch path is
   * not blocked by an older one's cool-down (`sameSnapshot`). Non-arch fingerprints keep the bare key.
   */
  protected cool(fingerprint: string, snapshotAt: string | undefined, value: MaintenanceCooldown): void {
    const scope = this.snapshotScope(fingerprint, snapshotAt)
    this.host.store.set(KV.maintenance.proposalCooldown(fingerprint, scope), scope ? { ...value, snapshotAt: scope } : value)
  }

  /** Delivers one message to the front-hall main conversation; without that seam the main Session relay carries it. */
  protected deliver(requestId: string, text: string): void {
    if (this.host.front) { this.host.front(requestId, text); return }
    this.host.relay(requestId, text)
  }

  /**
   * Writes one front-hall matter into the contract ledger and wakes the front hall once with its minimal signature;
   * a repeated dedupe key writes nothing and wakes nobody again. The contract is the one record the front hall reads
   * with dragon_inbox, so the long package travels as its facts instead of as a second message.
   */
  protected report(matter: ContractMatter): { contract: ContractEnvelope; created: boolean } {
    const saved = this.host.store.contracts.save(contractOf(matter, this.now().toISOString()))
    if (saved.created) this.deliver(`contract:${saved.contract.id}`, contractWake(saved.contract))
    return saved
  }
}
