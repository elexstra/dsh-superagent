/**
 * The maintenance service: one composition of the inspection probes, the repair bridge and the RSI loop, driven by the
 * pass cycle (every `MAINTENANCE_INTERVAL_MS`, configurable) and by the management routes (inspect now, evaluate,
 * dispatch or dismiss a proposal).
 *
 * Every round stores exactly one inspection sheet - the structured record of what it scanned, what it found and which
 * optimization paths it identified - and the 30-minute anchor lives in the Store (`KV.maintenance.schedule`), so a
 * reload or a host restart neither resets the countdown nor loses an overdue round. A sheet ends in one of two
 * terminal states: `completed` when every probe was healthy and nothing needed repair, `repair_dispatched` when the
 * round found something for the repair layer; either way its structured data is archived (`archivedAt`) at once, so the
 * 12-hour RSI reads healthy baselines and historical anomalies from the same data set. A probe or bridge error is
 * logged on the sheet and never stops the sheet from being stored or the RSI cycle from running after it.
 *
 * Everything it reads is the Store or a file through the injected seams; it writes only the maintenance tables in
 * `orchestrator.sqlite`, the bridge's KV records, and the effects a maintenance ticket or a relay already owns. It never
 * writes to the host's logs or to the workspace, and it stops cleanly: `stop` refuses new rounds and waits for the one
 * in flight.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { followupPool, liveMaintenance, type Engine, type ReceiveResult, type Ticket, type Trigger } from '../core/index.ts'
import type { Machine } from '../deployment.ts'
import { LIMITS } from '../limits.ts'
import type { Settings } from '../policy.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import type { ViewHost } from '../app/views/records.ts'
import type { MaintenanceCycleView, MaintenanceFastRound, MaintenanceFastRounds, MaintenanceInspectionView, MaintenanceMetricDay,
  MaintenanceOptimizationPath, MaintenanceProbeFinding, MaintenanceProposalView, MaintenanceRsiBatchView, MaintenanceSheetStatus,
  MaintenanceSheetView, MaintenanceStallCheck, MaintenanceView } from '../app/views/maintenance.ts'
import { FAST_ROUND_LIMITS, maintenanceView, trimFastRounds } from '../app/views/maintenance.ts'
import type { Store } from '../app/store.ts'
import type { Sessions } from '../app/sessions.ts'
import type { MainPresetMigration, MainSessionPreset } from '../app/sessions.ts'
import type { PrefixMeasure, PrefixRole } from '../app/tax.ts'
import { KV, record, type MaintenanceRoundStages, type MaintenanceRsiCycle, type MaintenanceSchedule } from '../kv.ts'
import { healthOf, inspect, reverify, PROBES, type FileAccess, type InspectorDeps, type Probe } from './inspector.ts'
import { liveModuleLines, refreshArchitecture, type ArchSources } from './architecture.ts'
import { RepairBridge, type RepairOutcome } from './repair-bridge.ts'
import { Rsi, archivedSheet, riskOfPath, type RsiReviewRequest } from './rsi.ts'
import { KERNEL_COMPONENT, priorityScoreOf } from './rsi/paths.ts'
import type { RsiRecord } from './rsi/types.ts'
import { higherRisk, intakeSavingsOf, INTAKE_SPOOL_DIR, INTAKE_SPOOL_MAX_BYTES, INTAKE_SPOOL_POLL_MS, INTAKE_SPOOL_RECEIPT_TTL_MS,
  ProposalSubmissionSchema, proposalSubmissionResponse, proposalTrigger, proposalTriggerId, repoClassOf, savingsTargetOf,
  type AtomicProposal, type ProposalOrigin, type ProposalSubmission, type ProposalSubmissionResult } from './proposal.ts'
import { recordMetrics, recordRoundPerf, windowMetrics, type MaintenanceEvent, type PerfSources } from './telemetry.ts'
import { yieldTo } from './scheduling.ts'
import { share, SEVERITY_RANK } from './summary.ts'
import { FOLLOWUP_BACKLOG, HOLD_HOTSPOT, REVIEW_RETURN_RATE, REWORK_RATE, RSI_BATCH_SHEETS, RSI_MERGE_INTERVAL_MS, RSI_MIN_SAMPLES,
  TAX_PRESSURE } from './thresholds.ts'

/** The scheduled inspection period: every 15 minutes unless the host configures another (架构 §3.1 慢通道). */
export const MAINTENANCE_INTERVAL_MS = 15 * 60 * 1000
/** The debounce before a fast round runs: 8 seconds, inside the architecture's 5-15s (架构 §3.1 快通道). */
export const FAST_DEBOUNCE_MS = 8_000
/**
 * The probes a fast round runs: what a runtime event can change right now (a fake hold, a flow error, a config or
 * deployment drift, an outbox failure). Time-only anomalies - a ticket silent for hours, database size, static prefix,
 * the follow-up pool - stay on the slow round, which is the only one that judges pure time passing.
 */
export const FAST_PROBES: readonly string[] = ['config.lib-ledger', 'config.settings-drift', 'session.dead-hold',
  'session.leftover-archive', 'channel.outbox', 'channel.front-contract-duplicate', 'channel.injected-block', 'flow.process-error']
/**
 * The fast-round projection's KV key (see `MaintenanceFastRounds`). It is spelled here rather than in `KV.maintenance`
 * because this ticket's write domain is the maintenance service; `record` is the exported way to type a key outside
 * the central table (src/kv.ts:19). A store write is a plain SQLite upsert and emits no domain event (src/app/store.ts:215),
 * so writing the projection cannot re-enter `onEvent`.
 */
