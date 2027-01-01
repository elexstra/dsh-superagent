/**
 * The dimension criteria: the arch readings the rule and the live gate share, the metric-move verdict, the window
 * completeness criterion, the live/green state table and the verification grading. No Store, no clock.
 */
import type { ArchitectureSnapshot } from '../../kv.ts'
import type { MaintenanceMetricDay } from '../../app/views/maintenance.ts'
import { latestMetrics, metricDirection, metricKind, type MetricName } from '../telemetry.ts'
import { ARCH_DEAD_EXPORTS, ARCH_DUPLICATE_GROUPS, ARCH_EVENT_LOOP_LAG_P90_MS, ARCH_GROWTH_STREAK, ARCH_IDLE_POLLED_THREADS,
  ARCH_LARGE_MODULES, ARCH_MAX_MODULE_LINES, ARCH_NET_LINE_GROWTH, ARCH_ORPHAN_FILES, ARCH_ROUND_MS, ARCH_SNAPSHOT_STALE_MS,
  ARCH_UNUSED_BUNDLES, CONTEXT_ASSIGNMENTS_MEDIAN, CONTEXT_COMPACTIONS, MODEL_ERROR_SHARE, PERF_ROUND_P90_MS, REVIEW_RETURN_RATE,
  RSI_MIN_SAMPLES, STAGE_CLOSE_LAG_MIN, STAGE_WORK_P90_MIN, SWARM_NUDGE_HOTSPOT, SWARM_OUTPUT_RATIO, SWARM_RECLAIMS_HOTSPOT } from '../thresholds.ts'
import { VERDICT_TOLERANCE } from './constants.ts'
import type { RsiWindowPair, RsiWindowSpan } from './types.ts'

/**
 * One arch bottleneck line: the metric that proves it and the threshold. The rule and the re-verify table read this
 * one table, so a line can never be judged two ways.
 */
const ARCH_LINES: readonly { kind: string; metric: MetricName; line: number }[] = [
  { kind: 'module-lines', metric: 'arch.maxModuleLines', line: ARCH_MAX_MODULE_LINES },
  { kind: 'large-modules', metric: 'arch.largeModules', line: ARCH_LARGE_MODULES },
  { kind: 'duplicate-exports', metric: 'arch.duplicateGroups', line: ARCH_DUPLICATE_GROUPS },
  { kind: 'event-loop-lag', metric: 'arch.eventLoopLagP90Ms', line: ARCH_EVENT_LOOP_LAG_P90_MS },
  { kind: 'round-time', metric: 'arch.maintenanceRoundMs', line: ARCH_ROUND_MS },
  { kind: 'idle-polling', metric: 'arch.idlePolledThreads', line: ARCH_IDLE_POLLED_THREADS },
  { kind: 'growth-streak', metric: 'arch.growthStreak', line: ARCH_GROWTH_STREAK },
  // 卷宗模块 1/2 的新增线：减法与反熵增四项，以及以当日足够样本的 P90 取代单点末值的维护轮耗时。
  { kind: 'dead-exports', metric: 'arch.deadExports', line: ARCH_DEAD_EXPORTS },
  { kind: 'orphan-files', metric: 'arch.orphanFiles', line: ARCH_ORPHAN_FILES },
  { kind: 'unused-bundles', metric: 'arch.unusedBundles', line: ARCH_UNUSED_BUNDLES },
  { kind: 'net-growth', metric: 'arch.netLineDelta', line: ARCH_NET_LINE_GROWTH },
  { kind: 'round-p90', metric: 'perf.roundP90Ms', line: PERF_ROUND_P90_MS },
]
/** The threshold of one line, for the rule's candidate builders. */
export const archLine = (kind: string): number => ARCH_LINES.find(item => item.kind === kind)!.line
/** Whether any arch reading crossed its line: the rule's gate and the re-verify table's live check, one predicate. */
export const archOver = (values: Record<string, number>): boolean => ARCH_LINES.some(item => (values[item.metric] ?? 0) >= item.line)
/**
 * Whether the weekly snapshot is too old to assess, on exact milliseconds: the rule and the dimension state share
 * this one judgement instead of comparing the rounded `arch.snapshotAgeHours` metric. A corrupt `at` counts as stale.
 */
export function archSnapshotStale(at: string, now: Date): boolean {
  const age = now.getTime() - Date.parse(at)
  return !Number.isFinite(age) || age > ARCH_SNAPSHOT_STALE_MS
}
/**
 * The current arch readings, one function for the rule and the re-verify table: the file half from the week's
 * snapshot (a window day only repeats an older snapshot, so it must never override it), the live half from the newest
 * day row (a gauge that row does not carry is a measured 0, never an older day's value), and freshness from the
 * snapshot's exact age.
 */
