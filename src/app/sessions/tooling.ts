/** Tool registration and session tool policy for Sessions (split from sessions.ts). */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { scopeOf, scopeParentOf } from '@deepseek-ai/dsh-scope'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { dirname } from 'node:path'
import { z } from 'zod'
import { liveTicket, type Ticket } from '../../core/index.ts'
import { deliveryMode, mandateInstructions, reviewOfSession, reviewSessionId, ticketOfSession } from '../../executor/dsh.ts'
import { chainStatus, modelChain, pickModel, readCooldowns, routeLabel } from '../model-chain.ts'
import { repinRoleModel } from '../role-models.ts'
import { seatSkills } from '../skill-files.ts'
import { approvalTools } from '../tools/approval.ts'
import { swarmTools } from '../tools/swarm.ts'
import { SKILL_PREFIX, type PromptVersion } from '../prompts.ts'
import type { Settings } from '../../policy.ts'
import type { RegisterTool, Tool } from '../tools/tool.ts'
import type { RetryHealth } from '../retry-health.ts'
import {
  DEFAULT_WAIT,
  FRONT_SESSION_TOOLS,
  MAIN_SESSION_TOOLS,
  REVIEW_SESSION_TOOLS,
  REVIEW_TOOLS,
  REVIEW_WAIT,
  SESSION_SCOPED_TOOLS,
  SWARM_SESSION_TOOLS,
  TIMELINE_TOOLS,
  WORK_TOOLS,
  describeError,
  noWait,
  reviewPrompt,
  toolFailure,
  type RegisterWithAdmission,
  type SessionBinding,
  type SessionsHost,
  type SubagentMessaging,
} from './shared.ts'

/** `ctx.subagents.listDescendants` 里插件读的最小一行：子会话 id 与创建时的逻辑名（subagent name）。 */
interface NamedSubagentRow {
  id: string
  name?: string
}

/** The slice of DSH's subagent service the seat naming reads. */
interface NamedSubagents {
  listDescendants?(rootSessionId: string, signal?: AbortSignal): Promise<readonly NamedSubagentRow[]>
}

/**
 * 读席位的逻辑名：review 用 `subagent` 创建席位时给的 `name`，DSH 记在父会话的子代理目录（`subagent/catalog`）里。
 * 宿主没提供目录接口、会话查不到或没有 name 时返回 undefined：preferSeat 退回只认 seatId 的老行为。
 */
async function seatCatalogName(self: SessionsToolingHost, parentSessionId: string | undefined, seatId: string): Promise<string | undefined> {
  if (!parentSessionId) return undefined
  const subagents = self.ctx.get('subagents') as NamedSubagents | undefined
  if (typeof subagents?.listDescendants !== 'function') return undefined
  try {
    const rows = await subagents.listDescendants(parentSessionId)
    const name = rows.find(row => row.id === seatId)?.name
    return typeof name === 'string' && name.trim() !== '' ? name : undefined
  } catch (error) {
    self.ctx.logger.warn('dsh-superagent: could not read the seat name of %s from the subagent catalog: %s', seatId, describeError(error))
    return undefined
  }
}

/**
 * 把 DSH 的 `subagent/catalog` 事实（review 会话上的子代理目录项）写回看板席位：带 name 的目录项记的正是
 * review 传给 `subagent` 的逻辑名，任务卡的 `preferSeat` 可以按它点名。席位还没登记时不做任何事：
 * `bindSeat` 登记时会从同一份目录补读。
 */
export function observeSeatCatalog(host: SessionsHost, parentSessionId: string, data: unknown): void {
  const ticketId = reviewOfSession(parentSessionId)
  if (ticketId === undefined) return
  const entry = data as { childId?: unknown; name?: unknown } | undefined
  if (typeof entry?.childId !== 'string' || typeof entry.name !== 'string' || entry.name.trim() === '') return
  const board = host.swarm.board(ticketId)
  const seat = board.state.seats[entry.childId]
  if (!seat || seat.name === entry.name) return
  host.swarm.append(ticketId, { ...host.swarm.stamp(ticketId, entry.childId, 'seat'), kind: 'seat', seatId: seat.seatId,
    model: seat.model, role: seat.role, workspace: seat.workspace, tools: seat.tools, state: seat.state, name: entry.name })
}