export const FAST_ROUNDS = record<MaintenanceFastRounds>('maintenance-fast-rounds')
/** Everything the service reads: the runtime's own pieces, injected so tests run it without a host. */
export interface MaintenanceHost {
  readonly store: Store
  /** The Engine entry points the maintenance surface uses: appending evidence to a repair ticket it does not own. */
  readonly engine: Pick<Engine, 'note'>
  readonly sessions: Pick<Sessions, 'relay' | 'executorSessions' | 'liveSessions'>
  /**
   * Delivers a review package to the front-hall main conversation (the person's Session) instead of the orchestrator's
   * main Session; absent relays to the main Session, which is the pre-2026-12-20 behaviour.
   */
  readonly front?: (requestId: string, text: string) => void
  /**
   * Injects one internal Trigger into the main pipeline (`Passes.receive`): the scheduling layer's formal entry for an
   * RSI assessment (2026-12-20, 卷宗 §2.4.3). Absent keeps the text relay of an older host.
   */
  readonly receive?: (trigger: Trigger) => ReceiveResult
  readonly settings: () => Settings
  /** The Source registry behind the settings; the front-contract probe resolves `replySessionId` through it. Absent skips that probe. */
  readonly sources?: Pick<SourceRegistry, 'instance'>
  readonly machine: Pick<Machine, 'stateDir'>
  /** Builds the view host the maintenance ticket list needs. */
  readonly views: () => ViewHost
  readonly profileDir?: string
  readonly sharedDir?: string
  /** Extra component roots for the architecture scan (neutral config `archComponentRoots`). */
  readonly archComponentRoots?: readonly string[]
  /** Component name or path exclusion patterns for the architecture scan (`archExcludePatterns`). */
  readonly archExcludePatterns?: readonly string[]
  /** Optional neutral component catalog file for the architecture scan (`archCatalogPath`). */
  readonly archCatalogPath?: string
  /** Optional archived-bundle directory for the unused-bundle inventory (`archBundleArchiveDir`). */
  readonly archBundleArchiveDir?: string
  /** Where the RSI bottleneck targets file is exported; empty means the default under the state directory. */
  readonly rsiTargetsExportPath?: string
  /** Runtime performance readings for the telemetry row; absent measures process memory and the Store's own DB size. */
  readonly perf?: () => Partial<PerfSources>
  readonly tax?: () => Record<PrefixRole, PrefixMeasure>
  /** Inspection period in milliseconds; defaults to `MAINTENANCE_INTERVAL_MS`. */
  readonly intervalMs?: number
  /** Debounce before an event-driven fast round; defaults to `FAST_DEBOUNCE_MS` (5-15s per 架构 §3.1). */
  readonly fastDebounceMs?: number
  /** Poll interval for the loopback intake spool; defaults to `INTAKE_SPOOL_POLL_MS`. */
  readonly intakeSpoolMs?: number
  /** Completed tickets between two RSI evaluations; defaults to `RSI_BATCH_SIZE`. */
  readonly rsiBatchSize?: number
  /** Sheets merged into one RSI batch; defaults to `RSI_BATCH_SHEETS`. */
  readonly sheetBatchSize?: number
  /** Silence after which an open ticket counts as stalled; the inspector defaults to two hours. */
  readonly staleMs?: number
  /** Whether processing is paused, which suspends the stall judgement. */
  readonly paused?: () => boolean
  /** The main Session's preset generation for the retired-preset probe; absent skips that probe. */
  readonly mainPreset?: () => Promise<MainSessionPreset | undefined>
  /** One attempt to re-bind the main Session to the current generation of its recorded preset; absent skips the repair. */
  readonly migrateMainPreset?: () => Promise<MainPresetMigration>
  /** Records the migration report in the host log (the round's sheet does not carry it). */
  readonly log?: (message: string) => void
  /** The probes a round runs; absent runs every built-in probe. A fast round or a test injects a subset. */
  readonly probes?: readonly Probe[]
  readonly files?: Partial<FileAccess>
  /**
   * One module's current line count, read synchronously: the live recheck of a weekly arch path before it is proposed.
   * Defaults to reading the machine under `sharedDir` / `profileDir` / the process directory; a test injects a map.
   */
  readonly fileLines?: (path: string) => number | undefined
  /**
   * The host's read-only runtime events (tool results, model turns, compactions, skill calls), the shape
   * `MaintenanceEvent` fixes: the dimension telemetry folds them in by KV cursor, so each one counts once. No host
   * wires it yet - `Runtime` passes no event source - so an absent seam leaves the event-only metrics absent rather
   * than reading 0 (the minimal wiring is written up in REPORT-phase2.md).
   */
  readonly events?: () => readonly MaintenanceEvent[] | Promise<readonly MaintenanceEvent[]>
  readonly now?: () => Date
  readonly closing: () => boolean
  /** Receives a failed round's error without failing the pass that ran it. */
  readonly report?: (error: unknown) => void
}

/** The probes whose findings are the flow-stall section of a sheet. */
const STALL_PROBES: ReadonlySet<string> = new Set(['session.stale-ticket', 'session.dead-hold'])
/** Where a probe's problem is best fixed, by its category: the sheet names a real landing for each path. */
const SUGGESTED_PATH: Record<string, string> = { config: 'profile 的 cordis.yml 与部署台账（scripts/deploy-lib.mjs）',
  session: 'src/core/tickets.ts 与 src/executor/dsh.ts 的会话续接', channel: 'src/app/outbox.ts 与来源适配',
  budget: 'src/limits.ts 与提示词分段', flow: 'src/core/tickets.ts 的尾巴聚合与准入' }
const message = (error: unknown): string => error instanceof Error ? `${error.name}: ${error.message}` : String(error)

/** Bytes of the Store's SQLite database plus its WAL file under `stateDir`; undefined when neither file exists yet. */
function stateDbBytes(stateDir: string): number | undefined {
  let total = 0, found = false
  for (const name of ['orchestrator.sqlite', 'orchestrator.sqlite-wal']) {
    try { total += statSync(join(stateDir, name)).size; found = true } catch { /* A missing WAL is the normal case before the first write. */ }
  }
  return found ? total : undefined
}

/**
 * The flow-stall section of a sheet: how many open tickets and holds the round scanned, how many stall findings it
 * saw, which tickets the repair layer woke or linked a repair ticket to, and which stuck fingerprints stayed
 * unresolved. A fingerprint names the ticket it belongs to, so a wake of that ticket resolves it; a repair request
 * carries the fingerprint itself, so a sent request resolves it too.
 */
export function stallCheckOf(tickets: readonly Ticket[], findings: readonly MaintenanceProbeFinding[], repair: RepairOutcome): MaintenanceStallCheck {
  const open = tickets.filter(ticket => !ticket.ended)
  const stuck = findings.filter(item => STALL_PROBES.has(item.probeId) && item.severity === 'mismatch')
  const woken = repair.woken
  const handled = [...woken, ...repair.linked]
  return { scanned: open.length, holds: open.filter(ticket => ticket.hold).length, stuck: stuck.length, woken, repairs: [...repair.linked],
    unresolved: stuck.filter(item => !handled.some(id => item.fingerprint.includes(id))
      && !repair.requested.some(id => id.includes(item.fingerprint)))
      .map(item => ({ fingerprint: item.fingerprint, probeId: item.probeId, summary: item.summary })) }
}

/**
 * What the per-round optimization-path collection reads: this round's findings and tickets, the telemetry and the
 * moment. The round's own duration and the reload counters are raw observations of the sheet (durationMs) and the
 * telemetry row; the 24-to-1 cycle judges them once (`Rsi`), so they are not judged again here.
 */
export interface OptimizationInput {
  findings: readonly MaintenanceProbeFinding[]
  tickets: readonly Ticket[]
  days: readonly MaintenanceMetricDay[]
  now: number
}

/**
 * The optimization paths one 30-minute window identified: probe findings that are not ok, review returns, rework,
 * static-tax pressure, tail backlog and hold hotspots. They carry a stable fingerprint, so the 12-hour merge counts
 * how often each recurred instead of listing the same symptom 24 times.
 */
