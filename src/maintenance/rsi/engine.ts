/**
 * The engine and the class the maintenance service constructs: the dynamic trigger, one merge, the reconcile
 * projections, the live re-verify gate and the pass hooks (evaluate / due / cycle).
 */
import { HOLD_SCHEDULE_GRACE_MS, latestAssignment, maintenanceTicket, ticketIdMatches, ticketStage, waitsForPerson, type Ticket } from '../../core/index.ts'
import { KV, type ArchitectureSnapshot, type MaintenanceSpike } from '../../kv.ts'
import { LIMITS } from '../../limits.ts'

import type { PrefixRole } from '../../app/tax.ts'
import type { MaintenanceBatchPath, MaintenanceDroppedPath, MaintenanceOptimizationPath, MaintenanceProbeFinding, MaintenanceProposalView, MaintenanceRsiBatchView, MaintenanceSeverity, MaintenanceSheetView } from '../../app/views/maintenance.ts'
import { deadHoldOf, STALE_TICKET_MS } from '../inspector.ts'

import { metricDay, windowMetrics } from '../telemetry.ts'

import { FOLLOWUP_BACKLOG, HOLD_ZOMBIE_RECURRENCE, INSPECTION_DURATION_REGRESSION, INSPECTION_SLOW_MS, RELOAD_INTERRUPT_MIN, RELOAD_RECOVER_RATE, REVIEW_RETURN_RATE, REWORK_RATE, RSI_ACTIVE_BATCH, RSI_ACTIVE_MIN_GAP_MS, RSI_CLASS_FULL_SAMPLES, RSI_CLASS_MIN_INSTANCES, RSI_EVIDENCE_MIN_OCCURRENCES, RSI_IDLE_MAX_MS, RSI_MAX_PATHS, RSI_MERGE_INTERVAL_MS, RSI_MIN_SAMPLES, RSI_LIVE_WINDOW_MS, RSI_DEPLOY_OBSERVATION_MS, RSI_SPIKE_DEBOUNCE_MS, RSI_SPIKE_MIN_INSTANCES, RSI_SPIKE_TICKETS, RSI_SPIKE_WINDOW_MS, TAX_PRESSURE } from '../thresholds.ts'
import { yieldTo } from '../scheduling.ts'
import { DAY_MS, mean, median, share, SEVERITY_RANK } from '../summary.ts'
import { OUTBOX_FAILURES, RSI_BATCH_SIZE, UNAVAILABLE_RATE } from './constants.ts'
import { ARCH_MODULE_LINES, archKindOf, classKeyOf, classOfFingerprint, DEAD_HOLD_CODE, deadHoldPath, landingOverlap, landingsOf,
  mergeBatchPaths, pathAliases, probeIdOfClass, riskOfPath, targetsOf, ticketOfPath, weekOfArch, type FingerprintClass } from './paths.ts'
import { archivedSheet, type RsiCandidate, type RsiContext, type RsiRecord, type RsiSpike, type RsiTrigger,
  type StillLiveVerdict } from './types.ts'
import { currentArchValues, dimensionStateOf } from './dimensions.ts'
import { RSI_RULES } from './rules.ts'
import { RsiCycle } from './cycle.ts'
import { stamp } from './ledger.ts'

/** Where a spiking cause class would land: the probe class to the code that owns it. */
const SPIKE_TARGET: Record<string, string> = {
  'session.stale-ticket': '执行体派工与租约（src/executor/dsh.ts、src/core/assignments.ts）',
  'session.dead-hold': 'hold 判据与唤醒（src/core/stage.ts、src/executor/dsh.ts）',
  'session.leftover-archive': '会话归档与残留清理（src/executor/dsh.ts）',
  'channel.injected-block': '会话注入过滤（src/sources/session.ts）',
  'rework.rate': '复核报告门槛与 worker 报告纪律（src/app/sessions.ts 的 reviewPrompt、prompts/work.md）',
}

/**
 * The engine and the one class the maintenance service constructs: dynamic trigger, merge, reconcile projections,
 * live re-verify gate and the pass hooks (`evaluate` / `due` / `cycle`).
 */
export class Rsi extends RsiCycle {
  protected cycling?: Promise<MaintenanceRsiBatchView | undefined>

  /** The suspect snapshots the live recheck already scanned from: one scan per snapshot, not one per path or merge. */
  protected readonly scanned = new Set<string>()

  /** The snapshots a live recheck produced: a path judged against one of them is settled by its kind's own reading. */
  protected readonly refreshed = new Set<string>()

  /**
   * One full RSI round: generates the proposals the rules support from the current telemetry, draws the posterior
   * verdicts, records the cadence, and returns every proposal. The management route and the pass cycle share it.
   */
  async evaluate(tickets?: readonly Ticket[]): Promise<MaintenanceProposalView[]> {
    await this.generate(tickets)
    await this.verify()
    this.reconcile()
    this.markEvaluated()
    return this.list()
  }

  /**
   * The pass-cycle hook: runs `evaluate` when the daily tick (the KV time is from another day) or the completed-ticket
   * batch (default `RSI_BATCH_SIZE`, configurable) says so, and nothing otherwise. It rides the maintenance pass, so
   * there is no second scheduler.
   */
  async due(): Promise<MaintenanceProposalView[] | undefined> {
    const now = this.now()
    const state = this.host.store.get<{ at: string; completed: number }>(KV.maintenance.evaluation)
    // One ticket table for the cadence and the evaluation it may start: the whole round judges the same moment.
    const tickets = this.host.store.tickets.list()
    const completed = this.completed(tickets)
    const daily = !state || metricDay(state.at) !== metricDay(now)
    const batched = !state || completed - state.completed >= (this.host.batchSize ?? RSI_BATCH_SIZE)
    return daily || batched ? await this.evaluate(tickets) : undefined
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
    return { now: this.now(), days: store.maintenance.metrics.list(), inspections: store.maintenance.inspections.list(),
      tickets: tickets ?? store.tickets.list(), outbox: store.read.replyEffects().filter(effect => effect.attempts > 0),
      architecture: store.get(KV.maintenance.architecture) }
  }

  /** Runs every rule and stores what it proposes; `add` keeps a fingerprint from being proposed twice. */
  protected async generate(tickets?: readonly Ticket[]): Promise<void> {
    const context = this.context(tickets)
    const stamp = context.now.toISOString()
    for (const rule of RSI_RULES) {
      for (const output of rule.run(context)) this.add({ ...output, proposalId: `${output.fingerprint}@${stamp}` })
      await yieldTo()
    }
  }