/** The Sessions surface tooling functions need. Implemented by `Sessions` in manager.ts. */
export interface SessionsToolingHost {
  readonly host: SessionsHost
  readonly ctx: Context
  readonly bindings: Map<Agent, SessionBinding>
  readonly toolInstances: Map<Agent, Map<string, Tool>>
  readonly registered: Set<string>
  readonly retryHealth: RetryHealth
  updateModelHealth(): void
  prompt(sessionId: string, requestId: string, text: string, mode: 'queue' | 'steer' | { inject: string }, authorize?: () => void, accepted?: () => void): Promise<void>
  relay(requestId: string, text: string): void
  routed(agent: Agent): boolean
  promptFor(agent: Agent, bind: boolean): PromptVersion
  bindSkills(binding: SessionBinding, version: PromptVersion): void
}

/**
 * Returns a registrar for `agent`'s tools on the plugin context, where every Session's `restrict` and every preset's allow
 * list can name them: DSH's `restrictableNames` takes the global layer and the ancestors only, so a registration in the
 * Session's own scope is exempt from both. `when` admits each name per step to the Sessions this plugin gave a role, so
 * the profile's other Sessions are never offered it, while a restricted-away one stays nameable. The registration belongs
 * to the plugin context and is released with it, not with one Session; a call runs the definition built for the calling
 * Session, because the factories close over its agent and ticket.
 */
export function registerTool(self: SessionsToolingHost, agent: Agent, binding: SessionBinding): RegisterTool {
  const sessionScoped = registerSessionTool(self, agent, binding)
  const tools = self.ctx.tools as unknown as { register: RegisterWithAdmission }
  const instances = self.toolInstances.get(agent) ?? new Map<string, Tool>()
  self.toolInstances.set(agent, instances)
  return (tool) => {
    if (SESSION_SCOPED_TOOLS.has(tool.name)) { sessionScoped(tool); return }
    binding.tools.push(tool.name)
    instances.set(tool.name, tool)
    if (self.registered.has(tool.name)) return
    self.registered.add(tool.name)
    tools.register({
      ...definition(tool),
      execute: async (args: unknown, execution: { signal: AbortSignal, agent?: Agent }) => {
        const target = execution.agent && toolOf(self, execution.agent, tool.name)
        if (!target) throw new Error(`${tool.name} is not a tool of this Session`)
        return run(target, args, execution.signal)
      },
    }, { when: ({ agent }) => agent !== undefined && managed(self, agent) })
  }
}
/** Returns a registrar for `agent`'s own scope, whose tools are released with the Session binding. */
export function registerSessionTool(_self: SessionsToolingHost, agent: Agent, binding: SessionBinding): RegisterTool {
  return (tool) => {
    binding.disposers.push(agent.ctx.tools.register({
      ...definition(tool),
      execute: async (args: unknown, execution: { signal: AbortSignal }) => run(tool, args, execution.signal),
    }))
  }
}
/** The registry fields a tool keeps in both of its registrations: its schema as lossless JSON, and output rendered as JSON text with its image attached. */
export function definition(tool: Tool) {
  return {
    name: tool.name,
    description: tool.description,
    // dsh-tools projects tool parameters through a lossless-JSON snapshot and throws
    // on anything that is not plain JSON; zod v4 toJSONSchema can emit such values,
    // and one bad tool 500s the whole /tools list — round-trip to plain JSON first.
    parameters: JSON.parse(JSON.stringify(z.toJSONSchema(tool.schema))),
    output: { schema: { type: 'object' as const, additionalProperties: true }, render: (_args: unknown, value: unknown) => {
      const text = { type: 'text' as const, text: JSON.stringify(value) }
      const image = value && typeof value === 'object' && 'image' in value ? (value as { image: never }).image : undefined
      return image ? [text, { type: 'image' as const, attachment: image }] : [text]
    } },
  }
}
/** One tool call: `args` parsed by the tool's schema, and a failure named for the tool with its machine-readable code. */
export async function run(tool: Tool, args: unknown, signal: AbortSignal): Promise<unknown> {
  let parsed: unknown
  try { parsed = tool.schema.parse(args) } catch (error) { throw toolFailure(tool.name, error) }
  try { return await tool.execute(parsed, signal) } catch (error) {
    // A cancelled call keeps its own error: the registry records the abort as TOOL_ABORTED.
    if (signal.aborted) throw error
    throw toolFailure(tool.name, error)
  }
}
/**
 * The definition of tool `name` as `agent`'s role builds it: a name is registered once for the whole profile, while the
 * factory closes over one Session's agent and ticket, so the call runs the definition of the Session that made it. Built
 * from the same factory `decorate` registers from, and kept per Session and name.
 */
