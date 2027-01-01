/**
 * The reconcile projections of the RSI loop: dispatched assessments, the assessment/proposal mirror, legacy re-handling
 * and the freshness pass over pending assessments, extracted from `engine.ts` as a composition delegate of `Rsi`.
 */
import type { ContractEnvelope, ContractMatter } from '../../core/index.ts'
import { KV, type ArchitectureSnapshot } from '../../kv.ts'
import type { MaintenanceBatchPath, MaintenanceDroppedPath, MaintenanceProposalView, MaintenanceRsiBatchView } from '../../app/views/maintenance.ts'
import { weekStamp } from '../architecture.ts'
import { DAY_MS } from '../summary.ts'
import { archKindOf, mergeBatchPaths, riskOfPath, weekOfArch } from './paths.ts'
import { isVerdictStatus, type RollbackSettlement, type RsiCandidate, type RsiHost, type RsiRecord, type StillLiveVerdict } from './types.ts'

/** A draft never dispatched is closed after this long: a real problem is proposed again with a fresh baseline. */
const DRAFT_EXPIRY_MS = 14 * DAY_MS

/** What the reconcile projections read from and ask of their `Rsi` owner. */
export interface RsiReconcileHost {
  readonly rsi: RsiHost
  now(): Date
  records(): RsiRecord[]
  withdrawnBatch(batch: MaintenanceRsiBatchView, withdrawn: NonNullable<RsiRecord['withdrawn']>): MaintenanceRsiBatchView | undefined
  isStillLive(candidate: RsiCandidate, now?: Date): StillLiveVerdict
  sameSnapshot(record: { fingerprint: string; snapshotAt?: string }, fingerprint: string, snapshotAt?: string): boolean | undefined
  dismiss(proposalId: string, settledReason?: string): MaintenanceProposalView | undefined
  closeSettled(record: RsiRecord, settledReason: string): RsiRecord
  settleRollback(record: RsiRecord, settlement: RollbackSettlement): RsiRecord
  bindTicket(proposalId: string, ticketId: string): MaintenanceProposalView | undefined
  inject(assessment: MaintenanceRsiBatchView, paths: readonly MaintenanceBatchPath[], anchor: string, proposalId: string): string | undefined
  report(matter: ContractMatter): { contract: ContractEnvelope; created: boolean }
  reviewText(assessment: MaintenanceRsiBatchView): string
}

/** The reconcile projections over assessments and proposals, owned by `Rsi`. */
export class RsiReconcile {
  constructor(private readonly deps: RsiReconcileHost) {}