  /**
   * One maintenance pass over the assessment ledger, in a fixed order: settle dispatched triggers that Eval already
   * ignored or routed (`reconcileDispatched`), legacy re-handling (`reconcileLegacy`), projection between each
   * assessment and its linked proposal (`reconcileMirror`), then freshness of pending assessments (`reconcileStale`).
   */
  reconcile(): void {
    this.reconcileDispatched()
    this.reconcileLegacy()
    this.reconcileMirror()
    this.reconcileStale()
  }

  /**
   * Reconciles dispatched assessment proposals that have no linked ticket yet against their injected Trigger's
   * disposition and Eval decision:
   * - If the trigger opened or fanned out to a real ticket, binds `ticketId` onto the proposal (and batch if kept).
   * - If Eval settled the trigger as `ignore` (with no ticket fanout) or the source scope filtered it, settles the
   *   proposal as `dismissed` WITHOUT writing a 14-day cooldown, breaking the permanent deadlock where an ignored
   *   RSI trigger held its target files in `sent` forever.
   */
  reconcileDispatched(): string[] {
    const triggers = this.host.store.triggers
    if (!triggers) return []
    const decisions = this.host.store.decisions
    const tickets = this.host.store.tickets.list()
    const now = this.now().toISOString()
    const settled: string[] = []
    for (const record of this.records()) {
      if ((record.status !== 'sent' && record.status !== 'accepted') || record.ticketId || record.appliedAt) continue
      if (!record.fingerprint.startsWith('rsi:assessment:')) continue
      const batchId = record.fingerprint.slice('rsi:assessment:'.length)
      const batch = this.host.store.maintenance.rsiBatches.get(batchId)
      const candidates = [...new Set([
        record.injectedTriggerId,
        batch?.injectedTriggerId,
        `rsi-assessment:${batchId}:auto:risk`,
        ...batch?.review?.anchor ? [`rsi-assessment:${batchId}:${batch.review.anchor}`] : [],
      ].filter((id): id is string => typeof id === 'string' && id.length > 0))]
      const triggerId = candidates.find(id => triggers.disposition(id) !== undefined || triggers.get(id) !== undefined)
      if (!triggerId) continue
      const bindTicket = (ticketId: string): void => {
        this.host.store.maintenance.proposals.save({ ...record, ticketId, ...record.injectedTriggerId ? {} : { injectedTriggerId: triggerId } })
        if (batch && !batch.ticketId) this.host.store.maintenance.rsiBatches.save({ ...batch, ticketId, boundAt: batch.boundAt ?? now })
        settled.push(record.proposalId)
      }
      // 1. Direct ticket origin match (e.g. ticket opened while bindAssessmentTicket did not run).
      const opened = tickets.find(ticket => ticket.origin.triggerIds.includes(triggerId))
      if (opened) { bindTicket(opened.id); continue }
      const disposition = triggers.disposition(triggerId)
      if (!disposition || disposition.requeued) continue
      // 2. Routed/fanned-out to an existing ticket.
      const routed = disposition.fanout.find(id => this.host.store.tickets.get(id) !== undefined)
      if (routed) { bindTicket(routed); continue }
      // 3. Filtered before Eval.
      if (disposition.filtered) {
        const next: RsiRecord = { ...record, status: 'dismissed', dismissedAt: now,
          settledReason: 'trigger_filtered', ...record.injectedTriggerId ? {} : { injectedTriggerId: triggerId } }
        this.host.store.maintenance.proposals.save(next)
        settled.push(record.proposalId)
        continue
      }
      // 4. Eval explicitly decided on the trigger.
      const decision = disposition.decisionId ? decisions?.get(disposition.decisionId) : undefined
      if (!decision) continue
      const decidedTicket = [decision.ticketId, ...decision.ticketIds ?? []]
        .find((id): id is string => typeof id === 'string' && this.host.store.tickets.get(id) !== undefined)
      if (decidedTicket) { bindTicket(decidedTicket); continue }
      if (decision.kind === 'ignore') {
        const next: RsiRecord = { ...record, status: 'dismissed', dismissedAt: now,
          settledReason: 'eval_ignored', ...record.injectedTriggerId ? {} : { injectedTriggerId: triggerId } }
        this.host.store.maintenance.proposals.save(next)
        settled.push(record.proposalId)
      }
    }
    return settled
  }