export function toolOf(self: SessionsToolingHost, agent: Agent, name: string): Tool | undefined {
  const known = self.toolInstances.get(agent)?.get(name)
  if (known) return known
  const tool = self.host.tools(agent, ticketOf(self, agent)).find(item => item.name === name)
  if (!tool) return undefined
  const instances = self.toolInstances.get(agent) ?? new Map<string, Tool>()
  self.toolInstances.set(agent, instances)
  instances.set(name, tool)
  return tool
}
/**
 * Whether `agent` may name `name` in a `restrict` allow list: the tools it inherits from its preset scope. DSH binds the
 * preset generation as the parent of the agent's own scope (`bindScopeParent` in `dsh-agent-preset-registry`), and
 * `restrict` resolves names against the global layer and the ancestors only. The agent's own view is not used, and not
 * because of a name like `subagent` — the profile registers that one globally and the review preset again in its own
 * layer, so both are inherited and nameable. What the own view adds is what `restrict` refuses: `orchestrator_read` and
 * the other tools this Session registered in its own scope.
 */
export function inherited(agent: Agent, name: string): boolean {
  return agent.ctx.tools.get(name, scopeParentOf(agent)) !== undefined
}
/**
 * Whether `agent` holds a role of this plugin (the main Session, a ticket's worker, or its review layer) and still has its
 * binding: a worker's subagent and a top-level Session outside superagent get tool limits and the one approval tool only, so
 * the orchestrator tools registered on the plugin context are not admitted to them.
 */
export function managed(self: SessionsToolingHost, agent: Agent): boolean {
  return self.bindings.get(agent)?.managed === true
}
export function ticketOf(self: SessionsToolingHost, agent: Agent): Ticket | undefined {
  const ticketId = ticketOfSession(agent.id)
  return ticketId === undefined ? undefined : self.host.store.tickets.get(ticketId)
}
/** The ticket whose review Session this is (`review-<ticketId>`), or undefined for other Sessions. */
export function reviewTicketOf(self: SessionsToolingHost, agent: Agent): Ticket | undefined {
  const ticketId = reviewOfSession(agent.id)
  return ticketId === undefined ? undefined : self.host.store.tickets.get(ticketId)
}

/**
 * An Executor Session's tools: the profile's work tools it has, which DSH requires to be known, and the orchestrator tools
 * its role registered on the plugin context, which `restrict` reaches and therefore has to name; none once its ticket ended.
 * A failed or blocked worker keeps its tools, so a person or its review layer may continue it in its Session; only automated
 * input waits (see the executor). The allow list reads the preset scope through `inherited`: the preset registry binds it
 * as the parent of the agent's scope, while the global view alone misses the preset's tools. The agent's own view is not
 * used at all: it also holds the tools this Session registered in its own scope (`orchestrator_read`), which `restrict`
 * refuses to name — one such name in the list would throw for the whole list.
 * `tools` is empty for a subagent: the orchestrator tools are admitted to role Sessions only, so its allow list names none.
 * `extras` names inherited tools outside WORK_TOOLS that this Session may also use (a maintenance Session's Timeline plan).
 */
export function workOnly(self: SessionsToolingHost, agent: Agent, ticketId: string, tools: readonly string[] = [],
  extras: readonly string[] = []): (() => void)[] {
  const store = self.host.store
  const allow = [...WORK_TOOLS.filter(name => inherited(agent, name)), ...extras.filter(name => inherited(agent, name)), ...tools]
  return [agent.ctx.tools.restrict({ allow }), agent.ctx.tools.guard(() => {
    const current = store.tickets.get(ticketId)
    return !current || !liveTicket(current) ? 'Ticket ended; new work needs a new authorized ticket' : undefined
  })]
}

