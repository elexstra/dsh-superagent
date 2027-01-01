/**
 * The 13 deterministic rules and the one exported list: each reads the evaluation context and proposes only when
 * its evidence clears a floor. Pure functions of the context - they never write.
 */
import { followupPool } from '../../core/index.ts'
import { LIMITS } from '../../limits.ts'
import type { ArchitectureComponent, ArchitectureRepoClass, ArchitectureSnapshot } from '../../kv.ts'
import type { PrefixRole } from '../../app/tax.ts'
import type { MaintenanceAxis, MaintenanceProbeFinding, MaintenanceProposalKind, MaintenanceSavings } from '../../app/views/maintenance.ts'
import { weekStamp } from '../architecture.ts'
import { windowMetrics } from '../telemetry.ts'
import { share } from '../summary.ts'
import { ARCH_DEAD_EXPORTS, ARCH_DUPLICATE_GROUPS, ARCH_DUPLICATE_MIN_LINES, ARCH_EVENT_LOOP_LAG_P90_MS, ARCH_GROWTH_STREAK,
  ARCH_IDLE_POLLED_THREADS, ARCH_IDLE_THREAD_WINDOW_MS, ARCH_LARGE_MODULES, ARCH_LARGE_MODULE_LINES, ARCH_MAX_MODULE_LINES,
  ARCH_MAX_PATHS, ARCH_NET_LINE_GROWTH, ARCH_ORPHAN_FILES, ARCH_UNUSED_BUNDLES, CONTEXT_ASSIGNMENTS_MEDIAN, CONTEXT_COMPACTIONS,
  FOLLOWUP_BACKLOG, INTAKE_LANDING_RATE, MODEL_ERROR_SHARE, PERF_DB_MB, PERF_HEAP_MB, PERF_RELOAD_MS, PERF_ROUND_MIN_SAMPLES,
  PERF_ROUND_P90_MS, PERF_RSS_MB, REVIEW_RETURN_RATE, RSI_MIN_SAMPLES, RSI_RECURRENCE_WINDOW_MS, STAGE_CLOSE_LAG_MIN,
  STAGE_WORK_P90_MIN, SURFACE_ZERO_CALL_MIN, SWARM_NUDGE_HOTSPOT, SWARM_OUTPUT_RATIO, SWARM_RECLAIMS_HOTSPOT, TAX_PRESSURE,
  TOOL_FAILURE_SHARE } from '../thresholds.ts'
import { OUTBOX_FAILURES, UNAVAILABLE_RATE } from './constants.ts'
import { archLine, archSnapshotStale, currentArchValues } from './dimensions.ts'
import { classOfFingerprint, KERNEL_COMPONENT, modifiableComponent, priorityScoreOf, prMandateOf, riskOfPath } from './paths.ts'
import type { RsiContext, RsiRule, RsiRuleMeta, RsiRuleOutput } from './types.ts'

/** The span the rate rules judge on: longer than the panel's 7-day window, so one bad day is not a rate. */
const RULE_WINDOW_DAYS = 30

/** How many inspections must report the same mismatch fingerprint before it counts as recurring. */
const PROBE_RECURRENCE = 3

/** The sum of a counter over the rule window. A gauge is read with `latest` instead, as `METRICS` declares. */
const total = (context: RsiContext, name: string): number => windowMetrics(context.days, RULE_WINDOW_DAYS, context.now.getTime())[name] ?? 0
/** The newest recorded value of a gauge, and the day it was recorded. */
const newest = (context: RsiContext, name: string): { value: number; day: string } => {
  for (let index = context.days.length - 1; index >= 0; index--) {
    const value = context.days[index]!.metrics[name]
    if (value !== undefined) return { value, day: context.days[index]!.date }
  }
  return { value: 0, day: '无记录' }
}

/** Where each role's fixed prefix is written, so a tax proposal names the real place to cut. */
const TAX_TARGET: Record<PrefixRole, string> = { orchestrator: '提示词 runtime/orchestrator 段（prompts/orchestrator.md）',
  worker: '提示词 runtime/work 段（prompts/work.md）', review: '复核提示词 reviewPrompt（src/app/sessions.ts）' }

/** A role's fixed prefix close to its `LIMITS.staticPrefix` ceiling: the cheapest place to win is its own prompt text. */
const taxPressure: RsiRule = { id: 'tax.pressure', run(context) {
  return (Object.keys(TAX_TARGET) as PrefixRole[]).flatMap(role => {
    const chars = newest(context, `tax.${role}Chars`), bytes = newest(context, `tax.${role}Bytes`)
    const limit = LIMITS.staticPrefix[role]
    const ratio = Math.max(chars.value / limit.chars, bytes.value / limit.bytes)
    if (!chars.value || ratio < TAX_PRESSURE) return []
    const targetRatio = Math.max(0.5, TAX_PRESSURE - 0.05)
    const targetChars = Math.floor(limit.chars * targetRatio)
    return [{ fingerprint: `tax:pressure:${role}`, target: TAX_TARGET[role],
      hypothesis: `${role} 的固定前缀已占上限 ${share(ratio)}，每轮请求都付这笔税；删掉该段与别处重复的话或压缩措辞，并一次性留出 ≥5% 余量（≤${targetChars} 字符），能直接降低每轮成本并避免在阈值边界反复震荡。`,
      evidence: `${role} 静态税 ${chars.value}/${limit.chars} 字符、${bytes.value}/${limit.bytes} 字节（${share(ratio)}），取自 ${chars.day} 的遥测行；上限只在 src/limits.ts 一处。`,
      expectedDelta: `tax.${role}Chars 下降（回到上限的 ${share(TAX_PRESSURE)} 以下，建议压至 ≤${targetChars} 字符/${share(targetRatio)} 留出安全余量）`,
      risk: 'low',
      baselineMetrics: { [`tax.${role}Chars`]: chars.value, [`tax.${role}Bytes`]: bytes.value },
      savings: { kind: 'chars', metric: `tax.${role}Chars`, from: chars.value, to: targetChars,
        amount: Math.max(0, chars.value - targetChars) } }]
  })
} }

/** Review returns out of all reviewed reports: the report gate and the worker's report discipline disagree. */
const reviewReturns: RsiRule = { id: 'review.returns', run(context) {
  const returned = total(context, 'reviews.returned'), passed = total(context, 'reviews.passed')
  const reviewed = returned + passed
  if (reviewed < RSI_MIN_SAMPLES) return []
  const rate = returned / reviewed
  if (rate < REVIEW_RETURN_RATE) return []
  const target = Math.max(0, Math.floor(reviewed * REVIEW_RETURN_RATE) - 1)
  return [{ fingerprint: 'review:returns', target: '复核报告门槛与 worker 报告纪律（src/app/sessions.ts 的 reviewPrompt、prompts/work.md）',
    hypothesis: `近 ${RULE_WINDOW_DAYS} 日 ${reviewed} 次复核里有 ${returned} 次被打回（${share(rate)}），报告门槛与 worker 实际交出的报告对不上；把判据写清或对齐能让来回变少。`,
    evidence: `近 ${RULE_WINDOW_DAYS} 日 reviews.returned=${returned}、reviews.passed=${passed}，打回率 ${share(rate)}（阈值 ${share(REVIEW_RETURN_RATE)}，分母下限 ${RSI_MIN_SAMPLES}）`,
    expectedDelta: 'reviews.returned 下降、reviews.passed 上升', risk: 'low',
    baselineMetrics: { 'reviews.returned': returned, 'reviews.passed': passed },
    savings: { kind: 'count', metric: 'reviews.returned', from: returned, to: target, amount: Math.max(0, returned - target) } }]
} }

/**
 * The same mismatch fingerprint over several inspection rounds: a stable misconfiguration, not one-off noise. Only
 * class-level fingerprints count (an instance id stays with the repair layer), and only while the finding's latest
 * round is still a mismatch and its repeats fall inside the sliding window (卷宗 §4.2 门禁二): a fingerprint fixed
 * days ago is never proposed again.
 */