  /**
   * The one projection between an assessment and its linked proposal, so one case never keeps two opposite
   * conclusions. The rule, in priority order:
   *
   * 1. A person's terminal verdict on the batch (`rejected`, `dismissed`) is final: no automatic verdict overwrites
   *    it. If the linked proposal still carries an automatic verdict (`verified_gain` / `verified_regress`), that
   *    verdict moves into the proposal's `overruled` field and its status becomes `dismissed` - the case is closed,
   *    while `postMetrics`, `verifiedAt`, `windowEnd` and the rest of the reading stay on the row.
   * 2. A withdrawal of a regression (`proposal.withdrawn`) projects onto a `verified_regress` or `dispatched`
   *    assessment as `withdrawn` (its own fields carry the time, the rollback and the reason); evidence fields stay.
   * 3. A dismissed proposal closes the assessment when it carries no final verdict of its own: `dispatched`,
   *    `verified_regress`, and `pending_main_review` / `approved` (a legacy re-route can leave a row pending after
   *    its proposal was closed). A `verified_gain` is never rewritten - a measured improvement is not undone by
   *    closing the case - and a batch already `dismissed` is skipped, so `dismissedAt` keeps the first time.
   * 4. A measured verdict (`verified_gain` / `verified_regress`) mirrors onto a `dispatched` assessment.
   *
   * Everything else is left as it is (a quiet `no_action`, an automatically expired `obsolete`). Every evidence
   * field already on a row (`postMetrics`, `verifiedAt`, `ticketId`, `windowEnd`, `review`, paths) is kept; only the
   * status changes, plus the timestamp field that belongs to it. Rows are written through the Store's
   * `proposals.save` / `rsiBatches.save`, never with hand-written SQL.
   */
  protected reconcileMirror(): void {
    for (const record of this.host.store.maintenance.rsiBatches.list()) {
      if (!record.proposalId) continue
      const proposal = this.host.store.maintenance.proposals.get<RsiRecord>(record.proposalId)
      if (!proposal) continue
      // 2. A withdrawal is the later word on a regression: the batch must not keep asserting it.
      if (proposal.withdrawn) {
        const next = this.withdrawnBatch(record, proposal.withdrawn)
        if (next) this.host.store.maintenance.rsiBatches.save(next)
        if (record.status === 'dispatched' || record.status === 'verified_regress') continue
      }
      // 3. A dismissal closes the case.
      if (proposal.status === 'dismissed') {
        if (record.status !== 'dispatched' && record.status !== 'verified_regress'
          && record.status !== 'pending_main_review' && record.status !== 'approved') continue
        this.host.store.maintenance.rsiBatches.save({ ...record, status: 'dismissed',
          ...proposal.postMetrics ? { postMetrics: proposal.postMetrics } : {},
          ...proposal.ticketId ? { ticketId: proposal.ticketId } : {}, dismissedAt: record.dismissedAt ?? this.now().toISOString() })
        continue
      }
      // 4. A measured verdict mirrors onto an assessment still in flight.
      if (record.status === 'dispatched') {
        const status = proposal.status === 'verified_gain' ? 'verified_gain' as const
          : proposal.status === 'verified_regress' ? 'verified_regress' as const : undefined
        if (!status) continue
        this.host.store.maintenance.rsiBatches.save({ ...record, status, ...proposal.postMetrics ? { postMetrics: proposal.postMetrics } : {},
          ...proposal.ticketId ? { ticketId: proposal.ticketId } : {}, verifiedAt: this.now().toISOString() })
        continue
      }
      // 1. A person's terminal verdict stays; the proposal's automatic one is archived, not kept as a status.
      if (record.status !== 'rejected' && record.status !== 'dismissed') continue
      if (proposal.status !== 'verified_gain' && proposal.status !== 'verified_regress') continue
      this.host.store.maintenance.proposals.save({ ...proposal, status: 'dismissed',
        overruled: { status: proposal.status, by: record.status, batchId: record.batchId,
          at: record.review?.at ?? record.dismissedAt ?? this.now().toISOString() } })
    }
  }

  /**
   * Why a path that names one ticket is no longer evidence, judged against the ticket's state now: it ended, its
   * executor Session is live, it is legitimately waiting - its close is pending, a person's answer is owed, a hold
   * still covering its step, a blocked review, a latest report awaiting a verdict - or it is no longer silent. A
   * `session:dead-hold:` path is judged by the same dead-hold function as the probe: the hold it reports is re-judged
   * against the ticket now, so a path survives only while its code still names the current anomaly. Undefined for a
   * path that is not about one ticket, or whose ticket cannot be read (an unknown ticket is kept, never silently
   * dropped).
   */
  protected staleReasonOf(fingerprint: string, now: Date): { ticketId: string; reason: string } | undefined {
    const ticketId = ticketOfPath(fingerprint)
    if (!ticketId) return undefined
    const ticket = this.host.store.tickets.get(ticketId)
    if (!ticket) return undefined
    if (ticket.ended) return { ticketId, reason: `工单 ${ticketId} 已结束（${ticket.ended.at} ${ticket.ended.by}/${ticket.ended.outcome}）` }
    if (this.host.executorLive?.(ticketId)) return { ticketId, reason: `工单 ${ticketId} 已有活执行体会话` }
    // 合法等待先于 hold 判据，顺序取 `ticketStage` 自己的优先级：待关单（review 已交卷）先于等人工回答。
    // 两种都同样适用于 dead-hold path：hold 是 finding 的对象，但工单在等关单或人回答时，旧 finding 已不是当前证据。
    const stage = ticketStage(ticket)
    if (stage.stage === 'pending_close') {
      const pending = ticket.pendingClose!
      return { ticketId, reason: `工单 ${ticketId} 待关单（预结案 ${pending.at}，outcome ${pending.outcome}）` }
    }
    if (stage.stage === 'person' && stage.action === 'answer') {
      const attention = ticket.attention!
      return { ticketId, reason: `工单 ${ticketId} 等人工回答（提问：${attention.question}；`
        + `提问时间 ${attention.askedAt ?? attention.lastAskedAt ?? ticket.updatedAt}）` }
    }
    if (deadHoldPath(fingerprint)) {
      // hold 正是 dead-hold finding 的对象：用与探针同一份判定（deadHoldOf）重判当前 hold，rsi 层只传它真有的东西。
      const code = DEAD_HOLD_CODE.exec(fingerprint)?.[1]
      const ended = (id: string): boolean | undefined => {
        const exact = this.host.store.tickets.get(id)
        if (exact) return exact.ended !== undefined
        // `watchTickets` 不保证是完整 id（旧 hold 的 reason 解析出 8 位短号）：未精确命中时才扫表，判据用 core 的 ticketIdMatches，
        // 与 `session.dead-hold` 探针和 hold 释放路径同一份，不在这里另写一套前缀比较。
        const watched = this.host.store.tickets.list().find(item => ticketIdMatches(id, item.id))
        return watched ? watched.ended !== undefined : undefined
      }
      const verdict = deadHoldOf(ticket, { now: now.getTime(), ended, scheduleGraceMs: HOLD_SCHEDULE_GRACE_MS })
      if (verdict.state === 'none') return { ticketId, reason: `工单 ${ticketId} 的 ${verdict.why}` }
      if (verdict.state === 'waiting') return { ticketId, reason: `工单 ${ticketId} 的 hold 仍是合法等待（${verdict.why}）` }
      if (verdict.code !== code) {
        return { ticketId, reason: `工单 ${ticketId} 的 hold 判定已变化：旧 code ${code ?? '无'}，当前 ${verdict.code}（${verdict.why}）` }
      }
    } else {
      const hold = ticket.hold
      if (stage.stage === 'idle' && stage.action === 'hold' && hold) {
        return { ticketId, reason: `工单 ${ticketId} 已合法挂起（hold ${hold.kind ?? '未分类'}：${hold.reason}；hold.at ${hold.at}）` }
      }
      const blocked = ticket.reviewState
      if (blocked?.state === 'blocked') {
        return { ticketId, reason: `工单 ${ticketId} 的 review 已报阻待裁决（${blocked.at}）：${blocked.summary?.trim() || blocked.check?.trim() || '无摘要'}` }
      }
      if (waitsForPerson(ticket)) {
        const report = latestAssignment(ticket)?.report
        return { ticketId, reason: `工单 ${ticketId} 的最新报告等裁决（${report?.state ?? '未知'}，${report?.at ?? '无时间'}）` }
      }
    }
    const silence = now.getTime() - Date.parse(ticket.updatedAt)
    const threshold = this.host.staleMs ?? STALE_TICKET_MS
    if (!Number.isFinite(silence) || silence >= threshold) return undefined
    return { ticketId, reason: `工单 ${ticketId} 已不再超静默（最后更新 ${ticket.updatedAt}，静默 ${Math.max(0, Math.round(silence / 60_000))} 分钟 < 阈值 ${Math.round(threshold / 60_000)} 分钟）` }
  }