export async function decorateSession(self: SessionsToolingHost, agent: Agent): Promise<void> {
  if (self.bindings.has(agent)) return
  // A host that is stopping cancels its agents, and the `agent/status` that follows reaches this after `store.close()`:
  // decorating there would read a closed store.
  if (self.host.closing()) return
  const host = self.host
  const master = agent.id === host.masterId
  const ticket = master ? undefined : ticketOf(self, agent)
  // A review Session keeps the review tools even when its ticket cannot be read back (the ticket store is
  // recycled, the store is opening): judging by the `review-` id alone keeps the tool surface narrow instead of
  // letting the review Session fall through to the global tool set — worldbook and inner_state included.
  const reviewTicket = master ? undefined : reviewTicketOf(self, agent)
  if (!master && reviewOfSession(agent.id) !== undefined) {
    // A review Session checks one ticket's delivered work: it gets the verdict and attach tools, a prompt section of its own,
    // and none of the orchestrator's tools that speak for a person or route new work.
    const binding: SessionBinding = { disposers: [], tools: [], managed: true }
    self.bindings.set(agent, binding)
    if (reviewTicket) {
      binding.disposers.push(agent.ctx.systemPrompt.section({ name: 'dsh-superagent-review', order: 9999, interpolate: false,
        text: () => reviewPrompt(reviewTicket) }))
    }
    const register = registerTool(self, agent, binding)
    for (const tool of host.tools(agent)) {
      if (REVIEW_TOOLS.has(tool.name)) register(tool)
    }
    // review 的工具面只按「读交付物、跑复核命令并收它造的作业、给结论」三件事收窄：
    // - read / read_image / glob / grep / skill：读工单目录里的交付物与报告；skill 只用于按需加载评审方法。
    // - pwsh / bash + job_output / job_list / job_kill：跑复核命令，收 `run_in_background` 造出来的作业。复核层 preset
    //   既不挂 shell 组也不挂 `tool-jobs`（`bundles/dsh-superagent/cordis.patch.yml` 的复核层只有 persona /
    //   agent-instructions / compaction / delegation / prompt-scope），这四个名字来自 profile 的全局注册
    //   （`tool-pwsh` / `tool-jobs`）：用的是宿主默认 shell，前台命令等 60 秒、job wait 默认 30 秒（阈值见下面的
    //   `noWait` 与 `DEFAULT_WAIT`）。所以下面按 `noWait` 注册守卫，把命令压到 30 秒、job wait 压到 5 秒，
    //   一条前台命令挂不住本轮。
    // - web_search：dsh-web-guidance 的门阀要求每轮先调一次 web_search 才放行 read/pwsh/glob/grep；少了它
    //   review 会被锁在门外（2026-11-15 的「pwsh 与 read 全部被拒」就是这条）。
    // - timeline_*：review 是写区域的工头，时间线任务树是它的计划面；工具由 profile 的全局时间线 bundle 注册，
    //   inherited 命中。子代理（origin: subagent）由时间线插件自己 deny，不进这份 allow。
    // 裁掉的是：speaking preset 的人格/世界书/卡片组件（那是主会话的面，不是 review 的）。
    // `REVIEW_TOOLS` 现在注册在插件上下文，`restrict` 点得到它们，所以这几句 allow 既是「留下哪几个」也是「其余全裁掉」：
    // review 拿得到 verdict/review_history 靠的就是这里逐一点名（2026-12-11）。
    // 2026-12-12：review 是写区域的工头——派活走子代理，不再用 orchestrator 派工工具启动 worker 会话。
    // 这里不读 `settings.executor.swarm`：那是「worker 会话要不要启动」的全局开关，与「review 用哪种方式派活」无关。
    // 派工工具留着：`orchestrator_authorize` 在蜂群里用于 hold 与记录计划，回滚到 swarm=false 时还要靠它派工人
    // （2026-12-19 灰度已通过，旧路退役，理由与开关默认值见 `REVIEW_DISPATCH_TOOLS` 的注释，步骤见 docs/USER-GUIDE.md）。
    // `subagent` 进得来靠的是它注册在继承层，不是 scope-local 豁免：profile 的全局 `delegation` 组把它注册进
    // 全局层，复核层 preset 自己也挂了一份在 preset 层（agent 的祖先层）。两层都在 `restrict` 点得到的范围里，
    // 所以 `inherited` 命中、名字写进 allow 才有效。反过来，注册在 agent 自己 scope 的工具才点不动——
    // `restrict` 碰到它们抛 `unknown global tool`，整个 allow 连坐失败，所以这份名单一个 own 名字都不写。
    const own = [...REVIEW_TOOLS]
    const allow = [...own, ...REVIEW_SESSION_TOOLS, ...SWARM_SESSION_TOOLS, ...TIMELINE_TOOLS]
      .filter(name => own.includes(name) || inherited(agent, name))
    binding.disposers.push(agent.ctx.tools.restrict({ allow }),
      agent.ctx.tools.guard(execution => noWait(execution, () => false, REVIEW_WAIT)))
    // 阶段三：批复者自己的审批工具。注册在本会话 scope（`registerSessionTool`），不进 REVIEW_TOOLS，
    // 所以静态税一行不变；它把三个结论写成结构化参数，代替「任何一次成功盖章都算答复」的猜法。
    if (reviewTicket) {
      const approvals = registerSessionTool(self, agent, binding)
      for (const tool of approvalTools({ swarm: host.swarm, role: 'review', sessionId: agent.id, ticketId: reviewTicket.id,
        store: host.store, wakeSeat: (seatId, requestId, text) => wakeSeat(self, seatId, requestId, text) })) approvals(tool)
    }
    return
  }
  if (!master && !ticket) {
    await limitSubagent(self, agent)
    // A top-level Session speaks for the person. Its approval of a ticket's next step is spoken, so it reaches the ticket
    // only through `orchestrator_authorize`; its RSI verdict reaches the maintenance surface only through
    // `orchestrator_rsi_review`. Sessions the worker spawned get either tool, as they decide nothing.
    // 这两个审批工具留在它自己的 scope：它不是本插件角色会话的一部分，`when` 不会放全局注册的它们给它。
    if (!agent.session.header.parentSession) {
      const speaking: SessionBinding = { disposers: [], tools: [] }
      self.bindings.set(agent, speaking)
      const register = registerSessionTool(self, agent, speaking)
      for (const tool of host.tools(agent)) {
        if (FRONT_SESSION_TOOLS.has(tool.name)) register(tool)
      }
    }
    return
  }
  // A reload decorates before Setup resolves (see `Runtime.initialize`): a worker's tool surface reads the
  // deployment, so leave it for the pass after setup rather than binding it to a failed attempt.
  if (ticket && !self.host.configured()) return
  const binding: SessionBinding = { disposers: [], tools: [], managed: true }
  self.bindings.set(agent, binding)
  self.retryHealth.restore(agent.id, agent.session.snapshotEvents())
  if (agent.status === 'idle') self.retryHealth.clear(agent.id)
  self.updateModelHealth()
  // Disable variable interpolation so literal ${{ ... }} expressions in team prompts are preserved.
  // 两段读一次同一个快照：环境、Policy、工作目录与提示词版本都是动态的，identity 与 policy 各读一次会拼出两份不同的东西。
  const promptCache = new WeakMap<object, { revision: number; current: Ticket | undefined; identity: string; policy: string }>()
  const promptOf = (context: { signal?: AbortSignal }) => {
    const cached = promptCache.get(context)
    if (cached) return cached
    const version = self.promptFor(agent, context.signal !== undefined)
    const current = ticket && host.store.tickets.get(ticket.id)
    const { identity, policy } = host.prompts.composeSections(version.config, master ? 'orchestrator' : 'worker',
      current ? host.environment(current) : undefined)
    const value = { revision: version.revision, current, identity, policy }
    promptCache.set(context, value)
    return value
  }
  // 身份段（我是谁、我管什么、我怎么说话）排在 persona（order 0）之后，手册段保持原名与原 order。
  // 2026-12-14：主会话原先带 complete —— 完整的只有这一段，别的 section 包括 persona 全被丢掉；拆段后它必须去掉，
  // 否则 identity 永远进不了主会话的提示词（两个 complete 还会让 assemble 直接抛错）。
  // 代价是 `runtime/voice` 从 replies 之后移到 role 之后；换来的正是「我怎么说话」进 order 100。每个 part 仍只出现一次。
  binding.disposers.push(
    agent.ctx.systemPrompt.section({ name: 'dsh-superagent-identity', order: 100, interpolate: false, text: context => {
      const { revision, identity } = promptOf(context)
      return `[dsh-superagent prompt revision ${revision}]\n${identity}`
    } }),
    agent.ctx.systemPrompt.section({ name: 'dsh-superagent-policy', order: 9999, interpolate: false, text: context => {
      const { policy, current } = promptOf(context)
      return `${policy}\n${current ? mandateInstructions(current.mandate) : ''}`
    } }),
  )
  // A recreated skill scope (e.g. after the skills service restarts) starts empty, so reset `binding.skills` before rebinding.
  const skillScope = agent.ctx.inject(['skills'], scope => {
    binding.scope = scope
    binding.skills = undefined
    self.bindSkills(binding, host.prompts.current())
  })
  // 宿主先 unwind agent 的 scope，再发 agent/disposed（dsh-agent 的 API catalog）：那时 inject 出来的 scope
  // 已经释放过，cordis 的 disposer 不再返回 Promise，直接 `.catch` 就抛 TypeError（reading 'catch'）。
  // Promise.resolve 把两条路收敛成同一个可记录的失败，真正的 reject 仍进 warn。
  binding.disposers.push(() => { void Promise.resolve(skillScope.dispose()).catch((error: unknown) => { self.ctx.logger.warn('dsh-superagent could not release a skill scope: %s', String(error)) }) })
  await skillScope
  // Bail out if the agent was disposed while awaiting the skill scope.
  if (self.bindings.get(agent) !== binding) return
  const register = registerTool(self, agent, binding)
  for (const tool of host.tools(agent, ticket)) register(tool)
  if (master) {
    // Keep only tools this host actually has, as the preset scope resolves them (`inherited`): `bash` is absent on
    // Windows, where `pwsh` is the shell, and DSH's restrict refuses names it cannot resolve. The orchestrator tools are
    // the ones this Session just registered: they named themselves there, so they come from `binding.tools` rather than
    // from a second copy of the list.
    const allow = [...MAIN_SESSION_TOOLS.filter(name => inherited(agent, name)), ...binding.tools]
    binding.disposers.push(agent.ctx.tools.restrict({ allow }),
      agent.ctx.tools.guard(execution => noWait(execution, () => self.routed(agent))))
    // 交流层的统一审批队列：同一个工具、同一份看板，主会话按 approval_id 批复任何工单的待批包。
    const approvals = registerSessionTool(self, agent, binding)
    for (const tool of approvalTools({ swarm: host.swarm, role: 'main', sessionId: agent.id, store: host.store,
      wakeSeat: (seatId, requestId, text) => wakeSeat(self, seatId, requestId, text) })) approvals(tool)
  } else {
    // An Executor Session keeps the profile's work tools it has, which DSH requires to be known, and the orchestrator
    // tools it registered; its own tools are not masked. A maintenance ticket has no review layer, so its Session is the
    // foreman of its own plan and gets Timeline's planning tools; ordinary executors and subagents do not.
    binding.disposers.push(...workOnly(self, agent, ticket!.id, binding.tools,
      ticket!.maintenance ? TIMELINE_TOOLS : []))
  }
}