const probeRecurring: RsiRule = { id: 'probe.recurring', run(context) {
  const now = context.now.getTime()
  const rounds = [...context.inspections].sort((left, right) => Date.parse(right.at ?? '') - Date.parse(left.at ?? ''))
  // The first occurrence of a fingerprint in newest-first order is its latest state, whatever its severity.
  const latest = new Map<string, { finding: MaintenanceProbeFinding; at: number }>()
  const hits = new Map<string, number>()
  for (const inspection of rounds) {
    const at = Date.parse(inspection.at ?? '')
    if (!Number.isFinite(at)) continue
    for (const finding of inspection.findings) {
      if (classOfFingerprint(finding.fingerprint)) continue
      if (!latest.has(finding.fingerprint)) latest.set(finding.fingerprint, { finding, at })
      if (finding.severity !== 'mismatch' || now - at > RSI_RECURRENCE_WINDOW_MS) continue
      hits.set(finding.fingerprint, (hits.get(finding.fingerprint) ?? 0) + 1)
    }
  }
  return [...hits.entries()].flatMap(([fingerprint, count]) => {
    const state = latest.get(fingerprint)
    if (!state || count < PROBE_RECURRENCE || state.finding.severity !== 'mismatch' || now - state.at > RSI_RECURRENCE_WINDOW_MS) return []
    const { finding } = state
    const mismatches = total(context, 'probes.mismatch')
    return [{
      fingerprint: `probe:recurring:${finding.fingerprint}`,
      target: `探针 ${finding.probeId} 对应的配置或部署（src/maintenance/inspector.ts）`,
      hypothesis: `同一个错配指纹在 ${count} 轮巡检里反复出现（最新一轮仍是 mismatch），说明它不是一次性噪声而是稳定的配置或部署错配；修掉源头后它才不再复现。`,
      evidence: `${finding.fingerprint} 在保留的 ${context.inspections.length} 轮巡检里近 ${Math.round(RSI_RECURRENCE_WINDOW_MS / 3_600_000)} 小时出现 ${count} 次；最近一次 ${finding.checkedAt}：${finding.evidence}`,
      expectedDelta: 'probes.mismatch 下降', risk: 'low' as const,
      baselineMetrics: { 'probes.mismatch': mismatches },
      savings: { kind: 'count' as const, metric: 'probes.mismatch', from: mismatches, to: Math.max(0, mismatches - count),
        amount: Math.min(mismatches, count) } }]
  })
} }

/** Follow-ups waiting in the pool while aggregation has produced almost nothing: the pool grows faster than it drains. */
const followupBacklog: RsiRule = { id: 'followup.backlog', run(context) {
  const pool = followupPool(context.tickets).length
  if (pool < FOLLOWUP_BACKLOG) return []
  const aggregated = total(context, 'followup.aggregated')
  const target = FOLLOWUP_BACKLOG - 1
  return [{ fingerprint: 'followup:backlog',
    target: '尾巴聚合配置（src/core/tickets.ts 的 aggregateFollowups 与 FOLLOWUP_SOURCE_AGGREGATE_SIZE / FOLLOWUP_TAG_AGGREGATE_SIZE）',
    hypothesis: `尾巴池现有 ${pool} 条未接，而近 ${RULE_WINDOW_DAYS} 日只聚合了 ${aggregated} 张：池子进得比收得快。调聚合阈值、或先按来源收，能让积压降下来。`,
    evidence: `现在 followup.pool=${pool}（阈值 ${FOLLOWUP_BACKLOG}），近 ${RULE_WINDOW_DAYS} 日 followup.aggregated=${aggregated}`,
    expectedDelta: 'followup.pool 下降', risk: 'low',
    baselineMetrics: { 'followup.pool': pool, 'followup.aggregated': aggregated },
    savings: { kind: 'count', metric: 'followup.pool', from: pool, to: target, amount: Math.max(0, pool - target) } }]
} }

/** Unavailable assessments out of the received Triggers: the assessor could not judge, so admission never happened. */
const evalUnavailable: RsiRule = { id: 'eval.unavailable', run(context) {
  const received = total(context, 'triggers.received'), unavailable = total(context, 'triggers.unavailable')
  if (received < RSI_MIN_SAMPLES) return []
  const rate = unavailable / received
  if (rate < UNAVAILABLE_RATE) return []
  const target = Math.max(0, Math.floor(received * UNAVAILABLE_RATE) - 1)
  return [{ fingerprint: 'eval:unavailable', target: '评估链路（src/app/assessment.ts 的模型调用与超时、src/policy.ts 的准入规则）',
    hypothesis: `近 ${RULE_WINDOW_DAYS} 日 ${received} 条入站里有 ${unavailable} 条评估不可用（${share(rate)}），接单判断根本没做成；先修评估可用性比调准入规则更有效。`,
    evidence: `近 ${RULE_WINDOW_DAYS} 日 triggers.received=${received}、triggers.unavailable=${unavailable}，不可用率 ${share(rate)}（阈值 ${share(UNAVAILABLE_RATE)}）`,
    expectedDelta: 'triggers.unavailable 下降', risk: 'low',
    baselineMetrics: { 'triggers.unavailable': unavailable, 'triggers.received': received },
    savings: { kind: 'count', metric: 'triggers.unavailable', from: unavailable, to: target, amount: Math.max(0, unavailable - target) } }]
} }

/** Reply effects failing again and again: retries alone are not getting them out, so backoff or the channel needs work. */
const outboxFailures: RsiRule = { id: 'outbox.failures', run(context) {
  const failing = context.outbox.filter(effect => effect.attempts >= OUTBOX_FAILURES)
  if (!failing.length) return []
  return [{ fingerprint: 'outbox:failures', target: 'Outbox 投递与重试（src/app/outbox.ts 的退避与放弃策略）',
    hypothesis: `${failing.length} 条回复连续失败 ≥ ${OUTBOX_FAILURES} 次，重试没有把它们送出去；调退避、或先修通道，才能把积压清掉。`,
    evidence: `连续失败的 reply effect ${failing.length} 条：${failing.slice(0, 5).map(item => `${item.key} attempts=${item.attempts}（${item.error.slice(0, 80)}）`).join('；')}`,
    expectedDelta: 'outbox.failed 下降', risk: 'low',
    baselineMetrics: { 'outbox.failed': failing.length },
    savings: { kind: 'count', metric: 'outbox.failed', from: failing.length, to: 0, amount: failing.length } }]
} }

/**
 * 维1（卷宗 §4.3）：待关单→关单的滞后或施工 P90 越线。它只说清瓶颈在哪一段（关单积压还是复核排队），
 * 因为两段的修法完全不同。
 */