  /**
   * 卷宗 §4.2 门禁二，统一入口：候选方案落成评估单之前必须过这道门。
   * - `obsolete`：最近子窗口（6 小时或最新一轮探针）已复绿，或点名的工单已不是当前证据；
   * - `held`：同类或同落点已有在办维修单/优化单、刚部署未跑满观测样本、或同类高风险还在待审；
   * - `live`：仍越线且没有别人在做。
   */
  isStillLive(candidate: RsiCandidate, now: Date = this.now()): StillLiveVerdict {
    const liveness = this.livenessOf(candidate, now)
    if (liveness.state !== 'live') return liveness
    return this.avoidanceOf(candidate, now) ?? { state: 'live' }
  }

  /** Whether the candidate is still evidenced now: the ticket's state, the latest probe round, the recent metrics. */
  protected livenessOf(candidate: RsiCandidate, now: Date): StillLiveVerdict {
    const stale = this.staleReasonOf(candidate.fingerprint, now)
    if (stale) return { state: 'obsolete', reason: stale.reason }
    const key = classKeyOf(candidate.fingerprint)
    if (key.startsWith('probe:')) {
      const probed = this.probeStateOf(key, now)
      if (probed === 'green') return { state: 'obsolete', reason: `最近一轮探针已不再报 ${key}（已复绿）` }
      // `live` 照旧保留。`error` 与未知（探针没跑，或窗口内没有最新轮）都是「没证明」：只对明确的绿判 obsolete，
      // 不把报错或没跑读成复绿，也不把它们伪装成 held（那会声称别人正在处理）。保持候选，等下一轮真实读数。
    }
    if (this.metricStateOf(candidate.fingerprint, now) === 'green') {
      return { state: 'obsolete', reason: `最近 ${Math.round(RSI_LIVE_WINDOW_MS / 3_600_000)} 小时的读数已回落，${candidate.fingerprint} 不再越线（已复绿）` }
    }
    // 第七维的实时磁盘复核：周快照点名的模块若已不存在或拆到线下，这份快照就是过期读数。同步门禁不能等异步重扫，
    // 所以拿不准快照是否还旧时只保守挂起（不拿旧文件发单，也不把可能还在的问题判成过期）；异步的 `merge` 先
    // `refreshArch` 再进这道门。快照确定比 path 的证据新时（本轮重扫出来的，或本来就换过），按该类自己的读数判：
    // 复绿即收口，仍越线就保留（混合读数下 large-modules 复绿不会被 maxModuleLines 的 live 拖成永久挂起）。
    const disk = this.archDiskMismatch(candidate)
    if (disk) {
      const snapshot = this.host.store.get<ArchitectureSnapshot>(KV.maintenance.architecture)
      if (snapshot && (this.refreshed.has(snapshot.at) || (candidate.snapshotAt !== undefined && snapshot.at !== candidate.snapshotAt))) {
        if (!ARCH_MODULE_LINES[disk.kind]!.over(snapshot)) return { state: 'obsolete',
          reason: `重扫后 ${disk.kind} 已复绿（快照 ${snapshot.at}）：${candidate.suggestedPath} 现 ${disk.lines} 行（线 ${disk.line}）` }
        return { state: 'live' }
      }
      return { state: 'held',
        reason: `架构快照与磁盘不符：${candidate.suggestedPath} 现 ${disk.lines} 行（${disk.kind} 线 ${disk.line}），待重扫后重判` }
    }
    return { state: 'live' }
  }

  /**
   * The latest probe round's state for one class, four-valued:
   * - `live`: the round reports a mismatch of this class;
   * - `green`: the probe ran in the round and does not report this class as a mismatch;
   * - `error`: the probe ran and threw - the round only carries its `probe-error:<probeId>` finding (or an `.error`
   *   code), so nothing was actually checked: an unreadable probe is never a green;
   * - undefined: unknown - no round inside the live window, or the probe did not run in it (a fast round's subset,
   *   an injected subset, or a probe that returned nothing). No fresh evidence is never read as green.
   */
  protected probeStateOf(key: string, now: Date): 'live' | 'green' | 'error' | undefined {
    const latest = this.host.store.maintenance.inspections.list()[0]
    const at = Date.parse(latest?.at ?? '')
    if (!latest || !Number.isFinite(at) || now.getTime() - at > RSI_LIVE_WINDOW_MS) return undefined
    const probeId = probeIdOfClass(key)
    const findings = latest.findings.filter(finding => finding.probeId === probeId)
    // 没跑：本轮没有这个探针的任何 finding（快轮子集、注入子集、探针返回空）→ 未知，不是绿。
    if (!findings.length) return undefined
    // 报错：探针自己抛错时本轮只有 probe-error:<probeId>（inspector 的降级 finding），不能说它已复绿。
    if (findings.some(finding => finding.fingerprint.startsWith('probe-error:') || finding.code.endsWith('.error'))) return 'error'
    return findings.some(finding => finding.severity === 'mismatch' && classKeyOf(`probe:${finding.fingerprint}`) === key) ? 'live' : 'green'
  }

