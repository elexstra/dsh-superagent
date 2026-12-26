/** The GitHub Source's repository lifecycle: qualification, the 90-day dead-repository rules, the 20-repository plan, and the read-only account scan. */
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { Commands } from '../src/infra/commands.ts'
import { KV, type Key } from '../src/kv.ts'
import { githubKind } from '../src/sources/github.ts'
import { AccountRepositorySchema, autoSource, deadReason, IDLE_DAYS, planRepositories, REPOSITORY_LIMIT, syncRepositories,
  type AccountRepository, type RepositoryReader, type RepositoryRecord, type RepositorySyncInput } from '../src/sources/github-repos.ts'
import { testDeployment } from './fixtures/deployment.ts'

const NOW = Date.parse('2026-12-20T00:00:00Z')
const DAY = 86_400_000
/** A timestamp `days` before `base`, so a test can sit exactly on a boundary or one millisecond past it. */
const ago = (days: number, base = NOW): string => new Date(base - days * DAY).toISOString()
const rules = { pinned: [] as string[], ignored: [] as string[] }
const record = (name: string, overrides: Partial<RepositoryRecord> = {}): RepositoryRecord => ({
  name, source: 'auto_collab', addedAt: '2026-01-01T00:00:00.000Z', pinned: false, lastPushedAt: ago(1), lastActivityAt: ago(1),
  archived: false, accessible: true, failures: 0, ...overrides })
const item = (name: string, overrides: Record<string, unknown> = {}): AccountRepository =>
  AccountRepositorySchema.parse({ full_name: name, owner: { login: name.split('/')[0] }, ...overrides })
const active = (count: number): string[] => Array.from({ length: count }, (_, index) => `acme/active-${index}`)

describe('repository qualification', () => {
  it('mounts an external repository only with direct write or merge rights', () => {
    for (const permissions of [{ push: true }, { maintain: true }, { admin: true }]) {
      expect(autoSource(item('acme/tool', { permissions }), 'elexstra', rules)).toBe('auto_collab')
    }
    expect(autoSource(item('acme/tool', { permissions: { pull: true } }), 'elexstra', rules)).toBeUndefined()
    expect(autoSource(item('acme/tool', { permissions: {} }), 'elexstra', rules)).toBeUndefined()
    expect(autoSource(item('acme/tool'), 'elexstra', rules)).toBeUndefined()
  })
  it('mounts the account\'s own public projects, and leaves forks, private and archived repositories to a manual entry', () => {
    expect(autoSource(item('elexstra/blank'), 'elexstra', rules)).toBe('auto_owner')
    expect(autoSource(item('elexstra/blank', { fork: true }), 'elexstra', rules)).toBeUndefined()
    expect(autoSource(item('elexstra/blank', { private: true }), 'elexstra', rules)).toBeUndefined()
    expect(autoSource(item('elexstra/blank', { archived: true }), 'elexstra', rules)).toBeUndefined()
    expect(autoSource(item('acme/tool', { fork: true, permissions: { push: true } }), 'elexstra', rules)).toBeUndefined()
  })
  it('never mounts an ignored repository, comparing names case-insensitively', () => {
    const explicit = { pinned: ['acme/core'], ignored: ['ACME/Private'] }
    expect(autoSource(item('acme/private', { permissions: { push: true } }), 'elexstra', explicit)).toBeUndefined()
    // Pinning is protection from eviction, not a reason to mount something the rules exclude; a pinned core repository still mounts.
    expect(autoSource(item('acme/core', { permissions: { push: true } }), 'elexstra', explicit)).toBe('auto_collab')
  })
})

describe('dead repository ranking', () => {
  it('keeps a repository exactly at the 90-day boundary and marks it dead one moment past it', () => {
    const idle = record('acme/old', { lastPushedAt: ago(IDLE_DAYS), lastActivityAt: ago(IDLE_DAYS) })
    expect(deadReason(idle, NOW)).toBeUndefined()
    expect(deadReason({ ...idle, lastPushedAt: ago(IDLE_DAYS, NOW - 1), lastActivityAt: ago(IDLE_DAYS, NOW - 1) }, NOW)).toMatchObject({ rank: 2, code: 'idle' })
    // The later of push and activity decides: a push 100 days ago with activity yesterday is alive.
    expect(deadReason(record('acme/old', { lastPushedAt: ago(100), lastActivityAt: ago(1) }), NOW)).toBeUndefined()
  })
  it('never evicts a pinned or ticketed repository', () => {
    const idle = record('acme/old', { lastPushedAt: ago(200), lastActivityAt: ago(200) })
    expect(deadReason({ ...idle, pinned: true }, NOW)).toBeUndefined()
    expect(deadReason(idle, NOW, true)).toBeUndefined()
  })
  it('ranks hard failure before idleness before persistent read failures', () => {
    expect(deadReason(record('acme/x', { archived: true, lastPushedAt: ago(200) }), NOW)).toMatchObject({ rank: 1, code: 'archived' })
    expect(deadReason(record('acme/x', { accessible: false }), NOW)).toMatchObject({ rank: 1, code: 'inaccessible' })
    expect(deadReason(record('acme/x', { lastPushedAt: ago(91), lastActivityAt: ago(91), failures: 9 }), NOW)).toMatchObject({ rank: 2, code: 'idle', at: ago(91) })
    expect(deadReason(record('acme/x', { failures: 3 }), NOW)).toMatchObject({ rank: 3, code: 'failing' })
  })
  it('reads a missing timestamp as unknown activity, not as 90 days of silence', () => {
    expect(deadReason(record('acme/x', { lastPushedAt: undefined, lastActivityAt: undefined }), NOW)).toBeUndefined()
  })
})