/**
 * An executor: a subagent of a ticket's review layer, or of one of its own executors, which runs under DSH's `standard`
 * preset with the worker's permissions, gets the same work tools as the worker, and none once the ticket ended. Any other
 * agent is left as it is.
 */
export async function limitSubagent(self: SessionsToolingHost, agent: Agent): Promise<void> {
  let parent = agent.session.header.parentSession
  // 执行体挂在 review 会话（`review-<ticket>`）下面，review 会话再往上没有工单：上溯到第一个认得出工单的会话为止，
  // 最多 8 层防环。review 会话的 header 是空的，所以取 `parentSession` 时要连 header 一起可选。
  for (let depth = 0; parent !== undefined && depth < 8; depth++) {
    const ticketId = ticketOfSession(parent) ?? reviewOfSession(parent)
    if (ticketId !== undefined) {
      const stored = self.host.store.tickets.get(ticketId)
      if (stored) {
        const binding: SessionBinding = { disposers: workOnly(self, agent, ticketId), subagent: true, tools: [] }
        self.bindings.set(agent, binding)
        // 维修单没有 review 层，也不参与蜂群：它的子代理只是普通执行体。
        if (!stored.maintenance) await bindSeat(self, agent, binding, ticketId)
      }
      return
    }
    parent = self.ctx.agents.get(parent as SessionId)?.session.header?.parentSession
  }
}
/**
 * A seat of a swarm ticket: the three swarm tools and the `dsh-superagent-swarm` skill in its own Session scope, and
 * its seat registration on the board. They are registered here rather than on the plugin context so the static tax
 * of the review and worker rows does not move (see `tests/tax.spec.ts`); the skill's line is not counted because
 * `seatSkills` is not `bundledSkills`. A classic subagent (swarm off) keeps exactly the work tools.
 */
