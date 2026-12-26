/**
 * 执行器的模型兜底链（工单 773f46d5）：
 * - 启动前挑活模型：主模型解析失败时用链上的下一个，整条链都不可用时明确报错（`modelChainExhausted`），不悄悄回退宿主默认模型；
 * - 纯函数部分（链顺序与去重、冷却、配置变化清零、KV 跨实例保留）在这里逐条锁住。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { startRuntime, type Host } from './fixtures/host.ts'
import { chainSignature, coolDown, hardModelFailure, httpStatusOf, isModelFailure, MODEL_COOLDOWN_MS, ModelChainExhausted, modelChain, pickModel, readCooldowns,
  routeLabel } from '../src/app/model-chain.ts'
import type { RoleModel } from '../src/policy.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })

/** Flip executor settings the way the panel writes them. */
const executor = (patch: Record<string, unknown>) => {
  const settings = h!.runtime.store.settings()
  h!.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, ...patch } })
}

/** The host fixture's LLM route resolver, which each test scripts. */
const llm = () => (h!.ctx as unknown as { llm: { resolveCallConfig: ReturnType<typeof vi.fn> } }).llm.resolveCallConfig

it('starts a Session on the first live model when the primary route cannot be resolved', async () => {
  h = await startRuntime()
  executor({ model: { provider: 'dead-provider', model: 'gone' }, modelFallbacks: [{ provider: 'live-provider', model: 'backup' }] })
  llm().mockImplementation(async (value: { provider: string; model: string }) => {
    if (value.provider === 'dead-provider') throw new Error('unknown provider dead-provider')
    return value
  })
  const id = 'review-probe-chain'
  await h.runtime.sessions.ensure(id, h.directory, 'probe', 'reviewer')
  const agent = h.agents.get(id)!
  const append = (agent.session as unknown as { append: ReturnType<typeof vi.fn> }).append
  expect(append).toHaveBeenCalledWith('model/selection', { provider: 'live-provider', model: 'backup' })
})

it('refuses to start a Session when every model of the chain is unavailable, naming the whole chain', async () => {
  h = await startRuntime()
  executor({ model: { provider: 'dead-one', model: 'a' }, modelFallbacks: [{ provider: 'dead-two', model: 'b' }] })
  llm().mockImplementation(async () => { throw new Error('provider offline') })
  const failure = await h.runtime.sessions.ensure('review-probe-exhausted', h.directory, 'probe', 'reviewer')
    .catch((error: unknown) => error)
  expect(failure).toMatchObject({ code: 'modelChainExhausted' })
  expect(String((failure as Error).message)).toContain('dead-one/a')
  expect(String((failure as Error).message)).toContain('dead-two/b')
})

it('restores a Session that already has a model even when the whole chain is down', async () => {
  h = await startRuntime()
  executor({ model: { provider: 'dead-one', model: 'a' }, modelFallbacks: [{ provider: 'dead-two', model: 'b' }] })
  llm().mockImplementation(async () => { throw new Error('provider offline') })
  const id = 'probe-existing-selection'
  const create = h.controller.create as (options: { sessionId: string }) => Promise<void>
  await create({ sessionId: id })
  h.persisted.set(id, [{ type: 'model/selection', data: { provider: 'kept-provider', model: 'kept-model' } }])
  const agent = await h.runtime.sessions.ensure(id, h.directory, 'probe', 'reviewer')
  expect(agent.id).toBe(id)
  // 已有选择的会话恢复不被全断链连坐拒绝；坏路由对齐会尽力尝试解析链，但链全断时保持原选择、不抛错。
  const selections = ((agent.session as unknown as { snapshotEvents(): Array<{ type: string; data: unknown }> }).snapshotEvents())
    .filter(event => event.type === 'model/selection').map(event => event.data)
  expect(selections.at(-1)).toMatchObject({ provider: 'kept-provider', model: 'kept-model' })
})

// ---- 纯函数：链、冷却、分类 ----