  /** The current reading for a metric-backed fingerprint: green only when it is fresh and under its line. */
  protected metricStateOf(fingerprint: string, now: Date): 'live' | 'green' | undefined {
    const days = this.host.store.maintenance.metrics.list()
    // arch 键统一走同一个读数函数：旧窗口日不得覆盖当前快照，也不得覆盖当前一行的实测 0。
    const values = fingerprint.startsWith('arch:')
      ? currentArchValues(this.host.store.get<ArchitectureSnapshot>(KV.maintenance.architecture), days, now)
      : windowMetrics(days, RSI_LIVE_WINDOW_MS / DAY_MS, now.getTime())
    const dimension = dimensionStateOf(fingerprint, values)
    if (dimension) return dimension
    if (fingerprint.startsWith('tax:pressure:')) {
      const role = fingerprint.slice('tax:pressure:'.length) as PrefixRole
      const limit = LIMITS.staticPrefix[role]
      const chars = values[`tax.${role}Chars`], bytes = values[`tax.${role}Bytes`]
      if (chars === undefined && bytes === undefined) return undefined
      const ratio = Math.max(limit.chars ? (chars ?? 0) / limit.chars : 0, limit.bytes ? (bytes ?? 0) / limit.bytes : 0)
      return ratio >= TAX_PRESSURE ? 'live' : 'green'
    }
    if (fingerprint === 'review:returns') {
      const returned = values['reviews.returned'], passed = values['reviews.passed']
      if (returned === undefined && passed === undefined) return undefined
      const reviewed = (returned ?? 0) + (passed ?? 0)
      if (reviewed < RSI_MIN_SAMPLES) return undefined
      return (returned ?? 0) / reviewed >= REVIEW_RETURN_RATE ? 'live' : 'green'
    }
    if (fingerprint === 'eval:unavailable') {
      const received = values['triggers.received']
      if (received === undefined || received < RSI_MIN_SAMPLES) return undefined
      return (values['triggers.unavailable'] ?? 0) / received >= UNAVAILABLE_RATE ? 'live' : 'green'
    }
    if (fingerprint === 'followup:backlog') {
      const pool = values['followup.pool']
      return pool === undefined ? undefined : pool >= FOLLOWUP_BACKLOG ? 'live' : 'green'
    }
    if (fingerprint === 'reload:resume') {
      const interrupted = values['reload.interrupted']
      return interrupted === undefined ? undefined : interrupted >= RELOAD_INTERRUPT_MIN ? 'live' : 'green'
    }
    if (fingerprint === 'outbox:failures') {
      return this.host.store.read.replyEffects().some(effect => effect.attempts >= OUTBOX_FAILURES) ? 'live' : 'green'
    }
    if (fingerprint === 'inspection:duration') {
      const rounds = this.host.store.maintenance.sheets.list(50).filter(sheet => now.getTime() - Date.parse(sheet.finishedAt) <= RSI_LIVE_WINDOW_MS)
      if (!rounds.length) return undefined
      return median(rounds.map(sheet => sheet.durationMs)) >= INSPECTION_SLOW_MS ? 'live' : 'green'
    }
    return undefined
  }

  /**
   * The live disk reading of a weekly module path when it disagrees with the snapshot it was drawn from: the named
   * module is gone or shrank under its kind's line, so the snapshot is out of date about the very file the path would
   * change. Undefined when there is no probe seam, the path is not a module-level arch kind, or the file still clears
   * its line (also when it cannot be read: no reading is no judgement).
   */
  protected archDiskMismatch(candidate: RsiCandidate): { kind: string; lines: number; line: number } | undefined {
    const probe = this.host.fileLines
    const kind = archKindOf(candidate.fingerprint)
    const spec = kind === undefined ? undefined : ARCH_MODULE_LINES[kind]
    if (!probe || kind === undefined || !spec) return undefined
    const lines = probe(candidate.suggestedPath)
    if (lines === undefined || lines >= spec.line) return undefined
    return { kind, lines, line: spec.line }
  }

  /**
   * The live recheck of weekly module paths before the gate: a path naming a module that is gone or shrank under its
   * line came from a snapshot that is out of date, so the architecture is scanned once more and stored. A suspect path
   * whose kind is still over the line in the fresh snapshot is re-pointed at its largest module (and its `snapshotAt`
   * follows, so a later judgement and its cool-down are scoped to the new snapshot); one whose kind came back green
   * keeps its old `snapshotAt`, which is what lets the gate settle it as obsolete instead of holding it forever.
   *
   * At most one scan per suspect snapshot: `scanned` remembers the snapshot's `at` (the scan is reached from this one
   * call site only, and a successful scan writes a new `at` into `refreshed`, so neither this merge nor a later one
   * scans the same snapshot twice). Without a file or scan seam nothing happens, and the synchronous gate holds the
   * path instead. Returns whether a scan actually refreshed the stored snapshot, so the caller can settle the pending
   * assessments against it in the same pass.
   */
  protected async refreshArch(paths: readonly MaintenanceBatchPath[]): Promise<boolean> {
    const scan = this.host.rescanArchitecture
    if (!this.host.fileLines || !scan) return false
    const suspect = new Map<MaintenanceBatchPath, { kind: string; lines: number; line: number }>()
    for (const path of paths) {
      const disk = this.archDiskMismatch(path)
      if (disk) suspect.set(path, disk)
    }
    if (!suspect.size) return false
    const before = this.host.store.get<ArchitectureSnapshot>(KV.maintenance.architecture)
    if (!before || this.scanned.has(before.at)) return false
    this.scanned.add(before.at)
    // 重扫失败（或这次读不到任何源码）不改 KV、不中断整轮评估：下一轮还会再试，门禁照旧保守挂起。
    let fresh: ArchitectureSnapshot | undefined
    try { fresh = await scan() } catch { fresh = undefined }
    if (!fresh) { this.scanned.delete(before.at); return false }
    this.refreshed.add(fresh.at)
    for (const [path, disk] of suspect) {
      const spec = ARCH_MODULE_LINES[disk.kind]!
      if (!spec.over(fresh) || fresh.largestModule === undefined) continue
      path.evidence = `${path.evidence}；实时复核（${fresh.at}）：${path.suggestedPath} 现 ${disk.lines} 行（线 ${disk.line}），最大模块改为 ${fresh.largestModule}`
      path.suggestedPath = fresh.largestModule
      path.snapshotAt = fresh.at
    }
    return true
  }

