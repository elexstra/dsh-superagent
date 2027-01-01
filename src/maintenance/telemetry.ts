/**
 * Read-only daily roll-up of the orchestrator's own running metrics, from the Store to one row per day, and the one
 * table that defines every metric key with what the RSI loop needs to read it.
 *
 * Zero intrusion: it only reads tickets, triggers, decisions, outbox effects, the swarm board KV and the inspection
 * history, so it runs in the same pass cycle as the inspection and costs no model call. The row is recomputed from the
 * Store, so running it again on the same day replaces the day's row instead of double counting it; the RSI loop and the
 * panel both read these days through the one window projection defined here (`windowMetrics`), so a count and a gauge
 * are never aggregated two different ways.
 *
 * The diagnostic dimensions of 卷宗 §4.3 ride the same row: stage durations and rework roots from the ticket
 * table, swarm collaboration from the board KV, and tool friction, context health and model stability from report
 * codes plus the host's read-only event stream, and architecture health from the source scan. The stream is folded
 * once by a cursor kept in KV, so a rerun never counts an event twice and a missing stream leaves its keys absent
 * instead of writing zeros.
 */
import { followupPool, type DecisionKind, type Ticket } from '../core/index.ts'
import { KV, type MaintenancePerf, type MaintenanceReload, type MaintenanceRoundStages, type SurfaceCalls } from '../kv.ts'
import type { ProcessErrorOccurrences } from '../app/process-errors.ts'
import type { Store } from '../app/store.ts'
import type { PrefixMeasure, PrefixRole } from '../app/tax.ts'
import type { MaintenanceMetricDay } from '../app/views/maintenance.ts'
import { isolatedWorktreeSeats, overlapsAny, type SchedulerState } from '../swarm/scheduler.ts'
import type { SwarmEvent } from '../swarm/board.ts'
import { architectureMetrics, type ArchSources } from './architecture.ts'
import { yieldTo } from './scheduling.ts'
import { PERF_ROUND_MIN_SAMPLES, PERF_ROUND_SAMPLES_MAX, SURFACE_TOP, SURFACE_ZERO_CALL_DAYS } from './thresholds.ts'
import { DAY_MS, percentile } from './summary.ts'

/** The ISO day of a timestamp, which is how a telemetry row is keyed. */
export const metricDay = (at: string | number | Date): string => (typeof at === 'string' ? new Date(at) : at instanceof Date ? at : new Date(at))
  .toISOString().slice(0, 10)

/** How a metric moves when the thing it measures gets better: a count of good outcomes rises, an occupancy falls. */
export type MetricDirection = 'higher' | 'lower'
/**
 * Whether a day's value counts events or reads a level at a moment. A window sums counts; a gauge keeps its latest
 * reading, because adding up a backlog or a prefix size over days measures nothing.
 */
export type MetricKind = 'count' | 'gauge'
/**
 * The seven diagnostic dimensions of 卷宗 §4.3: stage time, rework, swarm, tool friction, context health, model
 * stability, and the architecture health of the codebase itself (module size, duplicates, hot paths, idle polling,
 * growth - see `src/maintenance/architecture.ts`).
 */
export type RsiDimension = 1 | 2 | 3 | 4 | 5 | 6 | 7
/** One metric's definition: how a window aggregates it (`kind`), which way is better (`direction`), and its dimension. */
export interface MetricSpec {
  kind: MetricKind
  /** Only the metrics where a smaller value is better say so; every other metric defaults to `higher`. */
  direction?: MetricDirection
  /** The diagnostic dimension it belongs to (卷宗 §4.3), if any: the RSI dimension rules group by it. */
  dimension?: RsiDimension
}

/**
 * The one definition of every telemetry metric: its key, how a window aggregates it, and which way is better.
 *
 * The convention: by default a metric counts good outcomes, so higher is better. Metrics where a smaller value is
 * better - occupancy (`tax.*`), backlog (`followup.pool`, `outbox.failed`), wait and error counts (`tickets.duration*`,
 * `reviews.returned`, `triggers.unavailable`, `reload.interrupted`, `reload.events`, `reload.reviewTurns`, `probes.mismatch`,
 * `errors.total`) - declare
 * `direction: 'lower'` here, and the RSI loop reads that direction instead of keeping a second list. A metric whose
 * direction is genuinely neutral (`tickets.opened`, `triggers.received`, `triggers.ignored`) keeps the default and no
 * rule puts it in a proposal's baseline, because there is nothing to call an improvement.
 * `MAINTENANCE_RETENTION.metricDays` in `src/app/store.ts` is how many days the Store keeps.
 */
