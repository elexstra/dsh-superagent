/**
 * Path and fingerprint tools: the names a finding may carry, the cause class it belongs to, the landing a row
 * names, and the weekly arch stamp. Pure functions only - no Store, no clock.
 */
import type { ArchitectureRepoClass, ArchitectureSnapshot } from '../../kv.ts'
import { MAINTENANCE_AXES, type MaintenanceAxis, type MaintenanceBatchPath, type MaintenanceOptimizationPath,
  type MaintenanceProposalKind, type MaintenanceSavings } from '../../app/views/maintenance.ts'
import { ARCH_LARGE_MODULE_LINES, ARCH_LARGE_MODULES, ARCH_MAX_MODULE_LINES } from '../thresholds.ts'
import { SEVERITY_RANK } from '../summary.ts'

/** The kernel component's neutral name: every source file of the deployment belongs to it. */
export const KERNEL_COMPONENT = 'dsh-superagent-general'
/**
 * The component weight of the priority score: code we own outright is worth the most, a local bundle next, an
 * upstream component we may contribute to a little less, and third-party code we only profile carries the least
 * (it never becomes a change proposal anyway).
 */
const COMPONENT_WEIGHT: Record<ArchitectureRepoClass, number> = { own_public: 1.5, upstream_pr_eligible: 1.3, local_bundle: 1.2,
  third_party_readonly: 0.5 }
/** The severity weight: an active mismatch outranks a warning. */
const SEVERITY_WEIGHT = { warn: 1, mismatch: 3 } as const
/** How much a quantified saving adds to the score: the saving's share of the reading it moves, in [0, 1]. */
export function savingYield(savings: MaintenanceSavings | undefined): number {
  if (!savings) return 0
  const share = savings.from > 0 ? savings.amount / savings.from : savings.amount > 0 ? 1 : 0
  return Math.min(1, Math.max(0, share))
}
/**
 * The deterministic net-yield priority score (卷宗模块 3): `severity x (1 + overLine) x componentWeight x (1 + savingYield)`,
 * rounded to two decimals. `overLine` is how many times the reading is over its line (clamped to [1, 4]); the saving
 * yield is the quantified reduction's share of the reading it moves. Pure and stable: the same inputs always give the
 * same number, and a proposal with no reading over its line and no quantified saving still scores by severity and
 * component class alone.
 */
export function priorityScoreOf(input: { severity: 'warn' | 'mismatch'; overLine?: number; repoClass?: ArchitectureRepoClass;
  savings?: MaintenanceSavings }): number {
  const severity = SEVERITY_WEIGHT[input.severity]
  const overLine = Math.min(4, Math.max(1, Number.isFinite(input.overLine) ? input.overLine! : 1))
  const weight = COMPONENT_WEIGHT[input.repoClass ?? 'own_public'] ?? 1
  return Math.round(severity * (1 + overLine) * weight * (1 + savingYield(input.savings)) * 100) / 100
}
/** Whether a component of this class may be changed by a proposal: third-party code is only profiled, never proposed against. */
export const modifiableComponent = (repoClass: ArchitectureRepoClass | undefined): boolean =>
  repoClass === undefined || repoClass !== 'third_party_readonly'
/**
 * The PR mandate line for an allowed class (卷宗模块 3): a pure performance-optimisation or code-pruning proposal on
 * our own public repository may be landed as a performance / code-pruning pull request (automatic PR + gate merge);
 * on an upstream component it follows upstream etiquette with before/after measurements and the net line count.
 * Undefined for a class that may not be changed or a change that is not a pure optimisation.
 */
export function prMandateOf(repoClass: ArchitectureRepoClass | undefined, kind: MaintenanceProposalKind | undefined): string | undefined {
  if (repoClass === undefined || !modifiableComponent(repoClass)) return undefined
  if (kind !== 'perf_optimize' && kind !== 'code_prune' && kind !== 'plugin_slim') return undefined
  const label = kind === 'perf_optimize' ? '性能优化' : kind === 'code_prune' ? '代码精简' : '插件减负'
  return repoClass === 'own_public'
    ? `允许以「${label}」名义发起 PR：自有公开仓走自动 PR，过闸自动合并。`
    : repoClass === 'upstream_pr_eligible' ? `允许以「${label}」名义向上游发起 PR：按上游协作礼仪附改前/改后实测基准与净删行数对照。` : undefined
}
/** The four stable evaluation axes, in display order (卷宗模块 3), read from the one list the view projects. */
export const AXES: readonly MaintenanceAxis[] = MAINTENANCE_AXES

