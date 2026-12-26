/** Resolves and seeds per-role default models on newly created sessions without mutating the global DSH default. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { RoleModel } from '../policy.ts'

/** Resolve a configured route through the live provider; catalog membership is not a restriction. */
export async function resolveRoleModel(ctx: Context, model: RoleModel): Promise<ModelSelection> {
  const value = await ctx.llm.resolveCallConfig({ provider: model.provider, model: model.model,
    ...(model.reasoningEffort ? { reasoningEffort: ReasoningEffortId(model.reasoningEffort) } : {}) })
  return { provider: value.provider, model: value.model, ...(value.reasoningEffort ? { reasoningEffort: value.reasoningEffort } : {}) }
}

/**
 * Re-pin a live Session to its role's model when the route it selected cannot take effect (`MODEL_SWITCH_COMPACTION_FAILED`).
 *
 * 2026-11-25：review 会话被人切到一个不可用的路由后，每一轮都死在同一处模型切换压缩上。宿主有 `selectForNextRequest`
 * 时走它；没有时退回 `agent.model.select`，即宿主公开的选择入口：它把选择记成下一条 `model/selection`，下一个 step
 * 开始时由 `model.current()` 读到。两条都不走 `sessionController.selectModel`，那条路还会把选择写成部署默认，等于替人
 * 改了模型配置。也不再装 `agent/request` 钩子：step 的路由在 `agent/request` waterfall 之前就固定了，钩子改路由只会
 * 被宿主的断言拒绝（`... use agent.model.select() before step preparation`）。
 */
export async function repinRoleModel(ctx: Context, agent: Agent, model: RoleModel): Promise<ModelSelection> {
  const selected = await resolveRoleModel(ctx, model)
  const controller = ctx.sessionController as unknown as { agents?: { selectForNextRequest?: (agent: Agent, selection: ModelSelection) => void } }
  const install = controller.agents?.selectForNextRequest
  if (install) install.call(controller.agents, agent, selected)
  else agent.model.select(selected)
  await ctx.sessionPersistence.flush()
  return selected
}

/**
 * Whether a Session already carries a model choice of its own: a request header, or a recorded `model/selection`.
 * A role seed must not override it (a resumed Session keeps what it ran under, and so does a person's choice).
 */
export function hasRoleSelection(agent: Agent): boolean {
  return agent.session.requestHeader() !== undefined || agent.session.snapshotEvents().some(event => event.type === 'model/selection')
}

/** Seed a role's configured model onto a brand-new session before its first request, leaving later manual or durable selections intact. */
export async function initializeRoleModel(ctx: Context, agent: Agent, model: RoleModel | null): Promise<void> {
  if (!model) return
  if (hasRoleSelection(agent)) return
  const selected = await resolveRoleModel(ctx, model)
  // Avoid selectModel because it mutates the global DSH default; inject the selection for the initial request only.
  agent.session.append('model/selection', selected)
  let initial = true
  let assembled: ModelSelection | undefined
  agent.ctx.effect(() => {
    const disposers = [
      agent.ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
        const selection = initial ? selected : undefined
        const result = await next()
        assembled = selection
        return selection ? { ...result, variables: { ...result.variables, provider: selection.provider, model: selection.model } } : result
      }, { prepend: true }),
      agent.ctx.on('agent/request', async (_payload, next) => {
        const result = await next()
        if (!assembled) return result
        const { reasoningEffort: _inherited, ...rest } = result
        return { ...rest, ...assembled }
      }, { prepend: true }),
      ctx.on('session/event', (session, event) => {
        if (session === agent.session && (event.type === 'request/header' || event.type === 'model/selection')) initial = false
      }),
    ]
    return () => disposers.forEach(dispose => dispose())
  })
  await ctx.sessionPersistence.flush()
}
