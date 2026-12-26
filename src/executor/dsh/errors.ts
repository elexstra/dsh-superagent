/**
 * Failure classification: what counts as a passing network / provider failure, what counts as malformed
 * tool-call JSON, and the wait a provider asked for. `routeUnavailable` is re-exported where the other model
 * failure kinds live (app/model-chain.ts), so there is one criterion, not two.
 */

import { routeUnavailable } from '../../app/model-chain.ts'
const PASSING = new RegExp(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'EPIPE', 'UND_ERR', 'socket hang up', 'fetch failed',
  'network error', 'overloaded', 'rate limit', '\\b(?:408|429|50[0-4])\\b'].join('|'), 'i')

/**
 * True when an error represents a transient network or model-provider failure: an HTTP 408, 429, or 5xx status, or a
 * connection that was refused, reset, timed out, or could not resolve its host.
 */
export function transient(error: unknown): boolean {
  const status = (error as { status?: unknown } | undefined)?.status
  if (typeof status === 'number') return status === 408 || status === 429 || status >= 500
  const text = error instanceof Error ? `${error.name} ${error.message} ${String((error as { code?: unknown }).code ?? '')}` : String(error)
  return PASSING.test(text)
}

/**
 * True when a turn died on malformed tool-call JSON: the provider's envelope was well formed but the arguments
 * string does not parse (a trailing comma, a cut-off string). 2026-11-16 主人：review 链要能从这个错误里续上——
 * review-fc638 的 turn 10 就停在 `MALFORMED_RESPONSE`，当时 review 没有任何重试路径。重发一次通常能过；
 * 判定只在 review 的重试里使用，worker 的 transient 判定保持不变（整轮重试可能重放有副作用的工具）。
 */
export function malformed(error: unknown): boolean {
  const code = (error as { code?: unknown } | undefined)?.code
  if (code === 'MALFORMED_RESPONSE') return true
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error)
  return /MALFORMED_RESPONSE/i.test(text)
}

// `routeUnavailable` 与其它模型失败分类一起住在 model-chain.ts（判据只有一处）；这里转出给既有调用方与测试。
export { routeUnavailable }

/**
 * The wait a provider asked for before the next request, in milliseconds, or undefined when it named none. DSH keeps it on
 * the failure as `providerRetryAfterMs`; an adapter that only kept the header leaves it on the error or in its message.
 */
export function retryAfterMs(error: unknown): number | undefined {
  const record = (value: unknown): Record<string, unknown> | undefined =>
    value !== null && typeof value === 'object' ? value as Record<string, unknown> : undefined
  // Follow the cause chain: a model-switch failure carries the compaction request's own failure as its cause.
  for (let node: unknown = error, depth = 0; node !== undefined && depth < 4; depth++) {
    const item = record(node)
    if (!item) break
    for (const field of ['providerRetryAfterMs', 'retryAfterMs'] as const) {
      const ms = item[field]
      if (typeof ms === 'number' && Number.isFinite(ms)) return Math.max(0, ms)
    }
    const seconds = item.retryAfter
    if (typeof seconds === 'number' && Number.isFinite(seconds)) return Math.max(0, seconds * 1000)
    const header = record(item.headers)?.['retry-after'] ?? record(item.headers)?.['Retry-After']
    if (typeof header === 'string' && /^\d+$/.test(header.trim())) return Number(header.trim()) * 1000
    node = item.cause
  }
  const text = error instanceof Error ? error.message : String(error)
  const match = /retry[- ]after[^\d]{0,16}(\d+)/i.exec(text)
  return match ? Number(match[1]) * 1000 : undefined
}