/** 三档风险（卷宗 §2.4.2，2026-12-20）：中低风险不再惊动前厅，直接进调度层的 Trigger/评估管道。 */
export type RsiRisk = 'low' | 'medium' | 'high'
/**
 * 高风险影响面（卷宗 §4.4）：按「会动到什么」判，而不是按文件名正则。命中任意一条即高，须前厅主会话或主人批准：
 * 核心人格/世界书/说话边界、权限与安全围栏、删数据或改留存/备份策略、对外发话/提 PR/花钱、核心插件替换或模型路由切换。
 */
const HIGH_IMPACT: readonly { pattern: RegExp; label: string }[] = [
  { pattern: /人格|世界书|说话边界|语气设定|身份设定|persona|world\s*book|speech\s*boundar/i, label: '核心人格/世界书/说话边界' },
  { pattern: /权限|授权|准入|安全围栏|安全边界|沙箱|白名单|permission|authoriz|security|sandbox|allowlist|\bguard\b/i, label: '权限与安全围栏' },
  { pattern: /删除|清空|留存|保留策略|备份|数据迁移|delete|purge|retention|backup/i, label: '删数据或留存/备份策略' },
  { pattern: /对外发话|外发|公开回复|提\s*PR|pull\s*request|花钱|计费|成本策略|billing|spend/i, label: '对外发话/提 PR/花钱策略' },
  { pattern: /插件替换|替换核心插件|模型路由|路由切换|切换模型|model\s*routing|provider/i, label: '核心插件替换或模型路由' },
]
/** 明确的低风险类别：阈值、单测、文档、文案、技能文本与非核心优化。 */
const LOW_RISK = /tax:pressure|review:returns|followup:backlog|inspection:duration|threshold|tests?\/|docs?\/|CHANGELOG|README|locale|文案|技能文本|skills?\/|telemetry|summary\.ts/i
/**
 * The risk grade of one optimization path, from the impact surface it would touch (卷宗 §4.4):
 * - `high`: 核心人格/世界书/说话边界、权限与安全围栏、删数据或改留存/备份、对外发话/提 PR/花钱、核心插件替换或模型路由切换；
 * - `low`: 阈值/单测/文档/文案/技能文本/非核心优化；
 * - `medium`: 其余（内部状态机与探针修补、工具 schema、机械校验、常规模块内部重构）。
 * A file name alone never decides: `src/core/tickets.ts` is an ordinary landing (medium), not high.
 */
export function riskOfPath(path: Pick<MaintenanceOptimizationPath, 'fingerprint' | 'symptom' | 'suggestedPath'>): RsiRisk {
  const text = `${path.fingerprint} ${path.symptom} ${path.suggestedPath}`
  if (HIGH_IMPACT.some(surface => surface.pattern.test(text))) return 'high'
  if (LOW_RISK.test(text)) return 'low'
  return 'medium'
}
/**
 * The prefixes a stall path may carry before its `session:` name: the sheet's `probe:`, the cycle's `stall:zombie:`
 * alias of the same finding, and the RSI rule's `probe:recurring:` (see `ticketOfPath`).
 */
const STALL_PREFIX = '(?:probe:recurring:)?(?:probe:|stall:zombie:)?'
const TICKET_OF_PATH = new RegExp(`^${STALL_PREFIX}session:(?:stale-ticket|dead-hold):([^:]+)`)
const DEAD_HOLD_PATH = new RegExp(`^${STALL_PREFIX}session:dead-hold:`)
/** The code a dead-hold fingerprint carries after its ticket id (`session:dead-hold:<id>:<code>`), under any prefix. */
export const DEAD_HOLD_CODE = new RegExp(`^${STALL_PREFIX}session:dead-hold:[^:]+:(.+)$`)
/** Every prefix a fingerprint may carry before its own name: a sheet's `probe:`, the cycle's `stall:zombie:` alias and the rule's `probe:recurring:`. */
const ANY_PREFIX = '(?:probe:recurring:)?(?:probe:|stall:zombie:)?'
/**
 * One instance a fingerprint names and the cause class it belongs to (卷宗 §4.2 门禁一). A single ticket, trigger or
 * session id never enters RSI by itself - only its class, aggregated by `(area, cause_class)`, does. The repair layer
 * keeps the instance fingerprints; only this layer strips them.
 */
