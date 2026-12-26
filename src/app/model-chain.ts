/**
 * The executor's ordered model chain: the configured model followed by its fallbacks.
 *
 * One entry is used at a time. A route that fails is recorded as cooling down in the Store (so a reload keeps the
 * knowledge instead of paying for it again), the next call takes the first entry that is neither cooling nor failing to
 * resolve, and an exhausted chain fails explicitly with every reason instead of falling back to the host's default model.
 * The failure classification is here too, so the executor judges "model failure" one way for review, worker and seat.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ModelSelection } from '@deepseek-ai/dsh-agent'
import { UserError } from '../core/errors.ts'
import { KV, type ModelCooldownEntry, type ModelCooldowns } from '../kv.ts'
import type { RoleModel } from '../policy.ts'
import { resolveRoleModel } from './role-models.ts'
import type { Store } from './store.ts'

/** How long a failed route is skipped before it may be tried again. */
export const MODEL_COOLDOWN_MS = 10 * 60_000
/** The failure class a Session writes when the whole chain is down (see `processErrorCode`). */
export const MODEL_CHAIN_EXHAUSTED = 'model-chain-exhausted'

/** The Store slice the cooldown record is kept in (`KV.executor.cooldowns`). */
type CooldownStore = Pick<Store, 'get' | 'set'>

/** A route's identity in the chain and in the cooldown table: provider/model. */
export const routeLabel = (route: { provider: string; model: string }): string => `${route.provider}/${route.model}`

/** The executor settings the chain is read from, or a whole settings object carrying them. */
type ChainSource = { model: RoleModel | null; modelFallbacks: readonly RoleModel[] }
/**
 * The configured chain, in order: `[model, ...modelFallbacks]`, nulls dropped and duplicate routes removed (the first
 * occurrence wins). Two entries naming the same provider/model are one route: the reasoning effort is a request
 * parameter of that route, not a second backup, and the cooldown table is keyed by the route.
 */
export function modelChain(value: ChainSource | { executor: ChainSource }): RoleModel[] {
  const source = 'executor' in value ? value.executor : value
  const seen = new Set<string>()
  const chain: RoleModel[] = []
  for (const route of [source.model, ...source.modelFallbacks]) {
    if (!route) continue
    const label = routeLabel(route)
    if (seen.has(label)) continue
    seen.add(label)
    chain.push(route)
  }
  return chain
}

/** A stable signature of the chain's routes and efforts, stored beside the cooldowns: any edit starts from a clean table. */
export function chainSignature(chain: readonly RoleModel[]): string {
  return chain.map(route => route.reasoningEffort ? `${routeLabel(route)}#${route.reasoningEffort}` : routeLabel(route)).join(' > ')
}

/** The cooldown record as it applies to `chain`: a record written for another chain reads as empty. */
function record(store: CooldownStore, chain: readonly RoleModel[]): ModelCooldowns {
  const chainSignatureOf = chainSignature(chain)
  const stored = store.get(KV.executor.cooldowns)
  return stored && stored.chain === chainSignatureOf ? stored : { chain: chainSignatureOf, entries: {} }
}

/** The cooldowns that still apply to `chain` at `now`, by route label; expired entries are left out. */
export function readCooldowns(store: CooldownStore, chain: readonly RoleModel[], now = Date.now()): Record<string, ModelCooldownEntry> {
  return Object.fromEntries(Object.entries(record(store, chain).entries).filter(([, entry]) => Date.parse(entry.until) > now))
}

/** Records `route` as failed until its cooldown ends, under the chain signature it belongs to, and returns the entry. */
export function coolDown(store: CooldownStore, chain: readonly RoleModel[], route: string, reason: string, now = Date.now()): ModelCooldownEntry {
  const entry: ModelCooldownEntry = { until: new Date(now + MODEL_COOLDOWN_MS).toISOString(), reason: reason.replace(/\s+/g, ' ').trim().slice(0, 300) }
  store.set(KV.executor.cooldowns, { chain: record(store, chain).chain, entries: { ...readCooldowns(store, chain, now), [route]: entry } })
  return entry
}

