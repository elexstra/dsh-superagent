/**
 * Constants more than one RSI submodule reads, kept here so no submodule owns another one's value.
 */
import { DAY_MS } from '../summary.ts'

/** The fallback observation window: a proposal no verification class covers is judged after this many days (卷宗 §4.4). */
export const OBSERVATION_DAYS = 7

/** How long a dismissed proposal's fingerprint stays quiet: no new proposal for the same problem in this window. */
export const PROPOSAL_DISMISS_COOLDOWN_MS = 14 * DAY_MS

/** A metric must move by this share of its baseline before the verdict counts it as a gain or a regression. */
export const VERDICT_TOLERANCE = 0.1

/** How many completed tickets since the last evaluation trigger the next RSI round when the daily tick has not. */
export const RSI_BATCH_SIZE = 10

/** Unavailable decisions at or above this share of the received Triggers mean the assessor, not the work, is the bottleneck. */
export const UNAVAILABLE_RATE = 0.2

/** Consecutive failures on one reply effect that make the outbox a candidate for a retry/backoff change. */
export const OUTBOX_FAILURES = 3
