/**
 * The PR-description link gate: a description names its related Issues, PRs or Discussions, or says it searched
 * and found none. #240 and #241 are the real descriptions the rules were written against.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Commands } from '../src/infra/commands.ts'
import { observePull, relatedLinksMissing } from '../src/sources/github-pull.ts'
import { commentTrigger } from '../src/sources/github-trigger.ts'
import { githubKind } from '../src/sources/github.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

/**
 * The descriptions of https://github.com/DDDMUC/dsh-free-search/pull/240 and .../pull/241, read with
 * `gh pr view 240/241 -R DDDMUC/dsh-free-search --json body` on 2026-12-23 (both MERGED, so no description
 * was edited). Neither names a related Issue or Discussion link; #241 mentions #240 as a bare number only.
 */
const PR_240 = `## What

The plugin version is re-read from \`package.json\` independently in the server bundle and in the MCP server, and it is invisible in activity records. So "which build is actually running / wrote this record?" is guesswork, especially after an upgrade under a running host.

This PR gives the version one source and carries it into the observability surfaces:

- new \`lib/package_version.js\` exports \`PACKAGE_VERSION\` (the only read of \`package.json\`'s version)
- \`apply()\` logs \`free-search: v<version> activated\`, and the re-entry warning names the version too
- \`begin()\` / \`finish()\` records carry \`version\`, so both the in-memory snapshot and the persisted NDJSON line say which build wrote them
- \`mcp_server.js\` reuses the shared value instead of reading \`package.json\` itself
- new \`tools/assert-package-version.mjs\` asserts the single source, the log lines and a real persistence round-trip

Sources live in \`src/server/**\`; \`lib/index.js\` was regenerated with \`npm run build\`.

## Why

- An upgrade that silently kept the old build is currently blind: neither the log nor the activity history names the version.
- Independent reads of \`package.json\` can disagree after a partial upgrade.

## Testing

- \`node tools/assert-package-version.mjs\` → \`OK: 5 package version checks passed\`
- \`node tools/assert-activity-panel.mjs\`, \`assert-activity-payload\`, \`assert-activity-pipeline\`, \`assert-activity-storage\`, \`assert-activity-wiring\`, \`assert-lifecycle-reentry\`, \`assert-doctor\`, \`assert-upgrade-version\`, \`assert-mcp\`, \`assert-package-files\`, \`assert-build-fresh\` → all exit 0
- \`package.json\` version is unchanged (1.4.1)
`
const PR_241 = `## What

Make the activity record store order-safe, stop reusing ids across processes, and flush pending writes before the process exits or the plugin is disposed.

## Why

The activity NDJSON store (\`lib/activity.js\`) had three defects that could lose or misread records:

1. **Order contract mismatch.** The writer's compaction rewrote the file newest-first (in-memory order), while the reader assumed oldest-first and reversed it. A duplicate id's older line could therefore win over its newer one, and a record carrying extra fields (for example the package version from #240) disappeared on the next compaction.
2. **Id reuse.** Every process started at \`a1\`. The desktop app and a verification script sharing one \`DSH_HOME\` could write different records under the same id.
3. **Lost tail writes.** Writes are coalesced over 250 ms. A process that exited right after a search, or a plugin dispose/reload, dropped the pending lines.

## How

- \`lib/activity.js\`
  - The file is always oldest-first (compaction reverses the in-memory newest-first list), matching the append direction.
  - The reader no longer depends on line order: for one id the record with the larger \`startedAt\` wins (later line wins on ties/missing), and memory is sorted newest-first.
  - Ids are \`a<pid-base36>-<seq>\`; \`seq\` continues from the largest sequence already on disk, and \`resetForTests()\` returns to that baseline.
  - \`finish()\` removes the previous record with the same id before inserting, matching the reader's merge rule.
  - New \`flushSync()\` (synchronous append/compaction with the write guard) plus a single shared \`process.once("exit")\` hook, registered lazily only when there is something to write.
- \`src/server/index.js\`
  - Import \`flushSync\`, and register a dispose effect so a plugin reload also lands the pending batch.
- \`lib/index.js\` is the rebuilt artifact.
- \`tools/assert-activity-storage.mjs\`: the guarded write paths are now three (append, compaction, exit flush).

## Tests

\`\`\`
$ node tools/build.mjs
built lib/client.js (480388 bytes), lib/index.js (240074 bytes)

$ node tools/assert-activity-storage.mjs    -> OK: 16 activity storage checks passed
$ node tools/assert-activity-pipeline.mjs   -> OK: 20 activity pipeline checks passed
$ node tools/assert-activity-panel.mjs      -> OK: 27 activity panel checks passed
$ node tools/assert-activity-payload.mjs    -> OK: 10 activity payload checks passed
$ node tools/assert-activity-wiring.mjs     -> OK: 17 activity wiring checks passed
$ node tools/assert-provider-takeover.mjs   -> OK: 27 provider takeover checks passed
\`\`\`

This is independent of #240 (it does not include the package-version commit); it is the follow-up to the same investigation.
`
const RELATED = {
  issue: '\n\n## Related\n\n- https://github.com/acme/widgets/issues/240\n',
  pull: '\n\n## Related\n\n- https://github.com/acme/widgets/pull/240\n',
  discussion: '\n\n## Related\n\n- https://github.com/acme/widgets/discussions/12\n',
}

