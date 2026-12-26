/** The Forge change-request binding of a ticket's worktree branch, and the panel review that returns into the chain. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import type { Ticket } from '../src/core/index.ts'
import { bindForgeChangeRequest, sameRef, watchForgeReviews, type ForgeChangeRequestRef, type ForgeService } from '../src/executor/forge-cr.ts'

const repository = { forge: 'local-git', host: 'local', owner: 'local', name: 'superagent' }
const ref: ForgeChangeRequestRef = { repository, number: 42 }
const url = 'dsh-local://local/local/superagent/pull/42'
const headSha = 'a'.repeat(40)

const ticket = (over: Partial<Ticket> = {}): Ticket => ({ id: 't1', title: 't', ended: undefined, forgeCr: { url, branch: 'agent/x' },
  execution: { name: 'x', directory: 'C:/dsh-wt/superagent', assignment: '' }, ...over } as Ticket)

/** A Forge registry double: URL round trip, one open change request, and a snapshot the test controls. */
function fakeForge(over: Partial<ForgeService> = {}): ForgeService & { refreshed: ForgeChangeRequestRef[]; snapshot: { reviewDecision: string; headSha: string; state: string } | undefined } {
  const fake = {
    refreshed: [] as ForgeChangeRequestRef[],
    snapshot: undefined as { reviewDecision: string; headSha: string; state: string } | undefined,
    repositoryFromRemote: (path: string) => path.endsWith('superagent') ? repository : undefined,
    findByHead: async () => [ref],
    changeRequestUrl: () => url,
    changeRequestFromUrl: (value: string) => value === url ? ref : undefined,
    latest: (): { snapshot: { reviewDecision: string; headSha: string; state: string } } | undefined => fake.snapshot ? { snapshot: fake.snapshot } : undefined,
    refresh: (target: ForgeChangeRequestRef) => { fake.refreshed.push(target) },
    ...over,
  }
  return fake as never
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

describe('sameRef', () => {
  it('compares host, owner, name and forge case-insensitively', () => {
    expect(sameRef(ref, { repository: { ...repository, owner: 'LOCAL', host: 'Local' }, number: 42 })).toBe(true)
    expect(sameRef(ref, { repository, number: 43 })).toBe(false)
  })
})

describe('bindForgeChangeRequest', () => {
  const context = (services: Record<string, unknown>) => ({
    get: (name: string) => services[name],
    subprocess: { spawn: () => ({ done: Promise.resolve({ exitCode: 0 }),
      collected: { stdout: { readFrom: () => ({ text: 'agent/feature-x\n' }) }, stderr: { readFrom: () => ({ text: '' }) } } }) },
  }) as unknown as Context

  it('tracks the change request on the session and records its address on the ticket', async () => {
    const tracked: { session: Session; url: string }[] = []
    const saved: Ticket[] = []
    await bindForgeChangeRequest({ context: context({ forge: fakeForge(), forgeSession: { track: (session: Session, value: string) => { tracked.push({ session, url: value }) } } }),
      ticket: ticket({ forgeCr: { url: 'dsh-local://local/local/superagent/pull/7', branch: 'agent/old' } }),
      session: { id: 'worker-t1' } as Session, signal: new AbortController().signal, report: () => {},
      save: updated => { saved.push(updated) } })
    expect(tracked.map(item => item.url)).toEqual([url])
    expect(saved[0]?.forgeCr).toEqual({ url, branch: 'agent/feature-x' })
  })

  it('changes nothing when the profile mounts no Forge', async () => {
    const saved: Ticket[] = []
    await bindForgeChangeRequest({ context: context({}), ticket: ticket(), session: { id: 'worker-t1' } as Session,
      signal: new AbortController().signal, report: () => {}, save: updated => { saved.push(updated) } })
    expect(saved).toEqual([])
  })

  it('changes nothing when no provider serves the checkout', async () => {
    const tracked: string[] = []
    const saved: Ticket[] = []
    const forge = fakeForge({ repositoryFromRemote: () => undefined })
    await bindForgeChangeRequest({ context: context({ forge, forgeSession: { track: (_s: Session, value: string) => { tracked.push(value) } } }),
      ticket: ticket(), session: { id: 'worker-t1' } as Session, signal: new AbortController().signal, report: () => {}, save: updated => { saved.push(updated) } })
    expect(tracked).toEqual([])
    expect(saved).toEqual([])
  })
})

describe('watchForgeReviews', () => {
  function harness(options: { ended?: boolean; decision?: string; snapshotHead?: string } = {}) {
    vi.useFakeTimers()
    const forge = fakeForge()
    forge.snapshot = { reviewDecision: options.decision ?? 'changes-requested', headSha: options.snapshotHead ?? headSha, state: 'open' }
    const stored = ticket({ ended: options.ended ? '2026-12-16T00:00:00.000Z' as never : undefined })
    let handler: ((target: ForgeChangeRequestRef, change: { kind: string; headSha?: string }) => void) | undefined
    const reviewResult = vi.fn()
    const report = vi.fn()
    const context = { get: (name: string) => name === 'forge' ? forge : undefined,
      on: (name: string, listener: never) => { handler = listener as never; return () => {} } } as unknown as Context
    const dispose = watchForgeReviews({ context, store: { tickets: { open: () => [stored], get: (id: string) => id === stored.id ? stored : undefined }, atomic: (fn: () => void) => { fn() } },
      engine: { reviewResult }, sessions: { prompt: vi.fn(async () => {}) }, lifetime: new AbortController().signal, report })
    return { forge, reviewResult, report, dispose, submit: (sha = headSha) => handler?.(ref, { kind: 'submit', headSha: sha }) }
  }

  it('turns a REQUEST_CHANGES verdict into a passed=false review decision', async () => {
    const h = harness()
    h.submit()
    expect(h.forge.refreshed).toEqual([ref])
    await vi.advanceTimersByTimeAsync(3000)
    expect(h.reviewResult).toHaveBeenCalledTimes(1)
    const [ticketId, passed, instruction] = h.reviewResult.mock.calls[0]!
    expect(ticketId).toBe('t1')
    expect(passed).toBe(false)
    expect(String(instruction)).toContain('REQUEST_CHANGES')
    expect(String(instruction)).toContain(url)
    // 不带来源：engine.reviewResult 的默认来源是 internal（Forge 变更请求观察者不是 review 会话）。
    expect(h.reviewResult.mock.calls[0]![7]).toBeUndefined()
    h.dispose()
  })

  it('judges one head once, so a repeated event does not return the same finding twice', async () => {
    const h = harness()
    h.submit()
    await vi.advanceTimersByTimeAsync(3000)
    h.submit()
    await vi.advanceTimersByTimeAsync(3000)
    expect(h.reviewResult).toHaveBeenCalledTimes(1)
    h.dispose()
  })

  it('leaves an approval alone', async () => {
    const h = harness({ decision: 'approved' })
    h.submit()
    await vi.advanceTimersByTimeAsync(3000)
    expect(h.reviewResult).not.toHaveBeenCalled()
    h.dispose()
  })

  it('drops a review that arrives after the ticket ended', async () => {
    const h = harness({ ended: true })
    h.submit()
    await vi.advanceTimersByTimeAsync(3000)
    expect(h.reviewResult).not.toHaveBeenCalled()
    expect(h.report).toHaveBeenCalledWith(expect.stringContaining('ended'))
    h.dispose()
  })

  it('waits for the polled snapshot to reach the reviewed head', async () => {
    const h = harness({ snapshotHead: 'b'.repeat(40) })
    h.submit()
    await vi.advanceTimersByTimeAsync(3000)
    expect(h.reviewResult).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(3000 * 4)
    expect(h.reviewResult).not.toHaveBeenCalled()
    h.dispose()
  })
})