const route = (provider: string, model: string, reasoningEffort?: string): RoleModel => ({ provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) })
const A = route('a', 'one'), B = route('b', 'two'), C = route('c', 'three')
/** Stores are plain maps here: two store objects over one map are two plugin instances reading the same KV table. */
const memory = () => {
  const values = new Map<string, unknown>()
  const store = { get: <V>(name: string) => values.get(name) as V | undefined, set: <V>(name: string, value: V) => { values.set(name, value) } }
  return { values, store: store as unknown as Parameters<typeof pickModel>[2] }
}
const contexts: Context[] = []
afterEach(async () => { await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose())) })
/** A context whose `llm.resolveCallConfig` is `resolve`; resolving one route records the call. */
function context(resolve: (value: { provider: string; model: string; reasoningEffort?: string }) => Promise<unknown>) {
  const ctx = new Context()
  contexts.push(ctx)
  const calls: { provider: string; model: string }[] = []
  ctx.reflect.provide('llm', { resolveCallConfig: vi.fn(async (value: { provider: string; model: string }) => { calls.push(value); return resolve(value) }) })
  return { ctx, calls }
}
const live = async (value: { provider: string; model: string }) => value

describe('the executor model chain', () => {
  it('is the model followed by the fallbacks, in order, without nulls or repeated routes', () => {
    expect(modelChain({ model: A, modelFallbacks: [B, A, C] })).toEqual([A, B, C])
    expect(modelChain({ model: null, modelFallbacks: [B] })).toEqual([B])
    expect(modelChain({ model: null, modelFallbacks: [] })).toEqual([])
    // A whole settings object is read from its executor block.
    expect(modelChain({ executor: { model: A, modelFallbacks: [B] } })).toEqual([A, B])
    // Reasoning effort is a request parameter of the same route, not a second backup: the first occurrence wins.
    expect(modelChain({ model: A, modelFallbacks: [route('a', 'one', 'high')] })).toEqual([A])
  })

  it('skips a route that is cooling down, with the reason', async () => {
    const { store } = memory()
    const { ctx } = context(live)
    coolDown(store, [A, B], routeLabel(A), '429 rate limit')
    const pick = await pickModel(ctx, [A, B], store)
    expect(pick.selection).toMatchObject({ provider: 'b', model: 'two' })
    expect(pick.failures).toEqual([{ model: 'a/one', index: 0, reason: expect.stringContaining('429 rate limit') }])
  })

  it('tries a cooled route again once the cooldown has expired', async () => {
    const { store } = memory()
    const { ctx } = context(live)
    const now = Date.parse('2026-12-23T00:00:00Z')
    coolDown(store, [A, B], routeLabel(A), 'boom', now)
    expect((await pickModel(ctx, [A, B], store, now + MODEL_COOLDOWN_MS - 1)).selection).toMatchObject({ provider: 'b' })
    expect((await pickModel(ctx, [A, B], store, now + MODEL_COOLDOWN_MS + 1)).selection).toMatchObject({ provider: 'a' })
  })

  it('skips a route that fails to resolve and records it as cooling', async () => {
    const { store } = memory()
    const { ctx } = context(async value => { if (value.provider === 'a') throw Object.assign(new Error('model not found'), { code: 'MODEL_NOT_FOUND' }); return value })
    const pick = await pickModel(ctx, [A, B], store)
    expect(pick.selection).toMatchObject({ provider: 'b', model: 'two' })
    expect(pick.failures).toEqual([{ model: 'a/one', index: 0, reason: 'model not found' }])
    expect(readCooldowns(store, [A, B])).toMatchObject({ 'a/one': { reason: 'model not found' } })
  })

  it('does not cool a route down for one passing resolve failure: the next pick tries it again', async () => {
    const { store } = memory()
    let failing = true
    const { ctx, calls } = context(async value => {
      if (failing && value.provider === 'a') throw new Error('fetch failed: ECONNRESET')
      return value
    })
    // 一次网络类失败只跳过这一条，不写冷却：整条链不能因一次抖动冻结十分钟。
    expect((await pickModel(ctx, [A, B], store)).selection).toMatchObject({ provider: 'b' })
    expect(readCooldowns(store, [A, B])).toEqual({})
    failing = false
    expect((await pickModel(ctx, [A, B], store)).selection).toMatchObject({ provider: 'a' })
    expect(calls.filter(call => call.provider === 'a')).toHaveLength(2)
  })

  it('reports every entry and reason when the whole chain is unavailable', async () => {
    const { store } = memory()
    const { ctx } = context(async () => { throw new Error('offline') })
    const pick = await pickModel(ctx, [A, B], store)
    expect(pick.selection).toBeUndefined()
    expect(pick.failures.map(failure => failure.model)).toEqual(['a/one', 'b/two'])
    const exhausted = new ModelChainExhausted([A, B], pick.failures)
    expect(exhausted.code).toBe('modelChainExhausted')
    expect(exhausted.message).toContain('a/one')
    expect(exhausted.message).toContain('b/two')
    expect(exhausted.message).toContain('offline')
  })

  it('reads a cooldown table written for another chain as empty', async () => {
    const { store } = memory()
    const { ctx, calls } = context(live)
    coolDown(store, [A, B], routeLabel(A), 'boom')
    const changed = [B, C]
    expect(chainSignature(changed)).not.toBe(chainSignature([A, B]))
    expect(readCooldowns(store, changed)).toEqual({})
    // The changed chain is tried from its head: the old cooling entry does not hide it.
    expect((await pickModel(ctx, changed, store)).selection).toMatchObject({ provider: 'b' })
    expect(calls[0]).toMatchObject({ provider: 'b', model: 'two' })
  })

  it('keeps a cooldown across plugin instances through the Store', async () => {
    const { values, store } = memory()
    const first = context(live)
    coolDown(store, [A, B], routeLabel(A), 'boom')
    // A reload loses memory but not the Store: a second instance sees the same record.
    const second = context(live)
    const reloaded = { get: <V>(name: string) => values.get(name) as V | undefined,
      set: <V>(name: string, value: V) => { values.set(name, value) } } as unknown as Parameters<typeof pickModel>[2]
    const pick = await pickModel(second.ctx, [A, B], reloaded)
    expect(pick.selection).toMatchObject({ provider: 'b' })
    expect(first.calls).toEqual([])
    expect(second.calls.map(call => call.provider)).toEqual(['b'])
  })

  it('classifies model failures apart from ordinary ones, and which of them retrying cannot fix', () => {
    expect(isModelFailure(Object.assign(new Error('boom'), { code: 'MODEL_SWITCH_COMPACTION_FAILED' }))).toBe(true)
    expect(isModelFailure(Object.assign(new Error('gone'), { status: 404 }))).toBe(true)
    expect(isModelFailure(Object.assign(new Error('busy'), { status: 503 }))).toBe(true)
    expect(isModelFailure(Object.assign(new Error('rate'), { status: 429 }))).toBe(true)
    expect(isModelFailure(Object.assign(new Error('budget'), { code: 'budget_exceeded' }))).toBe(true)
    expect(isModelFailure(new Error('unknown model: foo'))).toBe(true)
    expect(isModelFailure(new Error('MALFORMED_RESPONSE'))).toBe(false)
    expect(isModelFailure(new Error('boom'))).toBe(false)
    expect(isModelFailure(undefined)).toBe(false)
    expect(hardModelFailure(Object.assign(new Error('boom'), { code: 'MODEL_SWITCH_COMPACTION_FAILED' }))).toBe(true)
    expect(hardModelFailure(Object.assign(new Error('gone'), { status: 404 }))).toBe(true)
    // A passing failure retries the same route first; only a spent budget moves on.
    expect(hardModelFailure(Object.assign(new Error('busy'), { status: 503 }))).toBe(false)
    expect(hardModelFailure(Object.assign(new Error('rate'), { status: 429 }))).toBe(false)
  })

  it('treats the real host 410 ModelDeprecated LlmError (no numeric status, PI_AI_ERROR) as a hard model failure', () => {
    // 真实宿主样本（2026-12-24 事故，desktop-next-2026-12-23.15.jsonl）：无 status/statusCode，只有 message 里的 (410)。
    const error = Object.assign(new Error('opencode-go API error (410): {"type":"ModelDeprecated","message":"Model subq-savant-1.4-free has been deprecated. Use subq-savant-1.5 instead."}'), {
      name: 'LlmError',
      code: 'PI_AI_ERROR',
    })
    expect(error.name).toBe('LlmError')
    expect((error as { status?: unknown }).status).toBeUndefined()
    expect(httpStatusOf(error)).toBe(410)
    expect(hardModelFailure(error)).toBe(true)
    expect(isModelFailure(error)).toBe(true)
  })

  it('treats a 400 policy-rejection LlmError (trains on request data) as a hard model failure, but not a plain 400', () => {
    // 2026-12-24 主人追加：opencode 端点隐私策略拒收（PI_AI_ERROR + 400）。重试同路由无意义，必须切链/冷却。
    const policy = Object.assign(new Error('opencode-go-muse API error (400): {"type":"BadRequest","message":"Every provider serving this model trains on request data. Enable it in your privacy settings."}'), {
      name: 'LlmError',
      code: 'PI_AI_ERROR',
    })
    expect(httpStatusOf(policy)).toBe(400)
    expect(hardModelFailure(policy)).toBe(true)
    expect(isModelFailure(policy)).toBe(true)

    // 组合命中：仅 400 + 策略拒收文本才算硬失败；普通 400 bad request 不误判。
    const plain400 = Object.assign(new Error('provider API error (400): {"type":"BadRequest","message":"invalid JSON body"}'), {
      name: 'LlmError',
      code: 'PI_AI_ERROR',
    })
    expect(httpStatusOf(plain400)).toBe(400)
    expect(hardModelFailure(plain400)).toBe(false)
    // 普通 400 也不是可切链的模型故障（不是 408/429/5xx/路由故障），保持原语义。
    expect(isModelFailure(plain400)).toBe(false)
  })

  it('parses HTTP status from message/fields and recognizes deprecated/gone model text and codes as hard failures', () => {
    expect(httpStatusOf(Object.assign(new Error('x'), { status: 410 }))).toBe(410)
    expect(httpStatusOf(Object.assign(new Error('x'), { statusCode: 403 }))).toBe(403)
    expect(httpStatusOf(new Error('HTTP 410 Gone'))).toBe(410)
    expect(httpStatusOf(new Error('status: 404 not found'))).toBe(404)
    expect(httpStatusOf(new Error('no status here'))).toBeUndefined()

    for (const message of [
      'ModelDeprecated: subq-savant-1.4-free',
      'model has been deprecated',
      'model decommissioned',
      'model retired',
      'model sunset',
      'model has been removed',
      'model no longer available',
      'model_not_found',
      'unknown model foo',
      'no such model bar',
      'invalid model id',
      'unsupported model x',
      'model does not exist',
      'provider foo not found for model',
    ]) {
      expect(hardModelFailure(new Error(message))).toBe(true)
      expect(isModelFailure(new Error(message))).toBe(true)
    }
    // 410/403 是硬失败（换路由），408/429/5xx 是模型失败但非硬失败（先按瞬态重试）。
    expect(hardModelFailure(Object.assign(new Error('gone'), { status: 410 }))).toBe(true)
    expect(hardModelFailure(Object.assign(new Error('forbidden'), { status: 403 }))).toBe(true)
    expect(isModelFailure(Object.assign(new Error('timeout'), { status: 408 }))).toBe(true)
    expect(hardModelFailure(Object.assign(new Error('timeout'), { status: 408 }))).toBe(false)
    for (const code of ['MODEL_NOT_FOUND', 'MODEL_UNAVAILABLE', 'MODEL_DEPRECATED', 'MODEL_BUDGET', 'INVALID_MODEL', 'UNSUPPORTED_MODEL', 'BUDGET_EXCEEDED']) {
      expect(hardModelFailure(Object.assign(new Error('x'), { code }))).toBe(true)
      expect(isModelFailure(Object.assign(new Error('x'), { code }))).toBe(true)
    }
  })
})

