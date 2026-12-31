/**
 * The 13 deterministic rules and the one exported list: each reads the evaluation context and proposes only when
 * its evidence clears a floor. Pure functions of the context - they never write.
 */
import { followupPool } from '../../core/index.ts'
import { LIMITS } from '../../limits.ts'
import type { PrefixRole } from '../../app/tax.ts'
import type { MaintenanceProbeFinding } from '../../app/views/maintenance.ts'
import { weekStamp } from '../architecture.ts'
import { windowMetrics } from '../telemetry.ts'
import { share } from '../summary.ts'
import { ARCH_DUPLICATE_GROUPS, ARCH_DUPLICATE_MIN_LINES, ARCH_EVENT_LOOP_LAG_P90_MS, ARCH_GROWTH_STREAK, ARCH_IDLE_POLLED_THREADS,
  ARCH_IDLE_THREAD_WINDOW_MS, ARCH_LARGE_MODULES, ARCH_LARGE_MODULE_LINES, ARCH_MAX_MODULE_LINES, ARCH_MAX_PATHS, ARCH_ROUND_MS,
  CONTEXT_ASSIGNMENTS_MEDIAN, CONTEXT_COMPACTIONS, FOLLOWUP_BACKLOG, MODEL_ERROR_SHARE, REVIEW_RETURN_RATE, RSI_MIN_SAMPLES,
  RSI_RECURRENCE_WINDOW_MS, STAGE_CLOSE_LAG_MIN, STAGE_WORK_P90_MIN, SWARM_NUDGE_HOTSPOT, SWARM_OUTPUT_RATIO, TAX_PRESSURE,
  TOOL_FAILURE_SHARE } from '../thresholds.ts'
import { OUTBOX_FAILURES, UNAVAILABLE_RATE } from './constants.ts'
import { archLine, archSnapshotStale, currentArchValues } from './dimensions.ts'
import { classOfFingerprint, riskOfPath } from './paths.ts'
import type { RsiContext, RsiRule } from './types.ts'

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
      baselineMetrics: { [`tax.${role}Chars`]: chars.value, [`tax.${role}Bytes`]: bytes.value } }]
  })
} }

/** Review returns out of all reviewed reports: the report gate and the worker's report discipline disagree. */
const reviewReturns: RsiRule = { id: 'review.returns', run(context) {
  const returned = total(context, 'reviews.returned'), passed = total(context, 'reviews.passed')
  const reviewed = returned + passed
  if (reviewed < RSI_MIN_SAMPLES) return []
  const rate = returned / reviewed
  if (rate < REVIEW_RETURN_RATE) return []
  return [{ fingerprint: 'review:returns', target: '复核报告门槛与 worker 报告纪律（src/app/sessions.ts 的 reviewPrompt、prompts/work.md）',
    hypothesis: `近 ${RULE_WINDOW_DAYS} 日 ${reviewed} 次复核里有 ${returned} 次被打回（${share(rate)}），报告门槛与 worker 实际交出的报告对不上；把判据写清或对齐能让来回变少。`,
    evidence: `近 ${RULE_WINDOW_DAYS} 日 reviews.returned=${returned}、reviews.passed=${passed}，打回率 ${share(rate)}（阈值 ${share(REVIEW_RETURN_RATE)}，分母下限 ${RSI_MIN_SAMPLES}）`,
    expectedDelta: 'reviews.returned 下降、reviews.passed 上升', risk: 'low',
    baselineMetrics: { 'reviews.returned': returned, 'reviews.passed': passed } }]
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
    return [{
      fingerprint: `probe:recurring:${finding.fingerprint}`,
      target: `探针 ${finding.probeId} 对应的配置或部署（src/maintenance/inspector.ts）`,
      hypothesis: `同一个错配指纹在 ${count} 轮巡检里反复出现（最新一轮仍是 mismatch），说明它不是一次性噪声而是稳定的配置或部署错配；修掉源头后它才不再复现。`,
      evidence: `${finding.fingerprint} 在保留的 ${context.inspections.length} 轮巡检里近 ${Math.round(RSI_RECURRENCE_WINDOW_MS / 3_600_000)} 小时出现 ${count} 次；最近一次 ${finding.checkedAt}：${finding.evidence}`,
      expectedDelta: 'probes.mismatch 下降', risk: 'low' as const,
      baselineMetrics: { 'probes.mismatch': total(context, 'probes.mismatch') } }]
  })
} }