export function optimizationPathsOf(input: OptimizationInput): MaintenanceOptimizationPath[] {
  const paths: MaintenanceOptimizationPath[] = []
  const push = (path: MaintenanceOptimizationPath): void => {
    const existing = paths.find(item => item.fingerprint === path.fingerprint)
    if (!existing) { paths.push(path); return }
    if (SEVERITY_RANK[path.severity] > SEVERITY_RANK[existing.severity]) existing.severity = path.severity
    if (!existing.evidence.includes(path.evidence)) existing.evidence = `${existing.evidence}；${path.evidence}`
  }
  for (const finding of input.findings) {
    if (finding.severity === 'ok') continue
    push({ fingerprint: `probe:${finding.fingerprint}`, area: finding.category, symptom: finding.summary, evidence: finding.evidence,
      suggestedPath: SUGGESTED_PATH[finding.category] ?? 'src/maintenance/inspector.ts', severity: finding.severity })
  }
  const window = windowMetrics(input.days, 7, input.now)
  const returned = window['reviews.returned'] ?? 0, passed = window['reviews.passed'] ?? 0
  if (returned + passed >= RSI_MIN_SAMPLES && returned / (returned + passed) >= REVIEW_RETURN_RATE) {
    push({ fingerprint: 'telemetry:review-returns', area: 'review', symptom: `近 7 日复核打回率 ${share(returned / (returned + passed))}`,
      evidence: `reviews.returned=${returned}、reviews.passed=${passed}（分母下限 ${RSI_MIN_SAMPLES}，阈值 ${share(REVIEW_RETURN_RATE)}）`,
      suggestedPath: 'src/app/sessions.ts 的 reviewPrompt 与 prompts/work.md', severity: 'warn' })
  }
  const completed = window['tickets.completed'] ?? 0, rework = window['tickets.rework'] ?? 0
  if (completed > 0 && rework / completed >= REWORK_RATE) {
    push({ fingerprint: 'telemetry:rework', area: 'flow', symptom: `近 7 日重做率 ${share(rework / completed)}`,
      evidence: `tickets.rework=${rework}、tickets.completed=${completed}（阈值 ${share(REWORK_RATE)}）`,
      suggestedPath: 'src/core/tickets.ts 的复核退回与重开路径', severity: 'warn' })
  }
  for (const role of Object.keys(LIMITS.staticPrefix) as PrefixRole[]) {
    const limit = LIMITS.staticPrefix[role]
    const chars = window[`tax.${role}Chars`] ?? 0, bytes = window[`tax.${role}Bytes`] ?? 0
    const ratio = Math.max(limit.chars ? chars / limit.chars : 0, limit.bytes ? bytes / limit.bytes : 0)
    if (ratio < TAX_PRESSURE) continue
    push({ fingerprint: `tax:pressure:${role}`, area: 'budget', symptom: `${role} 静态税已占上限 ${share(ratio)}`,
      evidence: `${role} ${chars}/${limit.chars} 字符、${bytes}/${limit.bytes} 字节（阈值 ${share(TAX_PRESSURE)}）`,
      suggestedPath: 'src/limits.ts 与对应角色的提示词分段', severity: ratio >= 1 ? 'mismatch' : 'warn' })
  }
  const pool = followupPool(input.tickets).length
  if (pool >= FOLLOWUP_BACKLOG) {
    push({ fingerprint: 'followup:backlog', area: 'flow', symptom: `尾巴池积压 ${pool} 条未接`,
      evidence: `followup.pool=${pool}（阈值 ${FOLLOWUP_BACKLOG}）`, suggestedPath: 'src/core/tickets.ts 的 aggregateFollowups', severity: 'warn' })
  }
  const open = input.tickets.filter(ticket => !ticket.ended)
  const holds = open.filter(ticket => ticket.hold)
  if (holds.length >= HOLD_HOTSPOT) {
    push({ fingerprint: 'stall:hold-hotspot', area: 'session', symptom: `在办单里 ${holds.length} 张挂起`,
      evidence: `hold 单：${holds.slice(0, 10).map(ticket => `${ticket.id}（${ticket.hold?.reason ?? '无理由'}，${ticket.hold?.at ?? '无时间'}）`).join('；')}（阈值 ${HOLD_HOTSPOT}）`,
      suggestedPath: 'src/core/tickets.ts 的 hold 与 src/executor/dsh.ts 的 resume', severity: holds.length >= HOLD_HOTSPOT * 2 ? 'mismatch' : 'warn' })
  }
  return paths
}

/**
 * Owns the maintenance loop of one Runtime: it runs inspections, follows their mismatches through the repair
 * bridge, and keeps the RSI proposal ledger. `Runtime` constructs one and hangs it on the pass cycle; management
 * routes call `inspect`, `evaluate`, `dispatch` and `dismiss` directly.
 */
export class Maintenance {
  readonly rsi: Rsi
  private readonly bridge: RepairBridge
  private running?: Promise<MaintenanceInspectionView>
  /** The persisted 30-minute anchor in epoch ms: the last round's start and when the next one is due. */
  private anchor: { lastRunAt: number; nextRunAt: number }
  private stopped = false
  /** The pending fast-channel debounce, if any. */
  private fastTimer?: ReturnType<typeof setTimeout>
  /** Periodic poller for `<stateDir>/intake-spool/pending`. */
  private spoolTimer?: ReturnType<typeof setInterval>
  /** The reasons a fast round was requested since it last ran: a burst collapses into one round. */
  private readonly fastReasons = new Set<string>()
  /** Whether this installation already had state when the service was built: a reload or restart, not a first boot. */
  private readonly resumed: boolean
  constructor(private readonly host: MaintenanceHost) {
    const now = () => this.host.now?.() ?? new Date()
    this.bridge = new RepairBridge({ store: host.store, now,
      engine: { note: (ticketId, text) => host.engine.note(ticketId, text) },
      relay: (requestId, text) => host.sessions.relay(requestId, text) })
    this.rsi = new Rsi({ store: host.store, now, relay: (requestId, text) => host.sessions.relay(requestId, text),
      ...host.front === undefined ? {} : { front: (requestId: string, text: string) => host.front?.(requestId, text) },
      ...host.receive === undefined ? {} : { receive: (trigger: Trigger) => host.receive?.(trigger) },
      ...host.rsiBatchSize === undefined ? {} : { batchSize: host.rsiBatchSize },
      ...host.sheetBatchSize === undefined ? {} : { sheetBatchSize: host.sheetBatchSize },
      ...host.staleMs === undefined ? {} : { staleMs: host.staleMs },
      // 第七维的落单前实时复核：同步读一行模块的真实行数（门禁也可能从同步的 reconcileStale 走到），
      // 快照可疑时重扫一次并写回 KV，Rsi 自己保证同一份快照只扫一次。
      fileLines: path => this.host.fileLines ? this.host.fileLines(path) : liveModuleLines(path, this.archRoots()),
      ...host.rsiTargetsExportPath ? { exportTargetsPath: host.rsiTargetsExportPath } : {},
      stateDir: host.machine.stateDir,
      rescanArchitecture: async () => {
        const sources = this.archScanSources()
        return sources === undefined ? undefined : await refreshArchitecture(this.host.store, sources)
      },
      // The stale filter and the stall probe judge liveness the same way: only a readable live set with a known
      // executor list may call a ticket worked; a miss keeps the Assignment judgement.
      executorLive: ticketId => {
        const live = host.sessions.liveSessions()
        return live !== undefined && host.sessions.executorSessions(ticketId).some(id => live.has(id))
      } })
    // Read before `readAnchor` writes a fresh schedule: a persisted anchor is what makes this a reload.
    this.resumed = host.store.get(KV.maintenance.schedule) !== undefined
    this.anchor = this.readAnchor()
  }

