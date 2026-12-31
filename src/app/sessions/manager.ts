/** Lifecycle, prompt/tool/skill decoration, message delivery, and budget retry tracking for orchestrator and worker DSH sessions. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import { scopeOf, scopeParentOf } from '@deepseek-ai/dsh-scope'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { dirname, resolve } from 'node:path'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { key, liveTicket, type Ticket } from '../../core/index.ts'
import { killJobs } from '../../executor/background.ts'
import { deliveryMode, reviewOfSession, reviewSessionId, ticketOfSession, workerSessionId } from '../../executor/dsh.ts'
import { AgentDelivery, messageId, type DeliveryPlace } from '../delivery.ts'
import { endLeftoverAssignments } from '../migration.ts'
import { modelChain, ModelChainExhausted, pickModel } from '../model-chain.ts'
import { RetryHealth } from '../retry-health.ts'
import { initializeRoleModel, hasRoleSelection } from '../role-models.ts'
import { bundledSkills } from '../skill-files.ts'
import { renderNotice } from '../notices.ts'
import { SKILL_PREFIX, type PromptVersion } from '../prompts.ts'
import type { RoleModel, Settings } from '../../policy.ts'
import { DEFAULT_MAIN_SESSION_TITLE, maintenancePreset } from '../../policy.ts'
import { KV } from '../../kv.ts'
import type { Tool } from '../tools/tool.ts'
import {
  LEGACY_MAIN_SESSION_TITLE,
  REVIEW_PRESET,
  ROUTER_PRESET,
  WORKER_PRESET,
  describeError,
  samePath,
  workspacePath,
  upsertTicketFolderIndex,
  type MainPresetMigration,
  type MainSessionPreset,
  type PresetRegistry,
  type SessionBinding,
  type SessionTitles,
  type SessionsHost,
  type TicketFolderEntry,
} from './shared.ts'
import {
  alignExecutorRoute,
  decorateSession,
  deliverSeat as deliverSeatToAgent,
  observeSeatCatalog,
} from './tooling.ts'

/**
 * Creates and decorates orchestrator and worker DSH `Agent` sessions with role models, system prompt sections from `Prompts`, runtime skills, and restricted tool sets.
 * `Runtime`, `DshExecutor`, `MasterAssessor`, `Settings`, and management routes/tools use it to ensure sessions, deliver deduplicated messages via `AgentDelivery`, and process ordered `relay` and `notice` effects.
 * Feeds session events into `RetryHealth` to report model budget waits on the `models` `HealthEntry`, and durably records which prompt revisions each session has worked under in `Store` (`KV.sessions.prompts`) to authorize prompt version reads.
 */