describe('the 20-repository plan', () => {
  it('mounts a qualifying repository into a free slot and keeps the configured order', () => {
    const plan = planRepositories({ configured: ['acme/widgets'], records: { 'acme/new': record('acme/new') }, now: NOW })
    expect(plan).toMatchObject({ watched: ['acme/widgets', 'acme/new'], mounted: ['acme/new'], evicted: [], deferred: [] })
  })
  it('evicts dead repositories in priority order only as far as it needs room', () => {
    const configured = ['acme/archived', 'acme/idle', 'acme/failing', ...active(REPOSITORY_LIMIT - 3)]
    const records = {
      'acme/archived': record('acme/archived', { source: 'manual', archived: true }),
      'acme/idle': record('acme/idle', { source: 'manual', lastPushedAt: ago(120), lastActivityAt: ago(120) }),
      'acme/failing': record('acme/failing', { source: 'manual', failures: 3 }),
      'acme/one': record('acme/one', { lastActivityAt: ago(2) }),
    }
    const one = planRepositories({ configured, records, now: NOW })
    expect(one.evicted.map(entry => [entry.name, entry.reason.rank])).toEqual([['acme/archived', 1]])
    expect(one.mounted).toEqual(['acme/one'])
    expect(one.deferred).toEqual([])
    const two = planRepositories({ configured, records: { ...records, 'acme/two': record('acme/two', { lastActivityAt: ago(0) }) }, now: NOW })
    expect(two.evicted.map(entry => [entry.name, entry.reason.rank])).toEqual([['acme/archived', 1], ['acme/idle', 2]])
    expect(two.mounted).toEqual(['acme/two', 'acme/one'])
  })
  it('never evicts a pinned or ticketed repository to make room', () => {
    const configured = ['acme/pinned', 'acme/busy', ...active(REPOSITORY_LIMIT - 2)]
    const records = { 'acme/pinned': record('acme/pinned', { source: 'manual', lastPushedAt: ago(300), lastActivityAt: ago(300) }),
      'acme/busy': record('acme/busy', { source: 'manual', lastPushedAt: ago(300), lastActivityAt: ago(300) }),
      'acme/new': record('acme/new') }
    const plan = planRepositories({ configured, records, now: NOW, pinned: ['acme/pinned'], busy: name => name === 'acme/busy' })
    expect(plan.evicted).toEqual([])
    expect(plan.mounted).toEqual([])
    expect(plan.deferred).toEqual(['acme/new'])
    expect(plan.watched).toHaveLength(REPOSITORY_LIMIT)
  })
  it('defers new repositories when all 20 are active or pinned, and keeps every watched repository', () => {
    const configured = active(REPOSITORY_LIMIT)
    const records = Object.fromEntries([...configured.map(name => [name, record(name, { source: 'manual' as const })]), ['acme/new', record('acme/new')]])
    const plan = planRepositories({ configured, records, now: NOW, pinned: configured.slice(0, 5) })
    expect(plan.evicted).toEqual([])
    expect(plan.mounted).toEqual([])
    expect(plan.deferred).toEqual(['acme/new'])
    expect(plan.watched).toEqual(configured)
  })
  it('drops an inaccessible or archived auto repository from the watch list without needing pressure', () => {
    const plan = planRepositories({ configured: ['acme/widgets'], now: NOW,
      records: { 'acme/gone': record('acme/gone', { accessible: false }), 'acme/old': record('acme/old', { archived: true }) } })
    expect(plan.watched).toEqual(['acme/widgets'])
    expect(plan.mounted).toEqual([])
  })
})

/** A stand-in for the command layer: returns the given items, or throws. */
const reader = (items: AccountRepository[] | Error): RepositoryReader => ({
  ownRepositories: async <T>(schema: z.ZodType<T>): Promise<T[]> => {
    if (items instanceof Error) throw items
    return items.map(value => schema.parse(value))
  },
})
const memoryState = (): RepositorySyncInput['state'] => {
  const data = new Map<string, unknown>()
  return {
    get: <V>(key: Key<V>) => data.get(key) as V | undefined,
    set: <V>(key: Key<V>, value: V | undefined) => { if (value === undefined) data.delete(key); else data.set(key, value) },
  }
}
const syncInput = (overrides: Partial<RepositorySyncInput> = {}): RepositorySyncInput => ({
  commands: reader([]), state: memoryState(), configured: ['acme/widgets'], login: 'elexstra',
  rules: { pinned: [], ignored: [] }, intervalHours: 6, now: new Date(NOW), ...overrides })

