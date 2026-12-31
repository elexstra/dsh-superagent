/**
 * The live re-verify gate of RSI candidates and the seventh-dimension disk recheck, extracted from `engine.ts` as a
 * composition delegate of `Rsi` (behavior unchanged). `RsiLiveness` owns the one-scan-per-snapshot bookkeeping.
 */
import { HOLD_SCHEDULE_GRACE_MS, latestAssignment, ticketIdMatches, ticketStage, waitsForPerson } from '../../core/index.ts'
import { KV, type ArchitectureSnapshot } from '../../kv.ts'
import { LIMITS } from '../../limits.ts'
import type { PrefixRole } from '../../app/tax.ts'
import type { MaintenanceBatchPath } from '../../app/views/maintenance.ts'
import { deadHoldOf, STALE_TICKET_MS } from '../inspector.ts'
import { windowMetrics } from '../telemetry.ts'
import { FOLLOWUP_BACKLOG, INSPECTION_SLOW_MS, RELOAD_INTERRUPT_MIN, REVIEW_RETURN_RATE, RSI_DEPLOY_OBSERVATION_MS, RSI_LIVE_WINDOW_MS, RSI_MIN_SAMPLES, TAX_PRESSURE } from '../thresholds.ts'
import { DAY_MS, median } from '../summary.ts'
import { OUTBOX_FAILURES, UNAVAILABLE_RATE } from './constants.ts'
import { ARCH_MODULE_LINES, archKindOf, classKeyOf, DEAD_HOLD_CODE, deadHoldPath, landingOverlap, landingsOf, probeIdOfClass, targetsOf, ticketOfPath, weekOfArch } from './paths.ts'
import { currentArchValues, dimensionStateOf } from './dimensions.ts'
import type { RsiCandidate, RsiHost, RsiRecord, StillLiveVerdict } from './types.ts'

/** What the live re-verify gate reads from and asks of its `Rsi` owner. */
export interface RsiLivenessHost {
  readonly rsi: RsiHost
  now(): Date
  records(): RsiRecord[]
  holding(record: RsiRecord, now: Date): boolean
  sameSnapshot(record: { fingerprint: string; snapshotAt?: string }, fingerprint: string, snapshotAt?: string): boolean | undefined
  landingOf(record: RsiRecord): string | undefined
}

/**
 * The live re-verify gate: whether a candidate is still evidenced, whether the same problem is already being worked,
 * the probe/metric readings it judges, and the live disk recheck of weekly module paths.
 */
export class RsiLiveness {
  /** The suspect snapshots the live recheck already scanned from: one scan per snapshot, not one per path or merge. */
  private readonly scanned = new Set<string>()

  /** The snapshots a live recheck produced: a path judged against one of them is settled by its kind's own reading. */
  private readonly refreshed = new Set<string>()

  constructor(private readonly deps: RsiLivenessHost) {}

  /**
   * Why a path that names one ticket is no longer evidence, judged against the ticket's state now: it ended, its
   * executor Session is live, it is legitimately waiting - its close is pending, a person's answer is owed, a hold
   * still covering its step, a blocked review, a latest report awaiting a verdict - or it is no longer silent. A
   * `session:dead-hold:` path is judged by the same dead-hold function as the probe: the hold it reports is re-judged
   * against the ticket now, so a path survives only while its code still names the current anomaly. Undefined for a
   * path that is not about one ticket, or whose ticket cannot be read (an unknown ticket is kept, never silently
   * dropped).
   */
  staleReasonOf(fingerprint: string, now: Date): { ticketId: string; reason: string } | undefined {
    const ticketId = ticketOfPath(fingerprint)
    if (!ticketId) return undefined
    const ticket = this.deps.rsi.store.tickets.get(ticketId)
    if (!ticket) return undefined
    if (ticket.ended) return { ticketId, reason: `工单 ${ticketId} 已结束（${ticket.ended.at} ${ticket.ended.by}/${ticket.ended.outcome}）` }
    if (this.deps.rsi.executorLive?.(ticketId)) return { ticketId, reason: `工单 ${ticketId} 已有活执行体会话` }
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
        const exact = this.deps.rsi.store.tickets.get(id)
        if (exact) return exact.ended !== undefined
        // `watchTickets` 不保证是完整 id（旧 hold 的 reason 解析出 8 位短号）：未精确命中时才扫表，判据用 core 的 ticketIdMatches，
        // 与 `session.dead-hold` 探针和 hold 释放路径同一份，不在这里另写一套前缀比较。
        const watched = this.deps.rsi.store.tickets.list().find(item => ticketIdMatches(id, item.id))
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
    const threshold = this.deps.rsi.staleMs ?? STALE_TICKET_MS
    if (!Number.isFinite(silence) || silence >= threshold) return undefined
    return { ticketId, reason: `工单 ${ticketId} 已不再超静默（最后更新 ${ticket.updatedAt}，静默 ${Math.max(0, Math.round(silence / 60_000))} 分钟 < 阈值 ${Math.round(threshold / 60_000)} 分钟）` }
  }