  /**
   * Reconciles dispatched assessment proposals that have no linked ticket yet against their injected Trigger's
   * disposition and Eval decision:
   * - If the trigger opened or fanned out to a real ticket, binds `ticketId` onto the proposal (and batch if kept).
   * - If Eval settled the trigger as `ignore` (with no ticket fanout) or the source scope filtered it, settles the
   *   proposal as `dismissed` WITHOUT writing a 14-day cooldown, breaking the permanent deadlock where an ignored
   *   RSI trigger held its target files in `sent` forever.
   */
  reconcileDispatched(): string[] {
    const triggers = this.deps.rsi.store.triggers
    if (!triggers) return []
    const decisions = this.deps.rsi.store.decisions
    const tickets = this.deps.rsi.store.tickets.list()
    const now = this.deps.now().toISOString()
    const settled: string[] = []
    for (const record of this.deps.records()) {
      if ((record.status !== 'sent' && record.status !== 'accepted') || record.ticketId || record.appliedAt) continue
      if (!record.fingerprint.startsWith('rsi:assessment:')) continue
      const batchId = record.fingerprint.slice('rsi:assessment:'.length)
      const batch = this.deps.rsi.store.maintenance.rsiBatches.get(batchId)
      const candidates = [...new Set([
        record.injectedTriggerId,
        batch?.injectedTriggerId,
        `rsi-assessment:${batchId}:auto:risk`,
        ...batch?.review?.anchor ? [`rsi-assessment:${batchId}:${batch.review.anchor}`] : [],
      ].filter((id): id is string => typeof id === 'string' && id.length > 0))]
      const triggerId = candidates.find(id => triggers.disposition(id) !== undefined || triggers.get(id) !== undefined)
      if (!triggerId) continue
      const bindTicket = (ticketId: string): void => {
        this.deps.rsi.store.maintenance.proposals.save({ ...record, ticketId, ...record.injectedTriggerId ? {} : { injectedTriggerId: triggerId } })
        if (batch && !batch.ticketId) this.deps.rsi.store.maintenance.rsiBatches.save({ ...batch, ticketId, boundAt: batch.boundAt ?? now })
        settled.push(record.proposalId)
      }
      // 1. Direct ticket origin match (e.g. ticket opened while bindAssessmentTicket did not run).
      const opened = tickets.find(ticket => ticket.origin.triggerIds.includes(triggerId))
      if (opened) { bindTicket(opened.id); continue }
      const disposition = triggers.disposition(triggerId)
      if (!disposition || disposition.requeued) continue
      // 2. Routed/fanned-out to an existing ticket.
      const routed = disposition.fanout.find(id => this.deps.rsi.store.tickets.get(id) !== undefined)
      if (routed) { bindTicket(routed); continue }
      // 3. Filtered before Eval.
      if (disposition.filtered) {
        const next: RsiRecord = { ...record, status: 'dismissed', dismissedAt: now,
          settledReason: 'trigger_filtered', ...record.injectedTriggerId ? {} : { injectedTriggerId: triggerId } }
        this.deps.rsi.store.maintenance.proposals.save(next)
        settled.push(record.proposalId)
        continue
      }
      // 4. Eval explicitly decided on the trigger.
      const decision = disposition.decisionId ? decisions?.get(disposition.decisionId) : undefined
      if (!decision) continue
      const decidedTicket = [decision.ticketId, ...decision.ticketIds ?? []]
        .find((id): id is string => typeof id === 'string' && this.deps.rsi.store.tickets.get(id) !== undefined)
      if (decidedTicket) { bindTicket(decidedTicket); continue }
      if (decision.kind === 'ignore') {
        const next: RsiRecord = { ...record, status: 'dismissed', dismissedAt: now,
          settledReason: 'eval_ignored', ...record.injectedTriggerId ? {} : { injectedTriggerId: triggerId } }
        this.deps.rsi.store.maintenance.proposals.save(next)
        settled.push(record.proposalId)
      }
    }
    return settled
  }

  /**
   * Idempotent rollback self-heal, run on every reconcile: a `rollback:*` proposal still in flight follows the
   * `rsi-rollback:<parentId>` contract and the ticket it opened.
   * - An answered contract whose verdict is `reject` or `close` settles the proposal as `dismissed` with
   *   `contract_rejected` (the normal dismissal also withdraws the parent's conclusion);
   * - An answered contract that opened a ticket binds that ticket to the proposal when it is not bound yet - a
   *   bookkeeping write, never a second relay;
   * - A bound ticket that already ended settles the proposal: `completed` closes the revert as landed
   *   (`verified_gain` + `rollback_completed`), any other outcome closes the case as `dismissed` with
   *   `ticket_<outcome>` and no cool-down; either way the parent's regression conclusion is withdrawn.
   */
  reconcileRollbacks(): string[] {
    const settled: string[] = []
    for (const record of this.deps.records()) {
      if (record.status !== 'sent' && record.status !== 'accepted') continue
      if (!record.rollbackOf && !record.fingerprint.startsWith('rollback:')) continue
      const parentId = record.rollbackOf ?? record.proposalId.slice('rollback:'.length)
      const contract = this.deps.rsi.store.contracts.byDedupe(`rsi-rollback:${parentId}`)
      let ticketId = record.ticketId
      if (contract?.status === 'answered') {
        const verdict = contract.resolution?.verdict
        if (verdict === 'reject' || verdict === 'close') {
          this.deps.dismiss(record.proposalId, 'contract_rejected')
          settled.push(record.proposalId)
          continue
        }
        const opened = contract.resolution?.resultTicketId
        if (opened && !ticketId) {
          this.deps.bindTicket(record.proposalId, opened)
          ticketId = opened
          settled.push(record.proposalId)
        }
      }
      if (!ticketId) continue
      const ended = this.deps.rsi.store.tickets.get(ticketId)?.ended
      if (!ended) continue
      this.deps.settleRollback(record, ended.outcome === 'completed'
        ? { kind: 'completed', endedAt: ended.at } : { kind: 'dismissed', reason: `ticket_${ended.outcome}` })
      settled.push(record.proposalId)
    }
    return settled
  }