  /** Whether the same problem is already being worked (在办维修单/优化单、刚部署、同类待审)，so a second assessment would be duplicate work. */
  protected avoidanceOf(candidate: RsiCandidate, now: Date): StillLiveVerdict | undefined {
    const key = classKeyOf(candidate.fingerprint)
    const targets = targetsOf(candidate.suggestedPath)
    const same = (fingerprint: string): boolean => classKeyOf(fingerprint) === key
    const overlap = (text: string): boolean => targets.some(path => targetsOf(text).includes(path))
    for (const record of this.host.store.maintenance.rsiBatches.list()) {
      if (record.status !== 'pending_main_review' && record.status !== 'approved') continue
      const hit = record.paths.find(path => same(path.fingerprint) || overlap(path.suggestedPath))
      if (hit) return { state: 'held', reason: `同类待审避让：评估单 ${record.batchId} 的 ${hit.fingerprint} 仍等前厅裁决` }
    }
    const snapshotAt = this.host.store.get<ArchitectureSnapshot>(KV.maintenance.architecture)?.at
    for (const record of this.records()) {
      if (record.status !== 'sent' && record.status !== 'accepted') continue
      // 一个判据：观察窗没走完（含关联工单已结束）的记录继续避让，窗口到期才放行。
      if (!this.holding(record, now)) continue
      // 同一指纹的另一份周快照是新证据：旧记录不再按落点重叠二次拦截，否则新快照永远被旧提案挡住。
      if (this.sameSnapshot(record, candidate.fingerprint, snapshotAt) === false) continue
      const assessmentId = record.fingerprint.startsWith('rsi:assessment:') ? record.fingerprint.slice('rsi:assessment:'.length) : undefined
      const knownFingerprints = assessmentId
        ? (record.pathFingerprints ?? this.host.store.maintenance.rsiBatches.get(assessmentId)?.paths.map(path => path.fingerprint))
        : [record.fingerprint]
      const matchesFp = same(record.fingerprint) || (knownFingerprints?.some(same) ?? false)
      // Once a proposal has landed and is only waiting out its observation window, hold only its own fingerprints
      // (when known) instead of blocking unrelated dimensions that happen to share a core file like dsh.ts/sessions.ts.
      const landed = this.landingOf(record) !== undefined
      const matchesTarget = landed && knownFingerprints && knownFingerprints.length > 0 ? false : overlap(record.target)
      if (matchesFp || matchesTarget) return { state: 'held', reason: `已有在办优化单：提案 ${record.proposalId}（${record.status}）` }
    }
    const probeId = probeIdOfClass(key)
    for (const ticket of this.host.store.tickets.list()) {
      const code = ticket.maintenance?.problem.code
      if (!code) continue
      if (!ticket.ended) {
        if (code.includes(probeId)) return { state: 'held', reason: `已有在办维修单 ${ticket.id}：error_code ${code}` }
        continue
      }
      const since = Date.parse(ticket.ended.at)
      if (!Number.isFinite(since) || now.getTime() - since > RSI_DEPLOY_OBSERVATION_MS) continue
      if (code.includes(probeId)) return { state: 'held', reason: `刚部署未跑满最小观测样本：维修单 ${ticket.id} 结束于 ${ticket.ended.at}` }
    }
    return this.archKindSwapOf(candidate)
  }

  /**
   * The kind-swap guard of the weekly architecture paths: under one unrefreshed snapshot the same landing is one
   * problem however it is named, so once a kind of it was rejected or its change landed, another kind
   * (`large-modules` vs `module-lines`) is held instead of proposed again. The snapshot is compared as `sameSnapshot`
   * does - the structured `snapshotAt` when both rows carry it, the ISO week stamp for old rows - and a newer snapshot
   * releases the target.
   *
   * The signals are fields the rows already keep, no new bookkeeping: an assessment's `paths[].snapshotAt` /
   * `suggestedPath` with its `rejected` status or an ended `ticketId`, and a proposal's `snapshotAt` / `target` with
   * its `dismissed` status or its `appliedAt` / ended ticket (the landing evidence `verify` reads). Targets are
   * compared as normalized landings (`landingsOf` / `landingOverlap`), not by `targetsOf` alone: the arch targets are
   * Windows absolute paths with backslashes, which that extraction never matches.
   */
  protected archKindSwapOf(candidate: RsiCandidate): StillLiveVerdict | undefined {
    const snapshotAt = candidate.snapshotAt
    if (snapshotAt === undefined || weekOfArch(candidate.fingerprint) === undefined) return undefined
    const landings = landingsOf(candidate.suggestedPath)
    if (!landings.length) return undefined
    const other = (row: { fingerprint: string; snapshotAt?: string }): boolean => row.fingerprint !== candidate.fingerprint
      && this.sameSnapshot(row, candidate.fingerprint, snapshotAt) === true
    const overlap = (text: string): boolean => landingOverlap(landings, landingsOf(text))
    for (const record of this.host.store.maintenance.rsiBatches.list()) {
      const hit = record.paths.find(path => other(path) && overlap(path.suggestedPath))
      if (!hit) continue
      if (record.status === 'rejected') return { state: 'held',
        reason: `同一快照 ${snapshotAt} 下同目标已被驳回：评估单 ${record.batchId} 的 ${hit.fingerprint}（换 kind 不换快照，不重复立项）` }
      const linked = record.ticketId ? this.host.store.tickets.get(record.ticketId) : undefined
      if (linked?.ended) return { state: 'held',
        reason: `同一快照 ${snapshotAt} 下同目标的变更已落地：评估单 ${record.batchId} 的 ${hit.fingerprint}（工单 ${linked.id} 结束于 ${linked.ended.at}）` }
    }
    for (const record of this.records()) {
      if (!other(record) || !overlap(record.target)) continue
      if (record.status === 'dismissed') return { state: 'held', reason: `同一快照 ${snapshotAt} 下同目标已被驳回：提案 ${record.proposalId}` }
      const landed = record.appliedAt ?? (record.ticketId ? this.host.store.tickets.get(record.ticketId)?.ended?.at : undefined)
      if (landed) return { state: 'held',
        reason: `同一快照 ${snapshotAt} 下同目标的变更已落地：提案 ${record.proposalId}（${record.ticketId ?? '无工单'}，${landed}）` }
    }
    return undefined
  }

