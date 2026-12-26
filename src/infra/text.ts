/** Word counting and string formatting utilities for IM message limits and templates, and the one Chinese word segmenter shared by the duplicate check. */
export const wordSegmenter = new Intl.Segmenter('zh', { granularity: 'word' })
export const IM_WORDS = 100
export const NOTE_WORDS = 30
/** Counts word-like segments across Chinese, English, and mixed text, ignoring punctuation. */
export function wordCount(text: string): number {
  let count = 0
  for (const segment of wordSegmenter.segment(text)) if (segment.isWordLike) count++
  return count
}
/** Validates that an outgoing IM Markdown message does not exceed `IM_WORDS` (link labels and URLs both count toward the limit). */
export function checkedImText(text: string): string {
  const count = wordCount(text)
  if (count > IM_WORDS) throw new Error(`IM message has ${count} words; maximum is ${IM_WORDS}. Rewrite as a short high-level update. Do not split it into multiple messages.`)
  return text
}
/** Whether text is Chinese rather than English or Japanese: Han characters without kana. */
export const chineseText = (text: string): boolean =>
  /\p{Script=Han}/u.test(text) && !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)
export const fill = (template: string, values: Record<string, string>): string => template.replace(/\{(\w+)\}/g, (_, name: string) => values[name] ?? '')
/**
 * Renders a payload as indented plain text on lines of their own, never JSON punctuation: names, numbers and values,
 * arrays numbered, nested objects and multi-line values indented under their name. Everything this bundle delivers
 * reads as this text, main-Session notices and worker assignments alike, so no call site hands a model raw JSON.
 */
export function noticeText(value: unknown, depth = 0): string {
  const pad = '  '.repeat(depth)
  if (Array.isArray(value)) {
    if (!value.length) return `${pad}（空）`
    return value.map((item, index) => typeof item === 'object' && item !== null
      ? `${pad}${index + 1}. ${noticeText(item, depth + 1).trim()}`
      : `${pad}${index + 1}. ${String(item)}`).join('\n')
  }
  if (value && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).map(([name, child]) => {
      if (child && typeof child === 'object') return `${pad}${name}：\n${noticeText(child, depth + 1)}`
      const shown = child === undefined || child === null ? '—' : String(child)
      return shown.includes('\n')
        ? `${pad}${name}：\n${shown.split('\n').map(line => `${pad}  ${line}`).join('\n')}`
        : `${pad}${name}：${shown}`
    }).join('\n')
  }
  return `${pad}${value === undefined || value === null ? '—' : String(value)}`
}
/** Case-insensitive comparison for GitHub logins and repository names. */
export const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()
export const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const TURN_USER = '用户消息：\n'
const TURN_REPLY = '\n\n助手回复：\n'
/**
 * Truncates `text` to about `limit` characters. For a merged session turn (`用户消息：\n...\n\n助手回复：\n...`),
 * shares the budget between both halves so a long user message never pushes the assistant reply out of sight.
 */
export function clipTurnText(text: string, limit: number): string {
  if (text.length <= limit) return text
  const split = text.startsWith(TURN_USER) ? text.lastIndexOf(TURN_REPLY) : -1
  const overhead = TURN_USER.length + TURN_REPLY.length
  if (split < 0 || limit <= overhead + 20) return `${text.slice(0, limit)}…`
  const userBody = text.slice(TURN_USER.length, split)
  const replyBody = text.slice(split + TURN_REPLY.length)
  const budget = limit - overhead
  const half = Math.floor(budget / 2)
  let userCap = Math.min(userBody.length, half)
  let replyCap = Math.min(replyBody.length, budget - userCap)
  if (replyCap < budget - userCap) userCap = Math.min(userBody.length, budget - replyCap)
  const userText = userBody.length <= userCap ? userBody : `${userBody.slice(0, userCap)}…`
  const replyText = replyBody.length <= replyCap ? replyBody : `${replyBody.slice(0, replyCap)}…`
  return `${TURN_USER}${userText}${TURN_REPLY}${replyText}`
}
