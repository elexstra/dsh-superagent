/**
 * The small summaries every maintenance module judges with: severity order, the day length of the windows, a share
 * as the panel shows it, and the percentile family (median and mean). Defined once here so the sheet, the RSI cycle,
 * the telemetry and the Store cannot drift apart; they depend on nothing in this module.
 */

/** One day in milliseconds, the unit of every retention, observation and cool-down window. */
export const DAY_MS = 86_400_000
/** Severity order, worst last: a round or a merge keeps the worst of several. */
export const SEVERITY_RANK = { ok: 0, warn: 1, mismatch: 2 } as const
/** A share as the panel shows it. */
export const share = (value: number): string => `${(value * 100).toFixed(1)}%`
/** The nearest-rank percentile of `values` (`0.5` is the median), rounded to one decimal; 0 when there is none. */
export function percentile(values: readonly number[], fraction: number): number {
  if (!values.length) return 0
  const sorted = [...values].sort((left, right) => left - right)
  const at = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1))
  return Math.round(sorted[at]! * 10) / 10
}
/** The median: the percentile the duration judgements read. */
export const median = (values: readonly number[]): number => percentile(values, 0.5)
/** The mean of `values`, 0 for an empty list. */
export const mean = (values: readonly number[]): number => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0