  /**
   * Closes proposals whose linked ticket ended without completing (`dropped`, `stopped`, `revoked`, ...): no change
   * landed, so the case closes as `dismissed` with `ticket_<outcome>` and no 14-day cool-down - a real recurrence
   * must still be proposed. Rollback proposals are settled by `reconcileRollbacks` with the same reason plus the
   * parent withdrawal, so they are skipped here. A completed ticket is not closed here: its landing opens the
   * observation window `verify` reads.
   */
  reconcileClosedTickets(): string[] {
    const closed: string[] = []
    for (const record of this.deps.records()) {
      if (record.status !== 'sent' && record.status !== 'accepted') continue
      if (record.rollbackOf || record.fingerprint.startsWith('rollback:')) continue
      if (!record.ticketId) continue
      const ended = this.deps.rsi.store.tickets.get(record.ticketId)?.ended
      if (!ended || ended.outcome === 'completed') continue
      this.deps.closeSettled(record, `ticket_${ended.outcome}`)
      closed.push(record.proposalId)
    }
    return closed
  }

  /**
   * Settles zombie drafts by one fixed priority, without any cool-down (a real recurrence must still be proposed):
   * 1. not live any more (`obsolete` from the shared live gate, including ended-ticket instance fingerprints), or a
   *    weekly arch draft whose week is past and whose snapshot no longer matches -> `stale_draft`;
   * 2. covered by an `rsi:assessment:*` proposal whose `pathFingerprints` names this draft fingerprint (active,
   *    settled, bound to a ticket, or created later; same snapshot judged by `sameSnapshot`) ->
   *    `superseded_by_assessment`;
   * 3. never dispatched and older than 14 days -> `draft_expired`.
   * A draft still live, uncovered and young stays as it is. Returns the settled proposal ids.
   */
  reconcileDrafts(): string[] {
    const now = this.deps.now()
    const currentWeek = weekStamp(now)
    const snapshotAt = this.deps.rsi.store.get<ArchitectureSnapshot>(KV.maintenance.architecture)?.at
    const assessments = this.deps.records().filter(record => record.fingerprint.startsWith('rsi:assessment:'))
    const settled: string[] = []
    for (const record of this.deps.records()) {
      if (record.status !== 'draft') continue
      const reason = this.draftSettleReason(record, { now, currentWeek, snapshotAt, assessments })
      if (!reason) continue
      this.deps.closeSettled(record, reason)
      settled.push(record.proposalId)
    }
    return settled
  }