  private interval(): number { return this.host.intervalMs ?? MAINTENANCE_INTERVAL_MS }
  /** The clock the loop judges time by: the injected one in tests, the system one otherwise. */
  private now(): Date { return this.host.now?.() ?? new Date() }
  /** Writes the schedule record: the one place the cadence is persisted. */
  private writeSchedule(anchor: { lastRunAt: number; nextRunAt: number }): void {
    const record: MaintenanceSchedule = { lastRunAt: new Date(anchor.lastRunAt).toISOString(), nextRunAt: new Date(anchor.nextRunAt).toISOString() }
    this.host.store.set(KV.maintenance.schedule, record)
  }
  /** Reads the anchor back after a reload, reconciling it with the latest stored round (the newest wins). */
  private readAnchor(): { lastRunAt: number; nextRunAt: number } {
    const saved = this.host.store.get(KV.maintenance.schedule)
    const stamps = [saved?.lastRunAt, this.host.store.maintenance.inspections.latest()?.at]
      .flatMap(at => at === undefined ? [] : [Date.parse(at)]).filter(Number.isFinite)
    const now = this.now().getTime()
    const lastRunAt = stamps.length ? Math.max(...stamps) : now
    const storedNext = saved?.nextRunAt === undefined ? Number.NaN : Date.parse(saved.nextRunAt)
    // A stored next time already behind the last round means the round ran but the write was lost: one interval after it.
    const nextRunAt = Number.isFinite(storedNext) && storedNext >= lastRunAt ? storedNext : lastRunAt + this.interval()
    const anchor = { lastRunAt, nextRunAt }
    // A fresh database starts the first interval now: writing it immediately is what keeps a reload from resetting it.
    if (saved === undefined) this.writeSchedule(anchor)
    return anchor
  }
  /** Moves the anchor after a round (scheduled or manual): the next round is one interval after it. */
  private advanceAnchor(at: number): void {
    this.anchor = { lastRunAt: at, nextRunAt: at + this.interval() }
    this.writeSchedule(this.anchor)
  }

  /**
   * Feeds one runtime event to the fast channel (架构 §3.1): a burst of events collapses into one round after
   * `fastDebounceMs` (8 seconds by default). The round never moves the slow anchor.
   */
  onEvent(reason: string): void {
    if (this.stopped || this.host.closing()) return
    this.fastReasons.add(reason)
    if (this.fastTimer !== undefined) return
    this.fastTimer = setTimeout(() => { this.fastTimer = undefined; void this.fast() }, this.host.fastDebounceMs ?? FAST_DEBOUNCE_MS)
    this.fastTimer.unref?.()
  }

  /**
   * Called by the Runtime once it finished loading: an installation that already had a persisted anchor was reloaded or
   * restarted, so one fast round follows. Also activates the loopback file-spool intake poller so local CLI scripts can
   * submit validated atomic proposals even when desktop browser HTTP access is disabled.
   */
  onStart(): void {
    if (this.resumed) this.onEvent('plugin-reload')
    this.drainIntakeSpool()
    if (this.spoolTimer === undefined && !this.stopped && !this.host.closing()) {
      this.spoolTimer = setInterval(() => { this.drainIntakeSpool() }, this.host.intakeSpoolMs ?? INTAKE_SPOOL_POLL_MS)
      this.spoolTimer.unref?.()
    }
  }

  /**
   * One fast round: the event-driven probe subset with repair, written nowhere - no sheet, no metric row, no RSI cycle
   * and no anchor move. It waits for a slow round in flight instead of joining it, so the events are still followed by
   * a round of their own.
   */
  private async fast(): Promise<void> {
    const reasons = [...this.fastReasons]
    this.fastReasons.clear()
    if (this.stopped || this.host.closing()) return
    if (this.running) {
      try { await this.running } catch { /* A failed slow round is already reported; the fast round still runs. */ }
      if (this.stopped || this.host.closing()) return
    }
    // The fast round writes no sheet: the host log is where its trigger is recorded, and its bounded projection
    // (`FAST_ROUNDS`) is what the panel reads.
    this.host.log?.(`fast maintenance round (${reasons.join(',') || 'timer'})`)
    try { await this.inspect({ autoRepair: true, trigger: 'scheduled', fast: true, reasons }) } catch (error) { this.host.report?.(error) }
  }

  /**
   * Runs one inspection now, or joins the one in flight. Stores the round (sheet, probe findings, overall health, next
   * time) and follows it through the repair bridge. The round also advances the 15-minute anchor, so a manual
   * inspection is a scheduled one for the next interval.
   * @param options.autoRepair - false only observes: no maintenance ticket is opened and no cool-down is written.
   * @param options.trigger - 'scheduled' for the pass cycle, 'manual' (the default) for the management route.
   * @param options.fast - a fast-channel round: targeted probes, no sheet or metric row, anchor untouched (see `fast`).
   * @param options.reasons - the runtime events that requested a fast round; recorded in its bounded projection.
   */
  inspect(options: { autoRepair?: boolean; trigger?: 'scheduled' | 'manual'; fast?: boolean; reasons?: readonly string[] } = {}): Promise<MaintenanceInspectionView> {
    if (this.stopped || this.host.closing()) return Promise.resolve(this.host.store.maintenance.inspections.latest() ?? { health: 'ok', findings: [] })
    if (!this.running) this.running = this.run({ ...options, trigger: options.trigger ?? 'manual' }).finally(() => { this.running = undefined })
    return this.running
  }

  /** The pass-cycle hook: runs a round when the anchor is due (including an overdue one from before a restart), and nothing otherwise. */
  async due(): Promise<void> {
    this.drainIntakeSpool()
    // Settle dispatched RSI proposals whose triggers Eval already ignored or routed before judging pending reviews.
    this.rsi.reconcileDispatched()
    // A pending assessment whose paths all went stale is settled first: it must not keep the front hall reminded
    // about evidence that no longer exists. The reminder is checked on every pass, with or without a new round.
    this.rsi.reconcileStale()
    this.rsi.remind()
    if (this.stopped || this.host.closing() || this.running) return
    if (this.now().getTime() < this.anchor.nextRunAt) return
    try {
      await this.inspect({ autoRepair: true, trigger: 'scheduled' })
      // The RSI loop rides the same pass: its own cadence (daily or every N completed tickets) decides whether it runs.
      await this.rsi.due()
    } catch (error) {
      // A failed round waits for the next interval instead of retrying every pass; the anchor is persisted, so a reload
      // between the two does not retry it early either. A round that already advanced the anchor is not pushed again.
      if (this.now().getTime() >= this.anchor.nextRunAt) this.advanceAnchor(this.now().getTime())
      this.host.report?.(error)
    }
  }

  /**
   * The main Session's preset fact for this round, repairing a stale generation once before it is judged. A Session still
   * bound to a retired generation of its recorded preset is re-mounted onto the current one (the registry re-links an
   * existing binding of its own instance); the migration report goes to the host log, and a successful migration queues
   * one self-check relay so the main Session's routing queue is exercised. A failed or postponed attempt leaves the
   * probe's own mismatch finding untouched: this never invents a green.
   */
  private async readMainPreset(): Promise<MainSessionPreset | undefined> {
    const first = this.host.mainPreset ? await this.host.mainPreset() : undefined
    if (!first || first.boundParent === undefined || first.currentGeneration === undefined
      || first.boundParent === first.currentGeneration) return first
    const migration = await (this.host.migrateMainPreset?.() ?? Promise.resolve(undefined))
    if (migration === undefined) return first
    this.host.log?.(`main preset migration: ${JSON.stringify(migration)}`)
    const second = this.host.mainPreset ? await this.host.mainPreset() : undefined
    if (migration.migrated) {
      this.host.sessions.relay(`main-preset-migrated:${Date.now()}`,
        '【迁移自检】主会话的 preset 代际已迁到当前代际。这条是中继队列的自检消息：收到即说明路由队列正常，无需派单或改文件。')
    }
    return second ?? first
  }