/** Follow-ups waiting in the pool while aggregation has produced almost nothing: the pool grows faster than it drains. */
const followupBacklog: RsiRule = { id: 'followup.backlog', run(context) {
  const pool = followupPool(context.tickets).length
  if (pool < FOLLOWUP_BACKLOG) return []
  const aggregated = total(context, 'followup.aggregated')
  return [{ fingerprint: 'followup:backlog',
    target: '尾巴聚合配置（src/core/tickets.ts 的 aggregateFollowups 与 FOLLOWUP_SOURCE_AGGREGATE_SIZE / FOLLOWUP_TAG_AGGREGATE_SIZE）',
    hypothesis: `尾巴池现有 ${pool} 条未接，而近 ${RULE_WINDOW_DAYS} 日只聚合了 ${aggregated} 张：池子进得比收得快。调聚合阈值、或先按来源收，能让积压降下来。`,
    evidence: `现在 followup.pool=${pool}（阈值 ${FOLLOWUP_BACKLOG}），近 ${RULE_WINDOW_DAYS} 日 followup.aggregated=${aggregated}`,
    expectedDelta: 'followup.pool 下降', risk: 'low',
    baselineMetrics: { 'followup.pool': pool, 'followup.aggregated': aggregated } }]
} }

/** Unavailable assessments out of the received Triggers: the assessor could not judge, so admission never happened. */
const evalUnavailable: RsiRule = { id: 'eval.unavailable', run(context) {
  const received = total(context, 'triggers.received'), unavailable = total(context, 'triggers.unavailable')
  if (received < RSI_MIN_SAMPLES) return []
  const rate = unavailable / received
  if (rate < UNAVAILABLE_RATE) return []
  return [{ fingerprint: 'eval:unavailable', target: '评估链路（src/app/assessment.ts 的模型调用与超时、src/policy.ts 的准入规则）',
    hypothesis: `近 ${RULE_WINDOW_DAYS} 日 ${received} 条入站里有 ${unavailable} 条评估不可用（${share(rate)}），接单判断根本没做成；先修评估可用性比调准入规则更有效。`,
    evidence: `近 ${RULE_WINDOW_DAYS} 日 triggers.received=${received}、triggers.unavailable=${unavailable}，不可用率 ${share(rate)}（阈值 ${share(UNAVAILABLE_RATE)}）`,
    expectedDelta: 'triggers.unavailable 下降', risk: 'low',
    baselineMetrics: { 'triggers.unavailable': unavailable, 'triggers.received': received } }]
} }

