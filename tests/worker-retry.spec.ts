/**
 * Worker 429 重试对齐 review（工单 ecc15056db26e3ecdfe614fee842f319 / B 面）：
 * worker 路径必须尊重 provider Retry-After，且超出预算时走换链/失败分支，不在同一路由空转。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { latestAssignment } from '../src/core/index.ts'
import { TRANSIENT_BACKOFF_MS, TRANSIENT_JITTER } from '../src/executor/dsh/constants.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })

/** A ticket accepted through its worker, and the worker Session that runs it. */
const accepted = async () => {
  const one = await h!.acceptedTicket(feishu('1', '@bot 修一'))
  return { ...one, worker: one.sessionId }
}
/** Ends one turn of `sessionId` with `error`, as DSH reports a failed turn. */
const failTurn = (sessionId: string, error: unknown) => {
  h!.ctx.emit('agent/error', { agent: h!.agents.get(sessionId), turn: 1, step: 1, error } as never)
}
/** The prompts one Session got. */
const deliveries = (sessionId: string) => h!.deliveries.mock.calls.map(([call]) => call)
  .filter(call => call.sessionId === sessionId)
/** The retry prompts a worker Session got for a passing failure. */
const retries = (worker: string) => deliveries(worker).filter(call => call.text.includes('Continue the assignment where it stopped'))
/** The report on the ticket's current assignment. */
const report = (ticketId: string) => latestAssignment(h!.runtime.store.tickets.get(ticketId)!)?.report as { state?: string; summary?: string; code?: string } | undefined

describe('worker retry: 429 respects provider Retry-After (aligned with review)', () => {
  it('waits the delay the provider named instead of the longer local backoff', async () => {
    h = await startRuntime()
    const one = await accepted()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      failTurn(one.worker, Object.assign(new Error('Rate limit exceeded.'), { status: 429, providerRetryAfterMs: 3000 }))
      await vi.advanceTimersByTimeAsync(2999)
      expect(retries(one.worker)).toEqual([])
      await vi.advanceTimersByTimeAsync(2)
      expect(retries(one.worker)).toHaveLength(1)
    } finally { vi.useRealTimers() }
  })

  it('stops at once when the provider asks for a wait beyond the retry budget and no chain is configured', async () => {
    h = await startRuntime()
    const one = await accepted()
    const error = Object.assign(new Error('Rate limit exceeded.'), { status: 429, providerRetryAfterMs: 300_000 })
    failTurn(one.worker, error)
    await vi.waitFor(() => expect(report(one.ticket.id)).toMatchObject({ state: 'failed' }))
    expect(retries(one.worker)).toEqual([])
    expect(report(one.ticket.id)?.summary).toContain('asked to wait')
  })

  it('moves a worker to the next model of the chain when the provider wait exceeds the retry budget', async () => {
    h = await startRuntime()
    const settings = h.runtime.store.settings()
    h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor,
      model: { provider: 'primary', model: 'one' }, modelFallbacks: [{ provider: 'fallback', model: 'two' }] } })
    const one = await accepted()
    // This worker session currently runs on the chain head (the real host records the selection in session history).
    h.persisted.set(one.worker, [...(h.persisted.get(one.worker) ?? []), { type: 'model/selection', data: { provider: 'primary', model: 'one' } }])
    const error = Object.assign(new Error('Rate limit exceeded.'), { status: 429, providerRetryAfterMs: 300_000 })
    failTurn(one.worker, error)
    await vi.waitFor(() => expect(h!.controller.agents.selectForNextRequest)
      .toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ provider: 'fallback', model: 'two' })))
    // Switched to next model and resumed at once (no local backoff, no "asked to wait" failure).
    await vi.waitFor(() => expect(retries(one.worker)).toHaveLength(1))
    expect(report(one.ticket.id)?.state).not.toBe('failed')
  })

  it('jitters the exponential backoff inside a bounded window for a transient error with no Retry-After', async () => {
    h = await startRuntime()
    const one = await accepted()
    const floor = Math.ceil(TRANSIENT_BACKOFF_MS * (1 - TRANSIENT_JITTER))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      failTurn(one.worker, Object.assign(new Error('Service Unavailable'), { status: 503 }))
      // The first retry waits inside [floor, cap]: nothing one millisecond before the floor, one retry by the cap.
      await vi.advanceTimersByTimeAsync(floor - 1)
      expect(retries(one.worker)).toEqual([])
      await vi.advanceTimersByTimeAsync(TRANSIENT_BACKOFF_MS - (floor - 1))
      expect(retries(one.worker)).toHaveLength(1)
    } finally { vi.useRealTimers() }
  })
})