export async function bindSeat(self: SessionsToolingHost, agent: Agent, binding: SessionBinding, ticketId: string): Promise<void> {
  const settings = self.host.store.settings()
  if (!settings.executor.swarm) return
  const board = self.host.swarm.board(ticketId)
  /** Registers the seat's skill scope and three swarm tools in its own Session scope. */
  const registerSurface = (): void => {
    const skillScope = agent.ctx.inject(['skills'], scope => {
      scope.skills.register({ name: `${SKILL_PREFIX}swarm`, description: seatSkills.swarm.description,
        content: seatSkills.swarm.content, source: 'runtime',
        resourceBase: { kind: 'directory' as const, path: dirname(seatSkills.swarm.path) } })
    })
    // 同 install 的 skill scope：释放过的 scope 不再返回 Promise，见那里的注释。
    binding.disposers.push(() => { void Promise.resolve(skillScope.dispose()).catch((error: unknown) => { self.ctx.logger.warn('dsh-superagent could not release a seat skill scope: %s', String(error)) }) })
    const register = registerSessionTool(self, agent, binding)
    for (const tool of swarmTools({ swarm: self.host.swarm, ticketId, seatId: agent.id,
      seatAlive: seatId => self.ctx.agents.get(seatId as SessionId) !== undefined,
      wakeSeat: (seatId, requestId, text) => wakeSeat(self, seatId, requestId, text),
      askReview: (requestId, text) => askReview(self, ticketId, requestId, text),
      relayApproval: (requestId, text) => { if (text) self.relay(requestId, text) } })) register(tool)
  }
  // A reload decorates the same seat again: its registration is already on the board, and a busy one must not be
  // reset to idle by the decoration. Its model was pinned when it was registered, so a reload neither re-pins it nor
  // overrides a person's later choice.
  if (!board.state.seats[agent.id]) {
    // 先钉模型再登记：看板的 seat 事件写真实选中的 `provider/model`，不是只写模型名或 'default'；工具的可见性也
    // 晚于登记，等待 `swarm_board` 出现的调用方因此能读到已钉好的模型。逻辑名来自父会话的子代理目录
    // （`subagent` 的 name）；目录还没写入时由 observeSeatCatalog 在 catalog 事件到达后补上。
    const [model, name] = await Promise.all([
      seatModel(self, agent, settings),
      seatCatalogName(self, agent.session.header.parentSession, agent.id),
    ])
    const stamp = self.host.swarm.stamp(ticketId, agent.id, 'seat')
    self.host.swarm.append(ticketId, { ...stamp, kind: 'seat', seatId: agent.id, ...(name ? { name } : {}), model,
      role: 'builder', workspace: { kind: 'subdir', path: self.host.store.tickets.get(ticketId)?.execution?.directory ?? '' },
      tools: ['swarm_board', 'swarm_peer', 'swarm_ask'], state: 'idle' })
    registerSurface()
  } else {
    // A reload rebuilds the seat's tools before `ready` (`Runtime.initialize`): register the surface before awaiting
    // the route alignment, so a Session mid-turn sees its tools as soon as the new instance exists.
    registerSurface()
    // 重载/恢复时旧 seat 可能仍钉着已下架或已冷却的模型：发消息前对齐到当前链首位活模型。
    await alignExecutorRoute(self, agent)
    // 旧看板的席位没有逻辑名（升级前的 seat 事件）：从父会话的子代理目录补读一次，有就补一条同状态席位的 seat 事件。
    const existing = self.host.swarm.board(ticketId).state.seats[agent.id]
    if (existing && !existing.name) {
      const name = await seatCatalogName(self, agent.session.header.parentSession, agent.id)
      if (name) {
        self.host.swarm.append(ticketId, { ...self.host.swarm.stamp(ticketId, agent.id, 'seat'), kind: 'seat', seatId: existing.seatId,
          model: existing.model, role: existing.role, workspace: existing.workspace, tools: existing.tools, state: existing.state, name })
      }
    }
  }
}

