/**
 * The one measurement point of the per-turn fixed prefix (静态税), shared by `tests/tax.spec.ts` and the maintenance
 * budget probe so the two can never drift into two different rulers.
 *
 * 口径（2026-12-01 工单「按 Harness Tax 结论安排 harness 改进」定）：
 *   1. 组合后的默认提示词分段——`promptParts` 拼出的两个角色的内置段与默认团队约定；
 *      执行环境、策略、工作目录由宿主设置生成，不随本仓库变化，不计。
 *   2. 内置技能的注册行——`name: description`，正文按需加载，不计；review 会话不注册技能，这一项为 0。
 *   3. 本插件注册给各角色的工具说明——`name: description`；工具 schema 与宿主自带工具不在内。
 * 三个角色共用一个测量点：orchestrator / worker 用 `composePrompt` 的组合段，review 用 `reviewPrompt`。
 * 宿主的系统提示、工具 schema、会话历史不在内。上限只在 `src/limits.ts` 的 `LIMITS.staticPrefix` 一处。
 */
import type { Ticket } from '../core/index.ts'
import { composePrompt, defaultPrompts, SKILL_PREFIX } from './prompts.ts'
import { reviewPrompt } from './sessions.ts'
import { bundledSkills } from './skill-files.ts'

export const PREFIX_ROLES = ['orchestrator', 'worker', 'review'] as const
export type PrefixRole = typeof PREFIX_ROLES[number]
/** One registered tool as the prefix counts it: its name and description. */
export interface ToolText { name: string; description: string }
/** A measured prefix, in characters and UTF-8 bytes. */
export interface PrefixSize { chars: number; bytes: number }
/**
 * One role's fixed prefix with its parts, so a report can say what grew. The optional name lists say which tools and
 * skills the injected text names, heaviest registration line first (ties by name): the telemetry counts the ones the
 * event stream never calls, so a cold tool or skill can be named as a target.
 */
export interface PrefixMeasure extends PrefixSize { skills: PrefixSize; tools: PrefixSize; prompts: PrefixSize
  toolNames?: readonly string[]; skillNames?: readonly string[] }
const share = (text: string): PrefixSize => ({ chars: text.length, bytes: Buffer.byteLength(text, 'utf8') })
/** Registration lines ordered from the heaviest to the lightest, ties by name: the first names are the costliest. */
const heaviestFirst = (lines: readonly { name: string; text: string }[]): string[] => [...lines]
  .sort((left, right) => right.text.length - left.text.length || left.name.localeCompare(right.name)).map(item => item.name)
/** `reviewPrompt` 里的工单范围：范围文案随工单变化，按输入处理，不把某一单的长度算进静态前缀。 */
const REVIEW_TICKET = { id: 'tax', mandate: { scope: '（工单范围）' },
  forgeCr: { url: 'dsh-local://local/local/superagent/pull/123456789012', branch: 'agent/example-1234567890ab' } } as Ticket
/**
 * Measures each role's fixed prefix: the composed default prompts, the bundled-skill registration lines
 * (`skills` is zero for review, which registers none), and the given tool descriptions. The character and byte
 * readings are unchanged; `toolNames` / `skillNames` carry the same lines' names only.
 */
export function staticPrefix(tools: Record<PrefixRole, readonly ToolText[]>): Record<PrefixRole, PrefixMeasure> {
  const config = defaultPrompts()
  // 与 `Sessions` 一致：注册名带 `SKILL_PREFIX`，简介取打包技能 front matter 的 description。
  const skillLines = Object.entries(bundledSkills).map(([name, skill]) => {
    const registered = `${SKILL_PREFIX}${name}`
    return { name: registered, text: `${registered}: ${skill.description}` }
  })
  const skillText = skillLines.map(line => line.text).join('\n')
  const toolText = (list: readonly ToolText[]) => list.map(item => `${item.name}: ${item.description}`).join('\n')
  const toolLines = (list: readonly ToolText[]) => list.map(item => ({ name: item.name, text: `${item.name}: ${item.description}` }))
  const skills = share(skillText)
  const skillNames = heaviestFirst(skillLines)
  const prompts: Record<PrefixRole, PrefixSize> = { orchestrator: share(composePrompt(config, 'orchestrator')), worker: share(composePrompt(config, 'worker')),
    review: share(reviewPrompt(REVIEW_TICKET)) }
  return Object.fromEntries(PREFIX_ROLES.map(role => {
    const skill = role === 'review' ? share('') : skills
    const measured = share(toolText(tools[role]))
    return [role, { skills: skill, tools: measured, prompts: prompts[role], chars: prompts[role].chars + skill.chars + measured.chars,
      bytes: prompts[role].bytes + skill.bytes + measured.bytes, toolNames: heaviestFirst(toolLines(tools[role])),
      skillNames: role === 'review' ? [] : skillNames }]
  })) as unknown as Record<PrefixRole, PrefixMeasure>
}
