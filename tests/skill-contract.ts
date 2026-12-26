/**
 * 每 skill 的版本化回归契约与三态控制器（`2611.36802` SRT 在本仓能落的那部分）。
 *
 * 契约是 `skills/dsh-superagent-<name>/contract.json`：`version` 从 1 起、`repairBudget` 与每条谓词的 `severity`
 * 都只在那里定义一次，不做可调开关。谓词分三类——outcome（skill 承诺的结果）、trace（读取与动作的顺序）、
 * negative（不许出现的说法），另有一类引用一致性谓词：正文点名的 `orchestrator_*` 工具必须在运行时注册的
 * 工具面里，`feishu/…` 与 `github/…` 资源必须在 `RESOURCES` 里。
 *
 * 为什么谓词是手写的：本机没有演化算子与 skill 编辑轨迹，SRT 的合成器（轨迹 → 谓词）复现不了，所以契约只是
 * 「谓词确定性覆盖的那部分输入」的部分契约。改谓词必须 bump `version`；代码只校验它是 ≥1 的整数。
 *
 * 控制器只接收判果：上一版契约对上一版 skill、当前契约对当前 skill，以及已用的修复次数。规则固定：
 * 全过 → commit；失败里没有「上一版通过且高严重度」的谓词、且修复预算未用尽 → fix；出现那种回归、或预算
 * 用尽仍失败 → rollback。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { bundledSkills } from '../src/app/skill-files.ts'
import { matchesResource } from './fixtures/resources.ts'
import { toolSurface } from './fixtures/tool-surface.ts'

export type PredicateClass = 'outcome' | 'trace' | 'negative'
export type Severity = 'high' | 'normal'
export interface Predicate {
  id: string
  class: PredicateClass
  severity: Severity
  /** Phrases the skill text must keep; the result states what the skill promises. */
  says?: string[]
  /** Phrases the skill text must not contain; the result states what it must not promise. */
  gone?: string[]
  /** Check every tool name and resource prefix the text names against the real surface. */
  references?: true
}
export interface Contract { version: number; repairBudget: number; predicates: Predicate[] }
export interface PredicateResult { id: string; class: PredicateClass; severity: Severity; passed: boolean; problems: string[] }
export type Decision = 'commit' | 'fix' | 'rollback'
export type SkillName = keyof typeof bundledSkills

const CLASSES: readonly PredicateClass[] = ['outcome', 'trace', 'negative']
const SEVERITIES: readonly Severity[] = ['high', 'normal']
/** The runtime's own tool surface (`mainTools` + `executorTools`), so no tool list is kept here. */
const TOOLS = (() => {
  const { main, worker } = toolSurface()
  return new Set([...main, ...worker].map(tool => tool.name))
})()

function check(contract: Contract, path: string): void {
  const fail = (problem: string): never => { throw new Error(`${path}: ${problem}`) }
  if (!Number.isInteger(contract.version) || contract.version < 1) fail('version 必须是 ≥1 的整数')
  if (!Number.isInteger(contract.repairBudget) || contract.repairBudget < 1) fail('repairBudget 必须是 ≥1 的整数')
  if (!Array.isArray(contract.predicates) || !contract.predicates.length) fail('predicates 不能为空')
  const ids = new Set<string>()
  for (const predicate of contract.predicates) {
    if (!predicate.id || ids.has(predicate.id)) fail(`谓词 id 缺失或重复：${JSON.stringify(predicate.id)}`)
    ids.add(predicate.id)
    if (!CLASSES.includes(predicate.class)) fail(`${predicate.id} 的 class 不在 ${CLASSES.join('/')} 里`)
    if (!SEVERITIES.includes(predicate.severity)) fail(`${predicate.id} 的 severity 不在 ${SEVERITIES.join('/')} 里`)
    if (!predicate.references && !predicate.says?.length && !predicate.gone?.length) fail(`${predicate.id} 既没有 says/gone 也不是 references`)
    for (const phrase of [...predicate.says ?? [], ...predicate.gone ?? []]) if (!phrase.trim()) fail(`${predicate.id} 有空白短语`)
  }
  for (const name of CLASSES) if (!contract.predicates.some(predicate => predicate.class === name)) fail(`契约里没有 ${name} 类谓词`)
  if (!contract.predicates.some(predicate => predicate.references)) fail('契约里没有引用一致性谓词（references）')
}

/** Load one skill's contract next to its `SKILL.md`, and the skill text it judges. */
export function loadContract(name: SkillName): { contract: Contract; text: string; path: string; skillPath: string } {
  const skill = bundledSkills[name]
  const path = join(dirname(skill.path), 'contract.json')
  const contract = JSON.parse(readFileSync(path, 'utf8')) as Contract
  check(contract, path)
  return { contract, text: skill.content, path, skillPath: skill.path }
}

/** Tool names and resource prefixes the text names that do not exist. */
function unresolved(text: string): string[] {
  const problems: string[] = []
  for (const [token] of text.matchAll(/\borchestrator_[a-z_]+/g)) if (!TOOLS.has(token)) problems.push(`${token} 不是已注册的工具`)
  for (const [token] of text.matchAll(/\b(?:feishu|github)\/[^\s"'`,;、，。；：)\]]*/g)) {
    const resource = token.replace(/[.:]+$/, '')
    if (!matchesResource(resource)) problems.push(`${resource} 不是 orchestrator_read 能读的资源`)
  }
  return problems
}

/** One contract run over one skill text. */
export function evaluate(contract: Contract, text: string): PredicateResult[] {
  return contract.predicates.map(predicate => {
    const problems: string[] = []
    for (const phrase of predicate.says ?? []) if (!text.includes(phrase)) problems.push(`缺少「${phrase}」`)
    for (const phrase of predicate.gone ?? []) if (text.toLowerCase().includes(phrase.toLowerCase())) problems.push(`出现了「${phrase}」`)
    if (predicate.references) problems.push(...unresolved(text))
    return { id: predicate.id, class: predicate.class, severity: predicate.severity, passed: problems.length === 0, problems }
  })
}

/**
 * The tri-state controller: commit when the current run passes; roll back on a high-severity predicate that the previous
 * version passed or once the repair budget is spent; otherwise fix.
 */
export function decide(input: { previous: PredicateResult[]; current: PredicateResult[]; used: number; budget: number }): Decision {
  const failing = input.current.filter(result => !result.passed)
  if (!failing.length) return 'commit'
  const regression = (result: PredicateResult) => result.severity === 'high'
    && input.previous.some(previous => previous.id === result.id && previous.passed)
  if (failing.some(regression)) return 'rollback'
  return input.used >= input.budget ? 'rollback' : 'fix'
}