  /**
   * Everything one probe run reads: the host's seams, the round's ticket snapshot and clock, and optionally the main
   * Session preset. The inspection, the pre-request re-verification and an on-demand re-check share it, so all three
   * judge the same way.
   */
  private probeDeps(tickets: readonly Ticket[], now: Date, mainPreset?: MainSessionPreset, fast = false): InspectorDeps {
    // A fast round runs only the event-driven subset; a slow round runs every probe (or the host's injected set).
    const probes = fast ? (this.host.probes ?? PROBES).filter(probe => FAST_PROBES.includes(probe.id)) : this.host.probes
    return { store: this.host.store, settings: this.host.settings, machine: this.host.machine,
      ...this.host.sources ? { sources: this.host.sources } : {},
      ...this.host.profileDir ? { profileDir: this.host.profileDir } : {}, ...this.host.sharedDir ? { sharedDir: this.host.sharedDir } : {},
      ...this.host.files ? { files: this.host.files } : {}, ...this.host.tax ? { tax: this.host.tax } : {},
      // The dead-hold probe judges a hold's executors by the host's live Session table and the ticket's own Session
      // list, both read from `Sessions`: an unreadable table stays absent, which keeps the Assignment inference.
      liveSessions: () => this.host.sessions.liveSessions(), executorSessions: ticketId => this.host.sessions.executorSessions(ticketId),
      ...this.host.staleMs === undefined ? {} : { staleMs: this.host.staleMs }, ...this.host.paused ? { paused: this.host.paused } : {},
      ...mainPreset === undefined ? {} : { mainPreset }, ...probes ? { probes } : {},
      tickets: () => tickets, now: () => now }
  }

  /**
   * Re-checks one fingerprint on demand, before the orchestrator opens a repair ticket for it (架构 §3.2「派单前实时
   * 复核」): `healed` when the probe no longer reports it, `covered` when a live repair ticket of its class already owns
   * it, `live` otherwise with the fresh finding. It only reads; the caller decides whether to write the problem off.
   */
  async recheck(fingerprint: string): Promise<{ status: 'live' | 'healed' | 'covered'; finding?: MaintenanceProbeFinding }> {
    const record = this.host.store.get(KV.maintenance.mismatch(fingerprint))
    if (!record) return { status: 'healed' }
    const tickets = this.host.store.tickets.list()
    const deps = this.probeDeps(tickets, this.now())
    const probe = (deps.probes ?? PROBES).find(item => item.id === record.probeId)
    if (!probe) return { status: 'live' }
    let fresh: MaintenanceProbeFinding[] = []
    try { fresh = await probe.run(deps, this.now().toISOString()) ?? [] } catch { return { status: 'live' } }
    const again = fresh.find(item => item.fingerprint === fingerprint && item.severity !== 'ok')
    if (!again) return { status: 'healed' }
    return liveMaintenance(tickets, record.code) ? { status: 'covered', finding: again } : { status: 'live', finding: again }
  }

  /**
   * One targeted re-test right after a repair ended (架构 §3.2): re-runs the probe of every fingerprint the bridge just
   * closed and, when it no longer reports, pushes the re-green credential in this round instead of the next inspection.
   */
  private async retest(repair: RepairOutcome): Promise<void> {
    if (!repair.recheck.length) return
    const deps = this.probeDeps(this.host.store.tickets.list(), this.now())
    const byProbe = new Map<string, typeof repair.recheck>()
    for (const item of repair.recheck) byProbe.set(item.probeId, [...byProbe.get(item.probeId) ?? [], item])
    for (const [probeId, group] of byProbe) {
      const probe = (deps.probes ?? PROBES).find(item => item.id === probeId)
      if (!probe) continue
      let fresh: MaintenanceProbeFinding[] = []
      try { fresh = await probe.run(deps, this.now().toISOString()) ?? [] } catch { continue }
      for (const item of group) {
        if (fresh.some(found => found.fingerprint === item.fingerprint && found.severity !== 'ok')) continue
        if (this.bridge.regreenNow(item.fingerprint, item.ticketId)) repair.greened.push(item.ticketId)
      }
    }
  }

  /**
   * The file half of the architecture scan's sources: the deployment's own source and installed plugins when the host
   * knows their directories, the neutral multi-component configuration (extra roots, exclusions, catalog, archive
   * directory), the file seam, and the round's clock. Absent when the host has nothing to read - the arch metrics then
   * stay out of the row instead of reading 0. The live recheck's re-scan uses only this half.
   */
  private archScanSources(): ArchSources | undefined {
    const { sharedDir, profileDir, files, archComponentRoots, archExcludePatterns, archCatalogPath, archBundleArchiveDir } = this.host
    const roots = archComponentRoots ?? []
    if (!sharedDir && !profileDir && !files && !roots.length) return undefined
    return { ...files ? { files } : {}, ...sharedDir ? { sourceDir: join(sharedDir, 'src') } : {},
      ...profileDir ? { pluginDir: profileDir } : {},
      ...roots.length ? { componentRoots: roots } : {},
      ...archExcludePatterns?.length ? { excludePatterns: archExcludePatterns } : {},
      ...archCatalogPath ? { catalogPath: archCatalogPath } : {},
      ...archBundleArchiveDir ? { bundleArchiveDir: archBundleArchiveDir } : {}, now: this.now() }
  }

  /**
   * The architecture scan's sources for this round: the file half plus the thread table and the latest measured round
   * time (the live readings of the row).
   */
  private archSources(): ArchSources | undefined {
    const sources = this.archScanSources()
    if (!sources) return undefined
    const roundMs = this.host.store.maintenance.sheets.latest()?.durationMs
    return { ...sources, threads: this.host.store.threads.list(), ...roundMs === undefined ? {} : { roundMs } }
  }

  /**
   * The round's performance readings for the telemetry row: the process memory sampled here, the Store's own database
   * size (main file plus WAL, derived from the host's state directory), and anything the host injects. `reloadMs` is
   * not sampled here: it is the KV record the Runtime writes when it reaches ready.
   */
  private perfSources(): PerfSources {
    const injected = this.host.perf?.() ?? {}
    const memory = process.memoryUsage()
    const bytes = stateDbBytes(this.host.machine.stateDir)
    return { rssMb: memory.rss / (1024 * 1024), heapUsedMb: memory.heapUsed / (1024 * 1024),
      ...bytes === undefined ? {} : { dbSizeMb: bytes / (1024 * 1024) }, ...injected }
  }

  /** Where a stored module path may live when it is relative: the configured component roots, the scan roots, then the process directory. */
  private archRoots(): string[] {
    const { sharedDir, profileDir, archComponentRoots } = this.host
    return [...archComponentRoots ?? [], ...sharedDir ? [sharedDir] : [], ...profileDir ? [profileDir] : [], process.cwd()]
  }

