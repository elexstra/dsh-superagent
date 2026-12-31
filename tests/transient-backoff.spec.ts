/**
 * Bounded full jitter for the executor's transient retry backoff: the exponential window is shrunk by a uniform
 * factor in [1 - TRANSIENT_JITTER, 1], deterministic through an injected random source.
 */
import { describe, expect, it } from 'vitest'
// 先载入 executor 的公开入口，解开 dsh/model.ts 与 dsh.ts 的模块环；随后 model.ts 已在缓存里。
import '../src/executor/dsh.ts'
import { TRANSIENT_BACKOFF_MS, TRANSIENT_JITTER, TRANSIENT_TRIES } from '../src/executor/dsh/constants.ts'
import { transientBackoffMs } from '../src/executor/dsh/model.ts'

describe('transientBackoffMs: bounded full jitter over the exponential window', () => {
  it('draws the top of the window when the random source returns 0', () => {
    expect([1, 2, 3].map(tries => transientBackoffMs(TRANSIENT_BACKOFF_MS, tries, () => 0)))
      .toEqual([15_000, 30_000, 60_000])
  })

  it('draws the bottom of the window when the random source returns 1', () => {
    expect([1, 2, 3].map(tries => transientBackoffMs(TRANSIENT_BACKOFF_MS, tries, () => 1)))
      .toEqual([7_500, 15_000, 30_000])
  })

  it('draws the middle of the window when the random source returns 0.5', () => {
    expect([1, 2, 3].map(tries => transientBackoffMs(TRANSIENT_BACKOFF_MS, tries, () => 0.5)))
      .toEqual([11_250, 22_500, 45_000])
  })

  it('keeps every sampled wait inside the window of its attempt', () => {
    for (const tries of [1, 2, 3]) {
      const cap = TRANSIENT_BACKOFF_MS * 2 ** (tries - 1)
      const floor = Math.ceil(cap * (1 - TRANSIENT_JITTER))
      for (let sample = 0; sample < 100; sample++) {
        const wait = transientBackoffMs(TRANSIENT_BACKOFF_MS, tries)
        expect(Number.isInteger(wait)).toBe(true)
        expect(wait).toBeGreaterThanOrEqual(floor)
        expect(wait).toBeLessThanOrEqual(cap)
      }
    }
  })

  it('spreads repeated draws instead of returning one fixed wait', () => {
    const waits = new Set(Array.from({ length: 64 }, () => transientBackoffMs(TRANSIENT_BACKOFF_MS, 1)))
    expect(waits.size).toBeGreaterThan(1)
  })

  it('treats tries below one as the first attempt', () => {
    expect(transientBackoffMs(TRANSIENT_BACKOFF_MS, 0, () => 0)).toBe(15_000)
    expect(transientBackoffMs(TRANSIENT_BACKOFF_MS, -3, () => 0)).toBe(15_000)
    expect(transientBackoffMs(TRANSIENT_BACKOFF_MS, 0, () => 1)).toBe(7_500)
  })

  it('clamps a random source outside the unit interval into the window', () => {
    expect(transientBackoffMs(TRANSIENT_BACKOFF_MS, 1, () => 2)).toBe(7_500)
    expect(transientBackoffMs(TRANSIENT_BACKOFF_MS, 1, () => -1)).toBe(15_000)
  })

  it('keeps the shared constants the backoff is built from', () => {
    expect(TRANSIENT_BACKOFF_MS).toBe(15_000)
    expect(TRANSIENT_TRIES).toBe(3)
    expect(TRANSIENT_JITTER).toBe(0.5)
    expect(transientBackoffMs(1_000, 2, () => 0.5)).toBe(1_500)
  })
})