  /**
   * 卷宗 §4.2 门禁二，统一入口：候选方案落成评估单之前必须过这道门。
   * - `obsolete`：最近子窗口（6 小时或最新一轮探针）已复绿，或点名的工单已不是当前证据；
   * - `held`：同类或同落点已有在办维修单/优化单、刚部署未跑满观测样本、或同类高风险还在待审；
   * - `live`：仍越线且没有别人在做。
   */
  isStillLive(candidate: RsiCandidate, now: Date = this.deps.now()): StillLiveVerdict {
    const liveness = this.livenessOf(candidate, now)
    if (liveness.state !== 'live') return liveness
    return this.avoidanceOf(candidate, now) ?? { state: 'live' }
  }

  /** Whether the candidate is still evidenced now: the ticket's state, the latest probe round, the recent metrics. */
  livenessOf(candidate: RsiCandidate, now: Date): StillLiveVerdict {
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
      const snapshot = this.deps.rsi.store.get<ArchitectureSnapshot>(KV.maintenance.architecture)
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
  probeStateOf(key: string, now: Date): 'live' | 'green' | 'error' | undefined {
    const latest = this.deps.rsi.store.maintenance.inspections.list()[0]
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
  metricStateOf(fingerprint: string, now: Date): 'live' | 'green' | undefined {
    const days = this.deps.rsi.store.maintenance.metrics.list()
    // arch 键统一走同一个读数函数：旧窗口日不得覆盖当前快照，也不得覆盖当前一行的实测 0。
    const values = fingerprint.startsWith('arch:')
      ? currentArchValues(this.deps.rsi.store.get<ArchitectureSnapshot>(KV.maintenance.architecture), days, now)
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
      return this.deps.rsi.store.read.replyEffects().some(effect => effect.attempts >= OUTBOX_FAILURES) ? 'live' : 'green'
    }
    if (fingerprint === 'inspection:duration') {
      const rounds = this.deps.rsi.store.maintenance.sheets.list(50).filter(sheet => now.getTime() - Date.parse(sheet.finishedAt) <= RSI_LIVE_WINDOW_MS)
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
  archDiskMismatch(candidate: RsiCandidate): { kind: string; lines: number; line: number } | undefined {
    const probe = this.deps.rsi.fileLines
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
  async refreshArch(paths: readonly MaintenanceBatchPath[]): Promise<boolean> {
    const scan = this.deps.rsi.rescanArchitecture
    if (!this.deps.rsi.fileLines || !scan) return false
    const suspect = new Map<MaintenanceBatchPath, { kind: string; lines: number; line: number }>()
    for (const path of paths) {
      const disk = this.archDiskMismatch(path)
      if (disk) suspect.set(path, disk)
    }
    if (!suspect.size) return false
    const before = this.deps.rsi.store.get<ArchitectureSnapshot>(KV.maintenance.architecture)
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
  avoidanceOf(candidate: RsiCandidate, now: Date): StillLiveVerdict | undefined {
    const key = classKeyOf(candidate.fingerprint)
    const targets = targetsOf(candidate.suggestedPath)
    const same = (fingerprint: string): boolean => classKeyOf(fingerprint) === key
    const overlap = (text: string): boolean => targets.some(path => targetsOf(text).includes(path))
    for (const record of this.deps.rsi.store.maintenance.rsiBatches.list()) {
      if (record.status !== 'pending_main_review' && record.status !== 'approved') continue
      const hit = record.paths.find(path => same(path.fingerprint) || overlap(path.suggestedPath))
      if (hit) return { state: 'held', reason: `同类待审避让：评估单 ${record.batchId} 的 ${hit.fingerprint} 仍等前厅裁决` }
    }
    const snapshotAt = this.deps.rsi.store.get<ArchitectureSnapshot>(KV.maintenance.architecture)?.at
    for (const record of this.deps.records()) {
      if (record.status !== 'sent' && record.status !== 'accepted') continue
      // 一个判据：观察窗没走完（含关联工单已结束）的记录继续避让，窗口到期才放行。
      if (!this.deps.holding(record, now)) continue
      // 同一指纹的另一份周快照是新证据：旧记录不再按落点重叠二次拦截，否则新快照永远被旧提案挡住。
      if (this.deps.sameSnapshot(record, candidate.fingerprint, snapshotAt) === false) continue
      const assessmentId = record.fingerprint.startsWith('rsi:assessment:') ? record.fingerprint.slice('rsi:assessment:'.length) : undefined
      const knownFingerprints = assessmentId
        ? (record.pathFingerprints ?? this.deps.rsi.store.maintenance.rsiBatches.get(assessmentId)?.paths.map(path => path.fingerprint))
        : [record.fingerprint]
      const matchesFp = same(record.fingerprint) || (knownFingerprints?.some(same) ?? false)
      // Once a proposal has landed and is only waiting out its observation window, hold only its own fingerprints
      // (when known) instead of blocking unrelated dimensions that happen to share a core file like dsh.ts/sessions.ts.
      const landed = this.deps.landingOf(record) !== undefined
      const matchesTarget = landed && knownFingerprints && knownFingerprints.length > 0 ? false : overlap(record.target)
      if (matchesFp || matchesTarget) return { state: 'held', reason: `已有在办优化单：提案 ${record.proposalId}（${record.status}）` }
    }
    const probeId = probeIdOfClass(key)
    for (const ticket of this.deps.rsi.store.tickets.list()) {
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
  archKindSwapOf(candidate: RsiCandidate): StillLiveVerdict | undefined {
    const snapshotAt = candidate.snapshotAt
    if (snapshotAt === undefined || weekOfArch(candidate.fingerprint) === undefined) return undefined
    const landings = landingsOf(candidate.suggestedPath)
    if (!landings.length) return undefined
    const other = (row: { fingerprint: string; snapshotAt?: string }): boolean => row.fingerprint !== candidate.fingerprint
      && this.deps.sameSnapshot(row, candidate.fingerprint, snapshotAt) === true
    const overlap = (text: string): boolean => landingOverlap(landings, landingsOf(text))
    for (const record of this.deps.rsi.store.maintenance.rsiBatches.list()) {
      const hit = record.paths.find(path => other(path) && overlap(path.suggestedPath))
      if (!hit) continue
      if (record.status === 'rejected') return { state: 'held',
        reason: `同一快照 ${snapshotAt} 下同目标已被驳回：评估单 ${record.batchId} 的 ${hit.fingerprint}（换 kind 不换快照，不重复立项）` }
      const linked = record.ticketId ? this.deps.rsi.store.tickets.get(record.ticketId) : undefined
      if (linked?.ended) return { state: 'held',
        reason: `同一快照 ${snapshotAt} 下同目标的变更已落地：评估单 ${record.batchId} 的 ${hit.fingerprint}（工单 ${linked.id} 结束于 ${linked.ended.at}）` }
    }
    for (const record of this.deps.records()) {
      if (!other(record) || !overlap(record.target)) continue
      if (record.status === 'dismissed') return { state: 'held', reason: `同一快照 ${snapshotAt} 下同目标已被驳回：提案 ${record.proposalId}` }
      const landed = record.appliedAt ?? (record.ticketId ? this.deps.rsi.store.tickets.get(record.ticketId)?.ended?.at : undefined)
      if (landed) return { state: 'held',
        reason: `同一快照 ${snapshotAt} 下同目标的变更已落地：提案 ${record.proposalId}（${record.ticketId ?? '无工单'}，${landed}）` }
    }
    return undefined
  }
}