export const METRICS = {
  'tickets.opened': { kind: 'count' },
  'tickets.completed': { kind: 'count' },
  'tickets.open': { kind: 'gauge' },
  'tickets.durationMedianMin': { kind: 'gauge', direction: 'lower' },
  'tickets.durationP90Min': { kind: 'gauge', direction: 'lower' },
  'tickets.rework': { kind: 'count', direction: 'lower' },
  'reviews.returned': { kind: 'count', direction: 'lower' },
  'reviews.passed': { kind: 'count' },
  'triggers.received': { kind: 'count' },
  'triggers.accepted': { kind: 'count' },
  'triggers.ignored': { kind: 'count' },
  'triggers.unavailable': { kind: 'count', direction: 'lower' },
  // 重载：interrupted 数被重载打断的 Assignment（一次重载打断几个就记几个）；events 把同一秒 endedAt 的打断聚成
  // 一次重载事件，是「重载了几次」；recovered 是续接口径（工单最终 completed，或之后又开了新 Assignment）；
  // advanced 是续接后确有推进（后续 Assignment 有报告，或非重载原因结束）；reviewTurns 是 review 轮次被 abort
  // 的次数（事件流，调用方要给出读的会话角色才能归到 review）。
  'reload.interrupted': { kind: 'count', direction: 'lower' },
  'reload.events': { kind: 'count', direction: 'lower' },
  'reload.recovered': { kind: 'count' },
  'reload.advanced': { kind: 'count' },
  'reload.reviewTurns': { kind: 'count', direction: 'lower' },
  'maintenance.opened': { kind: 'count' },
  'maintenance.closed': { kind: 'count' },
  'probes.mismatch': { kind: 'count', direction: 'lower' },
  'tax.orchestratorChars': { kind: 'gauge', direction: 'lower' },
  'tax.orchestratorBytes': { kind: 'gauge', direction: 'lower' },
  'tax.workerChars': { kind: 'gauge', direction: 'lower' },
  'tax.workerBytes': { kind: 'gauge', direction: 'lower' },
  'tax.reviewChars': { kind: 'gauge', direction: 'lower' },
  'tax.reviewBytes': { kind: 'gauge', direction: 'lower' },
  'followup.pool': { kind: 'gauge', direction: 'lower' },
  'followup.aggregated': { kind: 'count' },
  'outbox.failed': { kind: 'gauge', direction: 'lower' },
  'errors.total': { kind: 'count', direction: 'lower' },
  // 维1 端到端阶段耗时与瓶颈：建单→首次启动、施工、待关单→正式关单（分，中位 / P90；都是等得越短越好）。
  'stage.acceptToStartMin': { kind: 'gauge', direction: 'lower', dimension: 1 },
  'stage.workMin': { kind: 'gauge', direction: 'lower', dimension: 1 },
  'stage.workP90Min': { kind: 'gauge', direction: 'lower', dimension: 1 },
  'stage.closeLagMin': { kind: 'gauge', direction: 'lower', dimension: 1 },
  // 维2 返工与质量根因聚类：被打回、重开、ready 却无验证证据、review 自己写的失败报告。
  // 四个键的来源都是 ticket 表（每轮恒可读），所以 0 只表示当天没有这类事件，整键仍不写（见 dailyMetrics 的 count）。
  // reopened 计「工单被重开」一次，来源见 reopenTimes：受控重开、旧 Decision 的 reopen 输入、人消息复活
  // （resumed）、review 把报告退回继续（reviewState=reworking）。它仍是下界：后两者只存最后一次，而 follow-up
  // 并单续做不留任何重开记录。
  'rework.returned': { kind: 'count', direction: 'lower', dimension: 2 },
  'rework.reopened': { kind: 'count', direction: 'lower', dimension: 2 },
  'rework.unverifiedReady': { kind: 'count', direction: 'lower', dimension: 2 },
  'rework.reviewAuthored': { kind: 'count', direction: 'lower', dimension: 2 },
  // 维3 蜂群协作效能：续跑提醒是当前水平（gauge）；回收次数是当天增量（count，按 scheduler retries 游标差分）；写域冲突按天计，产出比越高越好。
  'swarm.nudges': { kind: 'gauge', direction: 'lower', dimension: 3 },
  'swarm.reclaims': { kind: 'count', direction: 'lower', dimension: 3 },
  'swarm.writeConflicts': { kind: 'count', direction: 'lower', dimension: 3 },
  'swarm.outputRatio': { kind: 'gauge', dimension: 3 },
  // 维4 工具摩擦与守卫误拦：按失败类聚合，越少越好。
  'tools.failedCalls': { kind: 'count', direction: 'lower', dimension: 4 },
  'tools.paramInvalid': { kind: 'count', direction: 'lower', dimension: 4 },
  'tools.guardBlocked': { kind: 'count', direction: 'lower', dimension: 4 },
  'tools.searchDegraded': { kind: 'count', direction: 'lower', dimension: 4 },
  'tools.timeouts': { kind: 'count', direction: 'lower', dimension: 4 },
  // 维5 算力经济性与上下文健康：每单派工轮次越低越省，压缩与裁剪越少越好，技能调用是利用率（越高越好）。
  // assignmentsMedian/P90 来自 ticket 表，0 时缺席；compactions 只在事件流出现成功的 compaction/end 时才有；
  // trimmedOutputs 只在 tool/result 带裁剪标记（宿主 meta.truncated）时才有；skills.invoked 在技能调用入流时才有
  // （skill 工具的结果，或用户显式调用注入的 skill-invocation 上下文）。没有事件流时这三键缺席，不写 0。
  'context.assignmentsMedian': { kind: 'gauge', direction: 'lower', dimension: 5 },
  'context.assignmentsP90': { kind: 'gauge', direction: 'lower', dimension: 5 },
  'context.compactions': { kind: 'count', direction: 'lower', dimension: 5 },
  'context.trimmedOutputs': { kind: 'count', direction: 'lower', dimension: 5 },
  'skills.invoked': { kind: 'count', dimension: 5 },
  // 维6 模型分层与稳定性：失败与各类错误越少越好，一次通过越多越好。
  // malformed/timeouts/rateLimited 来自 turn/end 的持久化错误（没有事件流时缺席）；failedReports/firstPass 来自
  // ticket 表的报告，0 时缺席。会话事件不带模型名，所以这里没有按模型分层的键。
  'models.failedReports': { kind: 'count', direction: 'lower', dimension: 6 },
  'models.malformed': { kind: 'count', direction: 'lower', dimension: 6 },
  'models.timeouts': { kind: 'count', direction: 'lower', dimension: 6 },
  'models.rateLimited': { kind: 'count', direction: 'lower', dimension: 6 },
  'models.firstPass': { kind: 'count', dimension: 6 },
  // 维7 架构健康：模块体量、重复实现、热路径卡顿、插件轮询空耗与只增不减的膨胀，全部来自 architecture.ts 的
  // 周快照与实时读数（文件数/字节有界、零模型调用）。没有来源或没有读数时这些键缺席，不写 0。
  'arch.maxModuleLines': { kind: 'gauge', direction: 'lower', dimension: 7 },
  'arch.largeModules': { kind: 'gauge', direction: 'lower', dimension: 7 },
  'arch.duplicateGroups': { kind: 'gauge', direction: 'lower', dimension: 7 },
  'arch.maintenanceRoundMs': { kind: 'gauge', direction: 'lower', dimension: 7 },
  'arch.eventLoopLagP90Ms': { kind: 'gauge', direction: 'lower', dimension: 7 },
  'arch.idlePolledThreads': { kind: 'gauge', direction: 'lower', dimension: 7 },
  'arch.sourceLines': { kind: 'gauge', direction: 'lower', dimension: 7 },
  'arch.sourceFiles': { kind: 'gauge', direction: 'lower', dimension: 7 },
  'arch.growthStreak': { kind: 'gauge', direction: 'lower', dimension: 7 },
  'arch.snapshotAgeHours': { kind: 'gauge', direction: 'lower', dimension: 7 },
  'arch.snapshotFresh': { kind: 'gauge', dimension: 7 },
  'arch.snapshotStale': { kind: 'gauge', dimension: 7 },
  'arch.unreadableFiles': { kind: 'gauge', dimension: 7 },
  // 维7 减法与反熵增：死导出、孤儿文件、闲置未挂载包计数与相对上一份完整快照的净行数变化（负值 = 净删，越小越好）。
  'arch.deadExports': { kind: 'gauge', direction: 'lower', dimension: 7 },
  'arch.orphanFiles': { kind: 'gauge', direction: 'lower', dimension: 7 },
  'arch.unusedBundles': { kind: 'gauge', direction: 'lower', dimension: 7 },
  'arch.netLineDelta': { kind: 'gauge', direction: 'lower', dimension: 7 },
  // 维7 运行时性能与算力开销：维护轮耗时按当日滚动分布读 P50/P90。P50 有一个样本就写；P90 至少要有
  // PERF_ROUND_MIN_SAMPLES 个当日慢通道样本才写（样本太少的分位数只是毛刺）。roundSamples 是当日样本数，
  // 不为好坏（中性，无 direction）。四阶段耗时是最新一轮的分阶段读数（与 P90 轮耗时配合指出最慢阶段）。
  // rss/heap/db 是 MB，reload 是插件启动到 ready 的毫秒数；耗时与占用越小越好。
  'perf.roundP50Ms': { kind: 'gauge', direction: 'lower', dimension: 7 },
  'perf.roundP90Ms': { kind: 'gauge', direction: 'lower', dimension: 7 },
  'perf.roundSamples': { kind: 'gauge', dimension: 7 },
  'perf.inspectProbesMs': { kind: 'gauge', direction: 'lower', dimension: 7 },
  'perf.archScanMs': { kind: 'gauge', direction: 'lower', dimension: 7 },
  'perf.metricsMs': { kind: 'gauge', direction: 'lower', dimension: 7 },
  'perf.rsiCycleMs': { kind: 'gauge', direction: 'lower', dimension: 7 },
  'perf.rssMb': { kind: 'gauge', direction: 'lower', dimension: 7 },
  'perf.heapUsedMb': { kind: 'gauge', direction: 'lower', dimension: 7 },
  'perf.dbSizeMb': { kind: 'gauge', direction: 'lower', dimension: 7 },
  'perf.reloadMs': { kind: 'gauge', direction: 'lower', dimension: 7 },
  // 维7 静态上下文冷面：已注入提示词但近 30 日事件流里一次都没被调用过的工具/技能数量（计数越小越好）。
  'surface.zeroCallTools': { kind: 'gauge', direction: 'lower', dimension: 7 },
  'surface.zeroCallSkills': { kind: 'gauge', direction: 'lower', dimension: 7 },
  // 维7 外源进化转化（external_conversion 主轴）：外部进件漏斗。submitted/accepted 按进件建档日计，landed 按落地
  // 工单以 completed 结束的日期计，prunedLines 是静态减负结案记录的净删行数，verifiedGain/verifiedRegress 按结案日计；
  // 退化越少越好。没有进件来源时不写 0（每天由台账重算，非 0 才写键）。
  'intake.submitted': { kind: 'count', dimension: 7 },
  'intake.accepted': { kind: 'count', dimension: 7 },
  'intake.landed': { kind: 'count', dimension: 7 },
  'intake.prunedLines': { kind: 'count', dimension: 7 },
  'intake.verifiedGain': { kind: 'count', dimension: 7 },
  'intake.verifiedRegress': { kind: 'count', direction: 'lower', dimension: 7 },
} as const satisfies Record<string, MetricSpec>
/** Every metric key, in table order. */
export type MetricName = keyof typeof METRICS
/** The table read loosely, for lookups by a name a caller (or an old stored row) carries as a string. */
const specs = METRICS as Record<string, MetricSpec>
/** Which way is better for `name`: `lower` only where the table says so, `higher` for everything else. */
export const metricDirection = (name: string): MetricDirection => specs[name]?.direction ?? 'higher'
/** How a window aggregates `name`: summed for a count, latest reading for a gauge. */
export const metricKind = (name: string): MetricKind => specs[name]?.kind ?? 'count'

/**
 * One event of the host's read-only runtime stream, normalized for the roll-up (the maintenance pass only reads it).
 * The stream is where tool results and model turns live - they are not rows of the Store - so the tool-friction,
 * context-health and model-stability dimensions fold it in. Its cursor lives in KV, so each event counts once.
 */
