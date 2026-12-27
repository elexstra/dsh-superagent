/** A minimal Engine harness for the core-level tests of 工单 2071a2083: real repositories, stubbed ports, no Runtime. */
import { vi } from 'vitest'
import { Engine, MemoryRepositories, executionName, type Candidate, type EngineOptions, type Policy, type Ticket, type Trigger } from '../../src/core/index.ts'

export const member = { source: 'chat', id: 'alice' }
/** A person's message on `t1`; `overrides` replaces its thread, actor, text or human flag. */
export function trigger(id: string, overrides: Partial<Trigger> = {}): Trigger {
  return { id, source: 'chat', threads: [{ source: 'chat', id: 't1' }], actor: member, human: true,
    at: `2026-12-05T00:00:${id.padStart(2, '0')}Z`, text: `message ${id}`, channel: { source: 'chat', thread: 't1', address: { message: id } }, meta: {}, ...overrides }
}
/**
 * An Engine whose accept builds a ticket with an execution directory, as `DshExecutor.prepare` does in production: the
 * worktree-name collision check reads that directory, so a harness without it would test nothing.
 */
export function harness(options: Partial<EngineOptions> = {}) {
  const repo = new MemoryRepositories()
  const requests: Candidate[] = []
  const assessor = { request: vi.fn((candidate: Candidate) => { requests.push(candidate) }), release: vi.fn() }
  const executor = { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() }
  const policy: Policy = { version: 'v1', paused: false, swarm: false, evalTimeoutMs: 60_000,
    gate: t => t.human ? { admissible: true, strength: 'explicit', basis: { via: 'listed' } } : { admissible: false, reason: 'not a person' },
    revalidate: () => true, admitsInferred: () => false }
  let clock = 0
  const engine = new Engine({ repo, scope: { scope: () => ({ listened: true, observed: false }) }, policy: () => policy, assessor, executor,
    outbox: { send: vi.fn(), status: () => undefined, withdraw: vi.fn() }, now: () => new Date(Date.UTC(2026, 11, 5, 0, 0, clock++)).toISOString(),
    mainConversations: () => new Set<string>(),
    prepareTicket: (ticket: Ticket, outcome) => ({ ...ticket, execution: { name: executionName(outcome.name ?? 'task', ticket.id),
      directory: `C:/worktrees/${outcome.name ?? 'task'}`, assignment: 'Do it.' } }), ...options })
  /** Accept a ticket on `thread`, with the scope and worktree name the test needs. */
  const accept = (id: string, { scope = `scope ${id}`, name = `fix-${id}`, thread = 't1', split }: { scope?: string; name?: string; thread?: string; split?: unknown } = {}) => {
    const created = trigger(id, { threads: [{ source: 'chat', id: thread }] })
    engine.receive(created)
    engine.evaluateDue()
    const decision = engine.decide(id, { kind: 'accept', title: `Fix ${id}`, scope, name, acknowledgement: 'ok', reason: 'requested',
      ...(split ? { split } : {}) } as never)
    return { trigger: created, decision, ticket: decision.ticketId ? repo.tickets.get(decision.ticketId)! : undefined }
  }
  return { repo, engine, accept, requests }
}