const stageBottleneck: RsiRule = { id: 'stage.bottleneck', run(context) {
  const closeLag = newest(context, 'stage.closeLagMin'), workP90 = newest(context, 'stage.workP90Min')
  const slowClose = closeLag.value >= STAGE_CLOSE_LAG_MIN
  const slowWork = workP90.value >= STAGE_WORK_P90_MIN
  if (!slowClose && !slowWork) return []
  const where = slowClose && slowWork ? '关单积压与复核排队两处都慢'
    : slowClose ? '瓶颈在待关单→正式关单（orchestrator 关单积压）' : '瓶颈在执行体施工（复核排队或派工等待）'
  // 两段耗时都是分钟，减负目标折算成毫秒：取超过线更多的那一段作为主目标。
  const workMs = Math.round(workP90.value * 60_000), closeMs = Math.round(closeLag.value * 60_000)
  const workTarget = STAGE_WORK_P90_MIN * 60_000, closeTarget = STAGE_CLOSE_LAG_MIN * 60_000
  const savings = slowWork && (!slowClose || workMs - workTarget >= closeMs - closeTarget)
    ? { kind: 'ms' as const, metric: 'stage.workP90Min', from: workMs, to: workTarget, amount: Math.max(0, workMs - workTarget) }
    : { kind: 'ms' as const, metric: 'stage.closeLagMin', from: closeMs, to: closeTarget, amount: Math.max(0, closeMs - closeTarget) }
  return [{ fingerprint: 'stage:bottleneck', target: '关单与派工节拍（src/core/tickets.ts 的关单、src/app/sessions.ts 的派工与 review 唤醒）',
    hypothesis: `阶段耗时越线：${where}；先把最长的一段压下来，再谈并发槽位。`,
    evidence: `近 ${RULE_WINDOW_DAYS} 日：待关单→关单中位 ${closeLag.value} 分钟（阈值 ${STAGE_CLOSE_LAG_MIN}，取自 ${closeLag.day}）、`
      + `施工 P90 ${workP90.value} 分钟（阈值 ${STAGE_WORK_P90_MIN}，取自 ${workP90.day}）`,
    expectedDelta: 'stage.closeLagMin 与 stage.workP90Min 下降', risk: 'low',
    baselineMetrics: { 'stage.closeLagMin': closeLag.value, 'stage.workP90Min': workP90.value }, savings }]
} }

/** 维2：打回率越线时点名主导根因——review 自己写的失败报告，还是 ready 却没有验证证据。 */
const reworkRoots: RsiRule = { id: 'rework.roots', run(context) {
  const returned = total(context, 'rework.returned'), passed = total(context, 'reviews.passed')
  const reviewed = returned + passed
  if (reviewed < RSI_MIN_SAMPLES) return []
  const rate = returned / reviewed
  if (rate < REVIEW_RETURN_RATE) return []
  const reopened = total(context, 'rework.reopened'), authored = total(context, 'rework.reviewAuthored'), unverified = total(context, 'rework.unverifiedReady')
  const root = authored >= unverified
    ? `review 自己写的失败报告 ${authored} 份（门槛或判据问题）` : `ready 却无验证证据的报告 ${unverified} 份（漏测或缺证据）`
  const target = Math.max(0, Math.floor(reviewed * REVIEW_RETURN_RATE) - 1)
  return [{ fingerprint: 'rework:roots', target: '复核报告门槛与 worker 报告纪律（src/app/sessions.ts 的 reviewPrompt、prompts/work.md）',
    hypothesis: `打回率 ${share(rate)} 越过 ${share(REVIEW_RETURN_RATE)}，主导根因是${root}；补对应检查清单或机械 pre-check 比加并发更有效。`,
    evidence: `近 ${RULE_WINDOW_DAYS} 日：rework.returned=${returned}、reviews.passed=${passed}（打回率 ${share(rate)}，阈值 ${share(REVIEW_RETURN_RATE)}，`
      + `分母下限 ${RSI_MIN_SAMPLES}）、rework.reopened=${reopened}、review 自写失败 ${authored}、ready 无验证 ${unverified}`,
    expectedDelta: 'rework.returned 与 rework.reopened 下降', risk: 'low',
    baselineMetrics: { 'rework.returned': returned, 'reviews.passed': passed, 'rework.reopened': reopened },
    savings: { kind: 'count', metric: 'rework.returned', from: returned, to: target, amount: Math.max(0, returned - target) } }]
} }

/** 维3：写域冲突、续跑提醒热点或产出比过低，任一成立就先调拆单粒度与写域隔离。回收越线时由 swarm.reclaims 立项，这里让开。 */
const swarmEfficiency: RsiRule = { id: 'swarm.efficiency', run(context) {
  const conflicts = total(context, 'swarm.writeConflicts'), nudges = newest(context, 'swarm.nudges'), ratio = newest(context, 'swarm.outputRatio')
  // 回收已经越线时由 swarm.reclaims 单独立项：同批续跑提醒不再重复开一张同因提案。
  const nudgesHot = nudges.value >= SWARM_NUDGE_HOTSPOT && newest(context, 'swarm.reclaims').value < SWARM_RECLAIMS_HOTSPOT
  const thin = ratio.value > 0 && ratio.value < SWARM_OUTPUT_RATIO
  if (!conflicts && !nudgesHot && !thin) return []
  const why = [conflicts ? `写域重叠冲突 ${conflicts} 次` : '', nudgesHot ? `续跑提醒 ${nudges.value} 次` : '',
    thin ? `产出比 ${share(ratio.value)} 低于 ${share(SWARM_OUTPUT_RATIO)}` : ''].filter(Boolean).join('、')
  // 减负目标取本次命中里最重的一项：冲突降到 0、提醒降到线下一、产出比回到下限。
  const savings = conflicts > 0 ? { kind: 'count' as const, metric: 'swarm.writeConflicts', from: conflicts, to: 0, amount: conflicts }
    : nudgesHot ? { kind: 'count' as const, metric: 'swarm.nudges', from: nudges.value, to: SWARM_NUDGE_HOTSPOT - 1,
      amount: Math.max(0, nudges.value - (SWARM_NUDGE_HOTSPOT - 1)) }
      : { kind: 'count' as const, metric: 'swarm.outputRatio', from: ratio.value, to: SWARM_OUTPUT_RATIO,
        amount: Math.max(0, SWARM_OUTPUT_RATIO - ratio.value) }
  return [{ fingerprint: 'board:efficiency', target: '蜂群拆单粒度与写域隔离（src/swarm/scheduler.ts、src/swarm/board.ts 的 writePaths）',
    hypothesis: `${why}：席位在互相踩写域或反复被推同一张卡；先调拆单粒度与写域模板，再看席位配比。`,
    evidence: `近 ${RULE_WINDOW_DAYS} 日：swarm.writeConflicts=${conflicts}、swarm.nudges=${nudges.value}（热点线 ${SWARM_NUDGE_HOTSPOT}，取自 ${nudges.day}）、`
      + `swarm.outputRatio=${ratio.value}（下限 ${SWARM_OUTPUT_RATIO}，取自 ${ratio.day}）`,
    expectedDelta: 'swarm.writeConflicts 与 swarm.nudges 下降、swarm.outputRatio 上升', risk: 'low',
    baselineMetrics: { 'swarm.writeConflicts': conflicts, 'swarm.nudges': nudges.value, 'swarm.outputRatio': ratio.value }, savings }]
} }

/** 维4：失败调用过样本下限，点名占比最高的一类，让参数描述或守卫规则有具体落点。 */
const toolFriction: RsiRule = { id: 'tools.friction', run(context) {
  const failed = total(context, 'tools.failedCalls')
  if (failed < RSI_MIN_SAMPLES) return []
  const families = [['参数校验失败', total(context, 'tools.paramInvalid')], ['守卫拦截', total(context, 'tools.guardBlocked')],
    ['搜索或网络源降级', total(context, 'tools.searchDegraded')], ['超时', total(context, 'tools.timeouts')]] as const
  const [name, count] = [...families].sort((left, right) => right[1] - left[1])[0]!
  if (!count) return []
  const top = count / failed
  return [{ fingerprint: 'tools:friction', target: '工具参数校验与失败形态（src/app/tools 的字段 describe、src/app/failure.ts 的 failureText/ToolFailure、src/app/sessions/shared.ts 的 toolFailure→INVALID_ARGS）',
    hypothesis: `失败调用 ${failed} 次里${name}占 ${share(top)}`
      + `${top >= TOOL_FAILURE_SHARE ? '（集中在同一类，先修这一处）' : '（分散在多类，先统一错误提示）'}；工具参数描述或守卫判据是落点。`,
    evidence: `近 ${RULE_WINDOW_DAYS} 日：tools.failedCalls=${failed}（样本下限 ${RSI_MIN_SAMPLES}），分族 参数校验 ${families[0][1]}、守卫 ${families[1][1]}、`
      + `搜索降级 ${families[2][1]}、超时 ${families[3][1]}；最高 ${name} ${count}（${share(top)}，集中线 ${share(TOOL_FAILURE_SHARE)}）`,
    expectedDelta: 'tools.failedCalls 下降', risk: 'low',
    baselineMetrics: { 'tools.failedCalls': failed, 'tools.paramInvalid': families[0][1], 'tools.guardBlocked': families[1][1] },
    savings: { kind: 'count', metric: 'tools.failedCalls', from: failed, to: Math.max(0, failed - count), amount: Math.min(failed, count) } }]
} }