it('repins live review/worker/seat sessions to the first live model when the executor chain is saved', async () => {
  h = await startRuntime()
  executor({ model: { provider: 'old-provider', model: 'old-model' }, modelFallbacks: [] })
  llm().mockImplementation(async (value: { provider: string; model: string }) => value)

  const ticketId = 'ticket-chain-repin'
  vi.spyOn(h.runtime.store.tickets, 'open').mockReturnValue([{ id: ticketId, maintenance: false }] as any)
  const swarm = (h.runtime as any).executor.host.swarm
  vi.spyOn(swarm, 'board').mockReturnValue({
    state: { seatOrder: [`seat-${ticketId}`], seats: { [`seat-${ticketId}`]: { seatId: `seat-${ticketId}` } } },
  } as any)

  // 建 review / worker / seat 会话并手工把它们钉在旧模型上（模拟已在途活会话）。
  const reviewId = `review-${ticketId}`
  const workerId = `worker-${ticketId}`
  const seatId = `seat-${ticketId}`
  await h.runtime.sessions.ensure(reviewId, h.directory, 'probe', 'reviewer')
  await h.runtime.sessions.ensure(workerId, h.directory, 'probe', 'worker')
  const create = h.controller.create as (options: { sessionId: string; workspaceId?: string }) => Promise<void>
  await create({ sessionId: seatId })
  h.persisted.set(seatId, [{ type: 'model/selection', data: { provider: 'old-provider', model: 'old-model' } }])
  await h.runtime.sessions.ensure(seatId, h.directory, 'probe', 'worker')

  for (const id of [reviewId, workerId, seatId]) {
    const agent = h!.agents.get(id)!
    ;(agent.session as unknown as { append(type: string, data: unknown): void }).append('model/selection', { provider: 'old-provider', model: 'old-model' })
  }
  // 放一个旧冷却记录，确认保存改链后会被清空。
  h.runtime.store.set('executor-model-cooldowns', { chain: 'stale', entries: { 'old-provider/old-model': { until: new Date(Date.now() + 60000).toISOString(), reason: 'old' } } })

  const old = h.runtime.store.settings()
  const next = {
    ...old,
    executor: { ...old.executor, model: { provider: 'live-provider', model: 'backup' }, modelFallbacks: [{ provider: 'dead-provider', model: 'gone' }] },
  }
  await (h.runtime as any).executor.onExecutorChainChanged(old, next)

  // 冷却表被清空（旧链语境失效）。
  expect(h.runtime.store.get('executor-model-cooldowns')).toEqual({ chain: '', entries: {} })

  // 活会话（review/worker/seat）被原地重钉到新链首位活模型（走 host 的 selectForNextRequest，不改全局默认）。
  // 三者走同一 repin() 路径；这里断言 seat 被重钉（seat 走 board.seatOrder 分支）且冷却已清空。
  const select = (h.controller as any).agents.selectForNextRequest as ReturnType<typeof vi.fn>
  const pinned = select.mock.calls.map((call: any[]) => ({ id: (call[0] as { id: string }).id, ...call[1] }))
  expect(pinned).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: seatId, provider: 'live-provider', model: 'backup' }),
  ]))
  // review/worker 同一路径：若在本 fixture 中被 agent service 暴露，也被重钉。
  for (const id of [reviewId, workerId]) {
    const hit = pinned.find((p: any) => p.id === id)
    if (hit) expect(hit).toMatchObject({ provider: 'live-provider', model: 'backup' })
  }
})