export interface FingerprintClass {
  /** The class-level fingerprint: the stable prefix with the instance id removed (never contains the id). */
  key: string
  area: string
  cause: string
  kind: 'ticket' | 'trigger'
  id: string
}
/** The instance-named fingerprint shapes the RSI pool must never carry, and the class each one belongs to. */
const CLASS_PATTERNS: readonly { pattern: RegExp; area: string; kind: 'ticket' | 'trigger';
  cause: (match: RegExpExecArray) => string; id: (match: RegExpExecArray) => string }[] = [
  { pattern: new RegExp(`^${ANY_PREFIX}session:(stale-ticket|dead-hold):([^:]+)(?::(.+))?$`), area: 'session', kind: 'ticket',
    cause: match => match[3] ? `${match[1]}:${match[3]}` : match[1]!, id: match => match[2]! },
  { pattern: new RegExp(`^${ANY_PREFIX}session:leftover-archive:([^:]+)$`), area: 'session', kind: 'ticket',
    cause: () => 'leftover-archive', id: match => match[1]! },
  { pattern: new RegExp(`^${ANY_PREFIX}channel:injected-block:([^:]+)$`), area: 'channel', kind: 'trigger',
    cause: () => 'injected-block', id: match => match[1]! },
]
/** The instance and cause class a fingerprint names, or undefined for a fingerprint that is already class-level. */
export function classOfFingerprint(fingerprint: string): FingerprintClass | undefined {
  for (const { pattern, area, kind, cause, id } of CLASS_PATTERNS) {
    const match = pattern.exec(fingerprint)
    if (!match) continue
    const named = cause(match)
    return { key: `probe:${area}:${named}`, area, cause: named, kind, id: id(match) }
  }
  return undefined
}
/** The cause-class key of a fingerprint: its class for an instance path, its own name otherwise (cooldown and avoidance read this). */
export function classKeyOf(fingerprint: string): string { return classOfFingerprint(fingerprint)?.key ?? fingerprint }
/** The probe id a class fingerprint derives from (`probe:session:stale-ticket` -> `session.stale-ticket`): repair tickets carry it in their error code. */
export function probeIdOfClass(key: string): string {
  const parts = key.startsWith('probe:') ? key.slice('probe:'.length).split(':') : key.split(':')
  return parts.slice(0, 2).join('.')
}
/** The file paths a landing names, so two paths can be compared by the place they would change. */
export function targetsOf(text: string): string[] {
  return [...new Set(text.match(/(?:src|tests|scripts|prompts|skills)\/[\w./-]+\.\w+/g) ?? [])]
}
/**
 * One landing path normalized for comparison: `\` and `/` are the same separator, repeated ones fold, a trailing
 * separator or punctuation drops, and the whole is lower-cased - Windows paths are case-insensitive, and the same
 * file reaches the snapshot as `C:\...\bundles\x\index.js` and as a junction path under another root.
 */
function normalizeLanding(path: string): string {
  return path.trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/\/+$/, '').replace(/[;；,，。]+$/, '').toLowerCase()
}
/**
 * The landing paths one row names, for the weekly arch guard: the `targetsOf` extraction (a posix-style path inside
 * a description) plus each `；`-separated part that is a path on its own - an assessment proposal joins its targets
 * that way, and a Windows absolute path (`C:\...\index.js`) matches no `src/`-rooted pattern at all. Both sides are
 * normalized, so a separator, case or trailing-slash difference is never a different target.
 */
export function landingsOf(text: string): string[] {
  const found = targetsOf(text).map(normalizeLanding)
  for (const part of text.split('；')) {
    const trimmed = part.trim()
    if (!trimmed || !(trimmed.includes('\\') || trimmed.startsWith('/'))) continue
    found.push(normalizeLanding(trimmed))
  }
  return [...new Set(found.filter(Boolean))]
}
/**
 * Whether two rows name the same landing: equal after normalization, or one a whole-segment tail of the other (a
 * junction and its real directory differ only in the middle). The shorter side must keep at least three segments, so
 * a bare file name never matches another file of the same name.
 */
export function landingOverlap(left: readonly string[], right: readonly string[]): boolean {
  const same = (one: string, other: string): boolean => {
    if (one === other) return true
    const [short, long] = one.length <= other.length ? [one, other] : [other, one]
    const tail = short.split('/').filter(Boolean)
    if (tail.length < 3) return false
    return long.split('/').filter(Boolean).slice(-tail.length).join('/') === tail.join('/')
  }
  return left.some(one => right.some(other => same(one, other)))
}
/**
 * The ticket a stall path names, or undefined for a path that is not about one ticket. The id follows the probe
 * prefix: `probe:` from a sheet, `stall:zombie:` from the cycle's recurrence judgement, `probe:recurring:` from the RSI
 * rule. Other ticket-named fingerprints (`session:leftover-archive:`) are not stall judgements and are left alone.
 */
