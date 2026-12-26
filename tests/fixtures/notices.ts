/**
 * Parses a message delivered to a Session back into data: JSON stays JSON; a noticeText-rendered card
 * (indented "name：value" lines, "N. " arrays, nested blocks, "（空）" for an empty list) is parsed back,
 * with plain integers read as numbers where the renderer had to stringify them.
 */
export function parseNotice(text: string): Record<string, unknown> {
  try { return JSON.parse(text) as Record<string, unknown> } catch { /* noticeText */ }
  const lines = text.split('\n')
  let at = 0
  const indentOf = (line: string) => line.length - line.trimStart().length
  const fieldOf = (body: string) => /^([^：\s][^：]*)：(.*)$/.exec(body)
  const itemOf = (body: string) => /^\d+\. (.*)$/.exec(body)
  const scalar = (value: string) => /^-?\d+$/.test(value) ? Number(value) : value
  const object = (indent: number): Record<string, unknown> => {
    const out: Record<string, unknown> = {}
    while (at < lines.length) {
      const line = lines[at]!
      if (!line.trim()) { at++; continue }
      if (indentOf(line) !== indent) break
      const field = fieldOf(line.slice(indent))
      if (!field) break
      at++
      const [, name, rest] = field
      if (rest !== '') { out[name!] = scalar(rest ?? ''); continue }
      const next = lines[at]
      if (next === undefined || !next.trim() || indentOf(next) <= indent) { out[name!] = ''; continue }
      const nextIndent = indentOf(next)
      if (next.trim() === '（空）') { at++; out[name!] = []; continue }
      const body = next.slice(nextIndent)
      if (itemOf(body)) { out[name!] = array(nextIndent); continue }
      if (fieldOf(body)) { out[name!] = object(nextIndent); continue }
      const parts: string[] = []
      while (at < lines.length) {
        const line = lines[at]!
        if (!line.trim()) { parts.push(''); at++; continue }
        if (indentOf(line) < nextIndent) break
        parts.push(line.slice(nextIndent)); at++
      }
      out[name!] = parts.join('\n')
    }
    return out
  }
  const array = (indent: number): unknown[] => {
    const out: unknown[] = []
    while (at < lines.length) {
      const line = lines[at]!
      if (!line.trim()) { at++; continue }
      if (indentOf(line) !== indent) break
      const item = itemOf(line.slice(indent))
      if (!item) break
      const body = item[1]!
      at++
      if (body === '') {
        const next = lines[at]
        if (next !== undefined && next.trim() && indentOf(next) > indent) {
          out.push(fieldOf(next.slice(indentOf(next))) ? object(indentOf(next)) : array(indentOf(next)))
        } else out.push('')
        continue
      }
      const field = fieldOf(body)
      if (field) {
        const obj: Record<string, unknown> = { [field[1]!]: scalar(field[2]!) }
        const next = lines[at]
        if (next !== undefined && next.trim() && indentOf(next) > indent) Object.assign(obj, object(indentOf(next)))
        out.push(obj)
      } else out.push(scalar(body))
    }
    return out
  }
  const parsed = object(0)
  // A plain-text message (neither JSON nor noticeText) has no named fields; the tests read its body as `text`.
  if (Object.keys(parsed).length === 0 && text.trim() !== '') return { text }
  return parsed
}
