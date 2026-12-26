/**
 * 每轮固定前缀的静态税：本插件每轮固定放进模型上下文、且不随会话内容变化的部分。
 *
 * 口径与测量实现只有一处：`src/app/tax.ts` 的 `staticPrefix`（维护巡检的 budget 探针也用它）。
 * 本测试只提供工具面（`tests/fixtures/tool-surface.ts`）并断言每个角色都在 `src/limits.ts` 的 `LIMITS.staticPrefix` 内。
 */
import { expect, it } from 'vitest'
import { LIMITS } from '../src/limits.ts'
import { PREFIX_ROLES, staticPrefix } from '../src/app/tax.ts'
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