/** One chain entry that was skipped: its route, its position, and why. */
export interface ModelEntryFailure { model: string; index: number; reason: string }
/** What `pickModel` found: the first live selection (absent when every entry failed), its index, and every entry skipped before it. */
export interface ModelPick { selection?: ModelSelection; index: number; failures: ModelEntryFailure[] }

/**
 * The first entry of `chain` that is neither cooling down nor fails to resolve, with every entry skipped before it and
 * why. Only a route that is definitively gone cools down: a resolution failure that says the model or provider does not
 * exist (see `hardModelFailure`) is a bad node and is recorded, while a passing one (network, timeout, 429) is skipped
 * for this call only. One blip must not freeze the whole chain for ten minutes, the very stall the chain exists to
 * avoid. `index` is -1 when nothing is left.
 */
export async function pickModel(ctx: Context, chain: readonly RoleModel[], store: CooldownStore, now = Date.now()): Promise<ModelPick> {
  const cooldowns = readCooldowns(store, chain, now)
  const failures: ModelEntryFailure[] = []
  for (const [index, route] of chain.entries()) {
    const label = routeLabel(route)
    const cooling = cooldowns[label]
    if (cooling) { failures.push({ model: label, index, reason: `cooling until ${cooling.until}: ${cooling.reason}` }); continue }
    try {
      return { selection: await resolveRoleModel(ctx, route), index, failures }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      if (hardModelFailure(error)) coolDown(store, chain, label, reason, now)
      failures.push({ model: label, index, reason })
    }
  }
  return { index: -1, failures }
}

/** The chain and why each entry is unavailable, for a report: `a/one（cooling until …: 429） > b/two（…）`. */
export function chainStatus(chain: readonly RoleModel[], failures: readonly ModelEntryFailure[]): string {
  if (chain.length === 0) return '(the executor chain is empty: no model is configured)'
  const reasons = new Map(failures.map(failure => [failure.model, failure.reason]))
  return chain.map(route => `${routeLabel(route)}（${reasons.get(routeLabel(route)) ?? 'not tried'}）`).join(' > ')
}

/**
 * The chain is exhausted: every entry failed or is cooling down. The message names the whole chain and each reason
 * (bilingual, see `USER_ERRORS`), and the typed fields keep them for a report.
 */
export class ModelChainExhausted extends UserError {
  constructor(readonly chain: readonly RoleModel[], readonly failures: readonly ModelEntryFailure[]) {
    super('modelChainExhausted', { chain: chain.map(routeLabel).join(' > ') || '(empty)', reasons: chainStatus(chain, failures) })
  }
}

const MODEL_SWITCH = /MODEL_SWITCH_COMPACTION_FAILED/i
/**
 * True when a turn died because the Session's selected route could not take effect at all: DSH rejected the request at
 * its model-switch check (`MODEL_SWITCH_COMPACTION_FAILED`). Re-selecting a model is the first thing to try; any other
 * failure keeps the person's own selection (2026-11-25).
 */
export function routeUnavailable(error: unknown): boolean {
  const code = (error as { code?: unknown } | undefined)?.code
  if (typeof code === 'string' && MODEL_SWITCH.test(code)) return true
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error)
  return MODEL_SWITCH.test(text)
}