export interface MaintenanceEvent {
  /** Monotonic position in the stream: the incremental cursor folds only events past it. */
  seq: number
  at: string
  /** What happened: a tool result, a model turn, a context compaction, or a skill call. */
  kind: 'tool-result' | 'model-turn' | 'compaction' | 'skill-call'
  /** Who ran it, for the (role, model) split of the model rules. */
  role?: PrefixRole
  model?: string
  tool?: string
  /** The failure class of a tool result or model turn (`INVALID_ARGUMENTS`, `GUARD_DENIED`, `TIMEOUT`, `429`, `MALFORMED_RESPONSE`...). */
  failure?: string
  /** A model turn the host aborted instead of finishing (a reload, a stop, its parent): the turn was cut, it did not fail. */
  aborted?: true
  /** The tool cut its result (the host's `meta.truncated`); how much it dropped is not recorded (absent: not trimmed). */
  trimmed?: true
  /** The skill a skill call invoked. */
  skill?: string
}
/** The failure families the dimensions count: one family per metric key, matched by pattern in `failureFamily`. */
export type FailureFamily = 'paramInvalid' | 'guardBlocked' | 'searchDegraded' | 'timeout' | 'rateLimited' | 'malformed'
/** The one pattern table mapping a raw failure code to its family; first match wins, so the most specific comes first. */
const FAILURE_FAMILIES: readonly { family: FailureFamily; pattern: RegExp }[] = [
  { family: 'malformed', pattern: /MALFORMED/i },
  { family: 'rateLimited', pattern: /429|RATE[_-]?LIMIT/i },
  { family: 'timeout', pattern: /TIMEOUT|TIMED[_-]?OUT|ETIMEDOUT|ABORT/i },
  { family: 'guardBlocked', pattern: /GUARD|DENIED|PERMISSION|FORBIDDEN|SANDBOX|BLOCKED/i },
  { family: 'searchDegraded', pattern: /SEARCH|WEB|NETWORK|ECONN|UNAVAILABLE|ENOTFOUND/i },
  { family: 'paramInvalid', pattern: /INVALID|ARGUMENT|PARAM|SCHEMA/i },
]
/** The family a raw failure code belongs to, or undefined for a code no dimension counts. */
export function failureFamily(code: string): FailureFamily | undefined {
  return FAILURE_FAMILIES.find(item => item.pattern.test(code))?.family
}

/**
 * The dimension metrics one list of stream events adds: tool friction (failed calls by family, trimmed outputs),
 * context health (compactions, skill calls) and model stability (malformed, timeout, rate-limited turns). It is the one
 * mapping from an event to a `METRICS` key; the daily roll-up and the incremental fold both read it.
 */
export function eventMetrics(events: readonly MaintenanceEvent[]): Record<string, number> {
  const metrics: Record<string, number> = {}
  const bump = (name: MetricName, value = 1): void => { if (value) metrics[name] = (metrics[name] ?? 0) + value }
  for (const event of events) {
    if (event.kind === 'skill-call') { bump('skills.invoked'); continue }
    if (event.skill) bump('skills.invoked')
    if (event.kind === 'compaction') { bump('context.compactions'); continue }
    if (event.kind === 'tool-result') {
      if (event.trimmed) bump('context.trimmedOutputs')
      if (!event.failure) continue
      bump('tools.failedCalls')
      const family = failureFamily(event.failure)
      if (family === 'paramInvalid') bump('tools.paramInvalid')
      if (family === 'guardBlocked') bump('tools.guardBlocked')
      if (family === 'searchDegraded') bump('tools.searchDegraded')
      if (family === 'timeout') bump('tools.timeouts')
      continue
    }
    // An aborted turn is not a model failure: it was cut, and only a review turn is counted, since a review turn is
    // the one the assignment-level counters cannot see (a reload aborts it without ending any Assignment).
    if (event.aborted) {
      if (event.role === 'review') bump('reload.reviewTurns')
      continue
    }
    if (!event.failure) continue
    const family = failureFamily(event.failure)
    if (family === 'malformed') bump('models.malformed')
    if (family === 'timeout') bump('models.timeouts')
    if (family === 'rateLimited') bump('models.rateLimited')
  }
  return metrics
}
/** Folds a list of events into an existing metric map, adding to what is already there. */
function foldEvents(metrics: Record<string, number>, events: readonly MaintenanceEvent[]): void {
  for (const [name, value] of Object.entries(eventMetrics(events))) metrics[name] = (metrics[name] ?? 0) + value
}

/**
 * The session-log line the normalization reads: the fields DSH's persisted events carry (`type`, `time` in epoch ms,
 * and an open `data` payload). The runtime hands them over unchanged; only `maintenanceEventOf` interprets them.
 */
export interface SessionEventLike { type: string; time?: number; data?: unknown }
/** A normalized event before the runtime stamps its stream position on it. */
export type MaintenanceEventInput = Omit<MaintenanceEvent, 'seq'>

/** The host's tool that loads a skill: one call of it is one skill invocation (its result carries the skill body). */
const SKILL_TOOL = 'skill'

/**
 * The maintenance event one session-log line stands for, if any: the one normalization, defined beside `eventMetrics`
 * so a raw event name and the metric it feeds cannot drift apart.
 * - `tool/call` records the tool a later result belongs to and produces no event itself;
 * - `tool/result` produces a tool result with that tool's name and, when the call failed, the failure text: the
 *   structured `error` the host keeps outside the message content when the log has it, otherwise the message text
 *   (both carry DSH's error code, so `failureFamily` classifies them). A result of the `skill` tool is also a skill
 *   call; a result the host cut carries `trimmed` (its tool-private `meta.truncated`, a boolean - the dropped length
 *   is not in the log);
 * - `user/message` whose `source.kind` is `skill-invocation` is a skill call too: the host injects a skill body the
 *   user asked for as `instructions`-form context (declared by `@deepseek-ai/dsh-skill`, no sample in the logs yet);
 * - `turn/end` with a persisted `reason.error` (DSH's `LlmFailure`: code, optional status, message) produces a failed
 *   model turn; `turn/end` whose `reason.kind` is `aborted` produces an aborted model turn (carrying `role` when the
 *   caller passed the reading Session's role), and a turn that ended any other way produces no event;
 * - `compaction/end` without `error` produces one context compaction (the event name is in the host's known session
 *   event vocabulary; `compaction/start` and `compaction/summary` are its parts and are not counted as separate
 *   compactions; an end with `error` is a failed attempt that compacted nothing, and `compaction/prune` is a separate
 *   model-free prune, not part of a summarizing compaction).
 * Neither `tool/result` nor `turn/end` carries a model name or the Session it came from, so a normalized event has no
 * `model` and gets a `role` only when the caller passes the reading Session's role: the stream reader knows the
 * Session id, the line does not.
 */
export function maintenanceEventOf(event: SessionEventLike, calls: Map<string, string>, role?: PrefixRole): MaintenanceEventInput | undefined {
  const data = (event.data ?? {}) as Record<string, unknown>
  const at = event.time === undefined ? '' : new Date(event.time).toISOString()
  if (event.type === 'tool/call') {
    const callId = String(data.callId ?? ''), name = typeof data.name === 'string' ? data.name : ''
    if (callId && name) calls.set(callId, name)
    return undefined
  }
  if (event.type === 'tool/result') {
    const message = (data.message ?? {}) as Record<string, unknown>
    const callId = String((message.source as Record<string, unknown> | undefined)?.callId ?? '')
    const tool = calls.get(callId)
    calls.delete(callId)
    const failure = message.isError === true ? errorOf(data.error) ?? errorTextOf(message) : undefined
    const skill = tool === SKILL_TOOL ? skillNameOf(message) : undefined
    const trimmed = (data.meta as Record<string, unknown> | undefined)?.truncated === true
    return { at, kind: 'tool-result', ...tool === undefined ? {} : { tool }, ...failure === undefined ? {} : { failure },
      ...skill === undefined ? {} : { skill }, ...trimmed ? { trimmed: true as const } : {} }
  }
  if (event.type === 'user/message') {
    const source = (data.source ?? {}) as Record<string, unknown>
    return source.kind === 'skill-invocation' && typeof source.name === 'string' ? { at, kind: 'skill-call', skill: source.name } : undefined
  }
  if (event.type === 'compaction/end') return data.error === undefined ? { at, kind: 'compaction' } : undefined
  if (event.type === 'turn/end') {
    const reason = (data.reason ?? {}) as Record<string, unknown>
    const error = reason.error as Record<string, unknown> | undefined
    const attributed = role === undefined ? {} : { role }
    if (reason.kind === 'aborted') return { at, kind: 'model-turn', ...attributed, aborted: true }
    if (!error) return undefined
    const failure = [error.code, error.status, error.message].filter(value => value !== undefined && value !== null && value !== '').join(' ')
    return { at, kind: 'model-turn', ...attributed, ...failure ? { failure } : {} }
  }
  return undefined
}

/** The skill a `skill` tool result loaded, read from the `<skill_content name="...">` wrapper in its text content. */
function skillNameOf(message: Record<string, unknown>): string | undefined {
  const content = Array.isArray(message.content) ? message.content : []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const text = (block as { text?: unknown }).text
    if (typeof text !== 'string') continue
    const match = text.match(/<skill_content name="([^"]+)"/)
    if (match) return match[1]
  }
  return undefined
}