it('reads the real #240 and #241 descriptions as missing a related link', () => {
  expect(relatedLinksMissing(PR_240)).toBe(true)
  expect(relatedLinksMissing(PR_241)).toBe(true)
  // #241 names #240 in prose: a bare number is a reference, not a link.
  expect(PR_241).toContain('#240')
  for (const related of Object.values(RELATED)) {
    expect(relatedLinksMissing(PR_240 + related)).toBe(false)
    expect(relatedLinksMissing(PR_241 + related)).toBe(false)
  }
})

it('counts an Issue, PR or Discussion URL, and not a bare number or another site', () => {
  expect(relatedLinksMissing('See #240 and #241.')).toBe(true)
  // A Related section of bare numbers is still no link.
  expect(relatedLinksMissing('## Related\n\n- #240\n- #241')).toBe(true)
  expect(relatedLinksMissing('See https://github.com/acme/widgets/issues/7.')).toBe(false)
  expect(relatedLinksMissing('See https://github.com/acme/widgets/pull/7')).toBe(false)
  expect(relatedLinksMissing('See https://github.com/acme/widgets/discussions/7')).toBe(false)
  // A Markdown link is read by its URL, and a sentence's closing mark is not part of it.
  expect(relatedLinksMissing('[#7](https://github.com/acme/widgets/issues/7)')).toBe(false)
  expect(relatedLinksMissing('Related: https://github.com/acme/widgets/issues/7。')).toBe(false)
  // Only the Issue, PR or Discussion address counts: not a subpage, another site, or an absent body.
  expect(relatedLinksMissing('https://github.com/acme/widgets/pull/7/files')).toBe(true)
  expect(relatedLinksMissing('https://example.com/issues/7')).toBe(true)
  expect(relatedLinksMissing(undefined)).toBe(true)
  expect(relatedLinksMissing('')).toBe(true)
})

it('accepts a line that says Issues and Discussions were searched with nothing related', () => {
  expect(relatedLinksMissing(`${PR_241}\n\n已检索 issue 与讨论，无相关条目（检索词：#240、#241、activity）`)).toBe(false)
  expect(relatedLinksMissing('Searched the issues and discussions, no related item (search terms: activity, flush)')).toBe(false)
  // Both halves are needed: a search alone, or a bare "nothing related", is not the statement.
  expect(relatedLinksMissing('已检索 issue 与讨论')).toBe(true)
  expect(relatedLinksMissing('无相关条目')).toBe(true)
})

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })

