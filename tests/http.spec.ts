import { expect, it } from 'vitest'
import { z } from 'zod'
import { registerHttp } from '../src/app/http.ts'
import { PromptConflict } from '../src/app/prompts.ts'
import { SettingsConflict } from '../src/app/settings.ts'
import type { HttpHost } from '../src/app/http.ts'
import type { MaintenanceProposalView, MaintenanceView } from '../src/app/views/maintenance.ts'
import type { ProposalSubmissionResult } from '../src/maintenance/proposal.ts'
import type { Ticket } from '../src/core/index.ts'
import { SettingsSchema } from '../src/policy.ts'
import { SetupError } from '../src/setup.ts'
import { KV } from '../src/kv.ts'
import type { SwarmEvent } from '../src/swarm/board.ts'
import { initialSchedulerState } from '../src/swarm/scheduler.ts'

type Handler = (req: unknown, res: unknown) => Promise<void>
type Headers = Record<string, string | undefined>
/** Mount management HTTP routes on a fake web server and return a request helper that includes default panel headers. */
function serve(runtime: Partial<Record<keyof HttpHost, unknown>>, host = '127.0.0.1') {
  let handler: Handler = async () => {}
  const ctx = { webServer: { host, port: 3082, register: (route: { handler: Handler }) => { handler = route.handler; return () => {} } } }
  registerHttp(ctx as never, { ready: Promise.resolve(), ...runtime } as unknown as HttpHost)
  return async (method: string, path: string, body?: unknown, headers: Headers = {}) => {
    let status = 0, text = ''
    const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
    const sent = Object.fromEntries(Object.entries({ host: '127.0.0.1:3082', 'x-orchestrator-request': '1', ...headers }).filter(([,
      value]) => value !== undefined))
    const req = { method, url: `/orchestrator/api/${path}`, headers: sent, async *[Symbol.asyncIterator]() { yield* chunks } }
    await handler(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
    return { status, body: JSON.parse(text) as Record<string, unknown> }
  }
}

it('answers each kind of failure with its own status', async () => {
  const saves: unknown[] = []
  const call = serve({
    store: { tickets: { get: () => undefined }, blockRevision: () => 0 },
    sources: { instances: () => [{ id: 'github' }] },
    settings: { save: async (...args: unknown[]) => {
      saves.push(args)
      if (args[1] === 'stale') throw new SettingsConflict('Settings changed. Reload before saving.')
      if (args[1] === 'invalid') z.object({ maxWorkers: z.number() }).parse({})
      if (args[1] === 'refused') throw new SetupError('agentCliUnset')
      if (args[1] === 'broken') throw new Error('disk full')
      return { saved: true, revision: 1, restarting: false }
    } },
  })
  expect(await call('PUT', 'settings/executor', { value: 'stale', revision: 0 })).toMatchObject({ status: 409 })
  expect(await call('PUT', 'settings/executor', { value: 'invalid', revision: 0 })).toMatchObject({ status: 400, body: { issues: [{ path: 'maxWorkers' }] } })
  expect(await call('PUT', 'settings/source:github', { value: 'refused', revision: 0 })).toMatchObject({ status: 400, body: { setup: { code: 'agentCliUnset', place: 'github' } } })
  expect(await call('PUT', 'settings/executor', { value: 'broken', revision: 0 })).toEqual({ status: 500, body: { error: 'disk full' } })
  // Block names are validated before calling settings.save: reject unknown blocks or non-existent Sources.
  expect(await call('PUT', 'settings/pause', { value: {}, revision: 0 })).toMatchObject({ status: 400 })
  expect(await call('PUT', 'settings/source:feishu', { value: {}, revision: 0 })).toEqual({ status: 404, body: { error: 'Source not found' } })
  expect(saves).toHaveLength(4)
  expect(await call('POST', 'tickets/t9/retry')).toEqual({ status: 404, body: { error: 'Ticket not found' } })
  expect(await call('GET', 'nothing/here')).toEqual({ status: 404, body: { error: 'Unknown operation' } })
  expect(await call('POST', 'executor/pause', 'not json')).toEqual({ status: 400, body: { error: 'The request body is not JSON' } })
})

it('decodes path parameters and parses each route\'s query', async () => {
  const seen: unknown[] = []
  const call = serve({
    store: { settings: () => SettingsSchema.parse({}),
      read: { decisions: (filter: unknown, offset: number, limit: number) => { seen.push({ filter, offset, limit }); return { items: [], more: false } } } },
    links: () => () => ({ url: '', label: { zh: '', en: '' } }),
    engine: { unsubscribe: (key: string) => { seen.push(key); return true } },
    sessions: { delivery: async () => 'injected' },
  })
  expect(await call('POST', `threads/${encodeURIComponent('feishu:oc_1:om/root')}/unsubscribe`)).toMatchObject({ status: 200, body: { context_delivery: 'injected' } })
  // Invalid offsets default to 0, and limits above the route maximum are clamped.
  expect(await call('GET', 'decisions?kind=accept%2Creopen&limit=500&offset=x&window=24h')).toEqual({ status: 200, body: { items: [], next_offset: null } })
  expect(seen).toEqual(['feishu:oc_1:om/root', { filter: { kinds: ['accept', 'reopen'], since: expect.any(String) }, offset: 0, limit: 200 }])
})

it('answers only a same-origin request from the panel on the loopback address', async () => {
  const call = serve({ sessions: { delivery: async () => 'injected' }, engine: { unsubscribe: () => true } })
  const post = (headers: Headers) => call('POST', 'threads/github%3A1/unsubscribe', undefined, headers)
  for (const headers of [{ 'x-orchestrator-request': undefined }, { host: 'evil.example:3082' }, { host: '127.0.0.1:9999' },
    { origin: 'http://evil.example' }, { host: 'localhost:3082', origin: 'http://127.0.0.1:3082' }]) {
    expect(await post(headers), JSON.stringify(headers)).toEqual({ status: 403,
      body: { error: 'Same-origin management request required' } })
  }
  expect(await post({ host: 'localhost:3082', origin: 'http://localhost:3082' })).toMatchObject({ status: 200 })
  // Management routes require a loopback Web server.
  expect(() => serve({}, '0.0.0.0')).toThrow('Orchestrator management requires a loopback Web server')
})

it('answers a prompt save that lost a race with 409, and a settings body over 128 KiB with 400', async () => {
  const saves: unknown[] = []
  const call = serve({
    machine: { promptMaxChars: { get: () => 100_000 } },
    store: { atomic: (work: () => unknown) => work(), blockRevision: () => 0 },
    prompts: { save: () => { throw new PromptConflict('Prompt version changed to 3; compare the latest version before saving') } },
    sessions: { notify: () => {}, delivery: async () => 'injected' },
    settings: { save: async (...args: unknown[]) => { saves.push(args); return { saved: true, revision: 1, restarting: false } } },
  })
  expect(await call('PUT', 'prompts', { config: {}, baseRevision: 2 }))
    .toEqual({ status: 409, body: { error: 'Prompt version changed to 3; compare the latest version before saving' } })
  const value = { prepare: 'x'.repeat(128 * 1024) }
  expect(await call('PUT', 'settings/executor', { value, revision: 0 })).toEqual({ status: 400,
    body: { error: `Request exceeds ${128 * 1024} bytes` } })
  expect(saves).toEqual([])
})

it('projects a Ticket\'s swarm board read-only from the Store', async () => {
  const events: SwarmEvent[] = [
    { id: 'e1', at: [1, 'host'], time: '2026-12-19T02:00:00.000Z', by: 'host', kind: 'open', goal: '目标', criteria: [],
      ticketDir: 'work/t1', branch: 'main', worktree: 'wt' },
    { id: 'e2', at: [2, 'seat-a'], time: '2026-12-19T02:00:01.000Z', by: 'seat-a', kind: 'seat', seatId: 'seat-a', model: 'm',
      role: 'builder', workspace: { kind: 'subdir', path: 'seat-a' }, tools: [], state: 'busy' },
    { id: 'e3', at: [3, 'seat-a'], time: '2026-12-19T02:00:02.000Z', by: 'seat-a', kind: 'add', taskId: 'task-1', title: '改 a',
      details: '', needs: [], writePaths: [] },
    { id: 'e4', at: [4, 'seat-a'], time: '2026-12-19T02:00:03.000Z', by: 'seat-a', kind: 'ask', packet: { approvalId: 'ap-1',
      ticketId: 't1', taskId: 'task-1', seatId: 'seat-a', tier: 'bear', action: '放行', risk: '', evidence: '', options: [],
      createdAt: '2026-12-19T02:00:03.000Z' } },
  ]
  const scheduler = { ...initialSchedulerState(),
    held: { 'seat-a': { taskId: 'task-1', seatId: 'seat-a', at: 42, rev: 'e3' } }, wakes: 2, paused: true }
  // No set/atomic on the fake Store: a write from the route would fail the request.
  const store = {
    get: (key: string) => key === KV.swarm.events('t1') ? events : key === KV.swarm.scheduler('t1') ? scheduler : undefined,
    tickets: { get: (id: string) => id === 't1' ? { id } : undefined },
  }
  const call = serve({ store })
  expect(await call('GET', 'tickets/t1/swarm')).toMatchObject({ status: 200, body: { ticketId: 't1', head: 'e4', wakes: 2,
    paused: true,
    seats: [{ seatId: 'seat-a', state: 'busy', held: { taskId: 'task-1', title: '改 a', rev: 'e3', at: 42 } }],
    tasks: { total: 1, counts: expect.arrayContaining([{ state: 'open', count: 1 }]) },
    approvals: [{ approvalId: 'ap-1', tier: 'bear', action: '放行' }] } })
  expect(await call('GET', 'tickets/t9/swarm')).toEqual({ status: 404, body: { error: 'Ticket not found' } })
})

it('lists maintenance tickets only on request and serves the maintenance routes', async () => {
  const at = '2026-12-19T00:00:00.000Z'
  const ticket = (id: string, extra: Partial<Ticket> = {}): Ticket => ({ id, title: id, decisionId: 'd', channels: [], assignments: [], inputs: [],
    undelivered: [], createdAt: at, updatedAt: at, origin: { triggerId: 'e1', triggerIds: ['e1'] },
    mandate: { strength: 'explicit', policyVersion: 'v', basis: { via: 'listed' }, actor: { source: 'feishu', id: 'ou_alice' }, scope: '' }, ...extra })
  const maintenance = ticket('m1', { maintenance: { problem: { code: 'missing_tool', detail: 'x' }, occurrences: 3, at } })
  const proposalView: MaintenanceProposalView = { proposalId: 'p1', fingerprint: 'f1', target: 'src/app/passes.ts', hypothesis: 'h',
    evidence: 'e', expectedDelta: 'd', risk: 'low', status: 'draft', baselineMetrics: { triggers: 10 }, createdAt: at }
  const assessment: NonNullable<MaintenanceView['rsiBatches']>[number] = { batchId: 'rsi-1', seq: 1, at, status: 'pending_main_review',
    sheetIds: [], paths: [], baselineMetrics: {}, expectedDelta: 'x' }
  const seen: { inspect: unknown[]; dispatch: string[]; dismiss: string[]; review: { id: string; request: unknown }[] } =
    { inspect: [], dispatch: [], dismiss: [], review: [] }
  const call = serve({
    store: { settings: () => SettingsSchema.parse({}), tickets: { list: () => [ticket('t1'), maintenance], get: () => undefined },
      read: { subscribedThreads: () => [] }, contracts: { list: () => [] } },
    sources: { kind: () => undefined },
    links: () => () => ({ url: '', label: { zh: '', en: '' } }),
    maintenance: {
      inspect: (options: unknown) => { seen.inspect.push(options); return { at, health: 'ok' as const, findings: [], nextAt: at } },
      view: () => ({ inspection: { health: 'ok' as const, findings: [] }, tickets: { items: [], total: 0, next_offset: null },
        telemetry: { days: [], window7: {}, window30: {} }, proposals: [proposalView], rsiBatches: [assessment] }),
      evaluate: () => ({ proposals: [proposalView] }),
      dispatch: (id: string) => { seen.dispatch.push(id); return id === 'p1' ? { ...proposalView, status: 'sent' as const } : undefined },
      dismiss: (id: string) => { seen.dismiss.push(id); return id === 'p1' ? { ...proposalView, status: 'dismissed' as const } : undefined },
      reviewAssessment: (id: string, request: unknown) => {
        seen.review.push({ id, request })
        return id === 'rsi-1' ? { ...assessment, status: 'dispatched' as const } : undefined
      },
    },
  })
  // GET tickets excludes maintenance records by default; only an explicit true brings them back.
  const ids = async (query = '') => ((await call('GET', `tickets?limit=10${query}`)).body.items as { id: string }[]).map(item => item.id)
  expect(await ids()).toEqual(['t1'])
  expect(await ids('&includeMaintenance=false')).toEqual(['t1'])
  expect(await ids('&includeMaintenance=true')).toEqual(['t1', 'm1'])
  // Anything else than the two literal strings falls back to false.
  expect(await ids('&includeMaintenance=yes')).toEqual(['t1'])
  expect(await call('GET', 'maintenance')).toMatchObject({ status: 200, body: { proposals: [{ proposalId: 'p1' }] } })
  // The inspect body is optional: empty means the defaults, and a malformed one is still refused.
  expect(await call('POST', 'maintenance/inspect')).toMatchObject({ status: 200, body: { health: 'ok' } })
  expect(await call('POST', 'maintenance/inspect', { autoRepair: false })).toMatchObject({ status: 200 })
  expect(seen.inspect).toEqual([{}, { autoRepair: false }])
  expect(await call('POST', 'maintenance/inspect', 'not json')).toEqual({ status: 400, body: { error: 'The request body is not JSON' } })
  expect(await call('POST', 'maintenance/evaluate')).toMatchObject({ status: 200, body: { proposals: [{ proposalId: 'p1' }] } })
  expect(await call('POST', 'maintenance/proposals/p1/dispatch')).toMatchObject({ status: 200, body: { proposal: { status: 'sent' } } })
  expect(await call('POST', 'maintenance/proposals/p1/dismiss')).toMatchObject({ status: 200, body: { proposal: { status: 'dismissed' } } })
  expect(await call('POST', 'maintenance/proposals/unknown/dispatch')).toEqual({ status: 404, body: { error: 'Proposal not found' } })
  expect(await call('POST', 'maintenance/proposals/unknown/dismiss')).toEqual({ status: 404, body: { error: 'Proposal not found' } })
  expect(seen).toMatchObject({ dispatch: ['p1', 'unknown'], dismiss: ['p1', 'unknown'] })
  // The RSI assessment review: the verdict and its optional constraints/anchor reach the service, an unknown or
  // already-decided assessment is a 404, and an unknown verdict is refused by the schema.
  expect(await call('POST', 'maintenance/rsi-assessments/rsi-1/review', { verdict: 'approved', constraints: '只改提示词', anchor: 'msg-9' }))
    .toMatchObject({ status: 200, body: { assessment: { batchId: 'rsi-1', status: 'dispatched' } } })
  expect(seen.review).toEqual([{ id: 'rsi-1', request: { verdict: 'approved', constraints: '只改提示词', anchor: 'msg-9' } }])
  expect(await call('POST', 'maintenance/rsi-assessments/unknown/review', { verdict: 'rejected' }))
    .toEqual({ status: 404, body: { error: 'RSI assessment not found or not awaiting review' } })
  expect(await call('POST', 'maintenance/rsi-assessments/rsi-1/review', { verdict: 'maybe' })).toMatchObject({ status: 400 })
  expect(seen.review.map(item => item.id)).toEqual(['rsi-1', 'unknown'])
})

it('accepts one atomic proposal on the intake route and maps refusals to statuses', async () => {
  const at = '2026-12-19T00:00:00.000Z'
  const proposal = { atomId: 'acme/tool#trace-viewer', fingerprint: 'acme/tool#trace-viewer', actionKind: 'atomic_code_merge',
    upstream: { repo: 'acme/tool', path: 'src/trace/viewer.ts', commit: 'abc1234', license: 'MIT' },
    localTarget: { pain: '看不出耗时', target: 'src/app/views/tickets.ts' },
    planAndRollback: { steps: ['移植聚合函数'], verify: 'pnpm vitest run tests/trace.spec.ts', backup: 'state/backup/x', rollback: 'git checkout -- x' },
    risk: 'low' }
  const receipt = { accepted: true as const, route: 'direct' as const, duplicate: false,
    proposalId: 'atomic-proposal:acme/tool#trace-viewer:abc', triggerId: 'atomic-proposal:acme/tool#trace-viewer:abc', at }
  const results: ProposalSubmissionResult[] = [
    { status: 'accepted', receipt },
    { status: 'busy', pendingId: 'rsi-ext-1' },
    { status: 'cooldown', until: '2027-01-02T00:00:00.000Z' },
    { status: 'filtered' },
    { status: 'unavailable' },
  ]
  const seen: unknown[] = []
  const call = serve({ maintenance: { submitProposal: (request: unknown) => { seen.push(request); return results.shift() } } })
  expect(await call('POST', 'intake/proposals', { proposal, origin: { file: 'state/p.json', script: 'scripts/intake.mjs' } }))
    .toEqual({ status: 200, body: receipt })
  expect(seen[0]).toEqual({ proposal, origin: { file: 'state/p.json', script: 'scripts/intake.mjs' } })
  expect(await call('POST', 'intake/proposals', { proposal }))
    .toEqual({ status: 409, body: { error: 'An assessment is already awaiting main review: rsi-ext-1' } })
  expect(await call('POST', 'intake/proposals', { proposal }))
    .toEqual({ status: 409, body: { error: 'This fingerprint is cooling down until 2027-01-02T00:00:00.000Z' } })
  expect(await call('POST', 'intake/proposals', { proposal }))
    .toEqual({ status: 409, body: { error: 'The Trigger was filtered by the Source scope' } })
  expect(await call('POST', 'intake/proposals', { proposal }))
    .toEqual({ status: 503, body: { error: 'The Trigger receive seam is unavailable' } })
  // The mechanical shape is enforced before the service sees it: a bad object is a 400.
  expect(await call('POST', 'intake/proposals', { proposal: { ...proposal, risk: 'critical' } })).toMatchObject({ status: 400 })
  expect(await call('POST', 'intake/proposals', { proposal: { ...proposal, upstream: { repo: 'acme/tool', license: 'MIT' } } }))
    .toMatchObject({ status: 400, body: { issues: [{ path: 'proposal.upstream.path' }] } })
  expect(await call('POST', 'intake/proposals', 'not json')).toEqual({ status: 400, body: { error: 'The request body is not JSON' } })
  // Same-origin is still the only gate, and it runs before the route.
  expect(await call('POST', 'intake/proposals', { proposal }, { 'x-orchestrator-request': undefined }))
    .toEqual({ status: 403, body: { error: 'Same-origin management request required' } })
  expect(seen).toHaveLength(5)
})