/** The failure text of a tool result's structured `error` ({ name, code, reason? }): code first, so the family matches. */
function errorOf(error: unknown): string | undefined {
  if (error === null || typeof error !== 'object') return undefined
  const record = error as Record<string, unknown>
  const text = [record.code, record.name, record.reason].filter(value => typeof value === 'string' && value !== '').join(' ')
  return text || undefined
}

/** The error text of a failed tool result: its text blocks joined and capped, so a whole payload never enters a metric. */
function errorTextOf(message: Record<string, unknown>): string | undefined {
  const content = Array.isArray(message.content) ? message.content : []
  const text = content.map(block => block !== null && typeof block === 'object' && typeof (block as { text?: unknown }).text === 'string'
    ? (block as { text: string }).text : '').join(' ').replace(/\s+/g, ' ').trim()
  return text ? text.slice(0, 200) : undefined
}

/**
 * Projects the stored days in the inclusive range `since`..`until` (ISO days) onto one value per metric: a count is
 * summed over the range, a gauge keeps the last reading recorded in it, as `METRICS` declares. Days are read oldest
 * first, so a gauge missing on the latest day keeps the value of the last day that had it - a level is never turned
 * into 0 by a day that did not record it. A metric with no reading in the range is absent from the result.
 */
export function projectMetrics(days: readonly MaintenanceMetricDay[], since: string, until: string): Record<string, number> {
  const sums: Record<string, number> = {}, latest: Record<string, number> = {}
  for (const day of [...days].sort((left, right) => left.date.localeCompare(right.date))) {
    if (day.date < since || day.date > until) continue
    for (const [name, value] of Object.entries(day.metrics)) {
      sums[name] = (sums[name] ?? 0) + value
      latest[name] = value
    }
  }
  const values: Record<string, number> = {}
  for (const name of new Set([...Object.keys(sums), ...Object.keys(latest)]))
    values[name] = metricKind(name) === 'gauge' ? latest[name]! : sums[name]!
  return values
}

/** The projection of the whole days within `window` days of `now`, never past today: the panel's 7/30-day windows. */
export function windowMetrics(days: readonly MaintenanceMetricDay[], window: number, now = Date.now()): Record<string, number> {
  return projectMetrics(days, metricDay(now - window * DAY_MS), metricDay(now))
}

/**
 * The newest day row at or before `now`: a gauge is read there, so a key the row does not carry is a measured absence
 * (0), never an older day's value standing in for it.
 */
export function latestMetrics(days: readonly MaintenanceMetricDay[], now = Date.now()): Record<string, number> {
  const today = metricDay(now)
  const newest = days.filter(day => day.date <= today).sort((left, right) => right.date.localeCompare(left.date))[0]
  return newest?.metrics ?? {}
}

/** The Store reads the roll-up needs; the maintenance service passes the real Store. */
export type TelemetryStore = Pick<Store, 'tickets' | 'read' | 'get' | 'set' | 'keys' | 'maintenance'>
/**
 * The runtime performance readings of one round: the day's slow-round durations and the latest round's stage timings
 * (read from `KV.maintenance.perf` when not injected here), and the process / storage / reload occupancy. Without a
 * `perf` object no `perf.*` key is written from the machine, so a bare roll-up stays deterministic; once it is given,
 * `rssMb` / `heapUsedMb` default to a live `process.memoryUsage()` sample.
 */
export interface PerfSources {
  /** Today's slow-channel maintenance round durations in ms; absent reads `KV.maintenance.perf`. */
  roundsMs?: readonly number[]
  /** The latest slow round's stage timings in ms; absent reads `KV.maintenance.perf`. */
  stages?: MaintenanceRoundStages
  /** Resident set size in MB; absent samples the process. */
  rssMb?: number
  /** V8 heap used in MB; absent samples the process. */
  heapUsedMb?: number
  /** Main SQLite database plus its WAL file in MB; absent leaves the reading out. */
  dbSizeMb?: number
  /** The last runtime start / reload from construction to ready in ms; absent reads `KV.maintenance.reload`. */
  reloadMs?: number
}
/** What the roll-up takes from its caller besides the Store. */
export interface TelemetryOptions {
  /** The fixed-prefix measurement (`staticPrefix`); absent leaves the `tax.*` gauges out of the row. */
  tax?: () => Record<PrefixRole, PrefixMeasure>
  /** The ticket table already read for this round, shared with the inspection; absent reads the Store. */
  tickets?: readonly Ticket[]
  /** The host's read-only runtime events since any earlier position; the KV cursor folds each one once. */
  events?: readonly MaintenanceEvent[]
  /**
   * The architecture scan's sources (its weekly snapshot, the directories to scan, the thread table and the round's
   * timing); absent leaves every `arch.*` key out of the row. The maintenance service passes the host's own
   * directories and seams, a test injects a virtual tree.
   */
  arch?: ArchSources
  /** The round's performance readings (`perf.*`); absent leaves process occupancy out (round samples still read KV). */
  perf?: PerfSources
}

/** The stages a slow maintenance round is attributed to, in the fixed order a tie keeps. */
const STAGE_KEYS: readonly (keyof MaintenanceRoundStages)[] = ['inspectProbesMs', 'archScanMs', 'metricsMs', 'rsiCycleMs']

/** The stage of one round that took the longest (ties keep `STAGE_KEYS` order); undefined when no stage was measured. */
export function slowestStageOf(stages: MaintenanceRoundStages): keyof MaintenanceRoundStages | undefined {
  let best: { key: keyof MaintenanceRoundStages; ms: number } | undefined
  for (const key of STAGE_KEYS) {
    const ms = stages[key]
    if (ms === undefined || !Number.isFinite(ms)) continue
    if (best === undefined || ms > best.ms) best = { key, ms }
  }
  return best?.key
}

/**
 * Appends one slow round's duration to the day's rolling distribution and replaces the stage timings of the latest
 * round (`KV.maintenance.perf`). A new day starts a fresh distribution, the samples are capped at
 * `PERF_ROUND_SAMPLES_MAX` (a 15-minute cadence has 96 rounds a day), and a round without stage readings keeps the
 * previous round's stage timing (the attribution is per latest measured round).
 */
export function recordRoundPerf(store: Pick<Store, 'get' | 'set'>, at: Date, round: { durationMs: number; stages?: MaintenanceRoundStages }): void {
  const date = metricDay(at)
  const previous = store.get<MaintenancePerf>(KV.maintenance.perf)
  const base = previous !== undefined && previous.date === date ? previous : undefined
  const rounds = [...base?.rounds ?? [], Math.max(0, Math.round(round.durationMs))].slice(-PERF_ROUND_SAMPLES_MAX)
  const stages: MaintenanceRoundStages = {}
  for (const key of STAGE_KEYS) {
    const value = round.stages?.[key]
    if (value !== undefined && Number.isFinite(value)) stages[key] = Math.max(0, Math.round(value))
  }
  const measured = Object.keys(stages).length > 0
  // The slowest stage is attributed from this round's own measurements only. A carried-over arch-scan reading (below)
  // must not pollute it on rounds that did not scan.
  const slowestStage = measured ? slowestStageOf(stages) : base?.slowestStage
  // Architecture scans are weekly; non-scan rounds keep the last known arch-scan duration so the reading does not
  // disappear from the day's row/KV until a new day starts.
  if (measured && stages.archScanMs === undefined && base?.stages?.archScanMs !== undefined) {
    stages.archScanMs = base.stages.archScanMs
  }
  const kept = measured ? stages : base?.stages
  store.set(KV.maintenance.perf, { date, rounds, ...kept === undefined ? {} : { stages: kept },
    ...slowestStage === undefined ? {} : { slowestStage } })
}

const MB = 1024 * 1024
const roundMb = (mb: number): number => Math.round(mb * 10) / 10

/**
 * The `perf.*` readings of a day row: the day's rolling round distribution (P50 from one sample on, P90 only once
 * `PERF_ROUND_MIN_SAMPLES` samples exist - fewer is noise, not a distribution), the latest round's stage timings in
 * ms (attribution against the round P90), the process occupancy in MB, the Store's size and the reload time. Rounds
 * and stages default to `KV.maintenance.perf` for today; occupancy is only read once `perf` is given. `perf.reloadMs`
 * is a reading of the day the reload happened, so a reload record from another day is not reported again.
 */