/**
 * Answers the runtime's GitHub reads: `pull` for any pull path (the test changes it between reports), the agent
 * login for `user`, and the repository otherwise.
 */
function githubReads(pull: () => Record<string, unknown>): void {
  vi.mocked(Commands.prototype.gh).mockImplementation(async args => args[1] === 'user' ? { login: 'agent-bot' }
    : args[1]?.includes('/pulls/') ? pull() : { default_branch: 'master', permissions: { push: true } })
}
type ReportedPull = { number: number; state: string; merged?: boolean; html_url: string; user: { login: string }; body: string
  head: { sha: string; ref: string; repo: { full_name: string } } }

it('refuses the report of the agent\'s open PR without a related link, then binds it once the description has one', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const branch = h.runtime.store.tickets.get(ticket.id)!.execution!.name
  const pull: ReportedPull = { number: 9, state: 'open', html_url: 'https://github.com/acme/widgets/pull/9',
    user: { login: 'agent-bot' }, body: PR_241, head: { sha: 'head-1', ref: `agent/${branch}`, repo: { full_name: 'acme/widgets' } } }
  githubReads(() => pull)
  await expect(h.runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'pr open', pr_number: 9 }))
    .rejects.toThrow('related Issue or Discussion link')
  // The refusal leaves no half binding: neither the ticket nor the Thread follows the PR.
  expect(h.runtime.store.tickets.get(ticket.id)!.follows ?? []).toEqual([])
  expect(h.runtime.store.threads.get('github:9')?.subscriptions ?? []).toEqual([])
  pull.body = PR_241 + RELATED.issue
  expect(await h.runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'pr open', pr_number: 9 }))
    .toMatchObject({ reported: true })
  expect(h.runtime.store.tickets.get(ticket.id)!.follows).toEqual([{ thread: 'github:9', own: true }])
  expect(h.runtime.store.threads.get('github:9')?.subscriptions).toEqual([ticket.id])
  // A merged or closed PR is not held, even with no related link: the gate is for the open one.
  pull.state = 'closed'; pull.merged = true; pull.body = ''
  expect(await h.runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'merged', pr_number: 9 }))
    .toMatchObject({ reported: true })
})

it('binds a source PR opened by someone else without holding its description', async () => {
  const trigger = commentTrigger({ id: 1, body: '@agent-bot please fix', user: { login: 'alice', type: 'User' },
    html_url: 'https://github.com/acme/widgets/pull/30#issuecomment-1', created_at: '2026-09-09T00:00:00Z', updated_at: '2026-09-09T00:00:00Z' },
  { number: 30, isPr: true, url: 'https://github.com/acme/widgets/pull/30' }, 'conversation', 'agent-bot')
  const { ticket, sessionId } = await h.acceptedTicket(trigger)
  githubReads(() => ({ number: 30, state: 'open', html_url: 'https://github.com/acme/widgets/pull/30', user: { login: 'carol' },
    body: 'No related link.', head: { sha: 'h', ref: 'fix', repo: { full_name: 'acme/widgets' } } }))
  expect(await h.runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'source pr', pr_number: 30 }))
    .toMatchObject({ reported: true })
  expect(h.runtime.store.tickets.get(ticket.id)!.follows).toEqual([{ thread: 'github:30', own: false }])
})

it('still auto-binds the agent\'s open PR from a poll, which the report gate does not replace', async () => {
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const branch = h.runtime.store.tickets.get(ticket.id)!.execution!.name
  const pull: ReportedPull = { number: 11, state: 'open', html_url: 'https://github.com/acme/widgets/pull/11',
    user: { login: 'agent-bot' }, body: 'No related link.', head: { sha: 'h', ref: `agent/${branch}`, repo: { full_name: 'acme/widgets' } } }
  expect(await observePull(h.runtime.context(githubKind), pull)).toBe(false)
  expect(h.runtime.store.tickets.get(ticket.id)!.follows).toEqual([{ thread: 'github:11', own: true }])
})