export function currentArchValues(snapshot: ArchitectureSnapshot | undefined, days: readonly MaintenanceMetricDay[], now: Date): Record<string, number> {
  const values: Record<string, number> = { ...latestMetrics(days, now.getTime()) }
  if (snapshot) {
    Object.assign(values, { 'arch.maxModuleLines': snapshot.maxModuleLines, 'arch.largeModules': snapshot.largeModules,
      'arch.duplicateGroups': snapshot.duplicateGroups, 'arch.growthStreak': snapshot.growthStreak,
      'arch.sourceLines': snapshot.sourceLines, 'arch.sourceFiles': snapshot.sourceFiles })
    // 减法读数也属于快照（文件半边）：旧窗口日不得覆盖当前快照，缺字段的旧快照不造 0。
    if (snapshot.deadExports !== undefined) values['arch.deadExports'] = snapshot.deadExports
    if (snapshot.orphanFiles !== undefined) values['arch.orphanFiles'] = snapshot.orphanFiles
    if (snapshot.unusedBundles !== undefined) values['arch.unusedBundles'] = snapshot.unusedBundles
    if (snapshot.netLineDelta !== undefined) values['arch.netLineDelta'] = snapshot.netLineDelta
    const age = now.getTime() - Date.parse(snapshot.at)
    if (Number.isFinite(age)) values['arch.snapshotAgeHours'] = Math.max(0, age) / 3_600_000
    // 新鲜与陈旧显式互斥（都不写 0）：快照只可能是其一，另一个键必须清掉，包括最新一行带来的旧值。
    if (Number.isFinite(age) && age <= ARCH_SNAPSHOT_STALE_MS) {
      values['arch.snapshotFresh'] = 1
      delete values['arch.snapshotStale']
    } else {
      values['arch.snapshotStale'] = 1
      delete values['arch.snapshotFresh']
    }
  }
  return values
}

/** How one metric moved against its baseline: what the verdict is drawn from. */
export type MetricMove = 'improved' | 'regressed' | 'flat'
/**
 * How one metric moved, in the direction `METRICS` gives it: `improved` or `regressed` only when the change is at
 * least `VERDICT_TOLERANCE` of the baseline, `flat` inside it. A zero baseline has no share to take, so any nonzero
 * reading is a change - it improves a higher-is-better metric and regresses a lower-is-better one.
 */
export function moveOf(name: string, baseline: number, post: number): MetricMove {
  if (baseline === 0) return post === 0 ? 'flat' : metricDirection(name) === 'lower' ? 'regressed' : 'improved'
  const ratio = post / baseline
  if (metricDirection(name) === 'lower') return ratio <= 1 - VERDICT_TOLERANCE ? 'improved' : ratio >= 1 + VERDICT_TOLERANCE ? 'regressed' : 'flat'
  return ratio >= 1 + VERDICT_TOLERANCE ? 'improved' : ratio <= 1 - VERDICT_TOLERANCE ? 'regressed' : 'flat'
}

/** One window header as the verdict's messages print it: the ISO days and the whole-day count. */
export const spanText = (span: RsiWindowSpan): string => `${span.start} → ${span.end}（${span.days} 个整日）`

/** One side of a window pair as the gap criterion reads it: the projected values and the day rows of that side. */
interface RsiWindowSide {
  /** The side's name in the reasons: `基线` or `后验`, printed as `<side>窗`. */
  side: '基线' | '后验'
  span: RsiWindowSpan
  values: Record<string, number>
  coverage: readonly { date: string; row: boolean }[]
}

/**
 * Why one metric cannot be compared over this window pair, or undefined when it can: the one criterion shared by
 * the verdict and everything it prints, applied to both sides alike (a reason always names its side).
 * - A gauge is a level: it needs a reading in each window, because a level that was never recorded is unknown, not 0.
 * - A count is a sum over days: it is unreadable when its first recorded day is after a window (the deployment was
 *   not collecting it then), when a window includes the collection start, or when a window day has no day row at all
 *   (retention truncation shows up as the same missing day).
 * A metric seen before a window but carrying no key inside it is a measured 0 (a count of 0 writes no key): the
 * proposal's stored baseline is never read instead.
 */
export function windowGapOf(name: string, pair: RsiWindowPair): string | undefined {
  const sides: RsiWindowSide[] = [
    { side: '基线', span: pair.baselineSpan, values: pair.baseline, coverage: pair.coverage.baseline },
    { side: '后验', span: pair.postSpan, values: pair.post, coverage: pair.coverage.post },
  ]
  const reasons: string[] = []
  const gauge = metricKind(name) === 'gauge'
  for (const { side, span, values, coverage } of sides) {
    if (gauge) {
      if (values[name] === undefined) reasons.push(`${side}窗无读数`)
      continue
    }
    const first = pair.firstSeen[name]
    if (first !== undefined && first > span.end) {
      reasons.push(`采集尚未覆盖${side}（首现 ${first}，${side}窗止于 ${span.end}）`)
      continue
    }
    if (pair.earliest !== undefined && pair.earliest >= span.start && pair.earliest <= span.end)
      reasons.push(`${side}窗含采集起点 ${pair.earliest}（当日为半日）`)
    const missing = coverage.filter(day => !day.row).map(day => day.date)
    if (missing.length) reasons.push(`${side}窗缺指标日行 ${missing.join('、')}`)
  }
  return reasons.length ? reasons.join('；') : undefined
}