function perfMetrics(store: Pick<Store, 'get'>, now: Date, perf: PerfSources | undefined): Record<string, number> {
  const metrics: Record<string, number> = {}
  const level = (name: MetricName, value: number | undefined): void => { if (value !== undefined && value > 0) metrics[name] = value }
  const today = metricDay(now)
  const stored = store.get<MaintenancePerf>(KV.maintenance.perf)
  const record = stored !== undefined && stored.date === today ? stored : undefined
  const rounds = perf?.roundsMs ?? record?.rounds ?? []
  if (rounds.length) {
    level('perf.roundSamples', rounds.length)
    level('perf.roundP50Ms', percentile(rounds, 0.5))
    if (rounds.length >= PERF_ROUND_MIN_SAMPLES) level('perf.roundP90Ms', percentile(rounds, 0.9))
  }
  const stages = perf?.stages ?? record?.stages
  if (stages) for (const key of STAGE_KEYS) {
    let value = stages[key]
    // A live stages object is passed by reference before some timings are known (and archScanMs is only set when a
    // scan runs). Fall back to the day's stored reading for missing keys so a not-yet-measured / not-run-this-round
    // stage does not disappear from the row.
    if (value === undefined && perf?.stages && record?.stages) value = record.stages[key]
    if (value !== undefined) level(`perf.${key}` as MetricName, Math.round(value))
  }
  if (perf) {
    const memory = perf.rssMb === undefined || perf.heapUsedMb === undefined ? process.memoryUsage() : undefined
    level('perf.rssMb', roundMb(perf.rssMb ?? memory!.rss / MB))
    level('perf.heapUsedMb', roundMb(perf.heapUsedMb ?? memory!.heapUsed / MB))
    if (perf.dbSizeMb !== undefined) level('perf.dbSizeMb', roundMb(perf.dbSizeMb))
    const recorded = perf.reloadMs ?? (() => {
      const reload = store.get<MaintenanceReload>(KV.maintenance.reload)
      return reload !== undefined && metricDay(reload.at) === today ? reload.ms : undefined
    })()
    if (recorded !== undefined) level('perf.reloadMs', Math.round(recorded))
  }
  return metrics
}

/**
 * The static-surface zero-call reading: injected tools and skills the event stream never called inside the last
 * `SURFACE_ZERO_CALL_DAYS` days. The last-call time per name lives in `KV.maintenance.surfaceCalls` and is folded as
 * a maximum per name, so passing the same stream again moves nothing (no cursor needed); the zero-call Top names
 * (heaviest registration line first, at most `SURFACE_TOP` of each) and the measured totals are stored in
 * `KV.maintenance.surface` for the maintenance page and the RSI targets. Undefined when the measurement names no
 * injected tool or skill (an older caller): the keys stay absent instead of reading 0.
 *
 * Coverage boundary: events come from live sessions only (cursor-incremental, capped per round). On first baseline
 * establishment with <1 day event coverage, zero-call metrics are withheld (coverageInsufficient) to avoid false
 * strong evidence; MCP tool-result events are captured by normalization but may be missed by scan coverage.
 */
function surfaceReading(store: Pick<Store, 'get' | 'set'>, measured: Record<PrefixRole, PrefixMeasure>,
  events: readonly MaintenanceEvent[], now: Date): Record<string, number> | undefined {
  const toolOrder: string[] = [], skillOrder: string[] = []
  const seenTools = new Set<string>(), seenSkills = new Set<string>()
  for (const role of Object.keys(measured) as PrefixRole[]) {
    for (const name of measured[role].toolNames ?? []) if (!seenTools.has(name)) { seenTools.add(name); toolOrder.push(name) }
    for (const name of measured[role].skillNames ?? []) if (!seenSkills.has(name)) { seenSkills.add(name); skillOrder.push(name) }
  }
  if (!toolOrder.length && !skillOrder.length) return undefined
  const stored = store.get<SurfaceCalls>(KV.maintenance.surfaceCalls)
  const firstBaseline = stored === undefined || (Object.keys(stored.tools ?? {}).length === 0 && Object.keys(stored.skills ?? {}).length === 0)
  const calls: SurfaceCalls = { tools: { ...stored?.tools ?? {} }, skills: { ...stored?.skills ?? {} } }
  let changed = stored === undefined
  const touch = (table: Record<string, string>, name: string, at: string): void => {
    if (!name || !at) return
    const current = table[name]
    if (current !== undefined && current >= at) return
    table[name] = at
    changed = true
  }
  for (const event of events) {
    if (event.kind === 'tool-result' && event.tool) touch(calls.tools, event.tool, event.at)
    if (event.skill) touch(calls.skills, event.skill, event.at)
  }
  if (changed) store.set(KV.maintenance.surfaceCalls, calls)
  const since = new Date(now.getTime() - SURFACE_ZERO_CALL_DAYS * DAY_MS).toISOString()
  const cold = (names: readonly string[], table: Record<string, string>): string[] => names.filter(name => {
    const last = table[name]
    return last === undefined || last < since
  })
  const coldTools = cold(toolOrder, calls.tools)
  const coldSkills = cold(skillOrder, calls.skills)
  // Coverage boundary: live sessions only, cursor-incremental, MAINTENANCE_EVENT_CAP=500 per round.
  let eventSpanMs = 0
  let eventMin = Number.POSITIVE_INFINITY
  let eventMax = Number.NEGATIVE_INFINITY
  for (const event of events) {
    const t = Date.parse(event.at)
    if (!Number.isFinite(t)) continue
    if (t < eventMin) eventMin = t
    if (t > eventMax) eventMax = t
  }
  if (Number.isFinite(eventMin) && Number.isFinite(eventMax)) eventSpanMs = Math.max(0, eventMax - eventMin)
  const eventCoverageLtDay = events.length === 0 || eventSpanMs < DAY_MS
  const coverageInsufficient = firstBaseline && eventCoverageLtDay
  const coverageNote = coverageInsufficient
    ? `覆盖不足：surfaceCalls 首次建立且本轮折叠事件覆盖 < 1 天（events=${events.length}, spanMs=${Math.round(eventSpanMs)}）；仅扫描 live sessions、cursor 增量、每轮 cap 500，可能漏计 MCP 或离线 session 调用`
    : `覆盖边界：仅扫描 live sessions、cursor 增量、每轮 cap 500，可能漏计 MCP 或离线 session 调用；surfaceCalls 为持久 last-call 表（跨轮累积）`
  store.set(KV.maintenance.surface, { at: now.toISOString(), windowDays: SURFACE_ZERO_CALL_DAYS, tools: toolOrder.length,
    skills: skillOrder.length, zeroCallTools: coldTools.slice(0, SURFACE_TOP), zeroCallSkills: coldSkills.slice(0, SURFACE_TOP),
    coverageInsufficient, coverageNote })
  const metrics: Record<string, number> = {}
  // Baseline insufficient (first establishment + <1 day event coverage): do not emit strong zero-call evidence.
  if (!coverageInsufficient) {
    if (coldTools.length) metrics['surface.zeroCallTools'] = coldTools.length
    if (coldSkills.length) metrics['surface.zeroCallSkills'] = coldSkills.length
  }
  return metrics
}

/**
 * Counts the day of `now` and saves it as its telemetry row, replacing an earlier row of the same day. The Store half is
 * recomputed whole; the event half is folded incrementally: only events past the cursor are added to what the day's row
 * already holds, and the cursor advances, so passing the same stream again counts nothing twice.
 */
export async function recordMetrics(store: TelemetryStore, now = new Date(), options: TelemetryOptions = {}): Promise<MaintenanceMetricDay> {
  recomputeMetricDays(store, now)
  // The event half is folded after the row is counted, so the count itself sees no events yet; a caller without an
  // event source stays without one (the surface reading must not mistake "no source" for "no calls").
  const counted: TelemetryOptions = { ...options }
  if (options.events !== undefined) counted.events = []
  const row = await dailyMetrics(store, now, counted)
  const previous = store.maintenance.metrics.list().find(day => day.date === row.date)
  // The event half starts from what the day already folded (a key with no new event keeps its value), then adds only
  // the events past the cursor, which then advances: passing the same stream again counts nothing twice.
  // When a source was freshly measured on this round, an omitted key of its family is a measured absence (0 or a
  // cleared flag), never a missing event key - do not resurrect stale same-day readings from `previous`.
  for (const [name, value] of Object.entries(previous?.metrics ?? {})) {
    if (options.arch && name.startsWith('arch.')) continue
    if (options.perf && name.startsWith('perf.')) continue
    if (options.tax && options.events !== undefined && name.startsWith('surface.')) continue
    if (row.metrics[name] === undefined) row.metrics[name] = value
  }
  const events = options.events ?? []
  if (events.length) {
    const cursor = store.get(KV.maintenance.metricCursor)
    const seq = cursor?.seq ?? 0
    foldEvents(row.metrics, events.filter(event => event.seq > seq))
    store.set(KV.maintenance.metricCursor, { seq: events.reduce((max, event) => Math.max(max, event.seq), seq), at: now.toISOString() })
  }
  // The surface reading saw the stored last-call times only when the row was counted; fold this round's stream in
  // and recompute it, replacing the day's surface keys with the fresh reading.
  if (options.tax && options.events !== undefined) {
    const reading = surfaceReading(store, options.tax(), options.events, now)
    if (reading !== undefined) {
      delete row.metrics['surface.zeroCallTools']
      delete row.metrics['surface.zeroCallSkills']
      Object.assign(row.metrics, reading)
    }
  }
  store.maintenance.metrics.save(row)
  return row
}