/** 已有选择的 worker/review/seat 会话恢复前对齐：当前路由冷却或不在链里时切到首位活模型。 */
export async function alignExecutorRoute(self: SessionsToolingHost, agent: Agent): Promise<void> {
  const chain = modelChain(self.host.store.settings().executor)
  if (chain.length === 0) return
  const current = currentRouteLabel(agent)
  const allowed = new Set(chain.map(routeLabel))
  const cooldowns = readCooldowns(self.host.store, chain)
  if (current && allowed.has(current) && !cooldowns[current]) return
  const pick = await pickModel(self.ctx, chain, self.host.store)
  if (!pick.selection) return
  const target = { provider: pick.selection.provider, model: pick.selection.model,
    ...(pick.selection.reasoningEffort ? { reasoningEffort: String(pick.selection.reasoningEffort) } : {}) }
  if (current === routeLabel(target)) return
  try {
    const selected = await repinRoleModel(self.ctx, agent, target)
    self.ctx.logger.info('dsh-superagent: aligned %s from %s to %s before reuse', agent.id, current ?? '(none)', routeLabel(selected))
  } catch (error) {
    self.ctx.logger.warn('dsh-superagent: aligning %s before reuse failed: %s', agent.id, describeError(error))
  }
}

export function currentRouteLabel(agent: Agent): string | undefined {
  const events = agent.session.snapshotEvents()
  for (let index = events.length - 1; index !== -1; index--) {
    const event = events[index]!
    if (event.type === 'model/selection') {
      const data = event.data as { provider?: string; model?: string } | undefined
      if (data?.provider && data?.model) return routeLabel({ provider: data.provider, model: data.model })
    }
  }
  const header = agent.session.requestHeader()?.config
  return header?.provider && header?.model ? routeLabel(header) : undefined
}