/** 维5：每单派工轮次中位或 compaction 次数越线，先减流程冗余，再谈加槽位。 */
const contextEconomy: RsiRule = { id: 'context.economy', run(context) {
  const assignments = newest(context, 'context.assignmentsMedian'), compactions = total(context, 'context.compactions')
  if (assignments.value < CONTEXT_ASSIGNMENTS_MEDIAN && compactions < CONTEXT_COMPACTIONS) return []
  // 越线的读数优先当减负目标；两条都越线时先压压缩次数（整轮上下文的浪费更重）。
  const savings = compactions >= CONTEXT_COMPACTIONS
    ? { kind: 'count' as const, metric: 'context.compactions', from: compactions, to: CONTEXT_COMPACTIONS - 1,
      amount: Math.max(0, compactions - (CONTEXT_COMPACTIONS - 1)) }
    : { kind: 'count' as const, metric: 'context.assignmentsMedian', from: assignments.value, to: CONTEXT_ASSIGNMENTS_MEDIAN - 1,
      amount: Math.max(0, assignments.value - (CONTEXT_ASSIGNMENTS_MEDIAN - 1)) }
  return [{ fingerprint: 'context:economy', target: '执行体派工轮次与上下文压缩（src/executor/dsh.ts、src/app/sessions.ts 的 compaction 配置）',
    hypothesis: `每单派工中位 ${assignments.value} 次、compaction ${compactions} 次：同一张单被反复派工或上下文被反复压缩，先压流程冗余再谈加并发。`,
    evidence: `近 ${RULE_WINDOW_DAYS} 日：context.assignmentsMedian=${assignments.value}（线 ${CONTEXT_ASSIGNMENTS_MEDIAN}，取自 ${assignments.day}）、`
      + `context.compactions=${compactions}（线 ${CONTEXT_COMPACTIONS}）`,
    expectedDelta: 'context.assignmentsMedian 与 context.compactions 下降', risk: 'low',
    baselineMetrics: { 'context.assignmentsMedian': assignments.value, 'context.compactions': compactions }, savings }]
} }

/** 维6：失败报告过下限且格式错/超时/限流占比过线，模型分层或重试策略该重看。 */
const modelStability: RsiRule = { id: 'models.stability', run(context) {
  const failed = total(context, 'models.failedReports')
  if (failed < RSI_MIN_SAMPLES) return []
  const malformed = total(context, 'models.malformed'), timeouts = total(context, 'models.timeouts'), limited = total(context, 'models.rateLimited')
  const errors = malformed + timeouts + limited
  if (!errors || errors / failed < MODEL_ERROR_SHARE) return []
  const firstPass = total(context, 'models.firstPass')
  return [{ fingerprint: 'models:stability', target: '模型分层与槽位稳定性（src/policy.ts 的模型配置、src/executor/dsh.ts 的重试）',
    hypothesis: `失败报告 ${failed} 份里 ${errors} 份是格式错/超时/限流（${share(errors / failed)}）：先查槽位稳定性与重试，再谈换模型。`,
    evidence: `近 ${RULE_WINDOW_DAYS} 日：models.failedReports=${failed}、MALFORMED ${malformed}、超时 ${timeouts}、429 ${limited}`
      + `（错误占比 ${share(errors / failed)}，线 ${share(MODEL_ERROR_SHARE)}），一次通过 ${firstPass}`,
    expectedDelta: 'models.failedReports、models.malformed、models.timeouts 下降', risk: 'high',
    baselineMetrics: { 'models.failedReports': failed, 'models.malformed': malformed, 'models.timeouts': timeouts },
    savings: { kind: 'count', metric: 'models.failedReports', from: failed, to: Math.max(0, failed - errors), amount: Math.min(failed, errors) } }]
} }

/** One measured architecture bottleneck before it becomes a path: its weight orders it, its hard numbers fill the proposal. */
interface ArchCandidate {
  kind: string
  /** How far over its line: the heaviest 1-2 are proposed. */
  weight: number
  /** The real file the change would land in. */
  target: string
  symptom: string
  evidence: string
  expectedDelta: string
  baseline: Record<string, number>
  axis?: MaintenanceAxis
  proposalKind?: MaintenanceProposalKind
  targetComponent?: string
  repoClass?: ArchitectureRepoClass
  savings?: MaintenanceSavings
  overLine?: number
}

/** The modifiable component carrying the most of one subtraction reading: the actionable sample's owner. */
function heaviestModifiableComponent(snapshot: ArchitectureSnapshot, field: 'deadExports' | 'orphanFiles'): ArchitectureComponent | undefined {
  return [...snapshot.components ?? []]
    .filter(component => modifiableComponent(component.repoClass))
    .sort((left, right) => right[field] - left[field] || left.name.localeCompare(right.name))[0]
}

/**
 * 维7 架构健康（`architecture.ts` 的周快照）：只在新鲜快照上评估，只在实测瓶颈越线时立项，按严重度最多带出
 * `ARCH_MAX_PATHS` 条最重的路径。每条路径的 `baselineMetrics` 是快照与当前读数里的硬数，`expectedDelta` 是改后可核对
 * 的硬数（行数、毫秒、空耗线程数），`target` 指到真实文件；指纹带 ISO 周戳，同一周快照最多评估一次。
 */