describe('the account scan', () => {
  it('mounts what qualified, records the plan, and does not scan again before the interval', async () => {
    const input = syncInput({ commands: reader([item('acme/tool', { permissions: { push: true } })]) })
    const outcome = await syncRepositories(input)
    expect(outcome?.plan.mounted).toEqual(['acme/tool'])
    expect(input.state.get(KV.github.repositories)).toMatchObject({ 'acme/tool': { source: 'auto_collab', accessible: true, pinned: false } })
    expect(input.state.get(KV.github.repositoryPlan)).toMatchObject({ mounted: ['acme/tool'], watched: ['acme/widgets', 'acme/tool'] })
    expect(await syncRepositories({ ...input, now: new Date(NOW + 3_600_000) })).toBeUndefined()
    expect(await syncRepositories({ ...input, now: new Date(NOW + 7 * 3_600_000) })).toBeDefined()
  })
  it('keeps the ledger when a scan fails: nothing is unmounted or deleted', async () => {
    const state = memoryState()
    const first = syncInput({ state, commands: reader([item('acme/tool', { permissions: { push: true } })]) })
    await syncRepositories(first)
    const before = state.get(KV.github.repositories)
    const failed = await syncRepositories({ ...first, commands: reader(new Error('HTTP 500')), now: new Date(NOW + 7 * 3_600_000) })
    expect(failed?.error).toContain('HTTP 500')
    expect(state.get(KV.github.repositories)).toEqual(before)
    expect(state.get(KV.github.repositorySync)).toMatchObject({ error: expect.stringContaining('HTTP 500') })
  })
  it('marks a configured repository missing from a successful scan as inaccessible, and drops a lost auto one', async () => {
    const input = syncInput({ commands: reader([item('acme/tool', { permissions: { push: true } })]),
      configured: ['acme/widgets'], now: new Date(NOW) })
    input.state.set(KV.github.repositories, { 'acme/widgets': record('acme/widgets', { source: 'manual' }), 'acme/old': record('acme/old') })
    const outcome = await syncRepositories(input)
    expect(input.state.get(KV.github.repositories)).toMatchObject({
      'acme/widgets': { accessible: false }, 'acme/old': { accessible: false }, 'acme/tool': { accessible: true } })
    expect(outcome?.plan.watched).toEqual(['acme/widgets', 'acme/tool'])
  })
  it('records when a repository last had an open ticket', async () => {
    const input = syncInput({ commands: reader([item('acme/tool', { permissions: { push: true } })]), busy: name => name === 'acme/tool' })
    await syncRepositories(input)
    expect(input.state.get(KV.github.repositories)?.['acme/tool']?.lastTicketAt).toBe(new Date(NOW).toISOString())
  })
})

describe('the account repository command', () => {
  it('reads user/repos through the command layer and refuses every other path', async () => {
    const run = vi.spyOn(Commands.prototype, 'run').mockResolvedValue(JSON.stringify([[item('acme/widgets')]]))
    try {
      const commands = new Commands(() => testDeployment(), {}, new AbortController().signal)
      expect(await commands.ownRepositories(AccountRepositorySchema, 'user/repos?affiliation=owner')).toHaveLength(1)
      expect(run).toHaveBeenCalledWith('/bin/false', ['api', 'user/repos?affiliation=owner', '--paginate', '--slurp'])
      await expect(commands.ownRepositories(AccountRepositorySchema, 'repos/acme/widgets')).rejects.toThrow('user/repos only')
      await expect(commands.ownRepositories(AccountRepositorySchema, 'users/carol')).rejects.toThrow('user/repos only')
    } finally { run.mockRestore() }
  })
})

describe('lifecycle configuration', () => {
  it('fills the lifecycle defaults for a configuration saved before them, keeping the legacy repository', () => {
    const config = githubKind.schema.parse({ repository: 'acme/widgets' }) as Record<string, unknown>
    expect(config).toMatchObject({ repository: 'acme/widgets', repositories: ['acme/widgets'], pinned: [], ignored: [], repositorySyncHours: 6 })
  })
  it('validates pinned and ignored entries as owner/name', () => {
    expect(() => githubKind.schema.parse({ pinned: ['not a repository'] })).toThrow()
    expect(() => githubKind.schema.parse({ ignored: ['acme/ok', '../escape'] })).toThrow()
    expect((githubKind.schema.parse({ ignored: ['acme/ok'] }) as { ignored: string[] }).ignored).toEqual(['acme/ok'])
  })
})