  private async run(options: { autoRepair?: boolean; trigger: 'scheduled' | 'manual'; fast?: boolean; reasons?: readonly string[] }): Promise<MaintenanceInspectionView & { at: string }> {
    const started = this.now()
    const fast = options.fast === true
    const errors: string[] = []
    // The stage timings of a slow round (`perf.*` attribution): measured here and stored with the round's sample.
    const stages: MaintenanceRoundStages = {}
    // One ticket table for the whole round: the roll-up, every probe and the bridge judge the same moment instead of
    // re-reading and re-parsing the table once each.
    const tickets = this.host.store.tickets.list()
    // A fast round writes no metric row: it is not a cadence tick, and the day's roll-up belongs to the slow round.
    if (!fast) {
      const events = this.host.events
      const base = this.archSources()
      // The architecture scan times itself inside the telemetry pass: that reading is this round's archScan stage.
      const arch = base === undefined ? undefined : { ...base, onScanMs: (ms: number) => { stages.archScanMs = ms } }
      const metricsStarted = performance.now()
      try { await recordMetrics(this.host.store, started, { ...this.host.tax ? { tax: this.host.tax } : {}, tickets,
        ...arch ? { arch } : {}, ...events ? { events: await events() } : {}, perf: { ...this.perfSources(), stages } }) }
      catch (error) { errors.push(`遥测失败：${message(error)}`) }
      stages.metricsMs = performance.now() - metricsStarted
      await yieldTo()
    }
    let findings: MaintenanceProbeFinding[] = []
    let healed: ReadonlySet<string> = new Set()
    const probesStarted = performance.now()
    try {
      const mainPreset = await this.readMainPreset()
      const deps = this.probeDeps(tickets, started, mainPreset, fast)
      findings = await inspect(deps)
      // 派单前实时复核（架构 §3.2）：对刚报 mismatch 的指纹重跑定向探针，已自愈的不再发维修请求。
      const verified = await reverify(deps, findings)
      findings = verified.findings
      healed = new Set(verified.healed)
    } catch (error) { errors.push(`探针失败：${message(error)}`) }
    // The probe stage covers the preset read, the probes and the pre-request re-verification.
    if (!fast) stages.inspectProbesMs = performance.now() - probesStarted
    // The inspector isolates a throwing probe into a degraded finding; the sheet keeps it in its errors as well.
    for (const item of findings) if (item.fingerprint.startsWith('probe-error:')) errors.push(`探针 ${item.probeId}：${item.evidence}`)
    await yieldTo()
    // The sheet's id is fixed before the bridge runs: every repair request names its source sheet, and the sheet is
    // stored under the same id afterwards. A fast round stores no sheet, so its requests name no sheet.
    const previous = this.host.store.maintenance.sheets.latest()
    const seq = (previous?.seq ?? 0) + 1
    const sheetId = this.sheetId(started, seq)
    let repair: RepairOutcome = { linked: [], appended: [], cooled: [], greened: [], woken: [], escalated: [], requested: [], closed: [], recheck: [] }
    try { repair = this.bridge.handle(findings, { autoRepair: options.autoRepair, sheetId: fast ? undefined : sheetId, healed }) }
    catch (error) { errors.push(`桥接失败：${message(error)}`) }
    // 修复后即时定向复测（架构 §3.2）：刚结束的维修单不再等下一轮巡检，本轮就复测并在复绿时推关单凭据。
    try { await this.retest(repair) } catch (error) { errors.push(`复测失败：${message(error)}`) }
    // An errored round is never healthy, even when no probe reported anything.
    const probed = healthOf(findings)
    const health = errors.length && probed === 'ok' ? 'warn' : probed
    // 快通道到此为止：不写巡检单与巡检行、不动慢通道锚点、不跑 RSI 周期（架构 §3.1 快慢解耦）。
    // Its bounded projection is the only record the panel gets from it.
    if (fast) {
      this.projectFastRound(started, options.reasons ?? [], findings, repair)
      return { at: started.toISOString(), health, findings }
    }
    const finished = this.now()
    const durationMs = Math.max(0, finished.getTime() - started.getTime())
    // The round's terminal state (架构 §2.3): a round where every probe was healthy and nothing errored is `completed`;
    // one that found an anomaly the repair layer had to take over - or that failed to run a stage - is
    // `repair_dispatched`. Either way the round's structured data is archived now, so the 12-hour RSI reads a complete
    // data set of both healthy baselines and historical anomalies.
    const status: MaintenanceSheetStatus = health === 'ok' && !errors.length ? 'completed' : 'repair_dispatched'
    const repairTicketIds = [...new Set([...repair.linked, ...repair.appended, ...repair.greened])]
    const sheet: MaintenanceSheetView = {
      sheetId, seq, startedAt: started.toISOString(), finishedAt: finished.toISOString(), durationMs,
      trigger: options.trigger, health, status, archivedAt: finished.toISOString(), stallCheck: stallCheckOf(tickets, findings, repair), findings,
      optimizationPaths: optimizationPathsOf({ findings, tickets, days: this.host.store.maintenance.metrics.list(), now: started.getTime() }),
      ...repairTicketIds.length ? { repairTicketIds } : {}, ...repair.requested.length ? { repairRequestIds: repair.requested } : {},
      ...repair.closed.length ? { repairClosedTicketIds: repair.closed } : {}, rsiBatchId: null, errors }
    // The sheet is stored before anything else runs: a probe or bridge error above never loses it.
    this.host.store.maintenance.sheets.add(sheet)
    const record: MaintenanceInspectionView & { at: string } = { at: started.toISOString(), health, findings, sheetId: sheet.sheetId,
      nextAt: new Date(started.getTime() + this.interval()).toISOString() }
    // The legacy round row stays: the recurring-probe RSI rule and the telemetry read the inspection history from it.
    this.host.store.maintenance.inspections.add(record)
    this.advanceAnchor(started.getTime())
    // The RSI cycle runs after the sheet is on disk, so an inspection failure never stops it.
    const rsiStarted = performance.now()
    try { await this.rsi.cycle() } catch (error) { this.host.report?.(error) }
    stages.rsiCycleMs = performance.now() - rsiStarted
    // The round's duration and stage timings become today's rolling distribution (`perf.roundP50Ms` / P90 / samples).
    recordRoundPerf(this.host.store, finished, { durationMs, stages })
    // 每日维护轮结束后导出机器可读的 RSI 瓶颈靶标单（卷宗模块 4）：写失败不影响本轮。
    try { this.rsi.exportTargets() } catch (error) { this.host.log?.(`rsi targets export failed: ${message(error)}`) }
    return record
  }

  /**
   * Appends one fast round to its bounded projection (`FAST_ROUNDS`): the reasons, the non-ok findings capped per round,
   * and the repair counts. It writes no sheet and no metric row; the ring keeps the newest `FAST_ROUND_LIMITS.rounds`
   * entries within `FAST_ROUND_LIMITS.days`, so the record cannot grow with every event.
   */
  private projectFastRound(at: Date, reasons: readonly string[], findings: readonly MaintenanceProbeFinding[], repair: RepairOutcome): void {
    const problems = findings.filter((item): item is MaintenanceProbeFinding & { severity: 'warn' | 'mismatch' } => item.severity !== 'ok')
    const entry: MaintenanceFastRound = { at: at.toISOString(), reasons: reasons.length ? [...reasons] : ['timer'],
      findings: problems.slice(0, FAST_ROUND_LIMITS.findings).map(item => ({ code: item.code, fingerprint: item.fingerprint,
        severity: item.severity })),
      findingsMore: Math.max(0, problems.length - FAST_ROUND_LIMITS.findings),
      repair: { requested: repair.requested.length, woken: repair.woken.length, closed: repair.closed.length,
        recheck: repair.recheck.length } }
    const stored = this.host.store.get(FAST_ROUNDS)
    this.host.store.set(FAST_ROUNDS, { rounds: trimFastRounds([...stored?.rounds ?? [], entry], this.now().getTime()) })
  }

  /** `insp-YYYYMMDD-HHmm` (local time); two rounds in the same minute get the sequence appended. */
  private sheetId(at: Date, seq: number): string {
    const pad = (value: number): string => String(value).padStart(2, '0')
    const base = `insp-${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}`
    return this.host.store.maintenance.sheets.get(base) ? `${base}-${seq}` : base
  }

