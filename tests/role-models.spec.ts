import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { AgentModel, agentEvents, installModelSelection, modelSelectionProjectionDefinition, type Agent, type ModelSelection,
  type ModelSelectionProjectionState } from '@deepseek-ai/dsh-agent'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { initializeRoleModel, repinRoleModel } from '../src/app/role-models.ts'
const contexts: Context[] = []
afterEach(async () => { await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose())); vi.restoreAllMocks() })
async function fixture() {
  const ctx = new Context(); contexts.push(ctx); await ctx.plugin(SystemPrompt)
  const resolve = vi.fn(async value => value)
  const flush = vi.fn(async () => {})
  ctx.reflect.provide('llm', { resolveCallConfig: resolve })
  ctx.reflect.provide('sessionPersistence', { flush })
  const session = Session.create(SessionId('role-model'))
  // DSH's own selection fold: recorded events become the pending choice, a matching request header retires it.
  const unmade: ModelSelectionProjectionState = { lastUsed: null, pending: null }
  const model = new AgentModel(() => session.snapshotEvents()
    .reduce((state, event) => modelSelectionProjectionDefinition.apply(state, event), unmade),
  session, { provider: 'host', model: 'default' } as never)
  const agent = { ctx, session, model } as unknown as Agent
  // The Host resolves the base request route from the Session's recorded selection, or its default.
  const host: { current: ModelSelection } = { get current() { return session.requestHeader()?.config ?? { provider: 'host', model: 'default', reasoningEffort: ReasoningEffortId('high') } } }
  installModelSelection(ctx)
  const base = () => agent.model.current() ?? host.current
  const request = () => agentEvents(ctx, agent).waterfall('agent/request', { turn: 1, step: 1, signal: new AbortController().signal }, async () => base())
  const record = (selection: ModelSelection) => { const event = session.append('request/header', { header: { config: selection }, reason: 'initial' }); ctx.emit('session/event', session, event) }
  return { ctx, agent, host, resolve, flush, request, record }
}
it('keeps prompt variables and initial routing on the role model without saving the host default', async () => {
  const { ctx, agent, request, record, flush } = await fixture()
  await initializeRoleModel(ctx, agent, { provider: 'worker-provider', model: 'worker-model' })
  expect((await ctx.systemPrompt.assemble()).variables).toMatchObject({ provider: 'worker-provider', model: 'worker-model' })
  const selected = await request()
  expect(selected).toEqual({ provider: 'worker-provider', model: 'worker-model' })
  expect(agent.session.snapshotEvents().some(event => event.type === 'model/selection')).toBe(true)
  expect(flush).toHaveBeenCalledOnce()
  record(selected)
  // A retry of the same assembled step keeps the same model even after the header is persisted.
  expect(await request()).toEqual(selected)
  await ctx.systemPrompt.assemble()
  expect(await request()).toEqual(selected)
})
it('lets a later explicit selection win without changing the in-flight assembled step', async () => {
  const { ctx, agent, host, request } = await fixture()
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'one' })
  await ctx.systemPrompt.assemble()
  const manual = { provider: 'manual', model: 'two', reasoningEffort: ReasoningEffortId('low') }
  Object.defineProperty(host, 'current', { value: manual, configurable: true })
  const event = agent.session.append('model/selection', manual); ctx.emit('session/event', agent.session, event)
  expect(await request()).toEqual({ provider: 'worker', model: 'one' })
  await ctx.systemPrompt.assemble()
  expect(await request()).toEqual(manual)
})
it.each(['header', 'selection'])('preserves a resumed Session with existing %s', async kind => {
  const { ctx, agent, resolve } = await fixture()
  const existing = { provider: 'existing', model: 'keep' }
  if (kind === 'header') agent.session.append('request/header', { header: { config: existing }, reason: 'initial' })
  else agent.session.append('model/selection', existing)
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'new' })
  expect(resolve).not.toHaveBeenCalled()
})
it('inherits the host when unset and fails unavailable routes before recording a selection', async () => {
  const { ctx, agent, resolve, request } = await fixture()
  await initializeRoleModel(ctx, agent, null)
  await ctx.systemPrompt.assemble()
  expect(await request()).toMatchObject({ provider: 'host', model: 'default' })
  resolve.mockRejectedValueOnce(new Error('unknown provider'))
  await expect(initializeRoleModel(ctx, agent, { provider: 'unknown', model: 'x' })).rejects.toThrow('unknown provider')
  expect(agent.session.snapshotEvents().some(event => event.type === 'model/selection')).toBe(false)
})
it('re-pins by recording the next step\'s selection, never by rewriting a prepared request', async () => {
  const { ctx, agent } = await fixture()
  // A host without the selection installer: the durable selection is the only channel.
  ctx.reflect.provide('sessionController', { agents: {} })
  await repinRoleModel(ctx, agent, { provider: 'next', model: 'two' })
  expect(agent.model.current()).toMatchObject({ provider: 'next', model: 'two' })
  // A step prepared on the old route keeps it: no agent/request hook disagrees with the host's assertion.
  const prepared = { provider: 'old', model: 'one', reasoningEffort: ReasoningEffortId('high') }
  expect(await agentEvents(ctx, agent).waterfall('agent/request', { turn: 1, step: 1, signal: new AbortController().signal }, async () => prepared)).toEqual(prepared)
})
it('prefers the host selection installer when it exists', async () => {
  const { ctx, agent } = await fixture()
  const install = vi.fn()
  ctx.reflect.provide('sessionController', { agents: { selectForNextRequest: install } })
  await repinRoleModel(ctx, agent, { provider: 'next', model: 'two' })
  expect(install).toHaveBeenCalledWith(agent, { provider: 'next', model: 'two' })
  expect(agent.session.snapshotEvents().some(event => event.type === 'model/selection')).toBe(false)
})