const archOptimize: RsiRule = { id: 'arch.optimize', run(context) {
  const snapshot = context.architecture
  if (!snapshot) return []
  // 旧快照不评估：读数可能是一周多以前的，拿它立项就是拿过期证据派活。
  if (archSnapshotStale(snapshot.at, context.now)) return []
  const week = weekStamp(new Date(snapshot.at))
  const values = currentArchValues(snapshot, context.days, context.now)
  const moduleLines = values['arch.maxModuleLines'] ?? snapshot.maxModuleLines
  const largeModules = values['arch.largeModules'] ?? snapshot.largeModules
  const duplicates = values['arch.duplicateGroups'] ?? snapshot.duplicateGroups
  const growth = values['arch.growthStreak'] ?? snapshot.growthStreak
  const lag = values['arch.eventLoopLagP90Ms'], idle = values['arch.idlePolledThreads']
  const modulePath = snapshot.largestModule ?? 'src/maintenance/rsi.ts'
  const candidates: ArchCandidate[] = []
  if (moduleLines >= archLine('module-lines')) candidates.push({ kind: 'module-lines', weight: moduleLines / ARCH_MAX_MODULE_LINES, target: modulePath,
    symptom: `最大模块 ${modulePath} 已 ${moduleLines} 行（线 ${ARCH_MAX_MODULE_LINES}）：单文件过大，读改、复核与并行都受限。`,
    evidence: `架构快照 ${snapshot.at}（${week}）：arch.maxModuleLines=${moduleLines}、arch.largeModules=${largeModules}（≥${ARCH_LARGE_MODULE_LINES} 行），阈值 ${ARCH_MAX_MODULE_LINES}`,
    expectedDelta: `最大模块 ${moduleLines} → ≤${ARCH_LARGE_MODULE_LINES} 行（净删减 ≥${Math.max(0, moduleLines - ARCH_LARGE_MODULE_LINES)} 行）`,
    baseline: { 'arch.maxModuleLines': moduleLines, 'arch.largeModules': largeModules },
    savings: { kind: 'lines', metric: 'arch.maxModuleLines', from: moduleLines, to: ARCH_LARGE_MODULE_LINES,
      amount: Math.max(0, moduleLines - ARCH_LARGE_MODULE_LINES) } })
  if (largeModules >= archLine('large-modules')) candidates.push({ kind: 'large-modules', weight: largeModules / ARCH_LARGE_MODULES, target: modulePath,
    symptom: `${largeModules} 个模块 ≥${ARCH_LARGE_MODULE_LINES} 行（线 ${ARCH_LARGE_MODULES}）：巨石不止一处，先拆最大的 ${modulePath}。`,
    evidence: `架构快照 ${snapshot.at}（${week}）：arch.largeModules=${largeModules}（阈值 ${ARCH_LARGE_MODULES}），最大 ${modulePath} ${moduleLines} 行`,
    expectedDelta: `≥${ARCH_LARGE_MODULE_LINES} 行的模块 ${largeModules} → ≤1，最大模块净删减 ≥${Math.max(0, moduleLines - ARCH_LARGE_MODULE_LINES)} 行`,
    baseline: { 'arch.largeModules': largeModules, 'arch.maxModuleLines': moduleLines },
    savings: { kind: 'count', metric: 'arch.largeModules', from: largeModules, to: 1, amount: Math.max(0, largeModules - 1) } })
  if (duplicates >= archLine('duplicate-exports')) {
    const sample = snapshot.duplicateSample
    candidates.push({ kind: 'duplicate-exports', weight: duplicates / ARCH_DUPLICATE_GROUPS, target: sample?.files[0] ?? 'src/maintenance/telemetry.ts',
      symptom: `${duplicates} 组同名导出在多个文件里是同一份实现（线 ${ARCH_DUPLICATE_GROUPS}）：改一处漏一处。`,
      evidence: `架构快照 ${snapshot.at}（${week}）：arch.duplicateGroups=${duplicates}`
        + `${sample ? `；样例 ${sample.name} 出现在 ${sample.files.join('、')}（${sample.lines} 行）` : ''}，最小实现体 ${ARCH_DUPLICATE_MIN_LINES} 行`,
      expectedDelta: `重复实现组 ${duplicates} → 0${sample ? `（合并净删减 ≥${sample.lines} 行）` : ''}`,
      baseline: { 'arch.duplicateGroups': duplicates },
      savings: { kind: 'count', metric: 'arch.duplicateGroups', from: duplicates, to: 0, amount: duplicates } })
  }
  if (lag !== undefined && lag >= archLine('event-loop-lag')) candidates.push({ kind: 'event-loop-lag', weight: lag / ARCH_EVENT_LOOP_LAG_P90_MS,
    target: 'src/maintenance/scheduling.ts',
    symptom: `事件循环延迟 P90 ${lag}ms（线 ${ARCH_EVENT_LOOP_LAG_P90_MS}ms）：维护轮与请求在同一循环上互相卡，长循环要先让出。`,
    evidence: `近 ${RULE_WINDOW_DAYS} 日 arch.eventLoopLagP90Ms=${lag}（setImmediate 偏差的 P90），阈值 ${ARCH_EVENT_LOOP_LAG_P90_MS}`,
    expectedDelta: `事件循环延迟 P90 ${lag}ms → ≤${ARCH_EVENT_LOOP_LAG_P90_MS}ms`, baseline: { 'arch.eventLoopLagP90Ms': lag },
    axis: 'perf_cost', proposalKind: 'perf_optimize', targetComponent: KERNEL_COMPONENT, repoClass: 'own_public',
    savings: { kind: 'ms', metric: 'arch.eventLoopLagP90Ms', from: lag, to: ARCH_EVENT_LOOP_LAG_P90_MS,
      amount: Math.max(0, lag - ARCH_EVENT_LOOP_LAG_P90_MS) }, overLine: lag / ARCH_EVENT_LOOP_LAG_P90_MS })
  // 单点 arch.maintenanceRoundMs 不再立项（一次毛刺会误报）：维护轮耗时由 perf.roundP90Ms 在足够样本时由
  // perf.overhead 规则判定，这里只保留其它架构维度。
  // 减法与反熵增候选（卷宗模块 1）：死导出、孤儿文件、闲置包与净行数差都取自同一份快照，样例直指 file:symbol / 文件 / 包名。
  // 只对可修改组件产出候选；actionable 字段是可修改组件口径，旧快照 fallback 到全局计数但无可修改样例时不产出（避免指向第三方仓）。
  const deadOwner = heaviestModifiableComponent(snapshot, 'deadExports')
  const deadActionable = snapshot.actionableDeadExports
  const dead = deadActionable ?? (snapshot.deadExports ?? 0)
  const deadGlobal = snapshot.deadExports ?? 0
  const deadSamples = deadActionable !== undefined ? (snapshot.actionableDeadExportSamples ?? []) : []
  const deadSample = deadSamples[0]
  if (dead >= archLine('dead-exports') && deadOwner && deadSample) {
    const lead = deadSamples.slice(0, 3).map(item => `${item.file}:${item.symbol}`).join('、') || '无可修改样例'
    const scope = deadActionable !== undefined ? '可修改组件 actionable' : '全局计数 fallback（旧快照）'
    candidates.push({ kind: 'dead-exports', weight: dead / ARCH_DEAD_EXPORTS, target: deadSample.file,
      symptom: `${dead} 个具名导出在可修改组件内没有任何其他源码引用（线 ${ARCH_DEAD_EXPORTS}，${scope}）：死导出只增不减，先删最重的几处（如 ${deadSample.file}:${deadSample.symbol}）。`,
      evidence: `架构快照 ${snapshot.at}（${week}）：arch.deadExports actionable=${dead}（全局观测=${deadGlobal}，阈值 ${ARCH_DEAD_EXPORTS}，${scope}），样例 ${lead}`,
      expectedDelta: `可修改组件死导出 ${dead} → 0（先删样例点名的导出）`, baseline: { 'arch.deadExports': dead },
      axis: 'anti_bloat', proposalKind: 'code_prune', targetComponent: deadOwner.name,
      repoClass: deadOwner.repoClass,
      savings: { kind: 'count', metric: 'arch.deadExports', from: dead, to: 0, amount: dead }, overLine: dead / ARCH_DEAD_EXPORTS })
  }
  const orphanOwner = heaviestModifiableComponent(snapshot, 'orphanFiles')
  const orphanActionable = snapshot.actionableOrphanFiles
  const orphans = orphanActionable ?? (snapshot.orphanFiles ?? 0)
  const orphanGlobal = snapshot.orphanFiles ?? 0
  const orphanSamples = orphanActionable !== undefined ? (snapshot.actionableOrphanFileSamples ?? []) : []
  const orphanSample = orphanSamples[0]
  if (orphans >= archLine('orphan-files') && orphanOwner && orphanSample) {
    const lead = orphanSamples.slice(0, 3).join('、') || '无可修改样例'
    const scope = orphanActionable !== undefined ? '可修改组件 actionable' : '全局计数 fallback（旧快照）'
    candidates.push({ kind: 'orphan-files', weight: orphans / ARCH_ORPHAN_FILES, target: orphanSample,
      symptom: `${orphans} 个源码文件在可修改组件内既不是入口、也没有被同组件任何文件引用（线 ${ARCH_ORPHAN_FILES}，${scope}）：孤儿文件只增不减，先清样例点名的文件。`,
      evidence: `架构快照 ${snapshot.at}（${week}）：arch.orphanFiles actionable=${orphans}（全局观测=${orphanGlobal}，阈值 ${ARCH_ORPHAN_FILES}，${scope}），样例 ${lead}`,
      expectedDelta: `可修改组件孤儿文件 ${orphans} → 0（先清样例点名的文件）`, baseline: { 'arch.orphanFiles': orphans },
      axis: 'anti_bloat', proposalKind: 'code_prune', targetComponent: orphanOwner.name,
      repoClass: orphanOwner.repoClass,
      savings: { kind: 'count', metric: 'arch.orphanFiles', from: orphans, to: 0, amount: orphans }, overLine: orphans / ARCH_ORPHAN_FILES })
  }
  const unused = snapshot.unusedBundles ?? 0
  if (unused >= archLine('unused-bundles')) {
    const samples = snapshot.unusedBundleSamples ?? []
    candidates.push({ kind: 'unused-bundles', weight: unused / ARCH_UNUSED_BUNDLES,
      target: samples[0] ?? '配置的组件存档目录（bundleArchiveDir）',
      symptom: `${unused} 个已存档的组件包没有被当前 profile 挂载（线 ${ARCH_UNUSED_BUNDLES}）：先盘点再决定是否移出存档，不自动删除任何文件。`,
      evidence: `架构快照 ${snapshot.at}（${week}）：arch.unusedBundles=${unused}（阈值 ${ARCH_UNUSED_BUNDLES}），Top ${samples.slice(0, 5).join('、') || '无名称'}`,
      expectedDelta: `闲置包 ${unused} → 0（移出存档或删除清单由人复核）`, baseline: { 'arch.unusedBundles': unused },
      axis: 'anti_bloat', proposalKind: 'plugin_slim', targetComponent: samples[0] ?? KERNEL_COMPONENT, repoClass: 'local_bundle',
      savings: { kind: 'count', metric: 'arch.unusedBundles', from: unused, to: 0, amount: unused }, overLine: unused / ARCH_UNUSED_BUNDLES })
  }
  const delta = snapshot.netLineDelta ?? 0
  if (delta >= archLine('net-growth')) {
    candidates.push({ kind: 'net-growth', weight: delta / ARCH_NET_LINE_GROWTH, target: modulePath,
      symptom: `相对上一份快照净增 ${delta} 行（线 ${ARCH_NET_LINE_GROWTH} 行）：只加不删的演进持续变贵，先做一轮净删减。`,
      evidence: `架构快照 ${snapshot.at}（${week}）：arch.netLineDelta=+${delta}（阈值 ${ARCH_NET_LINE_GROWTH}），当前 ${snapshot.sourceFiles} 文件 / ${snapshot.sourceLines} 行`,
      expectedDelta: `净行数差 +${delta} → ≤0（净删减 ≥${delta} 行）`, baseline: { 'arch.netLineDelta': delta },
      axis: 'anti_bloat', proposalKind: 'code_prune', targetComponent: KERNEL_COMPONENT, repoClass: 'own_public',
      savings: { kind: 'lines', metric: 'arch.netLineDelta', from: delta, to: 0, amount: delta }, overLine: delta / ARCH_NET_LINE_GROWTH })
  }
  if (idle !== undefined && idle >= archLine('idle-polling')) candidates.push({ kind: 'idle-polling', weight: idle / ARCH_IDLE_POLLED_THREADS,
    target: 'src/sources/poll.ts',
    symptom: `${idle} 个线程仍被订阅却 7 天没有新触发（线 ${ARCH_IDLE_POLLED_THREADS}）：轮询在为空线程付钱。`,
    evidence: `近 ${RULE_WINDOW_DAYS} 日 arch.idlePolledThreads=${idle}（订阅非空且 Thread.lastAt 缺失或超过 ${ARCH_IDLE_THREAD_WINDOW_MS / 86_400_000} 天），阈值 ${ARCH_IDLE_POLLED_THREADS}`,
    expectedDelta: `空耗线程 ${idle} → ≤${ARCH_IDLE_POLLED_THREADS - 1}（退订 ${Math.max(1, idle - ARCH_IDLE_POLLED_THREADS + 1)} 个）`,
    baseline: { 'arch.idlePolledThreads': idle } })
  if (growth >= archLine('growth-streak')) candidates.push({ kind: 'growth-streak', weight: growth / ARCH_GROWTH_STREAK, target: modulePath,
    symptom: `源码连续 ${growth} 期只增不减（线 ${ARCH_GROWTH_STREAK}）：没有删除的演进会持续变贵。`,
    evidence: `架构快照 ${snapshot.at}（${week}）：arch.growthStreak=${growth}，当前 ${snapshot.sourceFiles} 文件 / ${snapshot.sourceLines} 行，阈值 ${ARCH_GROWTH_STREAK}`,
    expectedDelta: `源码总行数 ${snapshot.sourceLines} → 回落，连续增长 ${growth} → 0`,
    baseline: { 'arch.growthStreak': growth, 'arch.sourceLines': snapshot.sourceLines },
    savings: { kind: 'count', metric: 'arch.growthStreak', from: growth, to: 0, amount: growth } })
  return candidates.sort((left, right) => right.weight - left.weight || left.kind.localeCompare(right.kind)).slice(0, ARCH_MAX_PATHS).map(candidate => {
    const fingerprint = `arch:optimize:${week}:${candidate.kind}`
    const risk = riskOfPath({ fingerprint, symptom: candidate.symptom, suggestedPath: candidate.target })
    return { fingerprint, target: candidate.target, hypothesis: candidate.symptom, evidence: candidate.evidence,
      expectedDelta: candidate.expectedDelta, risk, baselineMetrics: candidate.baseline, snapshotAt: snapshot.at,
      ...candidate.axis === undefined ? {} : { axis: candidate.axis },
      ...candidate.proposalKind === undefined ? {} : { proposalKind: candidate.proposalKind },
      ...candidate.targetComponent === undefined ? {} : { targetComponent: candidate.targetComponent },
      ...candidate.repoClass === undefined ? {} : { repoClass: candidate.repoClass },
      ...candidate.savings === undefined ? {} : { savings: candidate.savings },
      ...candidate.overLine === undefined ? {} : { overLine: candidate.overLine } }
  })
} }

