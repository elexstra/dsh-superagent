/**
 * 席位的钉模型（工单 fb641892）：宿主在创建子代理时先写一条 `model/selection`（父会话路由），
 * 所以席位注册必须经 `agent.model.select` 显式换成执行器链上的活模型，而不是被 `hasRoleSelection` 放走。
 * 这里锁住：链首覆盖父路由；链首失败后同一会话换第二条；Host 子代理模型选择策略关闭（夹具里根本没有该策略）
 * 时仍成立；整条链不可用时席位仍登记为 unavailable。
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { agentEvents, type ModelSelection } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'
import { KV } from '../src/kv.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })

/** Flip the executor's swarm switch the way the panel writes it. */
const swarm = (on: boolean) => {
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, swarm: on } })
}
/** Overwrite executor settings the way the panel does. */
const executor = (patch: Record<string, unknown>) => {
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, ...patch } })
}
const eventsOf = (ticketId: string) => h.runtime.store.get(KV.swarm.events(ticketId)) ?? []
/** The fixture's LLM route resolver, which a test scripts. */
const llm = () => (h.ctx as unknown as { llm: { resolveCallConfig: ReturnType<typeof vi.fn> } }).llm.resolveCallConfig
/** A Session's live model choice, the one its next step prepares from. */
const modelOf = (sessionId: string) => (h.agents.get(sessionId) as unknown as {
  model: { current(): ModelSelection | undefined }
}).model
/** A seat as DSH creates it: a Session under the review layer's, which the plugin decorates. */
async function startSeat(ticketId: string, id = 'seat-1', initial?: ModelSelection): Promise<string> {
  const create = h.controller.create as (options: { sessionId: string }) => Promise<void>
  await create({ sessionId: id })
  const agent = h.agents.get(id)! as unknown as { session: { header: { parentSession?: string } } }
  agent.session.header = { parentSession: `review-${ticketId}` }
  // DSH writes the child's initial route into its log before `agent/created`; a test can seed it too.
  if (initial) h.persisted.set(id, [{ type: 'model/selection', data: initial }])
  h.ctx.emit('agent/created', { agent } as never)
  await vi.waitFor(() => expect(h.tools.get(id)?.has('swarm_board'), `swarm tools for ${id}`).toBe(true))
  return id
}
/** What the host would put in the next `request/header`: the step's fixed selection, after the plugin's listeners. */
async function nextRequest(sessionId: string, prepared: ModelSelection): Promise<ModelSelection> {
  const agent = h.agents.get(sessionId)!
  const ctx = (agent as unknown as { ctx: Context }).ctx
  return await agentEvents(ctx, agent as never).waterfall('agent/request',
    { turn: 1, step: 1, signal: new AbortController().signal }, async () => prepared) as ModelSelection
}

it('pins a seat to the chain head although the host already recorded the parent route', async () => {
  swarm(true)
  executor({ model: { provider: 'chain-provider', model: 'chain-head', reasoningEffort: 'high' } })
  // The Host's subagent model selection policy is not part of this plugin at all: the fixture has no such service,
  // which is the policy's disabled case. The pin must not depend on it.
  expect('subagentModelSelection' in h.runtime.store.settings()).toBe(false)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const seat = await startSeat(one.ticket.id, 'seat-1', { provider: 'parent-provider', model: 'parent-model', reasoningEffort: ReasoningEffortId('max') })
  expect(modelOf(seat).current()).toMatchObject({ provider: 'chain-provider', model: 'chain-head', reasoningEffort: 'high' })
  const registered = eventsOf(one.ticket.id).find(event => event.kind === 'seat' && event.seatId === seat)
  expect(registered).toMatchObject({ model: 'chain-provider/chain-head' })
})

it('moves a seat to the next chain model after its route fails, without a request override', async () => {
  swarm(true)
  executor({ model: { provider: 'primary', model: 'one' }, modelFallbacks: [{ provider: 'secondary', model: 'two' }] })
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const seat = await startSeat(one.ticket.id)
  const agent = h.agents.get(seat)!
  expect(modelOf(seat).current()).toMatchObject({ provider: 'primary', model: 'one' })
  // The pin is part of the Session's recorded history, as the host's own model/selection event is; the error path
  // reads the failed route from there.
  h.persisted.set(seat, [{ type: 'model/selection', data: { provider: 'primary', model: 'one' } }])
  // A host without the selection installer: the re-pin goes through the recorded selection.
  delete (h.controller as { agents?: unknown }).agents
  // The seat's own turn failed on its route; its parent is the review layer, so the seat error path handles it.
  ;(agent.session as unknown as { header: Record<string, unknown> }).header = { ...(agent.session as unknown as { header: Record<string, unknown> }).header, origin: 'subagent' }
  h.ctx.emit('agent/error', { agent, turn: 1, step: 1, error: Object.assign(new Error('model not found'), { status: 404 }) } as never)
  await vi.waitFor(() => expect(modelOf(seat).current()).toMatchObject({ provider: 'secondary', model: 'two' }))
  // A step that was already prepared on the old route keeps it: no `agent/request` hook rewrites it into the
  // route the host's assertion would reject.
  const prepared = { provider: 'primary', model: 'one', reasoningEffort: ReasoningEffortId('high') } as ModelSelection
  expect(await nextRequest(seat, prepared)).toEqual(prepared)
  // The seat is woken to continue on the new route.
  await vi.waitFor(() => expect(h.subagents.sent.at(-1)?.text).toContain('re-pinned this Session to secondary/two'))
})