  /**
   * One-time normalization of the old representation: before `obsolete` was a state, the automatic exit stored
   * `status: 'rejected'` with `obsoletedAt` and a `review` whose anchor was `maintenance:obsolete:<at>`. Those records
   * are rewritten to the single state (`obsolete`, the anchor kept in `obsoletedBy`, the impersonating review dropped).
   * A person's rejection has no `obsoletedAt`, so it is never touched.
   */
  protected normalizeObsolete(): void {
    for (const record of this.host.store.maintenance.rsiBatches.list()) {
      if (record.status !== 'rejected' || !record.obsoletedAt) continue
      const anchor = record.obsoletedBy ?? record.review?.anchor
      if (!anchor?.startsWith('maintenance:obsolete:')) continue
      const { review: _review, ...rest } = record
      this.host.store.maintenance.rsiBatches.save({ ...rest, status: 'obsolete', obsoletedBy: anchor })
    }
  }

  /**
   * Keeps a pending assessment fresh (卷宗 §4.2 门禁三): every path is re-judged by `isStillLive` on each maintenance
   * pass. A path that is no longer live is removed with its reason; when nothing is left the assessment is marked
   * `obsolete` silently - no front-hall message, no cool-down, no 12h/24h reminder - and stays readable as history.
   * One finding under two names is merged into one path first. Returns the obsoleted batch ids.
   */
  reconcileStale(): string[] {
    const now = this.now()
    this.normalizeObsolete()
    const closed: string[] = []
    for (const record of this.host.store.maintenance.rsiBatches.list()) {
      if (record.status !== 'pending_main_review' || !record.paths.length) continue
      const merged = mergeBatchPaths(record.paths)
      const kept: MaintenanceBatchPath[] = []
      const dropped: MaintenanceDroppedPath[] = []
      for (const path of merged) {
        const verdict = this.isStillLive(path, now)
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
        this.host.store.maintenance.rsiBatches.save({ ...rest, status: 'obsolete', obsoletedAt: at,
          obsoletedBy: `maintenance:obsolete:${at}`, paths: kept, ...droppedPaths.length ? { droppedPaths } : {} })
        closed.push(record.batchId)
        continue
      }
      this.host.store.maintenance.rsiBatches.save({ ...record, paths: kept, ...droppedPaths.length ? { droppedPaths } : {} })
    }
    return closed
  }

  /**
   * 存量善后（卷宗 §2.4.3，2026-12-20）：早期只经纯文本 relay 下放、标成 dispatched 却没有对应 Trigger/工单的旧评估单。
   * 每张只处理一次（legacyAt）：提案已验效/驳回的收口；仍有未解项的按风险分流——中低风险补灌正式 Trigger，
   * 高风险转 pending_main_review 交前厅。没有 receive 缝时不动。
   */
  protected reconcileLegacy(): void {
    if (!this.host.receive) return
    const at = this.now().toISOString()
    for (const record of this.host.store.maintenance.rsiBatches.list()) {
      if (record.status !== 'dispatched' || record.legacyAt || record.injectedTriggerId || record.ticketId) continue
      try {
        const proposal = record.proposalId ? this.host.store.maintenance.proposals.get<RsiRecord>(record.proposalId) : undefined
        if (proposal && (proposal.status === 'verified_gain' || proposal.status === 'verified_regress' || proposal.status === 'dismissed')) {
          this.host.store.maintenance.rsiBatches.save({ ...record, legacyAt: at, legacyOutcome: 'settled' })
          continue
        }
        if (!record.paths.length) { this.host.store.maintenance.rsiBatches.save({ ...record, legacyAt: at, legacyOutcome: 'settled' }); continue }
        const paths = record.paths.map(path => ({ ...path, risk: path.risk ?? riskOfPath(path) }))
        const auto = paths.filter(path => path.risk !== 'high'), high = paths.filter(path => path.risk === 'high')
        const injectedTriggerId = auto.length
          ? this.inject(record, auto, `legacy:${at}`, record.proposalId ?? `rsi-legacy:${record.batchId}`) : undefined
        if (high.length) {
          const next: MaintenanceRsiBatchView = { ...record, status: 'pending_main_review', paths: high, legacyAt: at, legacyOutcome: 'to-review',
            ...injectedTriggerId ? { injectedTriggerId } : {} }
          this.host.store.maintenance.rsiBatches.save(next)
          this.report({ dedupeKey: `rsi-review:${record.batchId}`, kind: 'rsi_review', assessmentId: record.batchId,
            summary: `RSI 评估单 ${record.batchId}（旧单转前厅评审）`, facts: this.reviewText(next), options: ['approve', 'reject', 'hold'] })
        } else {
          this.host.store.maintenance.rsiBatches.save({ ...record, legacyAt: at,
            legacyOutcome: injectedTriggerId ? 'injected' : 'settled', ...injectedTriggerId ? { injectedTriggerId } : {} })
        }
      } catch {
        // 一张旧单处理失败不拖垮整轮巡检：legacyAt 只在成功时写，下一轮还会再试。
        this.host.store.maintenance.rsiBatches.save({ ...record, legacyAt: undefined, legacyOutcome: undefined })
      }
    }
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
   * The dynamic schedule's decision at one moment: spikes first (the architecture's "do not wait" case), then the
   * active cadence, then the idle floor and its 24-hour bound. It reads the persisted anchor and the ticket table and
   * writes nothing; `merge` records the debounce and advances the anchor once it actually runs.
   */
  protected triggerOf(now: Date, pending: readonly MaintenanceSheetView[]): RsiTrigger {
    const state = this.cycleState()
    const spikes = this.spikesOf(now)
    if (spikes.length && this.spikeNotDebounced(spikes, now)) return { due: true, reason: 'spike', spikes }
    const since = state.lastMergedAt ?? pending[0]?.startedAt
    if (since === undefined) return { due: false }
    const elapsed = now.getTime() - Date.parse(since)
    if (!Number.isFinite(elapsed)) return { due: false }
    const completed = this.completed()
    if (completed - (state.lastCompleted ?? completed) >= RSI_ACTIVE_BATCH && elapsed >= RSI_ACTIVE_MIN_GAP_MS) return { due: true, reason: 'active' }
    if (pending.length && elapsed >= RSI_MERGE_INTERVAL_MS) return { due: true, reason: 'idle' }
    if (elapsed >= RSI_IDLE_MAX_MS) return { due: true, reason: 'max' }
    return { due: false }
  }