/** Reply effects failing again and again: retries alone are not getting them out, so backoff or the channel needs work. */
const outboxFailures: RsiRule = { id: 'outbox.failures', run(context) {
  const failing = context.outbox.filter(effect => effect.attempts >= OUTBOX_FAILURES)
  if (!failing.length) return []
  return [{ fingerprint: 'outbox:failures', target: 'Outbox 投递与重试（src/app/outbox.ts 的退避与放弃策略）',
    hypothesis: `${failing.length} 条回复连续失败 ≥ ${OUTBOX_FAILURES} 次，重试没有把它们送出去；调退避、或先修通道，才能把积压清掉。`,
    evidence: `连续失败的 reply effect ${failing.length} 条：${failing.slice(0, 5).map(item => `${item.key} attempts=${item.attempts}（${item.error.slice(0, 80)}）`).join('；')}`,
    expectedDelta: 'outbox.failed 下降', risk: 'low',
    baselineMetrics: { 'outbox.failed': failing.length } }]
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
  return [{ fingerprint: 'stage:bottleneck', target: '关单与派工节拍（src/core/tickets.ts 的关单、src/app/sessions.ts 的派工与 review 唤醒）',
    hypothesis: `阶段耗时越线：${where}；先把最长的一段压下来，再谈并发槽位。`,
    evidence: `近 ${RULE_WINDOW_DAYS} 日：待关单→关单中位 ${closeLag.value} 分钟（阈值 ${STAGE_CLOSE_LAG_MIN}，取自 ${closeLag.day}）、`
      + `施工 P90 ${workP90.value} 分钟（阈值 ${STAGE_WORK_P90_MIN}，取自 ${workP90.day}）`,
    expectedDelta: 'stage.closeLagMin 与 stage.workP90Min 下降', risk: 'low',
    baselineMetrics: { 'stage.closeLagMin': closeLag.value, 'stage.workP90Min': workP90.value } }]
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
  return [{ fingerprint: 'rework:roots', target: '复核报告门槛与 worker 报告纪律（src/app/sessions.ts 的 reviewPrompt、prompts/work.md）',
    hypothesis: `打回率 ${share(rate)} 越过 ${share(REVIEW_RETURN_RATE)}，主导根因是${root}；补对应检查清单或机械 pre-check 比加并发更有效。`,
    evidence: `近 ${RULE_WINDOW_DAYS} 日：rework.returned=${returned}、reviews.passed=${passed}（打回率 ${share(rate)}，阈值 ${share(REVIEW_RETURN_RATE)}，`
      + `分母下限 ${RSI_MIN_SAMPLES}）、rework.reopened=${reopened}、review 自写失败 ${authored}、ready 无验证 ${unverified}`,
    expectedDelta: 'rework.returned 与 rework.reopened 下降', risk: 'low',
    baselineMetrics: { 'rework.returned': returned, 'reviews.passed': passed, 'rework.reopened': reopened } }]
} }

/** 维3：写域冲突、续跑提醒热点或产出比过低，任一成立就先调拆单粒度与写域隔离。 */
const swarmEfficiency: RsiRule = { id: 'swarm.efficiency', run(context) {
  const conflicts = total(context, 'swarm.writeConflicts'), nudges = newest(context, 'swarm.nudges'), ratio = newest(context, 'swarm.outputRatio')
  const thin = ratio.value > 0 && ratio.value < SWARM_OUTPUT_RATIO
  if (!conflicts && nudges.value < SWARM_NUDGE_HOTSPOT && !thin) return []
  const why = [conflicts ? `写域重叠冲突 ${conflicts} 次` : '', nudges.value >= SWARM_NUDGE_HOTSPOT ? `续跑提醒 ${nudges.value} 次` : '',
    thin ? `产出比 ${share(ratio.value)} 低于 ${share(SWARM_OUTPUT_RATIO)}` : ''].filter(Boolean).join('、')
  return [{ fingerprint: 'board:efficiency', target: '蜂群拆单粒度与写域隔离（src/swarm/scheduler.ts、src/swarm/board.ts 的 writePaths）',
    hypothesis: `${why}：席位在互相踩写域或反复被推同一张卡；先调拆单粒度与写域模板，再看席位配比。`,
    evidence: `近 ${RULE_WINDOW_DAYS} 日：swarm.writeConflicts=${conflicts}、swarm.nudges=${nudges.value}（热点线 ${SWARM_NUDGE_HOTSPOT}，取自 ${nudges.day}）、`
      + `swarm.outputRatio=${ratio.value}（下限 ${SWARM_OUTPUT_RATIO}，取自 ${ratio.day}）`,
    expectedDelta: 'swarm.writeConflicts 与 swarm.nudges 下降、swarm.outputRatio 上升', risk: 'low',
    baselineMetrics: { 'swarm.writeConflicts': conflicts, 'swarm.nudges': nudges.value, 'swarm.outputRatio': ratio.value } }]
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
    baselineMetrics: { 'tools.failedCalls': failed, 'tools.paramInvalid': families[0][1], 'tools.guardBlocked': families[1][1] } }]
} }

