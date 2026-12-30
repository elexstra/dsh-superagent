/** Shared polling helpers for subscribed threads, overlap-safe cursors, and timer-friendly delays. */
import { liveTicket, type Thread } from '../core/index.ts'
import type { SourceContext } from './host.ts'

/**
 * How far back a Source reads when it backfills or advances a stream cursor: Feishu's quiet-topic cleanup
 * (`feishu-loops.ts`) and GitHub's cursor (`github.ts`) measure history with it. It is not how long a Subscription is
 * kept: that is `IDLE_SUBSCRIPTION_MS`, and the two windows are never mixed.
 */
export const POLL_HORIZON_MS = 14 * 24 * 3600_000
/**
 * How long a subscribed Thread with no live Ticket is still worth polling after its last Trigger or Ticket end. It has
 * the same value as `ARCH_IDLE_THREAD_WINDOW_MS` (`maintenance/thresholds.ts`), the window in which the architecture
 * metric counts a subscribed Thread as idle: past it `pollThreads` drops the Thread's Subscriptions instead of polling.
 * A live Ticket keeps its Thread polled however quiet it is.
 */
export const IDLE_SUBSCRIPTION_MS = 7 * 24 * 3600_000
/**
 * True when a subscribed thread has a live ticket, or recent last-trigger / ticket-end activity within
 * `IDLE_SUBSCRIPTION_MS`. A missing `lastAt` is not counted as activity (thread creation is not a poll signal).
 */
export function polled(ctx: SourceContext, thread: Thread, now = Date.now()): boolean {
  const tickets = thread.subscriptions.map(id => ctx.tickets.get(id))
  if (tickets.some(ticket => !!ticket && liveTicket(ticket))) return true
  const times: number[] = []
  const lastAt = Date.parse(thread.lastAt ?? '')
  if (Number.isFinite(lastAt)) times.push(lastAt)
  for (const ticket of tickets) {
    const endedAt = Date.parse(ticket?.ended?.at ?? '')
    if (Number.isFinite(endedAt)) times.push(endedAt)
  }
  return times.length > 0 && now - Math.max(...times) < IDLE_SUBSCRIPTION_MS
}
/** Steps a poll start timestamp back by 5 seconds so late-arriving remote events are not missed; deterministic trigger IDs deduplicate overlaps. */
export const cursorAt = (started: string): string => new Date(Date.parse(started) - 5000).toISOString()
/**
 * Polls each subscribed Thread of `source` within `IDLE_SUBSCRIPTION_MS` independently; records failures on the Thread
 * as `pollError` (unless `stopped()`) and clears `pollError` on success. A Thread with no live Ticket past that window is
 * not polled: its Subscriptions are dropped as idle, so a Source stops reading a Thread nobody waits on, while a message
 * there still reaches Eval and a new Decision subscribes again.
 */
export async function pollThreads(ctx: SourceContext, source: string, stopped: () => boolean, poll: (thread: Thread) => Promise<void>,
  skip: (thread: Thread) => boolean = () => false): Promise<void> {
  for (const thread of ctx.threads.subscribed(source)) {
    if (stopped()) return
    if (skip(thread)) continue
    if (!polled(ctx, thread)) { ctx.threads.drop(thread.key, 'idle'); continue }
    try {
      await poll(thread)
      ctx.threads.patch(thread.key, { pollError: undefined })
    } catch (error) {
      if (stopped()) return
      ctx.threads.patch(thread.key, { pollError: String(error) })
    }
  }
}
/** Waits `ms` or until `signal` aborts using global `setTimeout` so test fake timers can drive polling loops. */
export function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) { resolve(); return }
    const stop = () => { clearTimeout(timer); resolve() }
    const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve() }, ms)
    signal.addEventListener('abort', stop, { once: true })
  })
}