  /** The fixed-priority reason one draft is settled by, or undefined when it is still live, uncovered and young. */
  protected draftSettleReason(record: RsiRecord, context: { now: Date; currentWeek: string; snapshotAt?: string;
    assessments: readonly RsiRecord[] }): 'stale_draft' | 'superseded_by_assessment' | 'draft_expired' | undefined {
    const verdict = this.deps.isStillLive({ fingerprint: record.fingerprint, suggestedPath: record.target,
      symptom: record.hypothesis, ...record.snapshotAt ? { snapshotAt: record.snapshotAt } : {} }, context.now)
    if (verdict.state === 'obsolete') return 'stale_draft'
    const week = weekOfArch(record.fingerprint)
    if (week !== undefined && week !== context.currentWeek) {
      const candidate = `arch:optimize:${context.currentWeek}:${archKindOf(record.fingerprint) ?? ''}`
      if (this.deps.sameSnapshot(record, candidate, context.snapshotAt) !== true) return 'stale_draft'
    }
    if (context.assessments.some(assessment => this.assessmentCovers(assessment, record))) return 'superseded_by_assessment'
    if (!record.sentAt && Date.parse(record.createdAt) <= context.now.getTime() - DRAFT_EXPIRY_MS) return 'draft_expired'
    return undefined
  }

  /** Whether one assessment proposal covers a draft: it owns the draft's fingerprint and is still the later word. */
  protected assessmentCovers(assessment: RsiRecord, draft: RsiRecord): boolean {
    if (assessment.proposalId === draft.proposalId) return false
    if (assessment.pathFingerprints?.includes(draft.fingerprint) !== true) return false
    const active = assessment.status === 'sent' || assessment.status === 'accepted' || isVerdictStatus(assessment.status)
    const later = Date.parse(assessment.createdAt) >= Date.parse(draft.createdAt)
    if (!active && assessment.ticketId === undefined && !later) return false
    return this.deps.sameSnapshot(assessment, draft.fingerprint, draft.snapshotAt) !== false
  }

  /**
   * The one projection between an assessment and its linked proposal, so one case never keeps two opposite
   * conclusions. The rule, in priority order:
   *
   * 1. A person's terminal verdict on the batch (`rejected`, `dismissed`) is final: no automatic verdict overwrites
   *    it. If the linked proposal still carries an automatic verdict (`verified_gain`, `verified_regress`,
   *    `verified_flat`, `verified_inconclusive`), that verdict moves into the proposal's `overruled` field and its
   *    status becomes `dismissed` - the case is closed, while `postMetrics`, `verifiedAt`, `windowEnd` and the rest
   *    of the reading stay on the row.
   * 2. A withdrawal of a regression (`proposal.withdrawn`) projects onto a `verified_regress` or `dispatched`
   *    assessment as `withdrawn` (its own fields carry the time, the rollback and the reason); evidence fields stay.
   * 3. A dismissed proposal closes the assessment when it carries no final verdict of its own: `dispatched`,
   *    `verified_regress`, and `pending_main_review` / `approved` (a legacy re-route can leave a row pending after
   *    its proposal was closed). A `verified_gain` is never rewritten - a measured improvement is not undone by
   *    closing the case - and a batch already `dismissed` is skipped, so `dismissedAt` keeps the first time.
   * 4. A terminal verdict (`verified_*`) mirrors onto a `dispatched` or `approved` assessment still in flight, with
   *    its posterior metrics, ticket and the proposal's own `verifiedAt` (the assessment's clock as fallback).
   *
   * Everything else is left as it is (a quiet `no_action`, an automatically expired `obsolete`). Every evidence
   * field already on a row (`postMetrics`, `verifiedAt`, `ticketId`, `windowEnd`, `review`, paths) is kept; only the
   * status changes, plus the timestamp field that belongs to it. Rows are written through the Store's
   * `proposals.save` / `rsiBatches.save`, never with hand-written SQL.
   */
  reconcileMirror(): void {
    for (const record of this.deps.rsi.store.maintenance.rsiBatches.list()) {
      if (!record.proposalId) continue
      const proposal = this.deps.rsi.store.maintenance.proposals.get<RsiRecord>(record.proposalId)
      if (!proposal) continue
      // 2. A withdrawal is the later word on a regression: the batch must not keep asserting it.
      if (proposal.withdrawn) {
        const next = this.deps.withdrawnBatch(record, proposal.withdrawn)
        if (next) this.deps.rsi.store.maintenance.rsiBatches.save(next)
        if (record.status === 'dispatched' || record.status === 'verified_regress') continue
      }
      // 3. A dismissal closes the case.
      if (proposal.status === 'dismissed') {
        if (record.status !== 'dispatched' && record.status !== 'verified_regress'
          && record.status !== 'pending_main_review' && record.status !== 'approved') continue
        this.deps.rsi.store.maintenance.rsiBatches.save({ ...record, status: 'dismissed',
          ...proposal.postMetrics ? { postMetrics: proposal.postMetrics } : {},
          ...proposal.ticketId ? { ticketId: proposal.ticketId } : {}, dismissedAt: record.dismissedAt ?? this.deps.now().toISOString() })
        continue
      }
      // 4. A terminal verdict mirrors onto an assessment still in flight.
      const verdict = isVerdictStatus(proposal.status) ? proposal.status : undefined
      if (verdict && (record.status === 'dispatched' || record.status === 'approved')) {
        this.deps.rsi.store.maintenance.rsiBatches.save({ ...record, status: verdict,
          ...proposal.postMetrics ? { postMetrics: proposal.postMetrics } : {},
          ...proposal.ticketId ? { ticketId: proposal.ticketId } : {},
          verifiedAt: proposal.verifiedAt ?? this.deps.now().toISOString() })
        continue
      }
      // 1. A person's terminal verdict stays; the proposal's automatic one is archived, not kept as a status.
      if (record.status !== 'rejected' && record.status !== 'dismissed') continue
      if (!verdict) continue
      this.deps.rsi.store.maintenance.proposals.save({ ...proposal, status: 'dismissed',
        overruled: { status: verdict, by: record.status, batchId: record.batchId,
          at: record.review?.at ?? record.dismissedAt ?? this.deps.now().toISOString() } })
    }
  }