/** 维5：每单派工轮次中位或 compaction 次数越线，先减流程冗余，再谈加槽位。 */
const contextEconomy: RsiRule = { id: 'context.economy', run(context) {
  const assignments = newest(context, 'context.assignmentsMedian'), compactions = total(context, 'context.compactions')
  if (assignments.value < CONTEXT_ASSIGNMENTS_MEDIAN && compactions < CONTEXT_COMPACTIONS) return []
  return [{ fingerprint: 'context:economy', target: '执行体派工轮次与上下文压缩（src/executor/dsh.ts、src/app/sessions.ts 的 compaction 配置）',
    hypothesis: `每单派工中位 ${assignments.value} 次、compaction ${compactions} 次：同一张单被反复派工或上下文被反复压缩，先压流程冗余再谈加并发。`,
    evidence: `近 ${RULE_WINDOW_DAYS} 日：context.assignmentsMedian=${assignments.value}（线 ${CONTEXT_ASSIGNMENTS_MEDIAN}，取自 ${assignments.day}）、`
      + `context.compactions=${compactions}（线 ${CONTEXT_COMPACTIONS}）`,
    expectedDelta: 'context.assignmentsMedian 与 context.compactions 下降', risk: 'low',
    baselineMetrics: { 'context.assignmentsMedian': assignments.value, 'context.compactions': compactions } }]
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
    baselineMetrics: { 'models.failedReports': failed, 'models.malformed': malformed, 'models.timeouts': timeouts } }]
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
  const lag = values['arch.eventLoopLagP90Ms'], round = values['arch.maintenanceRoundMs'], idle = values['arch.idlePolledThreads']
  const modulePath = snapshot.largestModule ?? 'src/maintenance/rsi.ts'
  const candidates: ArchCandidate[] = []
  if (moduleLines >= archLine('module-lines')) candidates.push({ kind: 'module-lines', weight: moduleLines / ARCH_MAX_MODULE_LINES, target: modulePath,
    symptom: `最大模块 ${modulePath} 已 ${moduleLines} 行（线 ${ARCH_MAX_MODULE_LINES}）：单文件过大，读改、复核与并行都受限。`,
    evidence: `架构快照 ${snapshot.at}（${week}）：arch.maxModuleLines=${moduleLines}、arch.largeModules=${largeModules}（≥${ARCH_LARGE_MODULE_LINES} 行），阈值 ${ARCH_MAX_MODULE_LINES}`,
    expectedDelta: `最大模块 ${moduleLines} → ≤${ARCH_LARGE_MODULE_LINES} 行（净删减 ≥${Math.max(0, moduleLines - ARCH_LARGE_MODULE_LINES)} 行）`,
    baseline: { 'arch.maxModuleLines': moduleLines, 'arch.largeModules': largeModules } })
  if (largeModules >= archLine('large-modules')) candidates.push({ kind: 'large-modules', weight: largeModules / ARCH_LARGE_MODULES, target: modulePath,
    symptom: `${largeModules} 个模块 ≥${ARCH_LARGE_MODULE_LINES} 行（线 ${ARCH_LARGE_MODULES}）：巨石不止一处，先拆最大的 ${modulePath}。`,
    evidence: `架构快照 ${snapshot.at}（${week}）：arch.largeModules=${largeModules}（阈值 ${ARCH_LARGE_MODULES}），最大 ${modulePath} ${moduleLines} 行`,
    expectedDelta: `≥${ARCH_LARGE_MODULE_LINES} 行的模块 ${largeModules} → ≤1，最大模块净删减 ≥${Math.max(0, moduleLines - ARCH_LARGE_MODULE_LINES)} 行`,
    baseline: { 'arch.largeModules': largeModules, 'arch.maxModuleLines': moduleLines } })
  if (duplicates >= archLine('duplicate-exports')) {
    const sample = snapshot.duplicateSample
    candidates.push({ kind: 'duplicate-exports', weight: duplicates / ARCH_DUPLICATE_GROUPS, target: sample?.files[0] ?? 'src/maintenance/telemetry.ts',
      symptom: `${duplicates} 组同名导出在多个文件里是同一份实现（线 ${ARCH_DUPLICATE_GROUPS}）：改一处漏一处。`,
      evidence: `架构快照 ${snapshot.at}（${week}）：arch.duplicateGroups=${duplicates}`
        + `${sample ? `；样例 ${sample.name} 出现在 ${sample.files.join('、')}（${sample.lines} 行）` : ''}，最小实现体 ${ARCH_DUPLICATE_MIN_LINES} 行`,
      expectedDelta: `重复实现组 ${duplicates} → 0${sample ? `（合并净删减 ≥${sample.lines} 行）` : ''}`,
      baseline: { 'arch.duplicateGroups': duplicates } })
  }
  if (lag !== undefined && lag >= archLine('event-loop-lag')) candidates.push({ kind: 'event-loop-lag', weight: lag / ARCH_EVENT_LOOP_LAG_P90_MS,
    target: 'src/maintenance/scheduling.ts',
    symptom: `事件循环延迟 P90 ${lag}ms（线 ${ARCH_EVENT_LOOP_LAG_P90_MS}ms）：维护轮与请求在同一循环上互相卡，长循环要先让出。`,
    evidence: `近 ${RULE_WINDOW_DAYS} 日 arch.eventLoopLagP90Ms=${lag}（setImmediate 偏差的 P90），阈值 ${ARCH_EVENT_LOOP_LAG_P90_MS}`,
    expectedDelta: `事件循环延迟 P90 ${lag}ms → ≤${ARCH_EVENT_LOOP_LAG_P90_MS}ms`, baseline: { 'arch.eventLoopLagP90Ms': lag } })
  if (round !== undefined && round >= archLine('round-time')) candidates.push({ kind: 'round-time', weight: round / ARCH_ROUND_MS,
    target: 'src/maintenance/service.ts',
    symptom: `维护轮耗时 ${round}ms（线 ${ARCH_ROUND_MS}ms）：一轮体检占住循环太久，先减轮内阻塞再谈频率。`,
    evidence: `近 ${RULE_WINDOW_DAYS} 日 arch.maintenanceRoundMs=${round}，阈值 ${ARCH_ROUND_MS}`,
    expectedDelta: `维护轮耗时 ${round}ms → ≤${ARCH_ROUND_MS}ms`, baseline: { 'arch.maintenanceRoundMs': round } })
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
    baseline: { 'arch.growthStreak': growth, 'arch.sourceLines': snapshot.sourceLines } })
  return candidates.sort((left, right) => right.weight - left.weight || left.kind.localeCompare(right.kind)).slice(0, ARCH_MAX_PATHS).map(candidate => {
    const fingerprint = `arch:optimize:${week}:${candidate.kind}`
    const risk = riskOfPath({ fingerprint, symptom: candidate.symptom, suggestedPath: candidate.target })
    return { fingerprint, target: candidate.target, hypothesis: candidate.symptom, evidence: candidate.evidence,
      expectedDelta: candidate.expectedDelta, risk, baselineMetrics: candidate.baseline, snapshotAt: snapshot.at }
  })
} }

/** Every rule, in the order their proposals are generated. Each one fires only on its own evidence floor. */
export const RSI_RULES: readonly RsiRule[] = [taxPressure, reviewReturns, probeRecurring, followupBacklog, evalUnavailable, outboxFailures,
  stageBottleneck, reworkRoots, swarmEfficiency, toolFriction, contextEconomy, modelStability, archOptimize]
