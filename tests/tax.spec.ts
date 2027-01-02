/**
 * 每轮固定前缀的静态税：本插件每轮固定放进模型上下文、且不随会话内容变化的部分。
 *
 * 口径与测量实现只有一处：`src/app/tax.ts` 的 `staticPrefix`（维护巡检的 budget 探针也用它）。
 * 本测试只提供工具面（`tests/fixtures/tool-surface.ts`）并断言每个角色都在 `src/limits.ts` 的 `LIMITS.staticPrefix` 内。
 */
import { expect, it } from 'vitest'
import { LIMITS } from '../src/limits.ts'
import { PREFIX_ROLES, staticPrefix } from '../src/app/tax.ts'
import { SKILL_PREFIX } from '../src/app/prompts.ts'
import { bundledSkills } from '../src/app/skill-files.ts'
import { REVIEW_TOOLS } from '../src/app/sessions.ts'
import { toolSurface } from './fixtures/tool-surface.ts'

it('keeps every role\'s per-turn fixed prefix within its limit', () => {
  const { main, worker } = toolSurface()
  const prefix = staticPrefix({ orchestrator: main, worker, review: main.filter(tool => REVIEW_TOOLS.has(tool.name)) })
  const rows = PREFIX_ROLES.map(role => {
    const limit = LIMITS.staticPrefix[role]
    const measured = prefix[role]
    return { role, chars: measured.chars, limitChars: limit.chars, bytes: measured.bytes, limitBytes: limit.bytes }
  })
  console.log(`每轮固定前缀（字符 / 字节；上限见 src/limits.ts 的 LIMITS.staticPrefix）：\n${rows
    .map(row => `${row.role.padEnd(13)} ${String(row.chars).padStart(6)} / ${String(row.limitChars).padStart(6)} 字符   ${String(row.bytes).padStart(7)} / ${String(row.limitBytes).padStart(7)} 字节`)
    .join('\n')}`)
  for (const row of rows) {
    expect(row.chars, `${row.role} 的固定前缀 ${row.chars} 字符，超过上限 ${row.limitChars}`).toBeLessThanOrEqual(row.limitChars)
    expect(row.bytes, `${row.role} 的固定前缀 ${row.bytes} 字节，超过上限 ${row.limitBytes}`).toBeLessThanOrEqual(row.limitBytes)
  }
})

it('lists the injected tool and skill names heaviest registration line first, beside the unchanged sizes', () => {
  const { main, worker } = toolSurface()
  const review = main.filter(tool => REVIEW_TOOLS.has(tool.name))
  const prefix = staticPrefix({ orchestrator: main, worker, review })
  const lineLength = (tool: { name: string; description: string }): number => `${tool.name}: ${tool.description}`.length
  const expected = [...main].sort((left, right) => lineLength(right) - lineLength(left) || left.name.localeCompare(right.name)).map(tool => tool.name)
  expect(prefix.orchestrator.toolNames).toEqual(expected)
  expect([...prefix.orchestrator.toolNames!].sort()).toEqual(main.map(tool => tool.name).sort())
  expect(prefix.worker.toolNames).toHaveLength(worker.length)
  expect(prefix.review.toolNames).toEqual([...review].sort((left, right) => lineLength(right) - lineLength(left)
    || left.name.localeCompare(right.name)).map(tool => tool.name))
  // The name lists sit beside the measured sizes and never change them.
  expect(prefix.orchestrator.chars).toBeGreaterThan(0)
  expect(prefix.orchestrator.bytes).toBeGreaterThanOrEqual(prefix.orchestrator.chars)
  // review registers no skills; the other two roles share the same skill registration lines.
  expect(prefix.review.skillNames).toEqual([])
  expect(prefix.review.skills.chars).toBe(0)
  expect(prefix.worker.skillNames).toEqual(prefix.orchestrator.skillNames)
  expect(prefix.orchestrator.skillNames!.length).toBeGreaterThan(0)
  // Skill names are the registered/runtime event names (prefixed), not bare bundled-skill keys,
  // so surface zero-call accounting compares against the same keys telemetry records in surface-calls.
  const expectedSkillNames = Object.keys(bundledSkills).map(name => `${SKILL_PREFIX}${name}`).sort()
  expect([...prefix.orchestrator.skillNames!].sort()).toEqual(expectedSkillNames)
  for (const name of prefix.orchestrator.skillNames!) expect(name.startsWith(SKILL_PREFIX)).toBe(true)
})