/** Where each slow stage of a maintenance round is fixed, for the perf rule's attribution. */
const STAGE_TARGET: Record<string, string> = {
  inspectProbesMs: 'src/maintenance/inspector.ts 的探针与 src/maintenance/service.ts 的探针阶段',
  archScanMs: 'src/maintenance/architecture.ts 的扫描预算与批大小',
  metricsMs: 'src/maintenance/telemetry.ts 的 recordMetrics 与 src/app/store.ts 的汇总查询',
  rsiCycleMs: 'src/maintenance/rsi/engine.ts 与 cycle.ts 的评估与合并',
}

/**
 * 维7 运行时性能（perf_cost）：维护轮耗时不看单点末值，只看当日足够样本的 P90（少于
 * `PERF_ROUND_MIN_SAMPLES` 个样本不判，杜绝一轮毛刺误报），并按最近一轮的分阶段耗时指出最慢阶段；
 * 进程/存储占用与热重载耗时各自越线时单独立项。
 */
const perfOverhead: RsiRule = { id: 'perf.overhead', run(context) {
  const out: RsiRuleOutput[] = []
  const p90 = newest(context, 'perf.roundP90Ms'), samples = newest(context, 'perf.roundSamples')
  if (samples.value >= PERF_ROUND_MIN_SAMPLES && p90.value >= PERF_ROUND_P90_MS) {
    const stages = context.perf?.stages
    const stage = context.perf?.slowestStage
    const slowest = stage === undefined ? undefined : stages?.[stage]
    const where = stage === undefined ? '最慢阶段未记录' : `最慢阶段 ${stage} ${Math.round(slowest ?? 0)}ms`
    const target = stage === undefined ? 'src/maintenance/service.ts 的维护轮' : STAGE_TARGET[stage] ?? KERNEL_COMPONENT
    out.push({ fingerprint: 'perf:round-p90', target,
      hypothesis: `当日 ${samples.value} 轮慢通道维护轮耗时 P90 ${p90.value}ms（线 ${PERF_ROUND_P90_MS}ms）：先压 ${where}，再谈降低巡检频率。`,
      evidence: `近 ${RULE_WINDOW_DAYS} 日 perf.roundP90Ms=${p90.value}（样本 ${samples.value} ≥ ${PERF_ROUND_MIN_SAMPLES}，取自 ${p90.day}；阈值 ${PERF_ROUND_P90_MS}ms）`
        + (stages === undefined ? '' : `；分阶段 ${Object.entries(stages).map(([name, ms]) => `${name}=${Math.round(ms)}ms`).join('、')}`),
      expectedDelta: `维护轮 P90 ${p90.value}ms → ≤${PERF_ROUND_P90_MS}ms（${where}）`,
      risk: 'low', baselineMetrics: { 'perf.roundP90Ms': p90.value, 'perf.roundSamples': samples.value },
      axis: 'perf_cost', proposalKind: 'perf_optimize', targetComponent: KERNEL_COMPONENT, repoClass: 'own_public',
      savings: { kind: 'ms', metric: 'perf.roundP90Ms', from: p90.value, to: PERF_ROUND_P90_MS, amount: Math.max(0, p90.value - PERF_ROUND_P90_MS) },
      overLine: p90.value / PERF_ROUND_P90_MS })
  }
  const occupancy: { name: string; metric: string; line: number; kind: MaintenanceSavings['kind']; target: string }[] = [
    { name: 'rss', metric: 'perf.rssMb', line: PERF_RSS_MB, kind: 'mb', target: 'src/maintenance/telemetry.ts 与进程常驻对象（缓存、会话表）' },
    { name: 'heap', metric: 'perf.heapUsedMb', line: PERF_HEAP_MB, kind: 'mb', target: 'src/maintenance/telemetry.ts 与进程内缓存' },
    { name: 'db', metric: 'perf.dbSizeMb', line: PERF_DB_MB, kind: 'mb', target: 'src/app/store.ts 的保留上限与清理' },
    { name: 'reload', metric: 'perf.reloadMs', line: PERF_RELOAD_MS, kind: 'ms', target: 'src/app/runtime.ts 的初始化与 src/app/sessions.ts 的恢复' },
  ]
  for (const item of occupancy) {
    const reading = newest(context, item.metric)
    if (!reading.value || reading.value < item.line) continue
    out.push({ fingerprint: `perf:${item.name}`, target: item.target,
      hypothesis: `${item.metric}=${reading.value}（线 ${item.line}，取自 ${reading.day}）：占用的资源只涨不降，先查常驻对象与保留上限。`,
      evidence: `近 ${RULE_WINDOW_DAYS} 日 ${item.metric}=${reading.value}（阈值 ${item.line}，取自 ${reading.day}）`,
      expectedDelta: `${item.metric} ${reading.value} → ≤${item.line}`, risk: 'low', baselineMetrics: { [item.metric]: reading.value },
      axis: 'perf_cost', proposalKind: 'perf_optimize', targetComponent: KERNEL_COMPONENT, repoClass: 'own_public',
      savings: { kind: item.kind, metric: item.metric, from: reading.value, to: item.line, amount: Math.max(0, reading.value - item.line) },
      overLine: reading.value / item.line })
  }
  return out
} }

