/**
 * The dynamic RSI schedule: the cadence trigger, the spike debounce, anomaly-spike detection and the class-level paths
 * a spike contributes, extracted from `engine.ts` as a composition delegate of `Rsi`.
 */
import { maintenanceTicket } from '../../core/index.ts'
import { KV, type MaintenanceRsiCycle, type MaintenanceSpike } from '../../kv.ts'
import type { MaintenanceOptimizationPath, MaintenanceProbeFinding, MaintenanceSeverity, MaintenanceSheetView } from '../../app/views/maintenance.ts'
import { REWORK_RATE, RSI_ACTIVE_BATCH, RSI_ACTIVE_MIN_GAP_MS, RSI_IDLE_MAX_MS, RSI_MERGE_INTERVAL_MS, RSI_SPIKE_DEBOUNCE_MS, RSI_SPIKE_MIN_INSTANCES, RSI_SPIKE_TICKETS, RSI_SPIKE_WINDOW_MS } from '../thresholds.ts'
import { share } from '../summary.ts'
import { classKeyOf, classOfFingerprint, probeIdOfClass } from './paths.ts'
import type { RsiHost, RsiSpike, RsiTrigger } from './types.ts'

/** Where a spiking cause class would land: the probe class to the code that owns it. */
const SPIKE_TARGET: Record<string, string> = {
  'session.stale-ticket': '执行体派工与租约（src/executor/dsh.ts、src/core/assignments.ts）',
  'session.dead-hold': 'hold 判据与唤醒（src/core/stage.ts、src/executor/dsh.ts）',
  'session.leftover-archive': '会话归档与残留清理（src/executor/dsh.ts）',
  'channel.injected-block': '会话注入过滤（src/sources/session.ts）',
  'rework.rate': '复核报告门槛与 worker 报告纪律（src/app/sessions.ts 的 reviewPrompt、prompts/work.md）',
}

/** What the dynamic schedule reads from and asks of its `Rsi` owner. */
export interface RsiScheduleHost {
  readonly rsi: RsiHost
  cycleState(): MaintenanceRsiCycle
  completed(): number
}

/** The dynamic trigger and anomaly-spike detection, owned by `Rsi`. */
export class RsiSchedule {
  constructor(private readonly deps: RsiScheduleHost) {}

  /**
   * The dynamic schedule's decision at one moment: spikes first (the architecture's "do not wait" case), then the
   * active cadence, then the idle floor and its 24-hour bound. It reads the persisted anchor and the ticket table and
   * writes nothing; `merge` records the debounce and advances the anchor once it actually runs.
   */
  triggerOf(now: Date, pending: readonly MaintenanceSheetView[]): RsiTrigger {
    const state = this.deps.cycleState()
    const spikes = this.spikesOf(now)
    if (spikes.length && this.spikeNotDebounced(spikes, now)) return { due: true, reason: 'spike', spikes }
    const since = state.lastMergedAt ?? pending[0]?.startedAt
    if (since === undefined) return { due: false }
    const elapsed = now.getTime() - Date.parse(since)
    if (!Number.isFinite(elapsed)) return { due: false }
    const completed = this.deps.completed()
    if (completed - (state.lastCompleted ?? completed) >= RSI_ACTIVE_BATCH && elapsed >= RSI_ACTIVE_MIN_GAP_MS) return { due: true, reason: 'active' }
    if (pending.length && elapsed >= RSI_MERGE_INTERVAL_MS) return { due: true, reason: 'idle' }
    if (elapsed >= RSI_IDLE_MAX_MS) return { due: true, reason: 'max' }
    return { due: false }
  }

  /** Whether the spike's class set is past its 30-minute debounce: the same set inside it does not trigger again. */
  spikeNotDebounced(spikes: readonly RsiSpike[], now: Date): boolean {
    const last = this.deps.rsi.store.get<MaintenanceSpike>(KV.maintenance.spike)
    if (!last || now.getTime() - Date.parse(last.at) >= RSI_SPIKE_DEBOUNCE_MS) return true
    const keys = spikes.map(spike => spike.key).sort()
    return keys.length !== last.keys.length || keys.some((key, index) => key !== last.keys[index])
  }

  /**
   * The anomaly spikes of the moment (卷宗 §4.1): one cause class that hit ≥3 different instances inside the last 24
   * hours while its newest round is still a mismatch, or a rework rate over the last tickets at or above
   * `REWORK_RATE`. Instance ids are only counted here - the path it produces is class-level.
   */
  spikesOf(now: Date): RsiSpike[] {
    const hits = new Map<string, { ids: Set<string>; at: string; evidence: string }>()
    const latest = new Map<string, MaintenanceSeverity>()
    const latestByProbe = new Map<string, MaintenanceProbeFinding[]>()
    const rounds = [...this.deps.rsi.store.maintenance.inspections.list()].sort((left, right) => Date.parse(right.at ?? '') - Date.parse(left.at ?? ''))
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
  reworkSpike(): RsiSpike | undefined {
    const ended = this.deps.rsi.store.tickets.list().filter(ticket => ticket.ended && !maintenanceTicket(ticket))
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
  spikePaths(spikes: readonly RsiSpike[]): MaintenanceOptimizationPath[] {
    return spikes.map(spike => {
      const probeId = probeIdOfClass(spike.key)
      const area = spike.key.startsWith('probe:') ? spike.key.slice('probe:'.length).split(':')[0]! : spike.key.split(':')[0]!
      return { fingerprint: spike.key, area,
        symptom: `${spike.key} 近 ${RSI_SPIKE_WINDOW_MS / 3_600_000} 小时跨 ${spike.instances} 个不同实例复发（最新一轮仍是 mismatch）`,
        evidence: `异常突增：${spike.instances} 个不同实例在滑动窗口内命中（最近 ${spike.at}）；最近一手证据：${spike.evidence}`,
        suggestedPath: SPIKE_TARGET[probeId] ?? 'src/maintenance/inspector.ts 的探针判据', severity: 'mismatch' }
    })
  }
}