it('registers a seat as unavailable when every model of the chain is down', async () => {
  swarm(true)
  executor({ model: { provider: 'dead-provider', model: 'gone' }, modelFallbacks: [{ provider: 'dead-two', model: 'lost' }] })
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  llm().mockImplementation(async () => { throw new Error('provider offline') })
  const seat = await startSeat(one.ticket.id, 'seat-1', { provider: 'parent-provider', model: 'parent-model' })
  const registered = eventsOf(one.ticket.id).find(event => event.kind === 'seat' && event.seatId === seat)
  expect(registered).toMatchObject({ model: 'unavailable' })
  // No fake model was recorded: the host's parent route remains the only selection.
  expect(modelOf(seat).current()).toMatchObject({ provider: 'parent-provider', model: 'parent-model' })
})

it('moves a seat to the next chain model on the real 410 ModelDeprecated LlmError (no numeric status)', async () => {
  swarm(true)
  executor({ model: { provider: 'opencode-go', model: 'subq-savant-1.4-free' }, modelFallbacks: [{ provider: 'opencode-go-muse', model: 'iceman-contributor-free' }] })
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const seat = await startSeat(one.ticket.id)
  const agent = h.agents.get(seat)!
  h.persisted.set(seat, [{ type: 'model/selection', data: { provider: 'opencode-go', model: 'subq-savant-1.4-free' } }])
  delete (h.controller as { agents?: unknown }).agents
  ;(agent.session as unknown as { header: Record<string, unknown> }).header = { ...(agent.session as unknown as { header: Record<string, unknown> }).header, origin: 'subagent' }
  const err = Object.assign(new Error('opencode-go API error (410): {"type":"ModelDeprecated","message":"Model subq-savant-1.4-free has been deprecated. Use subq-savant-1.5 instead."}'), {
    name: 'LlmError', code: 'PI_AI_ERROR',
  })
  h.ctx.emit('agent/error', { agent, turn: 1, step: 1, error: err } as never)
  await vi.waitFor(() => expect(modelOf(seat).current()).toMatchObject({ provider: 'opencode-go-muse', model: 'iceman-contributor-free' }))
  // 冷却表记住了下架路由，避免再撞。
  const cooldowns = (h.runtime.store.get(KV.executor.cooldowns) as { entries?: Record<string, unknown> } | undefined)?.entries ?? {}
  expect(Object.keys(cooldowns)).toContain('opencode-go/subq-savant-1.4-free')
})

it('moves a review session to the next chain model on the real 410 ModelDeprecated LlmError', async () => {
  swarm(true)
  executor({ model: { provider: 'opencode-go', model: 'subq-savant-1.4-free' }, modelFallbacks: [{ provider: 'opencode-go-muse', model: 'iceman-contributor-free' }] })
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const reviewId = `review-${one.ticket.id}`
  // 确保 review 会话存在并钉着旧模型。
  await h.runtime.sessions.ensure(reviewId, h.directory, 'probe', 'reviewer')
  const agent = h.agents.get(reviewId)!
  h.persisted.set(reviewId, [{ type: 'model/selection', data: { provider: 'opencode-go', model: 'subq-savant-1.4-free' } }])
  delete (h.controller as { agents?: unknown }).agents
  const err = Object.assign(new Error('opencode-go API error (410): {"type":"ModelDeprecated","message":"Model subq-savant-1.4-free has been deprecated. Use subq-savant-1.5 instead."}'), {
    name: 'LlmError', code: 'PI_AI_ERROR',
  })
  h.ctx.emit('agent/error', { agent, turn: 1, step: 1, error: err } as never)
  await vi.waitFor(() => expect(modelOf(reviewId).current()).toMatchObject({ provider: 'opencode-go-muse', model: 'iceman-contributor-free' }))
  const cooldowns = (h.runtime.store.get(KV.executor.cooldowns) as { entries?: Record<string, unknown> } | undefined)?.entries ?? {}
  expect(Object.keys(cooldowns)).toContain('opencode-go/subq-savant-1.4-free')
})

it('re-pins live review/seat sessions to the new chain head when executor chain is saved', async () => {
  swarm(true)
  executor({ model: { provider: 'old-provider', model: 'old-model' }, modelFallbacks: [] })
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const reviewId = `review-${one.ticket.id}`
  await h.runtime.sessions.ensure(reviewId, h.directory, 'probe', 'reviewer')
  h.persisted.set(reviewId, [{ type: 'model/selection', data: { provider: 'old-provider', model: 'old-model' } }])
  const seat = await startSeat(one.ticket.id, 'seat-r')
  h.persisted.set(seat, [{ type: 'model/selection', data: { provider: 'old-provider', model: 'old-model' } }])
  delete (h.controller as { agents?: unknown }).agents

  const before = h.runtime.store.settings()
  const next = { ...before, executor: { ...before.executor, model: { provider: 'new-provider', model: 'new-head' }, modelFallbacks: [{ provider: 'new-provider', model: 'new-fallback' }] } }
  h.runtime.store.saveSettings(next)
  await (h.runtime.executor as unknown as { onExecutorChainChanged: (p: unknown, n: unknown) => Promise<void> }).onExecutorChainChanged(before, next)

  await vi.waitFor(() => expect(modelOf(reviewId).current()).toMatchObject({ provider: 'new-provider', model: 'new-head' }))
  await vi.waitFor(() => expect(modelOf(seat).current()).toMatchObject({ provider: 'new-provider', model: 'new-head' }))
  const cooldowns = h.runtime.store.get(KV.executor.cooldowns) as { entries?: Record<string, unknown> } | undefined
  expect(cooldowns?.entries ?? {}).toEqual({})
})