export class Sessions {
  private readonly agentDelivery: AgentDelivery
  /** Decorated agents mapped to their registered disposers and skill scope until the agent is disposed or `Sessions.dispose()` runs. */
  readonly bindings = new Map<Agent, SessionBinding>()
  /** Each decorated Session's tools by name, so a call of a name registered on the plugin context runs the caller's own definition. */
  readonly toolInstances = new Map<Agent, Map<string, Tool>>()
  /** The names already registered on the plugin context: a name is one registration for the whole profile, which `when` admits per Session. */
  readonly registered = new Set<string>()
  readonly retryHealth = new RetryHealth()
  readonly ctx: Context
  /** Registers ordered `relay`, `notice` and `front` effect handlers that deliver to the main Session or the front hall. */
  constructor(readonly host: SessionsHost) {
    this.ctx = host.context
    this.agentDelivery = new AgentDelivery(host.context)
    // Deliver relays and notices to the main Session in the order they were queued. A relay picks its inbox by the
    // main Session's status (`deliveryMode`): a running Session takes a steer, while a followup certainly wakes an
    // idle one (the host reports maintenance as idle too). The one exception keeps the queue order: the host claims
    // every next-step input before one next-turn message, so while an earlier relay still waits in next-turn the next
    // relay queues even into a running Session, or the later steer would be consumed first.
    host.effects.handle('relay', ({ text }, requestId) => {
      const agent = this.ctx.agents.get(host.masterId as SessionId)
      return this.prompt(host.masterId, requestId, text,
        agent && this.agentDelivery.pendingRelay(agent) ? 'queue' : deliveryMode(agent?.status))
    }, { ordered: true })
    host.effects.handle('notice', ({ value, summary }, name) => this.inject(name, value, summary), { ordered: true })
    // The RSI review package goes to the front-hall conversation the payload names: the target travels with the row, so a
    // retry after a restart still reaches it even if the Session source's reply target changed meanwhile.
    host.effects.handle('front', ({ sessionId, text }, requestId) => {
      const agent = this.ctx.agents.get(sessionId as SessionId)
      return this.prompt(sessionId, requestId, text, deliveryMode(agent?.status))
    }, { ordered: true })
  }
  /** Subscribes to host agent and session events so newly created sessions are decorated and model-budget retries are reflected in health. Call once at startup. */
  install(): void {
    const ctx = this.ctx
    ctx.on('agent/disposed', ({ agent }) => {
      this.release(agent)
      this.retryHealth.clear(agent.id); this.updateModelHealth()
    })
    ctx.on('session/event', (session, event) => {
      const seen = event as { type?: string; data?: unknown }
      if (seen.type === 'subagent/catalog') observeSeatCatalog(this.host, session.id, seen.data)
      const agent = ctx.agents.get(session.id)
      const binding = agent && agent.session === session ? this.bindings.get(agent) : undefined
      if (!agent || !binding || binding.subagent) return
      this.retryHealth.observe(agent.id, event)
      this.updateModelHealth()
    })
    ctx.on('agent/created', async ({ agent }) => { await decorateSession(this, agent); return undefined })
    // A reload of this plugin releases every binding above and re-runs `install`, but the Sessions already open never
    // fire `agent/created` again: decorate them here so their tools come back without waiting for a turn boundary.
    // The pass may run before Setup resolves (see `Runtime.initialize`); `decorateOpen` is repeated after it.
    this.decorateOpen()
    // Opening a Session in DSH's Web UI before its first turn may select the default preset for it: select ours again. After
    // its first turn DSH refuses any selection, which leaves it as it is.
    ctx.inject(['agentPresets'], child => {
      child.on('agent-preset/selected', (sessionId, preset) => {
        const ticketId = ticketOfSession(sessionId), reviewTicketId = reviewOfSession(sessionId)
        const agent = ctx.agents.get(sessionId as SessionId)
        // 三个角色各有各的 preset：worker 跑 worker preset（维修单钉在维修 agent 的预设上，2026-12-06 主人定案），
        // review 跑自己的 review preset（2026-12-11：它要的是「读交付物 + 跑复核命令 + 那几个 orchestrator 工具」的窄面，
        // 不要 speaking preset 的人格、世界书与卡片组件），主会话跑 router preset。
        // 缺了 review 这一支，Web UI 给 review 会话选中的默认 speaking preset 会原样留下——2026-11-15 就是这么把
        // worldbook/genui 塞进 review、又让门阀找不到 web_search 的。
        const ours = sessionId === this.host.masterId
          ? ROUTER_PRESET
          : ticketId && this.host.store.tickets.get(ticketId)
            ? this.host.store.tickets.get(ticketId)!.maintenance ? maintenancePreset() : WORKER_PRESET
            : reviewTicketId && this.host.store.tickets.get(reviewTicketId)
              ? REVIEW_PRESET
              : undefined
        if (!ours || preset === ours || !agent) return
        const presets = child.get('agentPresets') as { select(agent: Agent, preset: string): Promise<string> }
        presets.select(agent, ours).catch(() => {})
      })
    })
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle' && !this.host.closing()) { this.retryHealth.clear(agent.id); this.updateModelHealth() }
      // A Session that ran before this plugin was this version never saw `agent/created`, so decorate it here on a turn
      // boundary: an updated plugin then reaches open Sessions without restarting the host or reopening them.
      if (!this.bindings.has(agent)) this.decorateLater(agent)
    })
  }
  /**
   * Decorates every live Session the current bindings do not cover. `install` runs it before Setup resolves, so the
   * Sessions whose surface reads the deployment (workers) are completed by the pass `Runtime.initialize` makes after it.
   */
  decorateOpen(): void {
    // DSH 的 agents 服务在真实宿主上是 AgentService（有 list），测试夹具用 Map（没有）：两种形态都要能装。
    const known = (this.ctx.agents as { list?: () => Iterable<Agent> }).list?.() ?? []
    for (const agent of known) {
      if (!this.bindings.has(agent)) this.decorateLater(agent)
    }
  }
  /**
   * Decorates `agent` in the background. A failure releases what the attempt registered and is logged: the binding is
   * never left half-made, which would keep `decorate` from retrying at the next turn boundary.
   */
  private decorateLater(agent: Agent): void {
    void decorateSession(this, agent).catch((error: unknown) => {
      this.release(agent)
      this.ctx.logger.warn('dsh-superagent could not decorate Session %s: %s', agent.id, describeError(error))
    })
  }
  /**
   * Resolves or creates session `id` in workspace `cwd`, initializes its role model, decorates it with prompts/skills/tools,
   * sets `danger-full-access` permissions, and renames it to `title`. A Session whose ticket has ended is refused before
   * `restore`: a late `ensure` must neither unarchive it — which would flash the finished ticket back into the sidebar —
   * nor create an empty one for a ticket that is over. The judgment lives here once, for both the restore path and the
   * missing-log path; a ticket still open behaves exactly as before.
   */
  async ensure(id: string, cwd: string, title: string, role: 'orchestrator' | 'worker' | 'reviewer', createDirectory = true): Promise<Agent> {
    const ctx = this.ctx
    // 2026-11-29：结束门禁先于 restore，迟到的 ensure 不再先解除归档再在末尾补回，侧栏不会闪回。
    if (this.ticketForSession(id)?.ended) throw new Error(`Session ${id} belongs to an ended ticket; not restoring it`)
    // 2026-11-17：工单的目录可能还不存在。launch 的 prepare 步骤会建它，但 review 会话在 prepare 之前就
    // ensure——而 DSH 的 session create 会 realpath 工作区目录，目录不在就 ENOENT，两个每日调研工单
    // （agi-papers-1117、daily-research-1117）因此卡了 9 次重试。这里把目录建出来；调用方传
    // `createDirectory = false` 时交给 launch 的 prepare 命令建（那是它的语义：目录已存在算已准备，
    // 见 executor/dsh.ts 的 prepareDirectory）。本机没有 prepare 命令，所以 review 永远走建目录这条路。
    if (cwd && createDirectory) await mkdir(cwd, { recursive: true })
    // A resumed ticket's first wake reaches this before anything else runs: put back what `archiveTicket` took away,
    // or the archive gate refuses the wake and the ticket's worker never starts.
    const restoredBySystem = await this.restore(id, cwd)
    try {
      // 只在**新建** Workspace 时置顶：`create` 对已有记录不改顺序，review/master/state 目录的注册不应被 ensure 顶掉
      // （2026-12-06 复核）。锚点 = 首个非自己的注册；`insertBefore` 插到它之前。
      const existed = typeof ctx.workspaceRegistry.list === 'function'
        && ctx.workspaceRegistry.list().some(item => samePath(workspacePath(ctx.workspaceRegistry, item), cwd))
      const workspace = await ctx.workspaceRegistry.create(cwd)
      if (!existed) {
        const anchor = typeof ctx.workspaceRegistry.list === 'function'
          ? ctx.workspaceRegistry.list().map((item: { id: string }) => item.id).find(id => id !== workspace.id)
          : undefined
        await ctx.workspaceRegistry.insertBefore(workspace.id, anchor as never)
      }
      let result = await ctx.sessionController.resolveAgent(id as SessionId)
      let created = false
      if ('error' in result && result.error.code === 'session/not-found') {
        // A Session keeps the preset it was created with, one of the bundle's own (cordis.patch.yml): the worker preset for
        // a worker, the repair agent's preset for a maintenance ticket (configured maintenance preset id), the review preset
        // for a review layer, and the router preset for the main Session.
        await ctx.sessionController.create({ sessionId: id as SessionId, workspaceId: workspace.id,
          agentPreset: role === 'worker'
            ? (this.ticketForSession(id)?.maintenance ? maintenancePreset() : WORKER_PRESET)
            : role === 'reviewer' ? REVIEW_PRESET : ROUTER_PRESET })
        created = true
        result = await ctx.sessionController.resolveAgent(id as SessionId)
      }
      if ('error' in result) throw result.error
      const settings = this.host.store.settings()
      // 主会话（orchestrator/router）与评估器仍用 `eval.model` 单值；executor 的角色只在会话还没有自己的选择时
      // 从兜底链上取活模型并钉住。已有选择的会话保持原选择，不因链冷却或解析失败被拒绝恢复（判据同 initializeRoleModel）。
      const existing = role !== 'orchestrator' && hasRoleSelection(result.agent)
      const roleModel = role === 'orchestrator' ? settings.eval.model
        : existing ? null : await this.executorModel(settings)
      await initializeRoleModel(ctx, result.agent, roleModel)
      // 坏路由校验：重载/唤醒恢复的 worker/review 若仍钉着已冷却或已不在当前链的模型，发消息前先对齐到新链首位活模型。
      if (existing) await alignExecutorRoute(this, result.agent)
      await decorateSession(this, result.agent)
      ctx.permissionPresets.set(result.agent.session, 'danger-full-access')
      await this.name(result.agent, title, created)
      // 工单可能在 ensure 期间结束。迟到的 ensure 不能把它的 Session 留在未归档状态：恢复与 resolve/decorate 已经
      // 做完，这里按工单幂等归档回去；工单还开着时 `putBack` 什么也不做，resume 的合法恢复照旧。
      // 仅当本次 restore() 确实做了系统 unarchive 时才强制放回；否则尊重用户手动 unarchive（7cef2475 scope-5）。
      await this.putBack(id, restoredBySystem ? { preserveUnarchived: false } : undefined)
      return result.agent
    } catch (error) {
      // 恢复之后才失败（工单也可能在 ensure 期间结束）：同样把归档放回，原错误照旧抛出。
      return this.putBackThenThrow(id, error, restoredBySystem ? { preserveUnarchived: false } : undefined)
    }
  }
  /**
   * The model a worker or review Session starts on: the first live entry of the executor chain. Called only for a
   * Session with no model choice of its own (see `ensure`). An empty chain keeps the host inheritance of earlier
   * versions (no model configured); an exhausted one fails with the whole chain and every reason instead of quietly
   * falling back to the host's default model.
   */
  private async executorModel(settings: Settings): Promise<RoleModel | null> {
    const chain = modelChain(settings.executor)
    if (chain.length === 0) return null
    const pick = await pickModel(this.ctx, chain, this.host.store)
    if (!pick.selection) throw new ModelChainExhausted(chain, pick.failures)
    const { provider, model, reasoningEffort } = pick.selection
    return { provider, model, ...(reasoningEffort ? { reasoningEffort: String(reasoningEffort) } : {}) }
  }

  /**
   * Names `agent` `title` only when it has no name worth keeping: this call created it, its title is missing or blank,
   * or it is the main Session still wearing a known built-in default. Any other title stays, hand-written or generated: a
   * start or hot reload re-runs `ensure` for Sessions that already exist and must never overwrite a name (2026-12-22: the
   * orchestrator Session was renamed back to its default on every start and reload). The neutral public default is also
   * migrated only when the configured target title differs, so a settings-driven restore (e.g. local private override) can
   * take effect without touching a genuinely hand-renamed Session. Without the host's `sessionTitle` service the current
   * title cannot be read, so only a new Session is named and an existing one is left alone. The rename goes through the
   * Session controller, which appends the `user` title and pins it.
   */
  private async name(agent: Agent, title: string, created: boolean): Promise<void> {
    if (!created) {
      const titles = this.ctx.get('sessionTitle') as SessionTitles | undefined
      if (!titles) return
      const current = titles.get(agent.session)?.title
      const blank = current === undefined || current.trim() === ''
      const legacy = agent.id === this.host.masterId && current === LEGACY_MAIN_SESSION_TITLE
      const neutralDefault = agent.id === this.host.masterId && current === DEFAULT_MAIN_SESSION_TITLE && title !== current
      if (!blank && !legacy && !neutralDefault) return
    }
    await this.ctx.sessionController.rename({ sessionId: agent.id as SessionId, title })
  }
  /** The Sessions a ticket works through: its review layer's and its worker's, in that order. */
  private static ticketSessions(ticketId: string): readonly string[] {
    return [reviewSessionId(ticketId), workerSessionId(ticketId)]
  }
  /**
   * The Sessions that count as a ticket's executors: its worker, its review layer, and the swarm's seats in board order.
   * The one definition the Executor's hold release and the maintenance dead-hold probe share; the Executor kept a
   * private copy of exactly this list before.
   */
  executorSessions(ticketId: string): string[] {
    return [workerSessionId(ticketId), reviewSessionId(ticketId), ...this.host.swarm.board(ticketId).state.seatOrder]
  }
  /**
   * The Session ids whose agent is alive and running now (`status === 'running'`), read from DSH's agent table, which
   * survives a reload even when this plugin's memory does not. A host that cannot list its table answers for `among`
   * only (the ids the caller asks about), or `undefined` without it: a caller must keep its former judgement then,
   * never read the miss as "no Session is alive".
   */
  liveSessions(among?: Iterable<string>): ReadonlySet<string> | undefined {
    const agents = this.ctx.get('agents') as { list?: () => Iterable<Agent>; get?: (id: SessionId) => Agent | undefined } | undefined
    if (!agents) return undefined
    const live = new Set<string>()
    if (agents.list) {
      for (const agent of agents.list()) if (agent.status === 'running') live.add(agent.id)
      return live
    }
    if (!among) return undefined
    for (const id of among) if (agents.get?.(id as SessionId)?.status === 'running') live.add(id)
    return live
  }
  /**
   * 注册记录里属于本单的 review/worker 会话若不在归档集合里，说明用户 unarchive 过它：注册整条保留，不重归档、不删
   * （2026-12-06 的门禁，d87b4138 / 6754d6f；2026-12-27 恢复，并把「必须都在归档集合」收窄到本单的 review/worker）。
   * seat/子分身会话从不由 `archiveTicket` 归档，永远不在集合里，所以不参与这条门禁、不阻塞删除。
   */
  private keepsUnarchivedOwn(accounted: readonly SessionId[], ticketId: string, archived: ReadonlySet<string>): boolean {
    return accounted.some((id) => {
      const name = String(id)
      return (reviewOfSession(name) === ticketId || ticketOfSession(name) === ticketId) && !archived.has(name)
    })
  }
  /**
   * Archive a ticket's Sessions when it ends and drop the Workspace registration that grouped them: the sidebar sheds
   * a finished ticket entirely, while its logs, its directory, and its archive-set membership stay intact. Ending must
   * never delete a Session log — a resumed ticket still needs the conversation it was working on — and dropping a
   * Workspace registration never deletes its directory or Sessions either (see dsh-workspace's `delete`). A Session
   * the ticket never launched has none to archive, and archiving one already archived writes nothing: the end path may
   * run more than once without harm.
   *
   * A failure lands on the `archive` health entry: swallowed, it looks exactly like a finished ticket that stays in the
   * sidebar, with no clue why (2026-11-27).
   *
   * Each Session's live shell jobs are collected before it is archived (2026-12-01): the host's own stop for an archived
   * Session kills them without a waiter, and the settlement it then announces is delivered into a Session the archive gate
   * refuses, which ends as an empty `blocked` turn.
   */
  async archiveTicket(ticketId: string, directory?: string, options?: { preserveUnarchived?: boolean }): Promise<void> {
    const registry = this.ctx.workspaceRegistry
    // A fixture registry may lack the archive surface: the sidebar shift is best-effort there.
    if (typeof registry.archiveSession !== 'function' || typeof registry.list !== 'function') return
    // `Workspace.sessionIds` hides every Session whose stored header no longer names the Workspace's path, so matching
    // on it alone leaks the registration of a finished ticket. The ticket's own directory closes that gap, and
    // ownership is read from the record's unfiltered list: a registration still naming any other Session (the main
    // Session's folder, a shared worktree) must outlive this end, even when that Session's header stops resolving and
    // hides it from the getter. An archived Session keeps its slot for a resume anyway.
    // 2026-12-24（工单 b6082fa28e53）：归属只认 `executorSessions` 一处定义。旧判据取 `Sessions.ticketSessions`
    // （只有 review 与 worker），而注册的 record 还会粘上本单的 seat/子分身会话——它们按目录附着进注册——于是
    // `raw.every(id => mine.has(id))` 永不成立，结案的注册留在侧栏；可见会话全被归档或被 getter 过滤后，侧栏里
    // 就只剩一个空文件夹。seat 会话也从不进归档集合，启动清理的旧判据同样兜不住，所以两条路径必须同口径。
    type Registration = { path?: string, defaultEnvironmentId?: string, sessionIds: readonly SessionId[], record?: { sessionIds?: readonly SessionId[] } }
    const mine = new Set<string>(this.executorSessions(ticketId))
    const target = directory ? resolve(directory) : undefined
    /** The Sessions the registration's record accounts, or `undefined` when it exposes no record to judge ownership by. */
    const accounted = (item: Registration): readonly SessionId[] | undefined => item.record?.sessionIds
    // 归档集合按需读：结案路径在归档完一个 Session 之后才判归属，快照会把刚归档的那个当成「用户 unarchive 过」。
    const stillArchived = (): ReadonlySet<string> =>
      new Set<string>((registry as { archivedSessionIds?: readonly string[] }).archivedSessionIds ?? [])
    // 2026-12-27（548b75d5 / 7cef2475 scope-5）：归档前快照 + 每 session 的 archiveSeen 持久化标记。
    // - `seen` 只在 archiveTicket() 成功归档/确认 never launched 时置位；系统 restore()/prompt() 真正 unarchive 时清除；
    //   用户手动 unarchive 不走系统 unarchive 路径，故 marker 保留。
    // - 因此 `seen && !in archivedBefore` 精确表示“先前已归档、现在不在归档集合、且不是系统 restore 清掉的”= 用户 unarchive（含混合态与全 unarchive）。
    // - `!seen && !in archivedBefore` 表示“首次归档/never launched”或“系统 restore 后的正常再归档”=> 必须照常归档。
    // 仅在 gone（成功归档 / WorkspaceUnknownSessionError）时写 archiveSeen；失败不写，允许下次重试；已归档 no-op 也会补写（自愈）。
    // `preserveUnarchived: false` 供 putBack() 在“本次流程确实由系统 unarchive（restore/send）”时强制放回，
    // 纠正系统迟到 restore/unarchive 的竞态；默认（外部/重入调用）尊重用户 unarchive（2026-12-06 门禁）。
    const preserveUnarchived = options?.preserveUnarchived !== false
    const sessions = Sessions.ticketSessions(ticketId)
    const archivedBefore = stillArchived()
    const seen = (id: string): boolean => this.host.store.get(KV.sessions.archiveSeen(id)) === true
    const userUnarchived = (id: string): boolean => preserveUnarchived && !archivedBefore.has(id) && seen(id)
    const failures: string[] = []
    for (const id of sessions) {
      // 2026-12-06 门禁：本单 review/worker 被用户 unarchive 时（混合态，或先前已归档后全量 unarchive），不重归档、不因此删注册。
      // 先于 archiveSession 判定，否则 archiveSession 会把它塞回归档集合，让 keepsUnarchivedOwn 看不到 unarchive 状态。
      if (userUnarchived(id)) continue
      // A Session whose archive failed keeps its registration: it still shows, and dropping its group would orphan it.
      // A Session the ticket never launched has no log to archive (the registry refuses an unknown id), which is the
      // expected end path for a maintenance record and never accounts a registration.
      let gone = false
      // 2026-12-01：先收尾这个 Session 的 shell job，再归档。`stopActivity` 派发的 `workspace/session-stop` 由 DSH 的
      // job 准入（`@deepseek-ai/dsh-jobs` 的 archive-admission）直接 kill，没有 waiter 在等，settle 就带着
      // `awaited: false` 出去，`dsh-tool-jobs` 当它是「没人收的完成」投进这个 Session：归档门禁把这一轮拒成
      // `blocked`，于是每次工单结束都多出一个 0 step 的空轮（两次实测：turn 3 / turn 6，seq 641-645）。
      // `killJobs` 先挂 wait 再 kill（见 executor/background.ts），settle 被这次 wait 收走，通知不再投递；
      // 归档时已经没有在跑的 job，宿主那一路也就杀不到东西。review Session 的 job 只有这里收得住——
      // stopWork 只管 worker 那一侧。
      await killJobs(this.ctx, id, 'The ticket ended')
        .catch(error => { this.ctx.logger.warn('dsh-superagent: collecting the background jobs of %s failed: %s', id, describeError(error)) })
      try {
        await registry.archiveSession(id as SessionId, { stopActivity: true })
        gone = true
      } catch (error) {
        if ((error as { name?: unknown } | undefined)?.name === 'WorkspaceUnknownSessionError') gone = true
        else failures.push(`${id}: ${describeError(error)}`)
      }
      // 只在 gone（成功归档 / 确认 never launched）时记录 archiveSeen；失败不记录以便下次重试。已归档 no-op 也会补写（自愈崩溃窗口）。
      if (gone) this.host.store.set(KV.sessions.archiveSeen(id), true)
      if (!gone) continue
      try {
        const owning = registry.list().filter((item: Registration) => {
          const raw = accounted(item)
          if (raw === undefined || !raw.every(accountedId => mine.has(accountedId))) return false
          if (!(raw.includes(id as SessionId) || (target !== undefined && samePath(workspacePath(registry, item), target)))) return false
          // 2026-12-27：本单的 review/worker 会话被用户 unarchive 过（不在归档集合里）时，注册整条保留，与 prune 同口径。
          return !this.keepsUnarchivedOwn(raw, ticketId, stillArchived())
        })
        for (const workspace of owning) await registry.delete(workspace.id)
      } catch (error) { failures.push(`${id}: ${describeError(error)}`) }
    }
    for (const failure of failures) this.ctx.logger.warn('dsh-superagent: ticket %s could not be fully archived: %s', ticketId, failure)
    this.host.archiveHealth.set(failures.length
      ? { state: 'error', detail: `Ticket ${ticketId}: ${failures.join('; ')}` }
      : { state: 'ready', detail: 'Archived Sessions when tickets ended' })
    await this.recordEndedTicket(ticketId, directory)
  }
  /** 把这张工单的追溯条目 upsert 进索引；目录已不在时记 `missingDirectory: true`，条目仍可查。 */
  private async recordEndedTicket(ticketId: string, directory: string | undefined): Promise<void> {
    const ticket = this.host.store.tickets.get(ticketId)
    if (!ticket) return
    await this.recordEndedTickets([ticket], directory)
      .catch((error: unknown) => { this.ctx.logger.warn('dsh-superagent: recording ticket %s in the folder index failed: %s', ticketId, describeError(error)) })
  }
  /** 批量 upsert 索引，判据与离线脚本一致：目录不存在（或只有目录名）时 `missingDirectory: true`。 */
  private async recordEndedTickets(tickets: readonly Ticket[], directory?: string): Promise<void> {
    const entries: TicketFolderEntry[] = tickets.map((ticket) => {
      const folder = directory ?? ticket.execution?.directory ?? null
      return { ticketId: ticket.id, title: ticket.title ?? null, directory: folder,
        outcome: ticket.ended?.outcome ?? null, missingDirectory: folder === null || !existsSync(folder),
        at: new Date().toISOString() }
    })
    await upsertTicketFolderIndex(this.host.stateDir, entries)
  }
  /**
   * 启动时清掉已结束工单残留的工作区注册（2026-12-06 复核；2026-12-24 改判据），并把每张结束工单 upsert 进索引。
   * 判据与 `archiveTicket` 同一处：注册记录里**未过滤**的 `record.sessionIds` 全部属于同一张已结束工单的执行体
   * （`executorSessions`：worker、review 与蜂群 seat）才删；含任何别人的会话（用户自己的会话、主会话目录、
   * 共享 worktree）一律保留。删除依据是会话归属而不是路径——路径只做空注册的兜底（与结束工单目录同路径）。
   *
   * 2026-12-24（工单 b6082fa28e53）：旧判据要求每个会话都在 `archivedSessionIds` 里、且名字匹配
   * `review|worker-<32hex>`。`archiveTicket` 只归档 review 与 worker，seat 会话永远进不了归档集合，而注册
   * record 又会被 seat 会话粘住，两条旧判据互相兜不住：这类注册既不在结案路径被删，也熬过每次启动，侧栏留下
   * 一个可见会话为空的文件夹。可见与否因此不再是判据的一部分：归属已结束工单就删。
   * 2026-12-27（恢复 2026-12-06 的门禁，d87b4138 / 6754d6f）：归档集合这一条只对本单的 review/worker 生效——
   * 它们不在集合里就是用户 unarchive 过，注册整条保留；seat/子分身不要求进集合，不阻塞删除（见 `keepsUnarchivedOwn`）。
   */
  async pruneEndedRegistrations(): Promise<number> {
    const registry = this.ctx.workspaceRegistry
    const records = this.host.store.tickets.list()
    const ended = records.filter(ticket => ticket.ended !== undefined)
    const live = records.filter(ticket => ticket.ended === undefined)
    let removed = 0
    if (typeof registry.list === 'function' && typeof registry.delete === 'function') {
      const folderOf = (tickets: readonly Ticket[]): string[] => tickets
        .map(ticket => ticket.execution?.directory)
        .filter((directory): directory is string => typeof directory === 'string')
      const liveDirs = folderOf(live)
      const endedDirs = folderOf(ended)
      // 启动清理不归档任何会话：一次快照即可。
      const stillArchived = new Set<string>((registry as { archivedSessionIds?: readonly string[] }).archivedSessionIds ?? [])
      const endedById = new Map(ended.map(ticket => [ticket.id, ticket]))
      // 执行体会话集合按工单缓存：seat 会话的名字里没有工单 id，只能问看板要，这里对每张工单最多问一次。
      const executors = new Map<string, Set<string>>()
      const executorsOf = (ticketId: string): Set<string> => {
        let known = executors.get(ticketId)
        if (!known) { known = new Set(this.executorSessions(ticketId)); executors.set(ticketId, known) }
        return known
      }
      /**
       * 记录里全部会话都属同一张已结束工单的执行体时返回那张工单，否则 `undefined`。
       * 候选工单从两处取：会话名里的工单 id（`review-`/`worker-`），以及与注册同路径的结束工单目录；
       * seat 会话本身认不出工单，靠这两条候选把它带回自己那张单。
       */
      const owner = (accounted: readonly SessionId[], path: string | undefined): Ticket | undefined => {
        const candidates = new Set<string>()
        for (const id of accounted) {
          const ticketId = reviewOfSession(String(id)) ?? ticketOfSession(String(id))
          if (ticketId !== undefined && endedById.has(ticketId)) candidates.add(ticketId)
        }
        if (path !== undefined) {
          for (const ticket of ended) {
            const directory = ticket.execution?.directory
            if (directory !== undefined && samePath(directory, path)) candidates.add(ticket.id)
          }
        }
        for (const ticketId of candidates) {
          if (accounted.every(id => executorsOf(ticketId).has(String(id)))) return endedById.get(ticketId)
        }
        return undefined
      }
      for (const item of registry.list() as { id: string, path?: string, defaultEnvironmentId?: string, record?: { sessionIds?: readonly SessionId[] } }[]) {
        const itemPath = workspacePath(registry, item)
        if (itemPath !== undefined && liveDirs.some(directory => samePath(directory, itemPath))) continue
        const accounted = item.record?.sessionIds ?? []
        // 空注册没有会话可判归属：只剩路径这一条兜底，要求与某张结束工单的目录同路径。
        if (accounted.length === 0) {
          if (itemPath === undefined || !endedDirs.some(directory => samePath(directory, itemPath))) continue
        } else {
          const owning = owner(accounted, itemPath)
          if (owning === undefined) continue
          // 2026-12-27：用户 unarchive 过的本单 review/worker 会话让注册整条保留（2026-12-06 的门禁，收窄到 review/worker）。
          if (this.keepsUnarchivedOwn(accounted, owning.id, stillArchived)) continue
        }
        try { await registry.delete(item.id as never); removed += 1 } catch (error) {
          this.ctx.logger.warn('dsh-superagent: dropping the registration of an ended ticket failed: %s', describeError(error))
        }
      }
    }
    // 索引只有这一份：启动时把所有结束工单写成 upsert 结果，离线脚本只读检查，不再维护第二套判据。
    await this.recordEndedTickets(ended)
      .catch((error: unknown) => { this.ctx.logger.warn('dsh-superagent: recording the ended tickets in the folder index failed: %s', describeError(error)) })
    return removed
  }

  /**
   * Ends the unfinished Assignments of ended tickets whose executor Sessions are all archived or gone (see
   * `endLeftoverAssignments`): 2026-11-29's manual clearing wrote the ticket ends without ending their Assignments, and the
   * `session.leftover-archive` probe keeps reporting them. Runs at startup next to `pruneEndedRegistrations`; a Session a
   * person unarchived, or one still live, keeps its ticket's warning. Returns the tickets it changed.
   */
  async settleLeftoverAssignments(): Promise<string[]> {
    const registry = this.ctx.workspaceRegistry
    const archived = new Set<string>((registry as { archivedSessionIds?: readonly string[] }).archivedSessionIds ?? [])
    const live = this.liveSessions()
    // Without the live set no Session can be proved not to be running: keep every warning.
    if (!live) return []
    const open = this.ctx.get('sessions') as { get?: (id: SessionId) => unknown } | undefined
    let stored: Set<string> | undefined
    const exists = async (id: string): Promise<boolean> => {
      if (open?.get?.(id as SessionId) !== undefined) return true
      stored ??= new Set((await this.ctx.sessionPersistence.list()).map(snapshot => String(snapshot.header.id)))
      return stored.has(id)
    }
    return endLeftoverAssignments(this.host.store, { sessionsOf: ticketId => this.executorSessions(ticketId), archived, live, exists })
  }

  /**
   * Puts back what a late resume took out of the archive when its ticket has already ended: `archiveTicket` leaves an
   * archived Session as it is, so running this twice costs nothing, while a ticket that is still live keeps its
   * resume. This is the one rollback implementation: `Runtime.wakeReview` and this class' own `prompt` and `ensure`
   * call it instead of carrying their own copy (2026-11-29: a delivery or a late `ensure` that lost the race with the
   * end left the finished ticket back in the sidebar).
   */
  async putBack(sessionId: string, options?: { preserveUnarchived?: boolean }): Promise<void> {
    const ticket = this.ticketForSession(sessionId)
    if (!ticket?.ended) return
    // 默认 preserveUnarchived:true（尊重用户手动 unarchive，2026-12-06 门禁）；只有“本次流程确实由系统 unarchive（restore/send）”
    // 的纠偏调用才显式传 false，避免迟到 putBack 把用户手动 unarchive 的已结束工单会话重新归档（7cef2475 scope-5 张力收敛）。
    await this.archiveTicket(ticket.id, ticket.execution?.directory, options)
  }
  /**
   * `putBack` for a path that must rethrow its own `error`: a rollback that fails is logged rather than raised in its
   * place, so the caller still sees why its delivery or `ensure` failed.
   */
  private async putBackThenThrow(sessionId: string, error: unknown, options?: { preserveUnarchived?: boolean }): Promise<never> {
    try { await this.putBack(sessionId, options) } catch (putBackError) {
      this.ctx.logger.warn('dsh-superagent: putting the archive of %s back failed: %s', sessionId, describeError(putBackError))
    }
    throw error
  }
  /** The stored ticket a worker or review Session id names, or `undefined` when it names none or its record is gone. */
  private ticketForSession(sessionId: string): Ticket | undefined {
    const ticketId = ticketOfSession(sessionId) ?? reviewOfSession(sessionId)
    return ticketId === undefined ? undefined : this.host.store.tickets.get(ticketId)
  }
  /**
   * Put back what `archiveTicket` took away once a ticket resumes: drop its Sessions from the archive set, re-create
   * the Workspace registration and re-attach them, which `attachSession` accepts only while the directory exists.
   */
  async restoreTicket(ticketId: string, cwd: string): Promise<void> {
    for (const id of Sessions.ticketSessions(ticketId)) await this.restore(id, cwd)
  }
  /**
   * Drops `id` from the archive set when it is archived, and re-registers the Workspace for `cwd` with the Session
   * attached. Only an archived Session is restored: a Session that never ended with its ticket keeps its registration.
   * A missing or unresolvable directory leaves the re-registration to `ensure`'s own create path or the ticket's
   * `prepare` command, which runs before the first launch.
   *
   * Returns whether this call actually unarchived the session (system-caused unarchive). Callers use it to decide
   * whether a compensating putBack() must force (`preserveUnarchived:false`) or may respect a user's manual unarchive.
   */
  private async restore(id: string, cwd: string): Promise<boolean> {
    const registry = this.ctx.workspaceRegistry
    if (!registry.archivedSessionIds?.includes(id as SessionId)) return false
    let unarchivedBySystem = false
    try {
      await registry.unarchiveSession(id as SessionId)
      unarchivedBySystem = true
      // 系统 restore 是合法生命周期切换（resume/reopen/ensure）：清掉 archiveSeen，避免下次正常 end/archiveTicket() 把它误判成“用户手动 unarchive”。
      // 用户手动 unarchive 不走这里（已不在 archived 集合，前面已 return false），所以不会误清。
      this.host.store.delete(KV.sessions.archiveSeen(id))
      if (!cwd) return unarchivedBySystem
      const workspace = registry.list().find(item => samePath(workspacePath(registry, item), cwd)) ?? await registry.create(cwd)
      if (!workspace.sessionIds.includes(id as SessionId)) await workspace.attachSession(id as SessionId)
      return unarchivedBySystem
    } catch {
      // A fixture registry without the archive surface, or a directory that no longer resolves, leaves the
      // registration to `ensure`'s create path and the ticket's `prepare` command.
      // If unarchive already happened, report true so the compensating putBack() can force-correct the
      // system-caused unarchive (otherwise archiveSeen would make putBack() wrongly preserve it).
      return unarchivedBySystem
    }
  }
  /** Returns whether `sessionId` already holds the message delivered under `requestId`, or `false` if the session does not exist. */
  async holds(sessionId: string, requestId: string): Promise<boolean> {
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    return !('error' in result) && await this.agentDelivery.holds(result.agent, key(requestId))
  }
  /**
   * Where `sessionId` has the message `id`: taken into its history at that event's time, still waiting in its inbox, or
   * neither, which a Session that does not exist also answers. A deadline counts from the history time.
   */
  async locate(sessionId: string, id: string): Promise<DeliveryPlace> {
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    return 'error' in result ? { where: 'none' } : this.agentDelivery.locate(result.agent, id)
  }
  /** Deliver a message once per request id: to the next turn, the current one, or `inject`ed with its label without waking the agent. */
  async prompt(sessionId: string, requestId: string, text: string, mode: 'queue' | 'steer' | { inject: string }, authorize?: () => void,
    accepted?: () => void): Promise<void> {
    // 2026-11-29：工单结束后不向它的 Session 投递任何东西。门禁放在 resolveAgent 与解除归档之前，review-start、
    // worker/review 的传输重试、review 重钉、后台 job 结束与 killed、stamp 打回这些不带 authorize 的调用点因此
    // 共用这一处，不会各自先解除归档再投递。跳过不是失败：那些路径的 `.catch(failure => this.failed(...))` 会把
    // 抛错写成 failed 报告或 health error，所以这里只记一行日志并返回；迟到恢复已经解除的归档顺手幂等放回。
    const ticket = this.ticketForSession(sessionId)
    if (ticket?.ended) {
      this.ctx.logger.info('dsh-superagent: skipped delivery %s to %s: ticket %s ended', requestId, sessionId, ticket.id)
      // 工单已结束：不做系统 unarchive，默认尊重用户手动 unarchive（2026-12-06 门禁 / 7cef2475 scope-5）。
      await this.putBack(sessionId).catch(error => {
        this.ctx.logger.warn('dsh-superagent: putting the archive of %s back failed: %s', sessionId, describeError(error))
      })
      return
    }
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    if ('error' in result) throw result.error
    const registry = this.ctx.workspaceRegistry
    const archived = registry?.archivedSessionIds?.includes(sessionId as SessionId) ?? false
    let unarchivedBySystem = false
    try {
      // 2026-11-29：先过调用方的门禁再解除归档。authorize 判断这次投递是否仍然该发生（工单是否已结束、Assignment
      // 是否已被接管），它拒收时还没动过归档，结束的工单不会因为一次迟到的投递重新出现在侧栏。
      authorize?.()
      // 2026-11-18：归档会话的投递会被归档门禁 reject，每次重试都白开一个 blocked 轮。
      // 放行时投递前解除归档（unarchiveSession 只恢复可见性，不重建 Workspace 注册——投递和唤醒不需要它）。
      if (archived) {
        await registry.unarchiveSession(sessionId as SessionId)
        unarchivedBySystem = true
        // 系统为投递做的 unarchive 是合法生命周期动作：清掉 archiveSeen，避免后续正常 end/archiveTicket() 误判为用户手动 unarchive。
        // 用户手动 unarchive 不走这里（archived 为 false），不会误清。
        this.host.store.delete(KV.sessions.archiveSeen(sessionId))
      }
      await this.agentDelivery.send(result.agent, key(requestId), text, mode, this.host.lifetime, authorize, accepted)
    } catch (error) {
      // 解除归档之后才失败（send 里迟到的 authorize 拒收、target disposed、flush 失败等），或者这之前已被别的
      // 迟到恢复解除归档：把该 Session 所属工单的归档幂等放回，再原样抛出原错误。
      // 仅当本次投递确实做了系统 unarchive 时才强制放回；否则尊重用户手动 unarchive（7cef2475 scope-5）。
      await this.putBackThenThrow(sessionId, error, unarchivedBySystem ? { preserveUnarchived: false } : undefined)
    }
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
  async deliverSeat(agent: Agent, requestId: string, text: string): Promise<void> {
    return deliverSeatToAgent(this, agent, requestId, text)
  }
  /** The id of the message `prompt` delivers under `requestId`, which DSH's inbox events name it by. */
  promptedId(requestId: string): MessageId { return messageId(key(requestId)) }
  /** Enqueues a relay to the main Session; relays are durable and retried by `Effects` until delivered, at most once per `requestId`. */
  relay(requestId: string, text: string): void { this.host.effects.enqueue('relay', requestId, { text }) }
  /** Enqueues a delivery to the front-hall conversation `sessionId`; it is durable, retried by `Effects`, and delivered at most once per `requestId`. */
  front(requestId: string, sessionId: string, text: string): void { this.host.effects.enqueue('front', requestId, { sessionId, text }) }
  /** Enqueues a durable background notice for injection into the main Session; a new notice with the same `name` replaces a still-waiting notice of that `name`. */
  notify(name: string, value: Record<string, unknown>, summary: string): void { this.host.effects.enqueue('notice', name, { value, summary }) }
  /** Waits for currently runnable `notice` effects to settle and returns `'injected'` if notice `name` has reached the main Session or `'pending'` if it is still queued. */
  async delivery(name: string): Promise<'injected' | 'pending'> {
    await this.host.effects.idle('notice')
    return this.host.effects.pending('notice', name) ? 'pending' : 'injected'
  }
  /** Injects a notice into the main Session without waking it; no-op if the main Session does not exist yet. */
  private async inject(name: string, value: Record<string, unknown>, summary: string): Promise<void> {
    const resolved = await this.ctx.sessionController.resolveAgent(this.host.masterId as SessionId)
    if ('error' in resolved) return
    // Deduplicate by notice name and payload hash so retries are idempotent while updated payloads still deliver.
    const text = renderNotice(value)
    await this.agentDelivery.send(resolved.agent, `notice:${name}:${key(text)}`, text, { inject: summary }, this.host.lifetime)
  }
  /** Returns the current prompt revision, the active prompt revision of each loaded Session, and whether the main Session still has a pending `'prompts'` notice. */
  status() {
    const { store, prompts, effects } = this.host
    const sessions = store.keys(KV.sessions.prompts).flatMap(name => {
      const sessionId = name.slice(KV.sessions.prompts.prefix.length), revision = store.get(name)?.at(-1)
      return this.ctx.agents.get(sessionId as SessionId) && revision !== undefined ? [{ sessionId, revision }] : []
    })
    return { revision: prompts.current().revision, sessions, notificationPending: effects.pending('notice', 'prompts') }
  }
  /** Returns the prompt version a Session runs under (the one bound on its latest model request, or the current version). */
  promptVersion(sessionId: string): PromptVersion {
    const revision = this.host.store.get(KV.sessions.prompts(sessionId))?.at(-1)
    return revision === undefined ? this.host.prompts.current() : this.host.prompts.version(revision)
  }
  /** Whether a Session is authorized to read `revision` (its active revision or any revision it previously ran under). */
  mayRead(sessionId: string, revision: number): boolean {
    return revision === this.promptVersion(sessionId).revision || (this.host.store.get(KV.sessions.prompts(sessionId)) ?? []).includes(revision)
  }
  /** Returns `sessionId`'s active model-budget retry state (`{ model_retry }`) for status listings, or `{}` when not waiting on one. */
  modelRetry(sessionId: string | undefined) {
    const retry = sessionId ? this.retryHealth.get(sessionId) : undefined
    return retry ? { model_retry: retry } : {}
  }
  updateModelHealth(): void {
    const retries = this.retryHealth.list()
    this.host.health.set(retries.length
      ? { state: 'error', detail: retries.slice(0, 5).map(item => `${item.sessionId}: ${item.provider} is over its model budget; retried ${item.attempts} times, waiting since ${item.since}; the model and retry policy are unchanged`).join('; ') + (retries.length > 5 ? `; ${retries.length - 5} more Sessions` : ''), at: retries.at(-1)!.lastAt }
      : { state: 'ready', detail: 'No managed Session is waiting on a model budget retry' })
  }
  /**
   * The preset DSH last selected for a Session: the registry's own projection when the host has `presetForSession`, else
   * the legacy `agentPreset` projection, else the header it was created with; `null` when none is readable.
   */
  private selectedPreset(session: Agent['session']): string | null {
    const presets = this.ctx.get('agentPresets') as Pick<PresetRegistry, 'presetForSession'> | undefined
    const projections = this.ctx.get('sessionProjections') as { stateOf?: (session: Agent['session'], key: string) => unknown } | undefined
    const selected = typeof presets?.presetForSession === 'function' ? presets.presetForSession(session)
      : projections?.stateOf?.(session, 'agentPreset')
    const value = selected ?? session.header?.agentPreset
    return typeof value === 'string' && value ? value : null
  }
  /**
   * Whether a Session runs the router preset: as DSH's preset registry last selected it, else as it was created;
   * `standard`, the safer caps, when unreadable.
   */
  routed(agent: Agent): boolean {
    try { return this.selectedPreset(agent.session) === ROUTER_PRESET } catch { return false }
  }
  /**
   * The main Session's preset generation as DSH's public registry API reports it, for the `session.retired-preset` probe:
   * the preset recorded in its log, what its live composition runs, whether it is still in the roster, and whether the
   * scope it is bound to is the recorded preset's current generation. `undefined` when the host exposes nothing to read
   * (no main agent, no registry, no recorded selection): the probe is then skipped, never guessed.
   */
  async mainPreset(): Promise<MainSessionPreset | undefined> {
    const agent = this.ctx.agents.get(this.host.masterId as SessionId)
    if (!agent) return undefined
    let recorded: string | null
    try { recorded = this.selectedPreset(agent.session) } catch { return undefined }
    if (recorded === null) return undefined
    const presets = this.ctx.get('agentPresets') as PresetRegistry | undefined
    const fact: MainSessionPreset = { sessionId: agent.id, recorded }
    if (typeof presets?.composedPreset === 'function') {
      // `null` is a read answer (nothing bound); staying undefined means the read itself failed, which the probe must
      // not turn into a drift claim.
      try { fact.running = presets.composedPreset(agent.ctx) ?? null } catch { /* Unreadable: the probe judges no drift. */ }
    }
    if (typeof presets?.list === 'function') {
      try { fact.listed = (await presets.list()).some(row => row.id === recorded) } catch { /* Unreadable. */ }
    }
    const own = scopeOf(agent.ctx)
    const parent = own === undefined ? undefined : scopeParentOf(own)
    if (parent !== undefined) fact.boundParent = parent
    // A selection the roster already lost is not acquired: retain() would only reject it.
    if (typeof presets?.acquireScope === 'function' && fact.listed !== false) {
      try {
        const lease = await presets.acquireScope(recorded)
        try { fact.currentGeneration = lease.key } finally { await lease[Symbol.asyncDispose]?.() }
      } catch (error) {
        if ((error as { code?: unknown } | undefined)?.code === 'agent-preset/not-found') fact.refused = true
      }
    }
    return fact
  }
  /**
   * Moves the standing main Session onto the current generation of the preset recorded for it, through the registry's own
   * `mount` (which re-links an existing binding of the same registry instead of binding a second parent). It refuses to act
   * on a busy Session: an open turn, a running Agent, or pending inbox input all postpone the attempt. One attempt only:
   * the caller reads the report and decides whether to retry. A cross-registry binding (the registry was reloaded since the
   * Session bound) cannot be re-linked; `mount` then raises the scope's already-bound error, which the report keeps verbatim.
   * @returns what was read before the attempt, what the registry reported after it, and why it did nothing.
   */
  async migrateMainPreset(): Promise<MainPresetMigration> {
    const agent = this.ctx.agents.get(this.host.masterId as SessionId)
    const recorded = agent ? this.selectedPreset(agent.session) : null
    const report: MainPresetMigration = { sessionId: this.host.masterId, recorded, idle: false, migrated: false }
    if (!agent) {
      report.reason = 'the main Session is not live'
      return report
    }
    report.status = agent.status
    // The boundary projection is what tells an open turn apart from an idle Agent; a host without it falls back to status.
    const boundary = (this.ctx.agents as { turnBoundaryOf?: (session: Agent['session']) => { openTurnStartSeq: number | null } })
      .turnBoundaryOf?.(agent.session)
    const inbox = (this.ctx.get('sessionProjections') as
      { stateOf?: (session: Agent['session'], key: string) => unknown } | undefined)?.stateOf?.(agent.session, 'inbox') as
      { 'next-turn'?: unknown[]; 'next-step'?: unknown[] } | undefined
    const pending = inbox === undefined ? undefined : (inbox['next-turn']?.length ?? 0) + (inbox['next-step']?.length ?? 0)
    if (pending !== undefined) report.pending = pending
    const openTurn = boundary === undefined ? undefined : boundary.openTurnStartSeq !== null
    report.idle = agent.status !== 'running' && openTurn !== true && (pending === undefined || pending === 0)
    const presets = this.ctx.get('agentPresets') as PresetRegistry | undefined
    if (!presets || recorded === null) {
      report.reason = presets ? 'no preset is recorded for the main Session' : 'the host has no preset registry'
      return report
    }
    if (typeof presets.composedPreset === 'function') {
      try { report.runningBefore = presets.composedPreset(agent.ctx) ?? null } catch { /* Unreadable: left absent. */ }
    }
    if (typeof presets.list === 'function') {
      try { report.listed = (await presets.list()).some(row => row.id === recorded) } catch { /* Unreadable: left absent. */ }
    }
    /** The scope key of `recorded`'s current generation, leased and released; undefined when it cannot be read. */
    const currentGeneration = async (): Promise<object | undefined> => {
      if (typeof presets.acquireScope !== 'function') return undefined
      try {
        const lease = await presets.acquireScope(recorded)
        try { return lease.key } finally { await lease[Symbol.asyncDispose]?.() }
      } catch { return undefined }
    }
    /** The parent the Session's own scope is bound to: the preset generation when the registry bound one. */
    const boundParent = (): object | undefined => {
      const own = scopeOf(agent.ctx)
      return own === undefined ? undefined : scopeParentOf(own)
    }
    const before = await currentGeneration()
    if (before !== undefined && boundParent() !== undefined) report.currentBefore = boundParent() === before
    if (report.currentBefore === true) {
      report.reason = 'already bound to the current generation'
      return report
    }
    if (!report.idle) {
      report.reason = 'the main Session is not idle'
      return report
    }
    if (report.listed === false) {
      report.reason = `${recorded} is not in the registry roster`
      return report
    }
    if (typeof presets.mount !== 'function') {
      report.reason = 'the registry exposes no mount'
      return report
    }
    try {
      const mounted = await presets.mount(agent.ctx, recorded)
      report.migrated = true
      report.mounted = mounted.id
    } catch (error) {
      report.reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
      return report
    }
    if (typeof presets.composedPreset === 'function') {
      try { report.runningAfter = presets.composedPreset(agent.ctx) ?? null } catch { /* Unreadable: left absent. */ }
    }
    const after = await currentGeneration()
    const parent = boundParent()
    if (after !== undefined && parent !== undefined) report.currentAfter = parent === after
    return report
  }
  /** Register the skills of a prompt version in the agent's skill scope, in place of an earlier version's. */
  bindSkills(binding: SessionBinding, version: PromptVersion): void {
    const { scope, skills: previous } = binding
    if (!scope || previous?.revision === version.revision) return
    previous?.dispose()
    const disposers: (() => void)[] = []
    for (const [name, content] of this.host.prompts.skills(version.config)) {
      const bundled = name === 'feishu' || name === 'github' ? bundledSkills[name] : undefined
      const body = version.config.skills[name] ?? ''
      const description = bundled?.description ?? (body.replace(/\s+/g, ' ').slice(0, 120) || 'Custom dsh-superagent operational skill.')
      disposers.push(scope.skills.register({ name: `${SKILL_PREFIX}${name}`, description, content, source: 'runtime',
        ...(bundled ? { resourceBase: { kind: 'directory' as const, path: dirname(bundled.path) } } : {}) }))
    }
    binding.skills = { revision: version.revision, dispose: () => { disposers.forEach(dispose => dispose()) } }
  }
  /** Return the current prompt version, updating the agent's skills and recording the revision in Store when bound to a model request. */
  promptFor(agent: Agent, bind: boolean): PromptVersion {
    const version = this.host.prompts.current()
    if (!bind) return version
    const binding = this.bindings.get(agent)
    if (binding) this.bindSkills(binding, version)
    const { store } = this.host
    const revisions = store.get(KV.sessions.prompts(agent.id)) ?? []
    const bound = [...revisions.filter(revision => revision !== version.revision), version.revision]
    if (revisions.at(-1) !== version.revision) store.set(KV.sessions.prompts(agent.id), bound)
    return version
  }
  /** Releases registrations for `agent` in reverse order (LIFO); disposing its skill scope releases its skills as well. */
  private release(agent: Agent): void {
    const binding = this.bindings.get(agent)
    if (!binding) return
    this.bindings.delete(agent)
    // The tools registered on the plugin context stay for the other Sessions; without its binding this one is not admitted
    // them any more (`managed`), and the definitions built for it go with it.
    this.toolInstances.delete(agent)
    binding.skills?.dispose()
    for (const dispose of binding.disposers.splice(0).reverse()) {
      try { dispose() } catch (error) { this.ctx.logger.warn('dsh-superagent could not release what it registered for a Session: %s', String(error)) }
    }
  }
  /** Releases prompt sections, skills, and tools registered by `Sessions` across all decorated agents. */
  dispose(): void { for (const agent of [...this.bindings.keys()]) this.release(agent) }
}