/** 维3 蜂群异常回收门禁：当天回收重派增量越线时单独立项（同批续跑提醒由 swarm.efficiency 让开，不重复开单）。 */
const swarmReclaims: RsiRule = { id: 'swarm.reclaims', run(context) {
  const reclaims = newest(context, 'swarm.reclaims')
  if (reclaims.value < SWARM_RECLAIMS_HOTSPOT) return []
  return [{ fingerprint: 'reclaims:swarm',
    target: '蜂群调度器的重试回收（src/swarm/scheduler.ts 的 retries、src/executor/dsh.ts 的唤醒与恢复）',
    hypothesis: `当日调度器回收重派增量 ${reclaims.value} 次（线 ${SWARM_RECLAIMS_HOTSPOT}，取自 ${reclaims.day}，按 scheduler retries 游标差分）：席位被反复回收重派，先查中断与重启的根因再谈派发策略。`,
    evidence: `当日 swarm.reclaims 增量=${reclaims.value}（阈值 ${SWARM_RECLAIMS_HOTSPOT}，取自 ${reclaims.day}；口径=当日 scheduler retries 游标差分，首次观测只建基线不计历史存量）`,
    expectedDelta: `当日 swarm.reclaims 增量 ${reclaims.value} → ≤${SWARM_RECLAIMS_HOTSPOT - 1}`, risk: 'low',
    baselineMetrics: { 'swarm.reclaims': reclaims.value }, axis: 'flow_waste', proposalKind: 'flow_fix',
    targetComponent: KERNEL_COMPONENT, repoClass: 'own_public',
    savings: { kind: 'count', metric: 'swarm.reclaims', from: reclaims.value, to: 0, amount: reclaims.value },
    overLine: reclaims.value / SWARM_RECLAIMS_HOTSPOT }]
} }

/** 静态上下文冷面（anti_bloat）：已注入提示词却近窗口零调用的工具 / 技能，用 KV 里的 Top 名称点名最该裁的。 */
const surfaceCold: RsiRule = { id: 'surface.cold', run(context) {
  // Coverage boundary: live sessions only, cursor-incremental, MAINTENANCE_EVENT_CAP=500 per round; MCP tool-result
  // events are captured by normalization but may be missed when sessions are offline or capped.
  if (context.surface?.coverageInsufficient) return []
  const coverageNote = context.surface?.coverageNote ?? '覆盖边界：仅扫描 live sessions、cursor 增量、每轮 cap 500，可能漏计 MCP 或离线 session 调用；surfaceCalls 为持久 last-call 表（跨轮累积）'
  const tools = newest(context, 'surface.zeroCallTools'), skills = newest(context, 'surface.zeroCallSkills')
  const top = (names: readonly string[] | undefined): string => names?.length ? names.join('、') : '（Top 名称见 KV，本轮未记录）'
  const out: RsiRuleOutput[] = []
  if (tools.value >= SURFACE_ZERO_CALL_MIN) out.push({ fingerprint: 'surface:cold-tools',
    target: '工具注册与说明（src/app/tools 的字段 describe 与各角色的注入工具面）',
    hypothesis: `已注入提示词的工具里有 ${tools.value} 个近窗口一次都没被调用（最重的：${top(context.surface?.zeroCallTools)}）：删掉或按需暴露能直接降每轮固定税。`,
    evidence: `近 ${RULE_WINDOW_DAYS} 日 surface.zeroCallTools=${tools.value}（取自 ${tools.day}），零调用窗口 ${context.surface?.windowDays ?? '见 KV'} 天，Top：${top(context.surface?.zeroCallTools)}。${coverageNote}`,
    expectedDelta: `surface.zeroCallTools ${tools.value} → 0（先裁最重的几个）`, risk: 'low',
    baselineMetrics: { 'surface.zeroCallTools': tools.value }, axis: 'anti_bloat', proposalKind: 'code_prune',
    targetComponent: KERNEL_COMPONENT, repoClass: 'own_public',
    savings: { kind: 'count', metric: 'surface.zeroCallTools', from: tools.value, to: 0, amount: tools.value },
    overLine: tools.value / SURFACE_ZERO_CALL_MIN })
  if (skills.value >= SURFACE_ZERO_CALL_MIN) out.push({ fingerprint: 'surface:cold-skills',
    target: '内置技能注册行（src/app/skill-files.ts 的 bundledSkills 与 SKILL_PREFIX）',
    hypothesis: `已注入提示词的技能里有 ${skills.value} 个近窗口一次都没被调用（最重的：${top(context.surface?.zeroCallSkills)}）：按需加载或删掉冷技能能省注册行与误触发。`,
    evidence: `近 ${RULE_WINDOW_DAYS} 日 surface.zeroCallSkills=${skills.value}（取自 ${skills.day}），零调用窗口 ${context.surface?.windowDays ?? '见 KV'} 天，Top：${top(context.surface?.zeroCallSkills)}。${coverageNote}`,
    expectedDelta: `surface.zeroCallSkills ${skills.value} → 0（先裁最重的几个）`, risk: 'low',
    baselineMetrics: { 'surface.zeroCallSkills': skills.value }, axis: 'anti_bloat', proposalKind: 'code_prune',
    targetComponent: KERNEL_COMPONENT, repoClass: 'own_public',
    savings: { kind: 'count', metric: 'surface.zeroCallSkills', from: skills.value, to: 0, amount: skills.value },
    overLine: skills.value / SURFACE_ZERO_CALL_MIN })
  return out
} }

