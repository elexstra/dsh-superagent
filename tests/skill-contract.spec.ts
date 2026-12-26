/**
 * 契约跑在真实 skill 文本上：两个 skill 都应判 `commit`；三态控制器用 `feishu` 契约的真实判果做夹具，
 * 把 `fix`、高严重度回归的 `rollback` 与预算用尽的 `rollback` 各跑一遍（判果来自 `evaluate`，不是手写的布尔表）。
 */
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { decide, evaluate, loadContract, type PredicateResult } from './skill-contract.ts'

const SKILLS = ['feishu', 'github'] as const
// 每个 skill 的契约版本在谓词变化时必须 bump，并同步更新这里的期望值。
const CONTRACT_VERSIONS = { feishu: 1, github: 3 } as const

it('commits both shipped skills: every predicate of their contracts passes', () => {
  for (const name of SKILLS) {
    const { contract, text } = loadContract(name)
    const results = evaluate(contract, text)
    const decision = decide({ previous: results, current: results, used: 0, budget: contract.repairBudget })
    console.log(`skill ${name} v${contract.version}: ${results.filter(result => result.passed).length}/${results.length} passed → ${decision}`)
    expect(results.filter(result => !result.passed), `${name} 未通过的谓词`).toEqual([])
    expect(decision).toBe('commit')
  }
})

/** The shipped feishu run, with one predicate flipped: the previous version passed everything. */
function feishuFixture(id: string): { passed: PredicateResult[]; failed: PredicateResult[]; budget: number } {
  const { contract, text } = loadContract('feishu')
  const passed = evaluate(contract, text)
  const target = passed.find(result => result.id === id)
  expect(target, `feishu 契约里没有谓词 ${id}`).toBeDefined()
  return { passed, failed: passed.map(result => result.id === id ? { ...result, passed: false, problems: ['夹具：这一版改坏了'] } : result), budget: contract.repairBudget }
}

it('fixes when a normally-severe predicate fails and the repair budget is not spent', () => {
  const { passed, failed, budget } = feishuFixture('feishu-no-user-identity')
  const decision = decide({ previous: passed, current: failed, used: 0, budget })
  console.log(`fix 夹具（正常严重度失败、预算 0/${budget}）→ ${decision}`)
  expect(decision).toBe('fix')
  // The same failure one repair before the budget runs out is still a fix.
  expect(decide({ previous: passed, current: failed, used: budget - 1, budget })).toBe('fix')
})

it('rolls back when a high-severity predicate that the previous version passed now fails', () => {
  const { passed, failed, budget } = feishuFixture('feishu-application-identity')
  const decision = decide({ previous: passed, current: failed, used: 0, budget })
  console.log(`rollback 夹具（上一版通过的高严重度谓词失败、预算 0/${budget}）→ ${decision}`)
  expect(decision).toBe('rollback')
})

it('rolls back once the repair budget is spent, even without a high-severity regression', () => {
  const { passed, failed, budget } = feishuFixture('feishu-no-user-identity')
  const decision = decide({ previous: passed, current: failed, used: budget, budget })
  console.log(`rollback 夹具（预算用尽 ${budget}/${budget} 仍失败）→ ${decision}`)
  expect(decision).toBe('rollback')
  // A predicate the previous version also failed is not a regression: the controller may still repair it.
  const stillFailing = passed.map(result => ({ ...result, passed: false, problems: ['夹具：上一版也没过'] }))
  expect(decide({ previous: stillFailing, current: failed, used: 0, budget })).toBe('fix')
})

it('guards the github PR link gate: dropping a locked phrase fails the predicate, restoring it passes', () => {
  const { contract, text } = loadContract('github')
  const predicate = contract.predicates.find(candidate => candidate.id === 'github-pr-links-related-before-submit')
  expect(predicate, 'github 契约里没有提 PR 前关联 issue/讨论的门槛谓词').toBeDefined()
  expect(predicate!.says?.length, '门槛谓词至少要锁一句').toBeGreaterThan(0)
  for (const phrase of predicate!.says!) {
    const without = text.replace(phrase, '')
    expect(without, `夹具没有删掉「${phrase}」`).not.toBe(text)
    const result = evaluate(contract, without).find(candidate => candidate.id === predicate!.id)!
    expect(result.passed, `删掉「${phrase}」后谓词仍然通过`).toBe(false)
    expect(result.problems, `problems 没有点出缺少的「${phrase}」`).toContain(`缺少「${phrase}」`)
  }
  const restored = evaluate(contract, text).find(candidate => candidate.id === predicate!.id)!
  expect(restored.passed, '恢复原文后谓词仍然失败').toBe(true)
})

it('keeps the frontmatter at name and description, with the contract version only in contract.json', () => {
  for (const name of SKILLS) {
    const { contract, skillPath } = loadContract(name)
    const text = readFileSync(skillPath, 'utf8')
    const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1]
    expect(frontmatter?.split('\n').map(line => line.slice(0, line.indexOf(':'))), `${name} 的 frontmatter 只留 name/description`)
      .toEqual(['name', 'description'])
    expect(text).not.toMatch(/^version:/m)
    expect(contract.version, `${name} 的契约版本（改契约必须 bump 并更新这里）`).toBe(CONTRACT_VERSIONS[name])
  }
})

it('keeps each migrated skill rule in one place: the contract, not cards.spec.ts', () => {
  const cards = readFileSync(new URL('./cards.spec.ts', import.meta.url), 'utf8')
  expect(cards).not.toContain("'skill feishu'")
  expect(cards).not.toContain("'skill github'")
  expect(cards).not.toContain('bundledSkills')
})