/** How many days back the stored rows are recomputed: the live window the RSI rules and the panel read. */
export const METRIC_RECOMPUTE_DAYS = 7

/**
 * Corrects the stored day rows of the last `METRIC_RECOMPUTE_DAYS` days from the ticket table, and fills a missing day
 * inside that window.
 *
 * A row used to be written once, by the code of its day, and never again, so a late Assignment (one that ended after
 * the day's row was written) stayed missing from it forever and the 7-day projection disagreed with a count from the
 * ticket table. The ticket table keeps every day, so the ticket-derived half is recomputed here on every round:
 * `ticketDayMetrics` gives the day exactly as it counts today, `mergeDayMetrics` rewrites just those keys, and a row
 * whose values already match is not saved at all.
 *
 * What it never touches: the event-stream half (the stream is folded by a cursor, not kept per day), tax, swarm,
 * trigger and probe readings, the current-state gauges, and the keys that more than one source writes. Their stored
 * values stay as the day recorded them, and the event cursor keeps its incremental meaning because no event is folded
 * here. Returns the days it changed or created, oldest first.
 */
export function recomputeMetricDays(store: TelemetryStore, now = new Date()): string[] {
  const today = metricDay(now)
  const rows = new Map(store.maintenance.metrics.list().map(row => [row.date, row]))
  const tickets = store.tickets.list()
  const changed: string[] = []
  for (let at = Date.parse(today) - METRIC_RECOMPUTE_DAYS * DAY_MS; at < Date.parse(today); at += DAY_MS) {
    const day = metricDay(at)
    const start = `${day}T00:00:00.000Z`
    const fresh = ticketDayMetrics(tickets, start, new Date(at + DAY_MS).toISOString())
    const row = rows.get(day)
    if (!row) {
      // A missing day inside the window is filled with what the ticket table still knows about it, so a window
      // projection (the RSI rules, the panel, the posterior comparison of a proposal) sees the same days a
      // recompute would. A day with nothing to count gets no row.
      const metrics = Object.fromEntries(Object.entries(fresh).filter(([, value]) => value > 0))
      if (!Object.keys(metrics).length) continue
      store.maintenance.metrics.save({ date: day, metrics })
      changed.push(day)
      continue
    }
    if (!mergeDayMetrics(row.metrics, fresh)) continue
    store.maintenance.metrics.save(row)
    changed.push(day)
  }
  return changed
}

/**
 * Rewrites a row's ticket-derived keys from a recomputed day: a value replaces the stored one and a 0 drops the key,
 * so the row reads exactly as a fresh count of that day. Every other key is left alone. Returns whether it changed.
 */
function mergeDayMetrics(metrics: Record<string, number>, fresh: Record<string, number>): boolean {
  let changed = false
  for (const [name, value] of Object.entries(fresh)) {
    if (value ? metrics[name] === value : metrics[name] === undefined) continue
    if (value) metrics[name] = value
    else delete metrics[name]
    changed = true
  }
  return changed
}

/**
 * The dimension metrics the ticket table alone yields for the day beginning at `start`, and - when `end` is given
 * - ending before it (a historical day; today's row has no end, it counts up to now). `ticketDayMetrics` is the one
 * caller; it folds these into the day's ticket half.
 * Event-stream keys (tool friction, compactions, trimmed outputs, skill calls) and swarm keys are not here - their
 * sources are the stream and the board KV.
 */
function ticketDimensions(tickets: readonly Ticket[], start: string, end?: string): Record<string, number> {
  const metrics: Record<string, number> = {}
  const count = (name: MetricName, value = 1): void => { metrics[name] = (metrics[name] ?? 0) + value }
  const level = (name: MetricName, value: number): void => { if (value) metrics[name] = value }
  const inDay = (at: string | undefined): boolean => at !== undefined && at >= start && (end === undefined || at < end)
  const starts: number[] = [], works: number[] = [], closeLags: number[] = [], assignmentCounts: number[] = []
  let returned = 0, reopened = 0, unverified = 0, reviewAuthored = 0, failedReports = 0, firstPass = 0
  for (const ticket of tickets) {
    const first = ticket.assignments[0]
    if (inDay(ticket.createdAt) && first?.startedAt) starts.push(minutesBetween(ticket.createdAt, first.startedAt))
    for (const assignment of ticket.assignments) {
      const done = assignment.endedAt ?? assignment.report?.at
      if (assignment.startedAt && inDay(done)) works.push(minutesBetween(assignment.startedAt, done!))
      const report = assignment.report
      if (!report || !inDay(report.at)) continue
      if (report.state === 'blocked' || report.state === 'failed') returned += 1
      if (report.state === 'failed') failedReports += 1
      if (report.state === 'ready' && !report.verification && report.changedFiles !== false) unverified += 1
      if (report.by === 'review') reviewAuthored += 1
    }
    // A reopen counts once per ticket: every stored source of one, see reopenTimes.
    if (reopenTimes(ticket).some(inDay)) reopened += 1
    if (ticket.pendingClose && ticket.ended && inDay(ticket.ended.at)) closeLags.push(minutesBetween(ticket.pendingClose.at, ticket.ended.at))
    if (!ticket.ended || !inDay(ticket.ended.at)) continue
    assignmentCounts.push(ticket.assignments.length)
    const only = ticket.assignments[0]
    if (ticket.assignments.length === 1 && only?.report?.state === 'ready' && !ticket.reopen) firstPass += 1
  }
  if (starts.length) level('stage.acceptToStartMin', percentile(starts, 0.5))
  if (works.length) { level('stage.workMin', percentile(works, 0.5)); level('stage.workP90Min', percentile(works, 0.9)) }
  if (closeLags.length) level('stage.closeLagMin', percentile(closeLags, 0.5))
  count('rework.returned', returned)
  count('rework.reopened', reopened)
  count('rework.unverifiedReady', unverified)
  count('rework.reviewAuthored', reviewAuthored)
  if (assignmentCounts.length) { level('context.assignmentsMedian', percentile(assignmentCounts, 0.5)); level('context.assignmentsP90', percentile(assignmentCounts, 0.9)) }
  count('models.failedReports', failedReports)
  count('models.firstPass', firstPass)
  return metrics
}

/**
 * The day-scoped metrics the ticket table alone decides for the day beginning at `start` (and ending before `end`
 * when given): what `dailyMetrics` counts in its ticket loop and its dimension loop, except the keys another source
 * also writes.
 *
 * A count is always present, 0 included: a caller correcting an old row can then tell "recomputed to nothing" from
 * "not recomputed", and `mergeDayMetrics` drops the key on a 0. A gauge is present only when it has a sample (0 is
 * not a reading). What is not here, and why:
 * - `tickets.open` and `followup.pool` are levels of the Store right now, not of that day;
 * - `errors.total` and `models.malformed` / `models.timeouts` also take the event stream or the process-error KV,
 *   so the day's ticket share cannot replace the stored value;
 * - event-stream, swarm and architecture keys have their own sources (see `METRICS`).
 */