  /**
   * One-time normalization of the old representation: before `obsolete` was a state, the automatic exit stored
   * `status: 'rejected'` with `obsoletedAt` and a `review` whose anchor was `maintenance:obsolete:<at>`. Those records
   * are rewritten to the single state (`obsolete`, the anchor kept in `obsoletedBy`, the impersonating review dropped).
   * A person's rejection has no `obsoletedAt`, so it is never touched.
   */
  normalizeObsolete(): void {
    for (const record of this.deps.rsi.store.maintenance.rsiBatches.list()) {
      if (record.status !== 'rejected' || !record.obsoletedAt) continue
      const anchor = record.obsoletedBy ?? record.review?.anchor
      if (!anchor?.startsWith('maintenance:obsolete:')) continue
      const { review: _review, ...rest } = record
      this.deps.rsi.store.maintenance.rsiBatches.save({ ...rest, status: 'obsolete', obsoletedBy: anchor })
    }
  }

  /**
   * Keeps a pending assessment fresh (卷宗 §4.2 门禁三): every path is re-judged by `isStillLive` on each maintenance
   * pass. A path that is no longer live is removed with its reason; when nothing is left the assessment is marked
   * `obsolete` silently - no front-hall message, no cool-down, no 12h/24h reminder - and stays readable as history.
   * One finding under two names is merged into one path first. Returns the obsoleted batch ids.
   */
  reconcileStale(): string[] {
    const now = this.deps.now()
    this.normalizeObsolete()
    const closed: string[] = []
    for (const record of this.deps.rsi.store.maintenance.rsiBatches.list()) {
      if (record.status !== 'pending_main_review' || !record.paths.length) continue
      const merged = mergeBatchPaths(record.paths)
      const kept: MaintenanceBatchPath[] = []
      const dropped: MaintenanceDroppedPath[] = []
      for (const path of merged) {
        const verdict = this.deps.isStillLive(path, now)
        if (verdict.state === 'live' || verdict.state === 'held') { kept.push(path); continue }
        dropped.push({ fingerprint: path.fingerprint, reason: verdict.reason })
      }
      if (!dropped.length && merged.length === record.paths.length) continue
      const droppedPaths = [...record.droppedPaths ?? [], ...dropped]
      if (!kept.length) {
        // 所有条目都已自然修复或过期：静默退场，只有一种表示。status 是 obsolete，obsoletedAt 是时间，
        // obsoletedBy 是锚点（maintenance:obsolete:<at>）；不冒充人的裁决、不进冷却，也不再写 review。
        const at = now.toISOString()
        const { review: _review, ...rest } = record
        this.deps.rsi.store.maintenance.rsiBatches.save({ ...rest, status: 'obsolete', obsoletedAt: at,
          obsoletedBy: `maintenance:obsolete:${at}`, paths: kept, ...droppedPaths.length ? { droppedPaths } : {} })
        closed.push(record.batchId)
        continue
      }
      this.deps.rsi.store.maintenance.rsiBatches.save({ ...record, paths: kept, ...droppedPaths.length ? { droppedPaths } : {} })
    }
    return closed
  }