  /** The inspection page header: the anchor's countdown, the archived sheets, the pending sheets and the next merge. */
  cycleView(): MaintenanceCycleView {
    const state: MaintenanceRsiCycle | undefined = this.host.store.get(KV.maintenance.rsiCycle)
    const pending = this.rsi.pendingSheets()
    // Before the first merge the 12-hour clock of the fallback already runs from the oldest waiting sheet.
    const mergedAt = state?.lastMergedAt ?? pending[0]?.startedAt
    const nextMergeAt = mergedAt === undefined ? undefined : new Date(Date.parse(mergedAt) + RSI_MERGE_INTERVAL_MS).toISOString()
    const active = this.rsi.activeAssessment()
    const awaiting = this.rsi.awaitingReview()
    return { lastRunAt: new Date(this.anchor.lastRunAt).toISOString(), nextRunAt: new Date(this.anchor.nextRunAt).toISOString(),
      pending: pending.length, batchSize: this.rsi.sheetBatchSize(), ...nextMergeAt ? { nextMergeAt } : {},
      ...active ? { activeBatchId: active.batchId } : {},
      archived: this.host.store.maintenance.sheets.list().filter(archivedSheet).length,
      ...awaiting ? { pendingReviewId: awaiting.batchId } : {} }
  }

  /** The `GET maintenance` response: latest inspection, maintenance-only ticket page, telemetry, proposals, sheets and batches. */
  view(offset = 0, limit = 20): MaintenanceView {
    const { store } = this.host
    return maintenanceView(this.host.views(), { inspection: store.maintenance.inspections.latest(), days: store.maintenance.metrics.list(),
      proposals: this.rsi.list(), sheets: store.maintenance.sheets.list(20), cycle: this.cycleView(),
      fastRounds: store.get(FAST_ROUNDS)?.rounds ?? [],
      rsiBatches: store.maintenance.rsiBatches.list(10).map(batch => this.batchView(batch)),
      architecture: store.get(KV.maintenance.architecture), surface: store.get(KV.maintenance.surface) }, offset, limit, this.now().getTime())
  }

  /** A batch as the page shows it: with the ticket its proposal landed in, the observation window and the posterior metrics once verified. */
  private batchView(batch: MaintenanceRsiBatchView): MaintenanceRsiBatchView {
    const proposal = batch.proposalId ? this.host.store.maintenance.proposals.get(batch.proposalId) : undefined
    const ticketId = proposal?.ticketId ?? batch.ticketId
    const ticket = ticketId ? this.host.store.tickets.get(ticketId) : undefined
    return { ...batch, ...proposal?.ticketId ? { ticketId: proposal.ticketId } : {}, ...proposal?.postMetrics ? { postMetrics: proposal.postMetrics } : {},
      ...proposal?.appliedAt ? { appliedAt: proposal.appliedAt } : {}, ...proposal?.windowEnd ? { windowEnd: proposal.windowEnd } : {},
      ...proposal?.verifiedAt ? { verifiedAt: proposal.verifiedAt } : {},
      ...ticket?.ended?.outcome ? { ticketOutcome: ticket.ended.outcome } : {} }
  }

  /**
   * The `POST maintenance/evaluate` response: new proposals from the rules plus the posterior state of the old ones.
   * It is also the manual trigger of the assessment: waiting sheets merge now instead of waiting for the dynamic
   * schedule (an anomaly spike, the active cadence or the idle floor).
   */
  async evaluate(): Promise<{ proposals: MaintenanceProposalView[] }> {
    await this.rsi.evaluate()
    try { await this.rsi.cycle({ force: true }) } catch (error) { this.host.report?.(error) }
    return { proposals: this.rsi.list() }
  }

  /** Sends one proposal back to the main Session, optionally linking the ticket its change landed in; undefined when no proposal has that id. */
  dispatch(proposalId: string, ticketId?: string): MaintenanceProposalView | undefined { return this.rsi.dispatch(proposalId, ticketId) }

  /** The front-hall verdict on one RSI assessment; undefined when it does not exist or is not awaiting review. */
  reviewAssessment(assessmentId: string, request: RsiReviewRequest): MaintenanceRsiBatchView | undefined {
    const assessed = this.rsi.review(assessmentId, request)
    return assessed === undefined ? undefined : this.batchView(assessed)
  }

  /**
   * One atomic proposal from the external intake bridge (卷宗 §3.1): low and medium enter the Trigger/Eval pipeline
   * as a standard internal Trigger, high waits in the same single slot the RSI assessment uses for the front hall's
   * review. The landing point's own grade can only raise the self-reported risk (DESIGN §5.3), never lower it.
   * Refusals name why, so the route maps them to a status instead of inventing one here.
   */
  submitProposal(request: ProposalSubmission): ProposalSubmissionResult {
    const { proposal, origin } = request
    const now = this.now()
    const risk = higherRisk(proposal.risk, riskOfPath({ fingerprint: proposal.fingerprint,
      symptom: proposal.localTarget.pain, suggestedPath: proposal.localTarget.target }))
    if (risk === 'high') {
      // The assessment takes the same grade the route decided (self-report raised by the landing point, never
      // lowered); it keeps the proposal's own report for the reviewer to read.
      const submitted = this.rsi.submitExternal(proposal, origin, now, risk)
      if (submitted.status === 'busy') return { status: 'busy', pendingId: submitted.pendingId }
      if (submitted.status === 'cooldown') return { status: 'cooldown', until: submitted.until }
      return { status: 'accepted', receipt: { accepted: true, route: 'main-review', duplicate: submitted.status === 'duplicate',
        proposalId: submitted.assessment.batchId, assessmentId: submitted.assessment.batchId, at: submitted.assessment.at } }
    }
    // 直通进件（low / medium）在台账留一行；高风险以评估单 → 下放提案那一行为唯一台账行（submitExternal /
    // dispatchAssessment），同一原子提案不会在台账里出现两行。
    this.recordIntake(proposal, origin, risk, now)
    const receive = this.host.receive
    if (!receive || this.host.closing()) return { status: 'unavailable' }
    const trigger = proposalTrigger(proposal, origin, now.toISOString(), risk)
    const received = receive(trigger)
    if (received === 'filtered') return { status: 'filtered' }
    return { status: 'accepted', receipt: { accepted: true, route: 'direct', duplicate: received === 'duplicate',
      proposalId: trigger.id, triggerId: trigger.id, at: trigger.at } }
  }

