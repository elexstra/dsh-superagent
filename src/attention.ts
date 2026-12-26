/**
 * attention 判据的唯一定义处：结论行字面量、长度上限与最后一行解析。
 *
 * 纯叶模块，不 import 任何东西：`src/core/attention.ts` 在它之上加 review 提问的硬门，
 * `src/swarm/approval.ts` 在它之上加审批包证据的只读结论。蜂群子层是纯模块，只允许引用这种无依赖的叶子，
 * 不 import `src/core/*`。
 */

/** 核准记录 / 审批证据的长度上限：一行一条断言，够写一次命令与实际输出。 */
export const ATTENTION_CHECK_MAX = 700
/** 合法的结论行：依赖阻塞的问题写 `→ 仍在`，不需要阻塞的纯决策问题写 `→ 无阻塞`。 */
export const ATTENTION_HELD = '→ 仍在'
export const ATTENTION_NONE = '→ 无阻塞'
/** `→ 已解除` 是「阻塞已不成立」，不是可以递交人工的问题。 */
export const ATTENTION_CLEARED = '→ 已解除'

/** 最后一行读出的结论：`held` / `none` 合法；`cleared` 与 `unknown` 都要拒。 */
export type AttentionVerdict = 'held' | 'none' | 'cleared' | 'unknown'

/**
 * 核准记录最后一行读出的结论：每行以「断言 → 一手来源 → 结论」收尾，整段最后一行的那条结论说了算。
 * `→ 仍在` / `→ 无阻塞` 是合法结论；`cleared` 与 `unknown` 都要拒，文案不同（已解除的要明说改用 instruction
 * 继续），所以分开返回。结论只按结尾的字面词读，写错一个字即 `unknown`。
 */
export function attentionVerdict(text: string): AttentionVerdict {
  const last = text.trim().split('\n').map(line => line.trim()).filter(Boolean).at(-1) ?? ''
  if (last.endsWith(ATTENTION_HELD)) return 'held'
  if (last.endsWith(ATTENTION_NONE)) return 'none'
  return last.endsWith(ATTENTION_CLEARED) ? 'cleared' : 'unknown'
}