/** 外源进化转化（external_conversion）：外部进件投得多、落地得少时立项查卡在哪一段。 */
const intakeYield: RsiRule = { id: 'intake.yield', run(context) {
  const submitted = total(context, 'intake.submitted'), landed = total(context, 'intake.landed')
  if (submitted < RSI_MIN_SAMPLES) return []
  const rate = landed / submitted
  if (rate >= INTAKE_LANDING_RATE) return []
  const target = Math.ceil(submitted * INTAKE_LANDING_RATE)
  return [{ fingerprint: 'intake:conversion',
    target: '外部进件桥与落地管道（src/maintenance/proposal.ts、src/maintenance/service.ts 的 submitProposal 与 bindAssessmentTicket）',
    hypothesis: `近 ${RULE_WINDOW_DAYS} 日外部进件 ${submitted} 条只落地 ${landed} 条（${share(rate)}）：进件热闹但转化低，先查卡在哪一段。`,
    evidence: `近 ${RULE_WINDOW_DAYS} 日 intake.submitted=${submitted}、intake.landed=${landed}（转化率 ${share(rate)}，线 ${share(INTAKE_LANDING_RATE)}）`,
    expectedDelta: `intake.landed/intake.submitted 转化率升到 ${share(INTAKE_LANDING_RATE)} 以上`, risk: 'low',
    baselineMetrics: { 'intake.submitted': submitted, 'intake.landed': landed },
    savings: { kind: 'count', metric: 'intake.landed', from: landed, to: target, amount: Math.max(0, target - landed) },
    axis: 'external_conversion', proposalKind: 'flow_fix', targetComponent: KERNEL_COMPONENT, repoClass: 'own_public',
    overLine: INTAKE_LANDING_RATE / Math.max(rate, 0.01) }]
} }

/**
 * The metadata every rule stamps on its proposals (卷宗模块 3): each rule belongs to exactly one of the four stable
 * axes. `stamp` fills these defaults, lets a rule override any of them per proposal (a component-level target, a perf
 * axis for one candidate inside the arch rule), drops proposals against `third_party_readonly` components, computes
 * the deterministic priority score from severity, over-line ratio, component weight and saving yield, and appends the
 * explicit PR mandate to pure optimization / pruning proposals on allowed classes.
 */
export const RULE_META: Record<string, RsiRuleMeta> = {
  'tax.pressure': { axis: 'perf_cost', proposalKind: 'perf_optimize', targetComponent: KERNEL_COMPONENT, repoClass: 'own_public' },
  'review.returns': { axis: 'flow_waste', proposalKind: 'flow_fix', targetComponent: KERNEL_COMPONENT, repoClass: 'own_public' },
  'probe.recurring': { axis: 'flow_waste', proposalKind: 'flow_fix', targetComponent: KERNEL_COMPONENT, repoClass: 'own_public' },
  'followup.backlog': { axis: 'flow_waste', proposalKind: 'flow_fix', targetComponent: KERNEL_COMPONENT, repoClass: 'own_public' },
  'eval.unavailable': { axis: 'flow_waste', proposalKind: 'flow_fix', targetComponent: KERNEL_COMPONENT, repoClass: 'own_public' },
  'outbox.failures': { axis: 'flow_waste', proposalKind: 'flow_fix', targetComponent: KERNEL_COMPONENT, repoClass: 'own_public' },
  'stage.bottleneck': { axis: 'flow_waste', proposalKind: 'flow_fix', targetComponent: KERNEL_COMPONENT, repoClass: 'own_public' },
  'rework.roots': { axis: 'flow_waste', proposalKind: 'flow_fix', targetComponent: KERNEL_COMPONENT, repoClass: 'own_public' },
  'swarm.efficiency': { axis: 'flow_waste', proposalKind: 'flow_fix', targetComponent: KERNEL_COMPONENT, repoClass: 'own_public' },
  'tools.friction': { axis: 'flow_waste', proposalKind: 'flow_fix', targetComponent: KERNEL_COMPONENT, repoClass: 'own_public' },
  'context.economy': { axis: 'perf_cost', proposalKind: 'perf_optimize', targetComponent: KERNEL_COMPONENT, repoClass: 'own_public' },
  'models.stability': { axis: 'flow_waste', proposalKind: 'flow_fix', targetComponent: KERNEL_COMPONENT, repoClass: 'own_public' },
  'arch.optimize': { axis: 'anti_bloat', proposalKind: 'code_prune', targetComponent: KERNEL_COMPONENT, repoClass: 'own_public' },
  'perf.overhead': { axis: 'perf_cost', proposalKind: 'perf_optimize', targetComponent: KERNEL_COMPONENT, repoClass: 'own_public' },
  'swarm.reclaims': { axis: 'flow_waste', proposalKind: 'flow_fix', targetComponent: KERNEL_COMPONENT, repoClass: 'own_public' },
  'surface.cold': { axis: 'anti_bloat', proposalKind: 'code_prune', targetComponent: KERNEL_COMPONENT, repoClass: 'own_public' },
  'intake.yield': { axis: 'external_conversion', proposalKind: 'flow_fix', targetComponent: KERNEL_COMPONENT, repoClass: 'own_public' },
}

function stamp(rule: RsiRule): RsiRule {
  return { id: rule.id, run: context => {
    const meta = RULE_META[rule.id] ?? { axis: 'flow_waste' as const, proposalKind: 'flow_fix' as const,
      targetComponent: KERNEL_COMPONENT, repoClass: 'own_public' as const }
    return rule.run(context).flatMap(output => {
      const { overLine, ...fields } = output
      const repoClass = fields.repoClass ?? meta.repoClass
      // Third-party components are profiled only: a change proposal against them is never produced.
      if (!modifiableComponent(repoClass)) return []
      const proposalKind = fields.proposalKind ?? meta.proposalKind
      const axis = fields.axis ?? meta.axis
      const mandate = prMandateOf(repoClass, proposalKind)
      const scored: RsiRuleOutput = { ...fields, axis, proposalKind,
        targetComponent: fields.targetComponent ?? meta.targetComponent, repoClass,
        priorityScore: priorityScoreOf({ severity: fields.fingerprint.startsWith('probe:recurring') ? 'mismatch' : 'warn',
          ...overLine === undefined ? {} : { overLine }, repoClass, ...fields.savings === undefined ? {} : { savings: fields.savings } }),
        source: fields.source ?? rule.id,
        ...mandate === undefined ? {} : { hypothesis: `${fields.hypothesis}${fields.hypothesis.endsWith('。') ? '' : '。'}${mandate}` } }
      return [scored]
    })
  } }
}

/** Every rule, in the order their proposals are generated. Each one fires only on its own evidence floor. */
export const RSI_RULES: readonly RsiRule[] = [taxPressure, reviewReturns, probeRecurring, followupBacklog, evalUnavailable, outboxFailures,
  stageBottleneck, reworkRoots, swarmEfficiency, toolFriction, contextEconomy, modelStability, archOptimize, perfOverhead,
  swarmReclaims, surfaceCold, intakeYield].map(stamp)