const BUDGET_TEXT = /over its model budget|budget has been exceeded|budget_exceeded/i
const UNKNOWN_MODEL = /unknown model|model not found|no such model|model .{0,80}(?:unavailable|does not exist)/i
const HARD_MODEL_CODE = /MODEL_NOT_FOUND|MODEL_UNAVAILABLE|MODEL_DEPRECATED|MODEL_BUDGET|INVALID_MODEL|UNSUPPORTED_MODEL|BUDGET_EXCEEDED/i
/** A model that is gone / retired / not usable on this route (not a transient overload). */
const GONE_MODEL_TEXT = /modeldeprecated|deprecated|decommissioned|retired|sunset|has been removed|no longer available|model_not_found|model not found|unknown model|no such model|invalid model|unsupported model|does not exist|provider.{0,80}not found/i
/**
 * 400 但属于账户/端点隐私策略拒收（不是普通 bad request）：这类错误重试同一路由无意义，
 * 必须按硬失败切链/冷却。仅在 status===400 时与策略拒收文本组合命中，避免误伤普通 400。
 */
const POLICY_400_TEXT = /trains?\s+on\s+request\s+data|data\s+policy|not\s+enabled\s+for/i

/** The numeric HTTP status carried by a provider/host error, read from fields or parsed out of the message. */
export function httpStatusOf(error: unknown): number | undefined {
  if (error === undefined || error === null) return undefined
  const item = error as { status?: unknown; statusCode?: unknown; message?: unknown }
  for (const value of [item.status, item.statusCode]) {
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string' && /^\d{3}$/.test(value.trim())) return Number(value.trim())
  }
  const message = typeof item.message === 'string' ? item.message : (error instanceof Error ? error.message : String(error))
  // Common host shapes: "API error (410): ...", "HTTP 410", "status: 410", "status code 410".
  const patterns = [
    /\bAPI error\s*\((\d{3})\)/i,
    /\bHTTP\s+(\d{3})\b/i,
    /\bstatus(?:\s+code)?[:\s]+(\d{3})\b/i,
    /\((\d{3})\)/,
  ]
  for (const pattern of patterns) {
    const match = pattern.exec(message)
    if (match) return Number(match[1])
  }
  return undefined
}

/**
 * True when a failure belongs to the model route rather than to the work: a route that cannot take effect, an unknown
 * or unavailable model, a rate limit or overload, a server error, or a model budget. A failure of this class is what
 * moving down the chain may fix. It is a classification only: `transient` keeps deciding whether the same turn may be
 * retried, so this never widens what gets replayed.
 */
export function isModelFailure(error: unknown): boolean {
  if (error === undefined || error === null) return false
  if (hardModelFailure(error)) return true
  const status = httpStatusOf(error)
  if (status !== undefined && (status === 408 || status === 429 || status >= 500)) return true
  const item = error as { code?: unknown }
  const code = typeof item.code === 'string' ? item.code : ''
  if (/CONTEXT_LENGTH|TOKEN_LIMIT/i.test(code)) return true
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error)
  return /context (?:length|window)|rate limit|overloaded|too many requests/i.test(text)
}

/**
 * A model failure that retrying the same route cannot fix (a route rejected at the switch, an unknown/gone model, a
 * budget/permission/unsupported route, or a 400 account/endpoint data-policy rejection): the chain is tried before the
 * retry budget is spent. A passing failure (429, 5xx, timeout, overload) is not hard: it retries first. A plain 400 bad
 * request is NOT hard unless the message proves it is a policy rejection (retrying the same route cannot fix policy).
 */
export function hardModelFailure(error: unknown): boolean {
  if (error === undefined || error === null) return false
  if (routeUnavailable(error)) return true
  const status = httpStatusOf(error)
  if (status === 404 || status === 410 || status === 403) return true
  const item = error as { code?: unknown }
  const code = typeof item.code === 'string' ? item.code : ''
  if (HARD_MODEL_CODE.test(code)) return true
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error)
  // 400 + 策略拒收文本（组合命中）：重试同路由无意义，应冷却并切链；普通 400 不命中。
  if (status === 400 && POLICY_400_TEXT.test(text)) return true
  return GONE_MODEL_TEXT.test(text) || UNKNOWN_MODEL.test(text) || BUDGET_TEXT.test(text)
}