  /** Whether the spike's class set is past its 30-minute debounce: the same set inside it does not trigger again. */
  protected spikeNotDebounced(spikes: readonly RsiSpike[], now: Date): boolean {
    const last = this.host.store.get<MaintenanceSpike>(KV.maintenance.spike)
    if (!last || now.getTime() - Date.parse(last.at) >= RSI_SPIKE_DEBOUNCE_MS) return true
    const keys = spikes.map(spike => spike.key).sort()
    return keys.length !== last.keys.length || keys.some((key, index) => key !== last.keys[index])
  }

  /**
   * The anomaly spikes of the moment (卷宗 §4.1): one cause class that hit ≥3 different instances inside the last 24
   * hours while its newest round is still a mismatch, or a rework rate over the last tickets at or above
   * `REWORK_RATE`. Instance ids are only counted here - the path it produces is class-level.
   */
  protected spikesOf(now: Date): RsiSpike[] {
    const hits = new Map<string, { ids: Set<string>; at: string; evidence: string }>()
    const latest = new Map<string, MaintenanceSeverity>()
    const latestByProbe = new Map<string, MaintenanceProbeFinding[]>()
    const rounds = [...this.host.store.maintenance.inspections.list()].sort((left, right) => Date.parse(right.at ?? '') - Date.parse(left.at ?? ''))
    for (const round of rounds) {
      const at = Date.parse(round.at ?? '')
      if (!Number.isFinite(at) || now.getTime() - at > RSI_SPIKE_WINDOW_MS) continue
      const byProbe = new Map<string, MaintenanceProbeFinding[]>()
      for (const finding of round.findings) {
        if (finding.probeId) {
          const list = byProbe.get(finding.probeId) ?? []
          list.push(finding)
          byProbe.set(finding.probeId, list)
        }
        const name = classOfFingerprint(finding.fingerprint)
        if (!name) continue
        if (!latest.has(name.key)) latest.set(name.key, finding.severity)
        if (finding.severity !== 'mismatch') continue
        const entry = hits.get(name.key) ?? { ids: new Set<string>(), at: round.at!, evidence: finding.evidence }
        entry.ids.add(name.id)
        hits.set(name.key, entry)
      }
      for (const [probeId, findings] of byProbe) {
        if (!latestByProbe.has(probeId)) latestByProbe.set(probeId, findings)
      }
    }
    const spikes: RsiSpike[] = [...hits.entries()]
      .filter(([key, entry]) => {
        if (entry.ids.size < RSI_SPIKE_MIN_INSTANCES || latest.get(key) !== 'mismatch') return false
        // A real green round emits an instance-less `ok` finding (e.g. `session:stale-ticket`), which `classOfFingerprint`
        // skips. Check the newest round that actually ran this probe so a recovered probe cannot trigger a spike storm.
        const recent = latestByProbe.get(probeIdOfClass(key))
        if (!recent) return true
        if (recent.some(finding => finding.fingerprint.startsWith('probe-error:') || finding.code.endsWith('.error'))) return true
        return recent.some(finding => finding.severity === 'mismatch' && classKeyOf(`probe:${finding.fingerprint}`) === key)
      })
      .map(([key, entry]) => ({ key, instances: entry.ids.size, at: entry.at, evidence: entry.evidence }))
    const rework = this.reworkSpike()
    return rework ? [...spikes, rework] : spikes
  }

  /** The rework rate over the last ended business tickets: at or above `REWORK_RATE` it is a spike on its own. */
  protected reworkSpike(): RsiSpike | undefined {
    const ended = this.host.store.tickets.list().filter(ticket => ticket.ended && !maintenanceTicket(ticket))
      .sort((left, right) => Date.parse(right.ended!.at) - Date.parse(left.ended!.at)).slice(0, RSI_SPIKE_TICKETS)
    if (ended.length < RSI_SPIKE_TICKETS) return undefined
    const reworked = ended.filter(ticket => ticket.reopen !== undefined || ticket.assignments.length > 1
      || ticket.inputs.some(input => input.kind === 'reopen'))
    const rate = reworked.length / ended.length
    if (rate < REWORK_RATE) return undefined
    return { key: 'rework:rate', instances: reworked.length, at: ended[0]!.ended!.at,
      evidence: `最近 ${ended.length} 张已结工单里 ${reworked.length} 张返工（重开或第二次派工），返工率 ${share(rate)} ≥ 红线 ${share(REWORK_RATE)}` }
  }

  /** The class-level paths a spike contributes to an assessment: no instance id, the count, and one first-hand line. */
  protected spikePaths(spikes: readonly RsiSpike[]): MaintenanceOptimizationPath[] {
    return spikes.map(spike => {
      const probeId = probeIdOfClass(spike.key)
      const area = spike.key.startsWith('probe:') ? spike.key.slice('probe:'.length).split(':')[0]! : spike.key.split(':')[0]!
      return { fingerprint: spike.key, area,
        symptom: `${spike.key} 近 ${RSI_SPIKE_WINDOW_MS / 3_600_000} 小时跨 ${spike.instances} 个不同实例复发（最新一轮仍是 mismatch）`,
        evidence: `异常突增：${spike.instances} 个不同实例在滑动窗口内命中（最近 ${spike.at}）；最近一手证据：${spike.evidence}`,
        suggestedPath: SPIKE_TARGET[probeId] ?? 'src/maintenance/inspector.ts 的探针判据', severity: 'mismatch' }
    })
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
    const trigger: RsiTrigger = options.force ? { due: true, reason: 'manual' } : this.triggerOf(now, pending)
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
    for (const path of this.spikePaths(trigger.spikes ?? [])) {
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
      const stale = this.staleReasonOf(fingerprint, now)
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
    if (await this.refreshArch([...paths.values()])) this.reconcileStale()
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
    }).sort((left, right) => SEVERITY_RANK[right.severity] - SEVERITY_RANK[left.severity]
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
    const merge = (path: MaintenanceOptimizationPath & { snapshotAt?: string }, sheetId?: string, baseline?: Record<string, number>): void => {
      const existing = paths.get(path.fingerprint)
      if (!existing) {
        paths.set(path.fingerprint, { ...path, occurrences: 1, sheets: sheetId ? [sheetId] : [],
          ...baseline ? { baselineMetrics: baseline } : {} })
        return
      }
      existing.occurrences += 1
      if (path.snapshotAt) existing.snapshotAt = path.snapshotAt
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
        ...output.snapshotAt ? { snapshotAt: output.snapshotAt } : {} }, undefined, output.baselineMetrics)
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