  /**
   * 存量善后（卷宗 §2.4.3，2026-12-20）：早期只经纯文本 relay 下放、标成 dispatched 却没有对应 Trigger/工单的旧评估单。
   * 每张只处理一次（legacyAt）：提案已验效/驳回的收口；仍有未解项的按风险分流——中低风险补灌正式 Trigger，
   * 高风险转 pending_main_review 交前厅。没有 receive 缝时不动。
   */
  reconcileLegacy(): void {
    if (!this.deps.rsi.receive) return
    const at = this.deps.now().toISOString()
    for (const record of this.deps.rsi.store.maintenance.rsiBatches.list()) {
      if (record.status !== 'dispatched' || record.legacyAt || record.injectedTriggerId || record.ticketId) continue
      try {
        const proposal = record.proposalId ? this.deps.rsi.store.maintenance.proposals.get<RsiRecord>(record.proposalId) : undefined
        if (proposal && (isVerdictStatus(proposal.status) || proposal.status === 'dismissed')) {
          this.deps.rsi.store.maintenance.rsiBatches.save({ ...record, legacyAt: at, legacyOutcome: 'settled' })
          continue
        }
        if (!record.paths.length) { this.deps.rsi.store.maintenance.rsiBatches.save({ ...record, legacyAt: at, legacyOutcome: 'settled' }); continue }
        const paths = record.paths.map(path => ({ ...path, risk: path.risk ?? riskOfPath(path) }))
        const auto = paths.filter(path => path.risk !== 'high'), high = paths.filter(path => path.risk === 'high')
        const injectedTriggerId = auto.length
          ? this.deps.inject(record, auto, `legacy:${at}`, record.proposalId ?? `rsi-legacy:${record.batchId}`) : undefined
        if (high.length) {
          const next: MaintenanceRsiBatchView = { ...record, status: 'pending_main_review', paths: high, legacyAt: at, legacyOutcome: 'to-review',
            ...injectedTriggerId ? { injectedTriggerId } : {} }
          this.deps.rsi.store.maintenance.rsiBatches.save(next)
          this.deps.report({ dedupeKey: `rsi-review:${record.batchId}`, kind: 'rsi_review', assessmentId: record.batchId,
            summary: `RSI 评估单 ${record.batchId}（旧单转前厅评审）`, facts: this.deps.reviewText(next), options: ['approve', 'reject', 'hold'] })
        } else {
          this.deps.rsi.store.maintenance.rsiBatches.save({ ...record, legacyAt: at,
            legacyOutcome: injectedTriggerId ? 'injected' : 'settled', ...injectedTriggerId ? { injectedTriggerId } : {} })
        }
      } catch {
        // 一张旧单处理失败不拖垮整轮巡检：legacyAt 只在成功时写，下一轮还会再试。
        this.deps.rsi.store.maintenance.rsiBatches.save({ ...record, legacyAt: undefined, legacyOutcome: undefined })
      }
    }
  }
}