export function ticketDayMetrics(tickets: readonly Ticket[], start: string, end?: string): Record<string, number> {
  const metrics: Record<string, number> = {}
  const count = (name: MetricName, value = 1): void => { metrics[name] = (metrics[name] ?? 0) + value }
  const level = (name: MetricName, value: number): void => { if (value) metrics[name] = value }
  const inDay = (at: string | undefined): boolean => at !== undefined && at >= start && (end === undefined || at < end)
  const durations: number[] = []
  const reloads = new Set<string>()
  const reload = { interrupted: 0, recovered: 0, advanced: 0 }
  // Every count is accumulated and written once at the end, 0 included, so a day that no longer has an event also
  // clears the key a stored row still carries.
  let opened = 0, aggregated = 0, completed = 0, reworked = 0, passed = 0, returned = 0, maintenanceOpened = 0, maintenanceClosed = 0
  for (const ticket of tickets) {
    const ended = ticket.ended
    if (inDay(ticket.createdAt)) {
      opened += 1
      if (ticket.origin.aggregate) aggregated += 1
    }
    if (ended && inDay(ended.at)) {
      if (ended.outcome === 'completed') completed += 1
      durations.push(Math.max(0, (Date.parse(ended.at) - Date.parse(ticket.createdAt)) / 60_000))
      // A second Assignment, or a reopened ticket, is the review layer sending work back: the rework this counts.
      if (ticket.assignments.length > 1 || ticket.inputs.some(input => input.kind === 'reopen')) reworked += 1
    }
    for (const assignment of ticket.assignments) {
      const report = assignment.report
      if (report && inDay(report.at)) {
        if (report.state === 'ready') passed += 1
        if (report.state === 'blocked' || report.state === 'failed') returned += 1
      }
      if (assignment.endedAt === undefined || !inDay(assignment.endedAt)) continue
      if (assignment.endedReason !== 'pluginReloaded' && assignment.endedReason !== 'hostRestarted') continue
      reload.interrupted += 1
      // One reload aborts every Assignment it finds at the same moment: the endedAt second is the event's identity,
      // so N Assignments cut by one reload are one event, and another second (or another day) is another event.
      reloads.add(assignment.endedAt.slice(0, 19))
      // Recovered: the ticket finished after the interruption, or a later Assignment took the work on.
      const recovered = ended?.outcome === 'completed'
        || ticket.assignments.some(other => other.id !== assignment.id && other.createdAt >= assignment.endedAt!)
      if (recovered) reload.recovered += 1
      // Advanced: a later Assignment that actually moved the work on - it wrote a report after the interruption, or
      // it ended for a reason of its own (a reload cause means it was cut again, not that it advanced).
      const advanced = ticket.assignments.some(other => other.id !== assignment.id && other.createdAt >= assignment.endedAt!
        && (other.report !== undefined && other.report.at >= assignment.endedAt!
          || other.endedAt !== undefined && other.endedReason !== 'pluginReloaded' && other.endedReason !== 'hostRestarted'))
      if (advanced) reload.advanced += 1
    }
    if (ticket.maintenance) {
      if (inDay(ticket.maintenance.at)) maintenanceOpened += 1
      if (ticket.maintenance.closed && inDay(ticket.maintenance.closed.at)) maintenanceClosed += 1
    }
  }
  count('tickets.opened', opened)
  count('followup.aggregated', aggregated)
  count('tickets.completed', completed)
  count('tickets.rework', reworked)
  count('reviews.passed', passed)
  count('reviews.returned', returned)
  count('maintenance.opened', maintenanceOpened)
  count('maintenance.closed', maintenanceClosed)
  count('reload.interrupted', reload.interrupted)
  count('reload.recovered', reload.recovered)
  count('reload.advanced', reload.advanced)
  count('reload.events', reloads.size)
  if (durations.length) { level('tickets.durationMedianMin', percentile(durations, 0.5)); level('tickets.durationP90Min', percentile(durations, 0.9)) }
  for (const [name, value] of Object.entries(ticketDimensions(tickets, start, end))) count(name as MetricName, value)
  return metrics
}

/** One external intake row as the telemetry reads it: a loose subset of the ledger record, safe on old rows. */
interface IntakeRow { proposalId?: string; atomId?: string; fingerprint?: string; source?: string; status?: string; createdAt?: string
  verifiedAt?: string; ticketId?: string; closure?: { at?: string; prunedLines?: number } }
/** One external intake assessment as the funnel reads it: the intake proposal that is still waiting for its verdict. */
interface IntakeAssessmentRow { at?: string; ticketId?: string; external?: { atomId?: string; fingerprint?: string } }
/** The dedupe key of one intake submission: its atom id, then its fingerprint, then its own ledger id. */
const intakeKeyOf = (row: { atomId?: string; fingerprint?: string; proposalId?: string; external?: { atomId?: string; fingerprint?: string } }): string | undefined =>
  row.atomId ?? row.external?.atomId ?? row.fingerprint ?? row.external?.fingerprint ?? row.proposalId
/**
 * The day's external intake funnel (卷宗模块 5), from the proposal ledger, the external assessments and the tickets
 * they landed in. One submission is one atom, so every count is taken over the deduped atom keys: `submitted` and
 * `accepted` count atoms first recorded that day (the ledger row for low / medium, the external assessment for high,
 * which later becomes the one `rsi:assessment:` ledger row for the same atom); `landed` counts atoms whose linked
 * ticket ended `completed` that day; `prunedLines` sums the measured pruned lines of static closures made that day;
 * `verifiedGain` / `verifiedRegress` count the day's verified verdicts. Zero counts stay out, like every other count
 * of the row; the day is recomputed from the ledger each round, so nothing is counted twice.
 */
function intakeDayMetrics(rows: readonly unknown[], assessments: readonly unknown[], tickets: readonly Ticket[], start: string): Record<string, number> {
  const metrics: Record<string, number> = {}
  const end = new Date(Date.parse(start) + DAY_MS).toISOString()
  const inDay = (at: string | undefined): boolean => at !== undefined && at >= start && at < end
  const ended = new Map(tickets.filter(ticket => ticket.ended !== undefined).map(ticket => [ticket.id, ticket.ended!]))
  const submitted = new Set<string>(), landed = new Set<string>(), gains = new Set<string>(), regresses = new Set<string>()
  const pruned = new Map<string, number>()
  for (const entry of rows) {
    const row = entry as IntakeRow
    if (row.source !== 'intake') continue
    const key = intakeKeyOf(row)
    if (key === undefined) continue
    if (inDay(row.createdAt) && row.status !== 'draft') submitted.add(key)
    const landing = row.ticketId === undefined ? undefined : ended.get(row.ticketId)
    if (landing !== undefined && landing.outcome === 'completed' && inDay(landing.at)) landed.add(key)
    if (row.status === 'verified_gain' && inDay(row.verifiedAt)) gains.add(key)
    if (row.status === 'verified_regress' && inDay(row.verifiedAt)) regresses.add(key)
    if (inDay(row.closure?.at)) pruned.set(key, Math.max(pruned.get(key) ?? 0, row.closure?.prunedLines ?? 0))
  }
  for (const entry of assessments) {
    const assessment = entry as IntakeAssessmentRow
    if (assessment.external === undefined) continue
    const key = intakeKeyOf(assessment)
    if (key !== undefined && inDay(assessment.at)) submitted.add(key)
  }
  const set = (name: string, values: ReadonlySet<string>): void => { if (values.size) metrics[name] = values.size }
  set('intake.submitted', submitted)
  set('intake.accepted', submitted)
  set('intake.landed', landed)
  const lines = [...pruned.values()].reduce((sum, value) => sum + value, 0)
  if (lines) metrics['intake.prunedLines'] = lines
  set('intake.verifiedGain', gains)
  set('intake.verifiedRegress', regresses)
  return metrics
}

