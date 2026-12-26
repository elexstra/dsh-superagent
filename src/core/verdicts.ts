/**
 * What a follow-up verdict must carry to be re-checkable afterwards (2026-12-07 主人定案：核查分「当下事实」与「既有事
 * 实」两层). The two machine-checkable halves live here, away from the ticket aggregate so the tool schema and
 * `Tickets.verify` refuse the same incomplete records: a fact check that names a source per claim, and — for an invalid
 * demand — the design decision it contradicts, cited by path and line.
 */
/** Where a "this is how it is meant to work" statement may be cited from, in the order the prompt lists them: prompts and docs, the repository conventions, a bundle's module comment, a `state/` check's criterion, and the profile patch that loads them. */
const DESIGN_SCOPE = [
  { prefix: 'prompts/', suffix: '' }, { prefix: 'docs/', suffix: '' }, { prefix: 'AGENTS.md', suffix: '' },
  { prefix: 'README.md', suffix: '' }, { prefix: 'bundles/', suffix: 'index.js' }, { prefix: 'state/', suffix: '.mjs' },
  { prefix: 'profile/', suffix: '' }, { prefix: 'cordis.patch.yml', suffix: '' },
] as const
/** A first-hand source a fact check may name, by the prefix the orchestrator writes it with. */
const SOURCE_PREFIXES = ['file:', 'cmd:', 'ticket:', 'trigger:', 'runId:', 'log:', 'http:', 'https:'] as const
/**
 * The path and line a citation gives, or nothing: `file:line` as the prompt writes it, an optional line range, and the
 * backticks or bullets a message may wrap it in ignored.
 */
export function citationOf(text: string): { path: string; line: number } | undefined {
  for (const match of text.matchAll(/([A-Za-z0-9_][A-Za-z0-9_.\-/]*):(\d+)(?:-(\d+))?/g)) {
    const line = Number(match[2])
    if (line < 1) continue
    return { path: match[1]!, line }
  }
  return undefined
}
/**
 * Why `design` cannot stand as the ground of an invalid demand, or nothing when it can: it must cite a path and line, and
 * that path must sit in the closed list above — a design statement quoted from anywhere else is not evidence that the
 * behaviour was meant.
 */
export function designProblem(design: string): string | undefined {
  const cited = citationOf(design)
  if (!cited) return 'The design ground needs the path and line it was read from, such as `bundles/dsh-proxy/index.js:1`'
  const allowed = DESIGN_SCOPE.some(scope => cited.path.startsWith(scope.prefix) && cited.path.endsWith(scope.suffix))
  if (!allowed) return `A design ground is read from prompts/, docs/, AGENTS.md, README.md, bundles/<name>/index.js, state/*.mjs, profile/ or cordis.patch.yml; ${cited.path} is outside that scope, so it cannot say how this is meant to work`
  return undefined
}
/**
 * Why `facts` cannot stand, or nothing when it can: one claim per line as `what holds → first-hand source → conclusion`,
 * and the source named with one of the prefixes above. A line whose source is a summary, a relay or a report's wording
 * names no source and is refused here rather than judged afterwards.
 */
export function factsProblem(facts: string): string | undefined {
  const lines = facts.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  if (!lines.length) return 'The fact check needs one line per claim: what holds → first-hand source → conclusion'
  for (const line of lines) {
    const parts = line.split('→').map(part => part.trim())
    if (parts.length < 3 || !parts[1]) return `"${line.slice(0, 80)}" does not read as what holds → first-hand source → conclusion`
    if (!SOURCE_PREFIXES.some(prefix => parts[1]!.toLowerCase().startsWith(prefix))) {
      return `"${line.slice(0, 80)}" names no first-hand source: use ${SOURCE_PREFIXES.join(', ')} — a summary, a relay or a report's wording is no source`
    }
  }
  return undefined
}