/**
 * Pins the chain's live model on a newly registered seat and names it for the board (`provider/model`). A seat is a
 * subagent that would otherwise inherit its parent's route: the host records that route as a `model/selection` before
 * `agent/created`, so `initializeRoleModel`'s "leave an existing choice alone" guard would make the pin a no-op. The
 * pin therefore goes through `agent.model.select`, the host's own public entry (its Session controller uses it too),
 * which replaces the next step's choice. An exhausted chain is not silent: the seat is still registered (the board
 * must show it) as `unavailable`, with every reason logged for review to act on.
 */
export async function seatModel(self: SessionsToolingHost, agent: Agent, settings: Settings): Promise<string> {
  const chain = modelChain(settings.executor)
  if (chain.length === 0) return 'default'
  const pick = await pickModel(self.ctx, chain, self.host.store)
  if (!pick.selection) {
    self.ctx.logger.warn('dsh-superagent: no model of the executor chain is available for seat %s: %s', agent.id, chainStatus(chain, pick.failures))
    return 'unavailable'
  }
  const { provider, model } = pick.selection
  try {
    // The selection, not a request hook: the step's route is fixed before the `agent/request` waterfall.
    agent.model.select(pick.selection)
    await self.ctx.sessionPersistence.flush()
  } catch (error) {
    self.ctx.logger.warn('dsh-superagent: pinning a model on seat %s failed: %s', agent.id, describeError(error))
    return 'unavailable'
  }
  return `${provider}/${model}`
}
/** Wakes another seat of the same ticket; false when its Session is gone, which the board note still records. */
export async function wakeSeat(self: SessionsToolingHost, seatId: string, requestId: string, text: string): Promise<boolean> {
  const agent = self.ctx.agents.get(seatId as SessionId)
  if (!agent) return false
  try { await deliverSeat(self, agent, requestId, text); return true }
  catch (error) { self.ctx.logger.warn('dsh-superagent could not wake seat %s: %s', seatId, describeError(error)); return false }
}
/**
 * Delivers one message to a seat, the Session the review layer started with `subagent`.
 *
 * Such a Session is owned by DSH's subagent routing, and the Session controller refuses an ordinary prompt
 * to it (`session "<id>" is owned by subagent routing`, `@deepseek-ai/dsh-api-session-controller`). The
 * message therefore goes through the subagent tree's own messaging, addressed from the seat's live tree
 * root, which is exactly what the host's `send_message` tool does (`ctx.subagents.sendMessage`): a running
 * seat takes it at its next step, an idle one starts a turn with it. Every other Session keeps the ordinary
 * prompt and its ended-ticket and inbox checks.
 */
export async function deliverSeat(self: SessionsToolingHost, agent: Agent, requestId: string, text: string): Promise<void> {
  if (agent.session.header.origin !== 'subagent') {
    await self.prompt(agent.id, requestId, text, deliveryMode(agent.status))
    return
  }
  const subagents = self.ctx.get('subagents') as SubagentMessaging | undefined
  if (!subagents) throw new Error(`subagent Session ${agent.id} cannot be reached: the host composes no subagents service`)
  await subagents.sendMessage(subagents.rootOf(agent), agent.id, [{ type: 'text', text }], { signal: self.host.lifetime })
}
/** Hands an approval packet to the ticket's review layer; false when its Session is gone, leaving it on the board. */
export async function askReview(self: SessionsToolingHost, ticketId: string, requestId: string, text: string): Promise<boolean> {
  const sessionId = reviewSessionId(ticketId)
  const agent = self.ctx.agents.get(sessionId as SessionId)
  if (!agent) return false
  try { await self.prompt(sessionId, requestId, text, deliveryMode(agent.status)); return true }
  catch (error) { self.ctx.logger.warn('dsh-superagent could not hand an approval to review %s: %s', ticketId, describeError(error)); return false }
}