/**
 * The live-state check of each dimension rule's fingerprint, on the recent sub-window: `live` while the reading is
 * still over the same line the rule used, `green` once it fell back under it, undefined when the window has no reading
 * (a missing reading is never read as green). One table, so a rule and its re-verify cannot drift apart.
 */
const DIMENSION_STATE: Record<string, (values: Record<string, number>) => 'live' | 'green' | undefined> = {
  'stage:bottleneck': values => {
    const close = values['stage.closeLagMin'], work = values['stage.workP90Min']
    if (close === undefined && work === undefined) return undefined
    return (close ?? 0) >= STAGE_CLOSE_LAG_MIN || (work ?? 0) >= STAGE_WORK_P90_MIN ? 'live' : 'green'
  },
  'rework:roots': values => {
    const returned = values['rework.returned'], passed = values['reviews.passed']
    if (returned === undefined && passed === undefined) return undefined
    const reviewed = (returned ?? 0) + (passed ?? 0)
    if (reviewed < RSI_MIN_SAMPLES) return undefined
    return (returned ?? 0) / reviewed >= REVIEW_RETURN_RATE ? 'live' : 'green'
  },
  'board:efficiency': values => {
    const ratio = values['swarm.outputRatio']
    if (values['swarm.writeConflicts'] === undefined && values['swarm.nudges'] === undefined && ratio === undefined) return undefined
    return (values['swarm.writeConflicts'] ?? 0) > 0 || (values['swarm.nudges'] ?? 0) >= SWARM_NUDGE_HOTSPOT
      || (ratio !== undefined && ratio > 0 && ratio < SWARM_OUTPUT_RATIO) ? 'live' : 'green'
  },
  'tools:friction': values => {
    const failed = values['tools.failedCalls']
    return failed === undefined ? undefined : failed >= RSI_MIN_SAMPLES ? 'live' : 'green'
  },
  'context:economy': values => {
    if (values['context.assignmentsMedian'] === undefined && values['context.compactions'] === undefined) return undefined
    return (values['context.assignmentsMedian'] ?? 0) >= CONTEXT_ASSIGNMENTS_MEDIAN || (values['context.compactions'] ?? 0) >= CONTEXT_COMPACTIONS ? 'live' : 'green'
  },
  'models:stability': values => {
    const failed = values['models.failedReports']
    if (failed === undefined) return undefined
    if (failed < RSI_MIN_SAMPLES) return 'green'
    const errors = (values['models.malformed'] ?? 0) + (values['models.timeouts'] ?? 0) + (values['models.rateLimited'] ?? 0)
    return errors / failed >= MODEL_ERROR_SHARE ? 'live' : 'green'
  },
  // 维7：只看新鲜快照（没有新鲜读数就是未知，绝不读成绿），越线判据与规则共用 ARCH_LINES；年龄已由
  // currentArchValues 按精确毫秒判过一次，这里不再用四舍五入的小时数二次判断。
  'arch:optimize': values => values['arch.snapshotFresh'] === undefined ? undefined : archOver(values) ? 'live' : 'green',
  // 回收热点：最新窗口读数仍在热点线上是 live，回落是 green，没有读数未知（不读成绿）。
  'reclaims:swarm': values => {
    const reclaims = values['swarm.reclaims']
    return reclaims === undefined ? undefined : reclaims >= SWARM_RECLAIMS_HOTSPOT ? 'live' : 'green'
  },
}

/** How one proposal's change is verified (卷宗 §4.4): a deterministic signal confirms fast, a behavioural one needs days. */
export type VerifyClass = 'fast' | 'long'
/**
 * The metric families each class covers, matched against a proposal's baseline metric names and its fingerprint:
 * fast is deterministic (static tax, tool error rate, intercept rate, probe re-green, hot-reload survival), long is
 * behavioural and needs statistically significant samples (rework, end-to-end P90, swarm reclaim, compute turns).
 */
const FAST_VERIFY = /^tax\.|^tools\.|^probes\.mismatch|^reload\.|^outbox\.failed/
const LONG_VERIFY = /^rework\.|^stage\.|^swarm\.|^context\.|^skills\.|^models\.|^arch[.:]/
/** The verification class of one proposal; undefined means the 7-day default still applies. */
export function verifyClassOf(names: readonly string[], fingerprint = ''): VerifyClass | undefined {
  const text = [fingerprint, ...names]
  if (text.some(name => FAST_VERIFY.test(name))) return 'fast'
  if (text.some(name => LONG_VERIFY.test(name))) return 'long'
  return undefined
}

/**
 * The live/green state of one metric-backed fingerprint: the dimension table first. A weekly arch fingerprint keeps
 * its week stamp, so its family entry is found by prefix rather than by the exact key.
 */
export function dimensionStateOf(fingerprint: string, values: Record<string, number>): 'live' | 'green' | undefined {
  const dimension = DIMENSION_STATE[fingerprint]
    ?? (fingerprint.startsWith('arch:optimize:') ? DIMENSION_STATE['arch:optimize'] : undefined)
  return dimension?.(values)
}