  /**
   * Files one direct (low / medium) external atomic proposal in the maintenance ledger (卷宗模块 5): one row per
   * submitted content, carrying the atom id, the external axis and flow-fix kind, the target component, the repository
   * class, the declared cleanup and the expected saving (its observable metric key included), plus the deterministic
   * priority. A high-risk proposal is not filed here: its assessment and the dispatched `rsi:assessment:` proposal are
   * the one ledger row for that atom (see `RsiCycle.submitExternal` / `dispatchAssessment`), so one submission never
   * counts twice. The row gains the landing ticket when it is known (direct route: `bindAssessmentTicket` by the
   * Trigger id). A repeated submission of the same content finds its row and writes nothing.
   */
  private recordIntake(proposal: AtomicProposal, origin: ProposalOrigin | undefined, risk: 'low' | 'medium' | 'high', at: Date): void {
    const proposalId = `intake:${proposalTriggerId(proposal)}`
    if (this.host.store.maintenance.proposals.get(proposalId)) return
    const expectedSavings = intakeSavingsOf(proposal.expectedSavings)
    const savings = savingsTargetOf(expectedSavings)
    const repoClass = repoClassOf(proposal.repoClass)
    const record: RsiRecord = { proposalId, fingerprint: `intake:${proposal.fingerprint}`, atomId: proposal.atomId,
      target: proposal.localTarget.target,
      hypothesis: `${proposal.localTarget.pain}（${proposal.atomId}，${proposal.actionKind}）`,
      evidence: `外部进件 ${proposal.atomId}：上游 ${proposal.upstream.repo}（许可证 ${proposal.upstream.license}）`
        + `${proposal.upstream.path ? `，路径 ${proposal.upstream.path}` : ''}${proposal.upstream.commit ? `，commit ${proposal.upstream.commit}` : ''}`
        + `${origin?.file ? `；原文 ${origin.file}` : ''}${origin?.script ? `；提交脚本 ${origin.script}` : ''}；验活 ${proposal.planAndRollback.verify}`,
      expectedDelta: `按提案验活判据实跑（${proposal.planAndRollback.verify}）；`
        + (expectedSavings?.metric !== undefined ? `声明可观测指标 ${expectedSavings.metric}，落地工单完成后按标准观察窗前后对照`
          : '静态减负/功能增强，按落地工单复核记录的实测前后对照与净删行变化结案'),
      risk, status: 'sent', createdAt: at.toISOString(), sentAt: at.toISOString(), baselineMetrics: {},
      source: 'intake', axis: 'external_conversion', proposalKind: 'flow_fix',
      targetComponent: proposal.targetComponent ?? KERNEL_COMPONENT, repoClass,
      priorityScore: priorityScoreOf({ severity: 'warn', repoClass, ...savings === undefined ? {} : { savings } }),
      ...proposal.cleanup ? { cleanup: proposal.cleanup } : {}, ...expectedSavings === undefined ? {} : { expectedSavings } }
    this.host.store.maintenance.proposals.save(record)
  }

  /** Dismisses one proposal and cools its fingerprint down; undefined when no proposal has that id. */
  dismiss(proposalId: string, settledReason?: string): MaintenanceProposalView | undefined { return this.rsi.dismiss(proposalId, settledReason) }

  /** Links a ticket to one proposal without sending it again; undefined when no proposal has that id. */
  bindTicket(proposalId: string, ticketId: string): MaintenanceProposalView | undefined { return this.rsi.bindTicket(proposalId, ticketId) }

  /**
   * Writes a ticket the pipeline opened from an RSI Trigger back onto its assessment and proposal (卷宗 §2.4.3 的回写锚点).
   * Reads the trigger's `rsi_assessment_id`; a ticket from any other trigger changes nothing. Idempotent: the first binding wins.
   */
  bindAssessmentTicket(ticketId: string): void {
    const ticket = this.host.store.tickets.get(ticketId)
    if (!ticket) return
    for (const triggerId of ticket.origin.triggerIds) {
      const meta = this.host.store.triggers.get(triggerId)?.meta
      // 直通的外部进件（low / medium）：台账行按 Trigger id 关联（`intake:<triggerId>`），工单开出即回写。
      const intake = this.host.store.maintenance.proposals.get<RsiRecord>(`intake:${triggerId}`)
      if (intake) {
        if (!intake.ticketId) this.host.store.maintenance.proposals.save({ ...intake, ticketId })
        continue
      }
      const batchId = typeof meta?.rsi_assessment_id === 'string' ? meta.rsi_assessment_id : undefined
      if (!batchId) continue
      const record = this.host.store.maintenance.rsiBatches.get(batchId)
      if (!record || record.ticketId) continue
      this.host.store.maintenance.rsiBatches.save({ ...record, ticketId, boundAt: this.now().toISOString() })
      if (!record.proposalId) continue
      const proposal = this.host.store.maintenance.proposals.get(record.proposalId)
      if (proposal && !proposal.ticketId) this.host.store.maintenance.proposals.save({ ...proposal, ticketId })
    }
  }

  /**
   * Drains `<stateDir>/intake-spool/pending/*.json` through the exact same `ProposalSubmissionSchema` and
   * `submitProposal` pipeline as `POST /orchestrator/api/intake/proposals`, writing one atomic JSON receipt per file
   * into `<stateDir>/intake-spool/receipts/<name>`. Returns how many spooled files were processed.
   */
  drainIntakeSpool(): number {
    if (this.stopped || this.host.closing()) return 0
    const spoolDir = join(this.host.machine.stateDir, INTAKE_SPOOL_DIR)
    const pendingDir = join(spoolDir, 'pending')
    if (!existsSync(pendingDir)) return 0
    let entries: string[]
    try { entries = readdirSync(pendingDir).filter(name => /^[a-zA-Z0-9._-]+\.json$/.test(name) && !name.startsWith('.')).sort() }
    catch { return 0 }
    if (!entries.length) return 0
    const receiptsDir = join(spoolDir, 'receipts')
    let processed = 0
    for (const name of entries) {
      const pendingPath = join(pendingDir, name)
      let response: { status: 200 | 400 | 409 | 503; body: unknown }
      try {
        const size = statSync(pendingPath).size
        if (size > INTAKE_SPOOL_MAX_BYTES) {
          response = { status: 400, body: { error: `Request exceeds ${INTAKE_SPOOL_MAX_BYTES} bytes` } }
        } else {
          const parsed = ProposalSubmissionSchema.safeParse(JSON.parse(readFileSync(pendingPath, 'utf8')))
          if (!parsed.success) {
            const issue = parsed.error.issues[0]
            response = { status: 400, body: { error: issue ? `${issue.path.join('.') || 'proposal'}: ${issue.message}` : 'Invalid proposal payload' } }
          } else {
            response = proposalSubmissionResponse(this.submitProposal(parsed.data))
          }
        }
      } catch (error) {
        response = { status: 400, body: { error: message(error) } }
      }
      try {
        mkdirSync(receiptsDir, { recursive: true, mode: 0o700 })
        const tmp = join(receiptsDir, `.${name}.${process.pid}.tmp`)
        writeFileSync(tmp, `${JSON.stringify({ ...response, at: this.now().toISOString() })}\n`, { mode: 0o600 })
        renameSync(tmp, join(receiptsDir, name))
        rmSync(pendingPath, { force: true })
        processed++
      } catch (error) {
        this.host.report?.(error)
      }
    }
    this.pruneIntakeReceipts(receiptsDir)
    return processed
  }

  private pruneIntakeReceipts(receiptsDir: string): void {
    const cutoff = this.now().getTime() - INTAKE_SPOOL_RECEIPT_TTL_MS
    try {
      for (const name of readdirSync(receiptsDir)) {
        if (!name.endsWith('.json') || name.startsWith('.')) continue
        const target = join(receiptsDir, name)
        try {
          if (statSync(target).mtimeMs < cutoff) rmSync(target, { force: true })
        } catch { /* Another process may have removed it. */ }
      }
    } catch { /* Receipts directory is optional. */ }
  }

  /** Refuses new rounds and waits for the running one (and a running merge); idempotent. */
  async stop(): Promise<void> {
    this.stopped = true
    // A debounced fast round never runs after stop.
    if (this.fastTimer !== undefined) { clearTimeout(this.fastTimer); this.fastTimer = undefined }
    if (this.spoolTimer !== undefined) { clearInterval(this.spoolTimer); this.spoolTimer = undefined }
    await this.running?.catch(() => { /* A failed round is already reported; shutdown does not fail on it. */ })
    await this.rsi.settle()
  }
}