/** The metrics of the day `now` falls in, counted from what the Store holds at this moment. */
export async function dailyMetrics(store: TelemetryStore, now = new Date(), options: TelemetryOptions = {}): Promise<MaintenanceMetricDay> {
  const date = metricDay(now)
  const start = `${date}T00:00:00.000Z`
  const metrics: Record<string, number> = {}
  // An event count adds up; a gauge writes its one reading. A zero is left out on purpose (a gauge reads as 0, a count
  // is absent), so a key never carries a fabricated 0: the window projection and the rules treat a missing key as 0
  // when they need a number, and the panel shows no row for it. The two reasons for a missing key are told apart by
  // the key's source: the ticket table is read every round (a 0 there is a measured 0), while an event-only key is
  // absent when the host has no event stream at all (see METRICS and maintenanceEventOf).
  const count = (name: MetricName, value = 1): void => { if (value) metrics[name] = (metrics[name] ?? 0) + value }
  const level = (name: MetricName, value: number): void => { if (value) metrics[name] = value }
  const tickets = options.tickets ?? store.tickets.list()
  // The current-state gauges and the keys another source also writes stay here: a ticket's open level is the Store
  // now, not the day, and errors.total / models.malformed / models.timeouts also take the event stream or the
  // process-error KV, so their ticket share is added here and never recomputed by `recomputeMetricDays`.
  for (let index = 0; index < tickets.length; index++) {
    const ticket = tickets[index]!
    if ((index + 1) % 500 === 0) await yieldTo()
    if (!ticket.ended) count('tickets.open')
    for (const assignment of ticket.assignments) {
      const report = assignment.report
      if (!report || report.at < start) continue
      if (report.state === 'failed') count('errors.total')
      const family = report.code ? failureFamily(report.code) : undefined
      if (family === 'malformed') count('models.malformed')
      if (family === 'timeout') count('models.timeouts')
    }
  }
  // The day-scoped ticket half, shared with the recompute of old rows: a 0 there is a measured absence, not stored.
  for (const [name, value] of Object.entries(ticketDayMetrics(tickets, start))) count(name as MetricName, value)
  const stats = Object.values(store.read.triggerStats(start))
  count('triggers.received', stats.reduce((sum, item) => sum + item.received, 0))
  count('triggers.accepted', store.read.flow(start).accepted)
  count('triggers.ignored', await decisionCount(store, 'ignore', start))
  count('triggers.unavailable', await decisionCount(store, 'unavailable', start))
  const inspections = store.maintenance.inspections.list()
  for (let index = 0; index < inspections.length; index++) {
    const inspection = inspections[index]!
    if ((index + 1) % 50 === 0) await yieldTo()
    if ((inspection.at ?? '') < start) continue
    for (const finding of inspection.findings) if (finding.severity === 'mismatch') count('probes.mismatch')
  }
  // The KV record keeps one class's count since its last repair, so a class counts on the day it was last touched;
  // the day's share of a class spanning several days is not recorded anywhere.
  for (const name of store.keys(KV.processErrors.occurrences)) {
    const record = store.get<ProcessErrorOccurrences>(name)
    if (record && record.lastAt >= start) count('errors.total', record.count)
  }
  level('followup.pool', followupPool(tickets).length)
  level('outbox.failed', store.read.replyEffects().filter(effect => effect.attempts > 0).length)
  // 外源进件漏斗（卷宗模块 5）：从进件台账、外部评估单与关联工单重算当天的投递/接收/落地/净删行/后验收益与退化（按 atom 去重）。
  for (const [name, value] of Object.entries(intakeDayMetrics(store.maintenance.proposals.list(), store.maintenance.rsiBatches.list(), tickets, start))) count(name as MetricName, value)
  // 运行时性能读数（维7）：当日轮耗时分布、最近一轮分阶段耗时、进程/存储占用与热重载耗时。
  Object.assign(metrics, perfMetrics(store, now, options.perf))
  const measured = options.tax?.()
  if (measured) for (const role of Object.keys(measured) as PrefixRole[]) {
    level(`tax.${role}Chars`, measured[role].chars)
    level(`tax.${role}Bytes`, measured[role].bytes)
  }
  // 静态上下文冷面：只有带着事件流（哪怕是空流）与带名称的税测量才算零调用，没有来源时键缺席、不写 0。
  if (measured && options.events !== undefined) {
    const surface = surfaceReading(store, measured, options.events, now)
    if (surface !== undefined) Object.assign(metrics, surface)
  }
  // --- 七维（卷宗 §4.3）：从同一份 Store 快照与看板 KV 汇总，零额外模型调用 ---
  // 维7 架构健康：文件扫描按周快照（同一快照 7 天内不重扫），线程表与耗时是实时读数；无来源时不写任何 arch 键。
  if (options.arch) Object.assign(metrics, await architectureMetrics(store, { ...options.arch, now: options.arch.now ?? now }))
  // The arch scan reports archScanMs into the live stages object during the scan above; perfMetrics ran before that,
  // so patch the same-day row with the round's own reading when it exists.
  const archScanMs = options.perf?.stages?.archScanMs
  if (archScanMs !== undefined && archScanMs > 0) metrics['perf.archScanMs'] = Math.round(archScanMs)
  // 蜂群看板：任务事件流与调度器状态都已在 KV 里，这里只读不写（回收游标除外）。
  let nudges = 0, conflicts = 0, doneTasks = 0, seats = 0
  const reclaimTotals: Record<string, number> = {}
  for (const name of store.keys(KV.swarm.events.prefix)) {
    if (name.endsWith(':scheduler')) continue
    const events = store.get<SwarmEvent[]>(name) ?? []
    const tasks = new Map<string, string[]>()
    const seatWorkspaces = new Map<string, { kind: string }>()
    for (const event of events) {
      if (event.time < start) continue
      if (event.kind === 'seat') seatWorkspaces.set(event.seatId, event.workspace)
      if (event.kind === 'add') tasks.set(event.taskId, event.writePaths)
      if (event.kind === 'task' && event.state === 'done') doneTasks += 1
    }
    // writeConflicts counts definition overlap (writePaths overlap on the board). When every seat is an
    // isolated worktree this is not an actual runtime blocking conflict (scheduler dispatches in parallel),
    // so skip counting to avoid inflating the metric; shared/subdir/mixed seats keep the original counting.
    const isolated = isolatedWorktreeSeats([...seatWorkspaces.values()].map(workspace => ({ workspace })))
    if (!isolated) {
      const scopes = [...tasks.values()]
      for (let left = 0; left < scopes.length; left++) for (let right = left + 1; right < scopes.length; right++)
        if (overlapsAny(scopes[left]!, scopes[right]!)) conflicts += 1
    }
    seats += seatWorkspaces.size
    const scheduler = store.get<SchedulerState>(KV.swarm.scheduler(name.slice(KV.swarm.events.prefix.length)))
    if (!scheduler) continue
    nudges += Object.keys(scheduler.nudges).length
    const schedulerId = name.slice(KV.swarm.events.prefix.length)
    reclaimTotals[schedulerId] = Object.values(scheduler.retries).reduce((sum, value) => sum + value, 0)
  }
  level('swarm.nudges', nudges)
  // swarm.reclaims: per-day delta from per-scheduler cumulative retry totals (baseline cursor in KV).
  // First observation records baseline only (no historical backlog counted as today's delta). Resets defend to 0.
  const reclaimCursor = store.get(KV.maintenance.swarmReclaimCursor)
  let reclaims = 0
  if (reclaimCursor === undefined) {
    store.set(KV.maintenance.swarmReclaimCursor, { date, baselines: { ...reclaimTotals }, totals: { ...reclaimTotals } })
  } else if (date < reclaimCursor.date) {
    // Historical recompute: do not touch the cursor; delta cannot be derived reliably.
  } else {
    const baselines = reclaimCursor.date === date ? { ...reclaimCursor.baselines } : { ...reclaimCursor.totals }
    let baselineChanged = reclaimCursor.date !== date
    for (const [schedulerId, total] of Object.entries(reclaimTotals)) {
      if (baselines[schedulerId] === undefined) {
        // First time seeing this scheduler: record baseline only, no historical delta.
        baselines[schedulerId] = total
        baselineChanged = true
        continue
      }
      if (total < baselines[schedulerId]) {
        // Counter reset: defend delta as 0 and rebase.
        baselines[schedulerId] = total
        baselineChanged = true
        continue
      }
      reclaims += total - baselines[schedulerId]
    }
    if (baselineChanged || reclaimCursor.date !== date || JSON.stringify(reclaimCursor.totals) !== JSON.stringify(reclaimTotals)) {
      store.set(KV.maintenance.swarmReclaimCursor, { date, baselines, totals: { ...reclaimTotals } })
    }
  }
  // Measured per-day delta (0 is a real reading: no reclaims today). Write explicitly so newest() sees it.
  metrics['swarm.reclaims'] = reclaims
  count('swarm.writeConflicts', conflicts)
  level('swarm.outputRatio', seats ? doneTasks / seats : 0)
  foldEvents(metrics, options.events ?? [])
  return { date, metrics }
}

/** Whole minutes between two timestamps, never negative and 0 for an unparseable one. */function minutesBetween(from: string, to: string): number {
  const span = Date.parse(to) - Date.parse(from)
  return Number.isFinite(span) ? Math.max(0, span / 60_000) : 0
}

/**
 * Every reopen time a stored ticket still carries: the ticket went back into work after it had ended, or review sent
 * its report back. One ticket can carry several at once (the same reopen seen from two places), so callers count a
 * ticket once per day rather than once per time.
 *
 * The sources, all of them read from the ticket record itself:
 * - `ticket.reopen` - the controlled reopen (2026-12-20): its reason and count are kept, but only its latest time.
 * - an Input of kind `reopen` - a legacy Decision reopened the ticket; every input is kept. The Decision table is not
 *   read separately: a reopen Decision wrote this input, so the inputs are its complete history on the ticket.
 * - an Input of kind `resumed` - a person's message woke an ended ticket (see `Tickets.wake`), the way ended tickets
 *   continued before the controlled reopen existed; every input is kept.
 * - `reviewState` `reworking` - review sent the report back for more work; only the latest state is kept.
 *
 * This is a lower bound, not the whole count: `ticket.reopen` and `reviewState` keep only their latest record (a later
 * reopen or a later `completed` overwrites the earlier one), and a follow-up merge re-authorizes a ticket through
 * `authorize(..., internal)` without writing any reopen record.
 */
function reopenTimes(ticket: Ticket): string[] {
  return [ticket.reopen?.at, ticket.reviewState?.state === 'reworking' ? ticket.reviewState.at : undefined,
    ...ticket.inputs.filter(input => input.kind === 'reopen' || input.kind === 'resumed').map(input => input.at)]
    .filter((at): at is string => at !== undefined)
}

/** How many decisions one read query returns; the count pages through the kind's decisions since `since`. */
const DECISION_PAGE = 200
/** Decisions of one kind whose Triggers arrived at or after `since`, summed over every page. */
async function decisionCount(store: TelemetryStore, kind: DecisionKind, since: string): Promise<number> {
  let offset = 0, total = 0
  for (;;) {
    const page = store.read.decisions({ kinds: [kind], since }, offset, DECISION_PAGE)
    total += page.items.length
    if (!page.more) return total
    offset += page.items.length
    await yieldTo()
  }
}