export function ticketOfPath(fingerprint: string): string | undefined {
  return TICKET_OF_PATH.exec(fingerprint)?.[1]
}
/** Whether a stall path is about a hold that is itself the finding (`session:dead-hold:`), under any of its prefixes. */
export const deadHoldPath = (fingerprint: string): boolean => DEAD_HOLD_PATH.test(fingerprint)
/**
 * Every fingerprint one stall finding may have been cooled down under: the canonical `probe:` path and the
 * `stall:zombie:` alias it was proposed as before the two were merged. A dismissal of either keeps it quiet.
 */
export function pathAliases(fingerprint: string): string[] {
  return fingerprint.startsWith('probe:session:') ? [fingerprint, `stall:zombie:${fingerprint.slice('probe:'.length)}`] : [fingerprint]
}
/** The prefix every weekly architecture path carries: `arch:optimize:<ISO week>:<kind>`. */
const ARCH_PATH = 'arch:optimize:'
/** The ISO week stamp a weekly arch fingerprint carries, or undefined for any other fingerprint. */
export const weekOfArch = (fingerprint: string): string | undefined =>
  fingerprint.startsWith(ARCH_PATH) ? fingerprint.slice(ARCH_PATH.length).split(':')[0] : undefined
/** The kind of a weekly arch path (`module-lines`, `large-modules`, …), or undefined for any other fingerprint. */
export const archKindOf = (fingerprint: string): string | undefined => {
  if (!fingerprint.startsWith(ARCH_PATH)) return undefined
  const rest = fingerprint.slice(ARCH_PATH.length)
  const index = rest.indexOf(':')
  return index < 0 ? undefined : rest.slice(index + 1) || undefined
}
/**
 * The module-level arch kinds, and how the snapshot proves each one: the line the named module is judged against on
 * disk, and the reading that says the problem is still there. The live recheck and the re-pointing after a re-scan
 * read this one table, so a kind can never be judged by one line and re-pointed by another.
 */
export const ARCH_MODULE_LINES: Record<string, { line: number; over: (snapshot: ArchitectureSnapshot) => boolean }> = {
  'module-lines': { line: ARCH_MAX_MODULE_LINES, over: snapshot => snapshot.maxModuleLines >= ARCH_MAX_MODULE_LINES },
  'large-modules': { line: ARCH_LARGE_MODULE_LINES, over: snapshot => snapshot.largeModules >= ARCH_LARGE_MODULES },
}
/**
 * One path per finding: `stall:zombie:<fp>` names the same finding as `probe:<fp>`, so a list carrying both (an
 * assessment stored before they were merged) is folded into the canonical name without counting a sheet twice.
 * Occurrences never add up: they are the distinct sheets the finding was seen in, or the larger recorded count when
 * a legacy path has no sheet list.
 */
export function mergeBatchPaths(paths: readonly MaintenanceBatchPath[]): MaintenanceBatchPath[] {
  const merged = new Map<string, MaintenanceBatchPath>()
  for (const path of paths) {
    const fingerprint = path.fingerprint.startsWith('stall:zombie:') ? `probe:${path.fingerprint.slice('stall:zombie:'.length)}` : path.fingerprint
    const existing = merged.get(fingerprint)
    if (!existing) { merged.set(fingerprint, { ...path, fingerprint, sheets: [...path.sheets] }); continue }
    const sheets = [...new Set([...existing.sheets, ...path.sheets])]
    const evidence = [existing.evidence, path.evidence].filter((item, index, all) => item && all.indexOf(item) === index).join('；')
    const next: MaintenanceBatchPath = { ...existing,
      occurrences: Math.max(existing.occurrences, path.occurrences, sheets.length), sheets,
      severity: SEVERITY_RANK[path.severity] > SEVERITY_RANK[existing.severity] ? path.severity : existing.severity,
      ...evidence ? { evidence } : {} }
    if (existing.baselineMetrics || path.baselineMetrics) next.baselineMetrics = { ...existing.baselineMetrics, ...path.baselineMetrics }
    if (next.trend === undefined) next.trend = path.trend
    if (next.risk === undefined) next.risk = path.risk
    merged.set(fingerprint, next)
  }
  return [...merged.values()]
}
