/**
 * review 上报人工前必须带的实时核准记录（2026-12-06 主人定案，工单 53888c1c）。
 *
 * 事故：工单 24301aee 05:12Z 超时失败后，review 把 opencode-go 402 额度阻塞当成人工问题上报告到主人，
 * 而同期同模型工单都在正常跑、额度 13:27:35 已解除——中间任何一层用一手来源重核一下就能发现这个问题并不存在。
 * 所以「review 提问」这一处加门：提问必须带提问时刻的核准记录，只认一手来源，最后一行是结论；
 * 结论 `→ 已解除` 或任何其他结尾都不是可递交人工的问题。
 *
 * 判据唯一定义在纯叶 `src/attention.ts`（无依赖，蜂群子层也能引用），本文件从那里 re-export 并加这道门：
 * 工具 schema 用它早退，`Tickets.review` 用它兜底（工具参数可能不经 schema 直连引擎）。
 */
import { ATTENTION_CHECK_MAX, attentionVerdict } from '../attention.ts'
import { UserError } from './errors.ts'

export { ATTENTION_CHECK_MAX, ATTENTION_HELD, ATTENTION_NONE, ATTENTION_CLEARED, attentionVerdict, type AttentionVerdict } from '../attention.ts'

/**
 * 校验并返回 review 提问所带的核准记录。
 * @throws UserError `attentionNoCheck` 没有记录；`attentionCheckAlone` 只带记录没有提问；
 * `attentionCheckLong` 超过 `ATTENTION_CHECK_MAX`；`attentionCleared` 结论是已解除；`attentionCheckEnding` 其他结尾。
 */
export function checkedAttention(check: string | undefined, question: string | undefined): string {
  const text = check?.trim() ?? ''
  if (!question) {
    if (text) throw new UserError('attentionCheckAlone')
    return ''
  }
  if (!text) throw new UserError('attentionNoCheck')
  if (text.length > ATTENTION_CHECK_MAX) throw new UserError('attentionCheckLong', { max: String(ATTENTION_CHECK_MAX) })
  const verdict = attentionVerdict(text)
  if (verdict === 'cleared') throw new UserError('attentionCleared')
  if (verdict === 'unknown') throw new UserError('attentionCheckEnding')
  return text
}
