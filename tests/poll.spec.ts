import { describe, expect, it } from 'vitest'
import { polled, IDLE_SUBSCRIPTION_MS } from '../src/sources/poll.ts'
import type { Ticket, Thread } from '../src/core/index.ts'
import type { SourceContext } from '../src/sources/host.ts'

const DAY = 24 * 3600_000
const NOW = Date.parse('2026-12-29T06:00:00.000Z')

function ctx(tickets: Record<string, Partial<Ticket> | undefined> = {}): SourceContext {
  return { tickets: { get: (id: string) => tickets[id] as Ticket | undefined } } as unknown as SourceContext
}

function thread(overrides: Partial<Thread> = {}): Thread {
  return {
    key: 'source:1',
    ref: { source: 'source', id: '1' },
    createdAt: '2026-09-01T00:00:00.000Z',
    subscriptions: ['t1'],
    correlated: [],
    pending: [],
    meta: {},
    ...overrides,
  } as Thread
}

function ended(at: string): Partial<Ticket> {
  return { id: 't1', ended: { at, by: 'executor', outcome: 'merged', reason: 'merged' } as Ticket['ended'] }
}

const live: Partial<Ticket> = { id: 't1' } // no `ended` => liveTicket() is true

describe('polled()', () => {
  it('returns false when lastAt is missing, no live ticket, and no in-window ended ticket (createdAt is not a poll signal)', () => {
    // createdAt is recent, but must NOT keep the thread polled.
    const recentCreated = thread({ createdAt: new Date(NOW - 2 * DAY).toISOString(), lastAt: undefined })
    expect(polled(ctx({ t1: undefined }), recentCreated, NOW)).toBe(false)
    expect(polled(ctx({}), thread({ lastAt: undefined, subscriptions: [] }), NOW)).toBe(false)
    // ended ticket exists but is outside the window.
    expect(polled(ctx({ t1: ended(new Date(NOW - 10 * DAY).toISOString()) }), thread({ lastAt: undefined }), NOW)).toBe(false)
  })

  it('returns true when a live ticket exists (even without lastAt)', () => {
    expect(polled(ctx({ t1: live }), thread({ lastAt: undefined }), NOW)).toBe(true)
  })

  it('returns true when an ended ticket is within the idle window', () => {
    expect(polled(ctx({ t1: ended(new Date(NOW - 3 * DAY).toISOString()) }), thread({ lastAt: undefined }), NOW)).toBe(true)
  })

  it('returns true when lastAt is within the idle window', () => {
    expect(polled(ctx({}), thread({ lastAt: new Date(NOW - 2 * DAY).toISOString(), subscriptions: [] }), NOW)).toBe(true)
  })

  it('returns false when lastAt is outside the idle window and there is no live/recent-ended ticket', () => {
    expect(polled(ctx({}), thread({ lastAt: new Date(NOW - 10 * DAY).toISOString(), subscriptions: [] }), NOW)).toBe(false)
    expect(polled(ctx({ t1: ended(new Date(NOW - 10 * DAY).toISOString()) }), thread({ lastAt: new Date(NOW - 10 * DAY).toISOString() }), NOW)).toBe(false)
  })

  it('keeps the 7-day window aligned with the constant', () => {
    expect(IDLE_SUBSCRIPTION_MS).toBe(7 * 24 * 3600_000)
  })
})
