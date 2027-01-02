/** Application composition root and lifecycle manager for dsh-superagent. */
import { importLegacy, importLegacyPrompts } from './legacy-import.ts'
import { settleFollowupPool, tagLegacyFollowups } from './migration.ts'
import { Service, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-subprocess'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { lockSync } from 'proper-lockfile'
import { Engine, attentionMatter, followupTailMatter, key, latestAssignment, maintenanceTicket, reasonText, unclaimedFollowups, unclaimedFollowupsOf, type EngineForSettings, type ReceiveResult, type Ticket, type Trigger } from '../core/index.ts'
import { allowedSender, settingsPolicy } from '../policy.ts'
import { packageRoot } from '../infra/paths.ts'
import { SourceRegistry } from '../sources/registry.ts'
import { Commands } from '../infra/commands.ts'
import type { Deployment, Machine } from '../deployment.ts'
import { environmentOf, ticketEnvironment, type Variable } from './execution-environment.ts'
import type { SetupProblem } from '../setup.ts'
import { DshExecutor, deliveryMode, reviewOfSession, reviewSessionId, sourceTrigger, triggerMessage, workerSessionId } from '../executor/dsh.ts'
import { agentsOf, until } from '../executor/background.ts'
import { reportBody, ticketCard } from './cards.ts'
import { MasterAssessor } from './assessment.ts'
import { KV } from '../kv.ts'
import { Store } from './store.ts'
import { evalsHealth } from './views/overview.ts'
import { executorLoad, type ExecutorLoad } from './views/tickets.ts'
import { preview } from './views/text.ts'
import { TextCache } from './cache.ts'
import { Effects } from './effects.ts'
import { Prompts } from './prompts.ts'
import { registerHttp, type HttpHost } from './http.ts'
import { readModelCatalog } from './model-catalog.ts'
import { frontSession, frontSessions } from './front.ts'
import type { LinkTarget } from './views/records.ts'
import { candidateCard, repliedTo, sourceLink, type LinkHost } from './links.ts'
import { eventNotice, followupDecision, followupNotice, reviewEndNotices, reviewSettledDecision, verifyDecision } from './notices.ts'
import { pullEndNotices } from '../sources/github-pull.ts'
import { HealthBoard } from '../infra/health.ts'
import { Outbox } from './outbox.ts'
import { Passes } from './passes.ts'
import { Maintenance } from '../maintenance/service.ts'
import { machineFiles } from '../maintenance/inspector.ts'
import { maintenanceEventOf, type MaintenanceEvent, type SessionEventLike } from '../maintenance/telemetry.ts'
import { staticPrefix } from './tax.ts'
import { Setup } from './setup.ts'
import { feishuSettings } from '../sources/feishu.ts'
import { health, type Health, type SourceContext, type SourceHost } from '../sources/host.ts'
import { Sessions, REVIEW_TOOLS, mainSessionTitle } from './sessions.ts'
import { bindSuperagentSettings } from '../policy.ts'
import { SwarmRuntime } from './swarm.ts'
import { ProcessErrors } from './process-errors.ts'
import { Settings } from './settings.ts'
import { sourceContextOf, type SourceContextDeps } from './source-context.ts'
import type { ResourceHost } from './resources.ts'
import { mainTools, type MainToolsHost } from './tools/main.ts'
import { executorTools, type ExecutorToolsHost } from './tools/executor.ts'
import { InboxDelivery, replayDecisions } from './runtime-inbox.ts'
import { RuntimeAttention, ACTED_TOOLS, ticketIdOfToolArguments } from './runtime-attention.ts'
import { ReviewRelay } from './runtime-review-relay.ts'
import { RUNTIME_STATUS_FILE, RuntimeStatus, sha256, type AttentionStatus, type CodeIdentity } from './runtime-status.ts'

export { RUNTIME_STATUS_FILE, replayDecisions }

// Source plugins interact with dsh-superagent exclusively through the `SourceHost` service interface.
declare module '@deepseek-ai/cordis' { interface Context { orchestrator: SourceHost } }
const now = (): string => new Date().toISOString()
/** How long a shutdown waits for running turns and effects to settle before releasing them anyway; with the executor's own cap this stays inside the host's 3s graceful window. */
const SHUTDOWN_SETTLE_MS = 1_000
/** First retry of a failed setup, doubling to SETUP_RETRY_MAX_MS: a transient CLI or network failure must not leave the runtime waiting for a manual reload. */
const SETUP_RETRY_MS = 30_000
const SETUP_RETRY_MAX_MS = 5 * 60_000
/**
 * `FiberState.ACTIVE` of cordis, inlined: `FiberState` is a `const enum`, erased at runtime, so it cannot be imported as
 * a value. Its declaration order is PENDING=0, LOADING=1, ACTIVE=2, FAILED=3, DISPOSED=4, UNLOADING=5
 * (node_modules/@deepseek-ai/cordis/src/fiber.ts:147-154, @deepseek-ai/cordis 4.1.0).
 */
const FIBER_ACTIVE = 2

/** The loader entry a fiber was mounted from, read structurally as the unload criterion needs it. */
type LoaderEntry = {
  readonly options: { readonly id: string }
  readonly disabled?: boolean | null
  readonly parent: { readonly tree: {
    readonly store: Record<string, LoaderEntry | undefined>
    readonly ctx: { readonly fiber: { readonly uid: number | null } }
  } }
}



/** The most events one maintenance round folds, so a backlog can never bloat the KV row or the round. */
const MAINTENANCE_EVENT_CAP = 500
/** The host's heartbeat beat: it rewrites `<stateDir>/heartbeat`, and the status file is refreshed on the same beat. */
const HEARTBEAT_MS = 10_000
/** 状态文件里一条提问的预览长度：一行足够分清旧问题与新问题，全文留在工单上。 */
const ATTENTION_PREVIEW_CHARS = 200
/**
 * The identity of the code this process is running, hashed once when the Runtime starts: the module file
 * `import.meta.url` names (the built lib is code-split, so this is the chunk holding the runtime, not `index.js`),
 * the package entry (`lib/index.js` once built, else `src/index.ts`), and the package version from package.json.
 * A reader matches them against the last line of the deployment ledger
 * (`<shared checkout>/.git/superagent-deploy/ledger.jsonl`): `entry.sha256` against its `index`, `module.sha256`
 * against `files[<module file name>]`. Nothing here may keep the plugin from running, so an unreadable file
 * becomes an empty string instead of an error.
 */
function codeIdentity(): CodeIdentity {
  let moduleFile = ''
  try { moduleFile = fileURLToPath(import.meta.url) } catch { /* No identity then; the rest still writes. */ }
  const hash = (file: string): string => { try { return file ? sha256(file) : '' } catch { return '' } }
  let version = ''
  let entry = ''
  try {
    const root = packageRoot()
    version = String((JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version?: unknown }).version ?? '')
    entry = [join(root, 'lib', 'index.js'), join(root, 'src', 'index.ts')].find(candidate => existsSync(candidate)) ?? ''
  } catch { /* The version and entry are informative only. */ }
  return { version, module: { file: moduleFile, sha256: hash(moduleFile) }, entry: { file: entry, sha256: hash(entry) } }
}

/**
 * Composition root of dsh-superagent that connects `Store`, `Setup`, `Engine`, `SourceRegistry`, `Effects`, `Outbox`, `Passes`, `Sessions`, `Settings`, `Prompts`, `DshExecutor`, and `MasterAssessor`.
 * Exposes the `SourceHost` service on the Cordis context for source plugins and coordinates startup, setup checks, HTTP route registration, and graceful shutdown.
 * Locks the state directory before opening SQLite so concurrent processes cannot corrupt or double-migrate state.
 */
export class Runtime extends Service implements SourceHost {
  readonly store: Store
  readonly setup: Setup
  readonly prompts: Prompts
  readonly effects: Effects
  readonly sources: SourceRegistry
  readonly commands: Commands
  readonly sessions: Sessions
  readonly settings: Settings
  readonly executor: DshExecutor
  readonly assessor: MasterAssessor
  readonly outbox: Outbox
  readonly engine: Engine
  readonly passes: Passes
  /** The maintenance loop: deterministic inspection, the repair bridge, and the RSI proposal ledger. */
  readonly maintenance: Maintenance
  /** Counts repeated process errors by class and hands one to the main Session; see its class comment for the rules. */
  private readonly processErrors: ProcessErrors
  /** When this instance began constructing: the reload reading runs to the moment it reaches ready (see `KV.maintenance.reload`). */
  private readonly bootStarted = performance.now()
  readonly ready: Promise<void>
  /** The read-only status file a seat reads after a reload (see `RuntimeStatus`); writes on every health change and heartbeat. */
  private readonly status: RuntimeStatus
  private readonly board = new HealthBoard(() => this.writeRuntimeStatus())
  private readonly runtimeHealth = this.board.claim('runtime', { state: 'starting', detail: '' })
  /** Whether the review layers start; a ticket whose reviewer cannot be reached turns into a person's question instead. */
  private readonly reviewHealth = this.board.claim('review', { state: 'ready', detail: 'Every review layer started' })
  readonly masterId: string
  private readonly sourceLinks = new TextCache(200_000)
  private readonly stopped = new AbortController()
  private readonly disposers: (() => void)[] = []
  private releaseLock?: () => Promise<void>
  private closingFlag = false
  private stopping?: Promise<void>
  private setupRetry?: ReturnType<typeof setTimeout>
  private setupRetryMs = SETUP_RETRY_MS
  private readonly sourceDeps: SourceContextDeps
  private readonly toolHost: MainToolsHost & ExecutorToolsHost
  /** Non-zero while a main-Session tool is executing an Engine command, suppressing self-triggered domain event notices. */
  private quiet = 0
  /** Work the event handler started outside any pass, such as a ticket's review wake or the main Session's decision; `idle` waits for it too. */
  private readonly inFlight = new Set<Promise<unknown>>()
  /** Candidate cards the main Session claimed, by message id: a step that claimed one and ended without taking it can never deliver it. */
  private readonly claimedCards = new Set<string>()
  /** The main Session's open turn, from its `turn/start`/`turn/end` events; `undefined` when the host never reported one (see `closeRequestDelivered`). */
  private mainTurn?: number
  /** Inbox/decision delivery state machine (composition delegate). */
  private readonly inbox: InboxDelivery
  /** Attention/reconcile + reply-binding + air-ask guard (composition delegate). */
  private readonly attention: RuntimeAttention
  /** Review/maintenance relay (composition delegate). */
  private readonly reviewRelay: ReviewRelay
  constructor(ctx: Context, readonly machine: Machine, restart: () => void) {
    super(ctx, 'orchestrator')
    const runtime = this
    // The code identity is hashed once here, so a status reader compares what this process loaded against the
    // deployment ledger; the status file itself starts with the runtime's starting health and is refreshed below.
    this.status = new RuntimeStatus(machine.stateDir, codeIdentity())
    // Lock the state directory before opening the database so another process cannot migrate or write concurrently.
    mkdirSync(machine.stateDir, { recursive: true, mode: 0o700 })
    const compromised = (error: Error) => { this.runtimeHealth.set({ state: 'error', detail: error.message }); this.stopped.abort() }
    const release = lockSync(machine.stateDir, { stale: 30_000, onCompromised: compromised })
    this.releaseLock = async () => { release() }
    let opened: Store | undefined
    try {
      const report = (error: unknown) => { ctx.logger.warn('dsh-superagent: %s', String(error)) }
      const store = opened = this.store = new Store(join(machine.stateDir, 'orchestrator.sqlite'), report)
      // 绑定 superagent 身份配置的实时读取器：主通道是 settings（DB），每次读取取最新值；env 仅兜底。
      bindSuperagentSettings(() => store.settings())
      const legacy = importLegacy(store, machine.stateDir)
      // 标签体系之前留下的池条目一次性补上迁移标记（幂等，见 `tagLegacyFollowups`；第 8 条）。
      tagLegacyFollowups(store)
      // 池里流不出去的旧账一次性收口：维修单来源的条目记关闭，`未分类` 存量补真实标签（幂等，见 `settleFollowupPool`）。
      settleFollowupPool(store)
      const setup = this.setup = new Setup({ context: ctx, machine, lifetime: this.lifetime, restart })
      const deployed = () => setup.configured()
        ? environmentOf({ deployment: setup.deployment, sources: this.sources, settings: store.settings() }) : undefined
      const feishu = () => setup.configured() && !!setup.deployment.feishu
      const prompts = this.prompts = new Prompts(store, () => machine.promptMaxChars.get(), deployed, feishu)
      importLegacyPrompts(prompts, legacy)
      const masterId = this.masterId = store.get(KV.runtime.masterId) ?? `orchestrator-${key(machine.stateDir)}`
      store.set(KV.runtime.masterId, masterId)
      this.inbox = new InboxDelivery({
        store,
        get sessions() { return runtime.sessions },
        get engine() { return runtime.engine },
        logger: { warn: (msg: string, ...args: unknown[]) => ctx.logger.warn(msg, ...args) },
        masterId,
        closing: () => runtime.closing(),
        paused: () => runtime.paused(),
        track: (work) => runtime.track(work),
        mainTurn: () => runtime.mainTurn,
      })
      this.attention = new RuntimeAttention({
        store,
        get sessions() { return runtime.sessions },
        get engine() { return runtime.engine },
        get effects() { return runtime.effects },
        masterId,
        claimedCards: runtime.claimedCards,
        closing: () => runtime.closing(),
        loggerWarn: (msg: string, ...args: unknown[]) => ctx.logger.warn(msg, ...args),
        agent: (sessionId) => ctx.agents.get(sessionId as SessionId) as unknown as { session: { snapshotEvents(): readonly unknown[] }; status?: string } | undefined,
        front: (requestId, text) => runtime.toolHost.front(requestId, text),
        sourceConfig: () => (runtime.sources.instance<{ replySessionId?: string; addressed?: string; sessionIds?: { id?: string; owner?: unknown }[] }>('session')?.config),
      })
      this.reviewRelay = new ReviewRelay({
        store,
        get sessions() { return runtime.sessions },
        get engine() { return runtime.engine },
        machineStateDir: machine.stateDir,
        reviewHealth: runtime.reviewHealth,
        closing: () => runtime.closing(),
        track: (work) => runtime.track(work),
        agentStatus: (sessionId) => ctx.agents.get(sessionId as SessionId)?.status,
        loggerWarn: (msg: string, ...args: unknown[]) => ctx.logger.warn(msg, ...args),
      })
      const commands = this.commands = new Commands(() => setup.deployment, setup.commandEnvironment, this.lifetime)
      const board = this.board
      const effects = this.effects = new Effects(store, board)
      const sources = this.sources = new SourceRegistry(() => store.settings(), board, kind => {
        // Sync source member lists once startup completes when a source plugin loads dynamically.
        if (kind.policy?.sync) void this.ready?.then(() => this.settings.syncable().includes(kind.kind) ? this.settings.sync(kind.kind) : undefined)
          .catch(() => { /* sync() records its failure in health. */ })
        return () => {}
      })
      const links: LinkHost = { store, links: this.sourceLinks, commands, sources, lifetime: this.lifetime }
      const link = (trigger: Trigger, signal?: AbortSignal) => sourceLink(links, trigger, signal)
      const environment = (ticket: Ticket) => this.ticketEnvironment(ticket)
      const resources: ResourceHost = { store, pages: new TextCache(4_000_000), prompts, commands, masterId, context: ctx,
        promptVersion: id => this.sessions.promptVersion(id), mayRead: (id, revision) => this.sessions.mayRead(id, revision),
        feishuPageSize: () => feishuSettings(sources).readPageSize, sourceLink: link }
      // 蜂群的看板与调度状态：Sessions（席位登记与工具）与 DshExecutor（调度）共用同一份，读写都经它落 KV。
      const swarm = new SwarmRuntime(store)
      const sessions = this.sessions = new Sessions({ context: ctx, store, prompts, effects, health: board.claim('models'), masterId,
        archiveHealth: board.claim('archive', { state: 'ready', detail: 'Archived Sessions when tickets ended' }),
        stateDir: this.machine.stateDir,
        lifetime: this.lifetime, swarm,
        closing: () => this.closing(), configured: () => setup.configured(), environment,
        tools: (agent, ticket) => ticket && !agent.id.startsWith('review-') ? executorTools(this.toolHost, ticket) : mainTools(this.toolHost, agent) })
      this.processErrors = new ProcessErrors({ store, relay: (requestId, text) => sessions.relay(requestId, text) })
      this.processErrors.reconcile()
      const policyChanged: EngineForSettings['policyChanged'] = (from, to, effects) => { this.engine.policyChanged(from, to, effects) }
      this.settings = new Settings({ store, sources, engine: { policyChanged }, health: board, context: ctx, lifetime: this.lifetime, sessions,
        sourceHost: this, onExecutorChainChanged: (previous, next) => runtime.executor!.onExecutorChainChanged(previous, next),
        setup, requestPass: () => { this.passes.request() } })
      this.executor = new DshExecutor({ context: ctx, get engine() { return runtime.engine }, store, effects, health: board.claim('worker'), machine,
        lifetime: this.lifetime, sessions, swarm, closing: () => this.closing(), paused: () => this.paused(), environment, sourceLink: link,
        repliedTo: trigger => repliedTo({ store, sources }, trigger) })
      this.assessor = new MasterAssessor({ get engine() { return runtime.engine }, commands, get deployment() { return setup.deployment }, effects,
        settings: () => store.settings(), paused: () => this.paused(), threadContext: trigger => sources.threadContext(trigger),
        deliver: (id, value, evalId) => this.inbox.deliver(id, value, () => deliveryMode(this.ctx.agents.get(this.masterId as SessionId)?.status), false, false, evalId), candidateCard: candidate => candidateCard(links, candidate),
        openTickets: () => store.tickets.open() })
      // Fast channel (架构 §3.1): a real outbox delivery failure raises the `outbox.failed` domain event, and the runtime
      // hands it to the maintenance fast channel (`channel.outbox` is already in `FAST_PROBES`), so a failing reply is
      // noticed in seconds instead of on the 15-minute slow round.
      const mainConversations = (): ReadonlySet<string> => frontSessions(sources, masterId)
      // 硬闸问的是「这张工单的这类契约在不在」（任意状态），不是「最近的 N 件里有没有」：契约表没有保留期，
      // 按窗口回答会把它最旧的那件挤出去，闸门随之静默失效（2026-12-24 工单 3ad2c09d 退回项 1）。
      // `contracts.bySource` 按 kind + sourceTicketId 精确取，走表达式索引，不带条数上限。
      // followup_tail：同工单任一 followup_tail 契约存在即视为已占前厅。attention：只认当前 attention id 的精确
      // dedupeKey（`attention:<ticketId>:<attentionId>`），避免同工单历史旧契约误拦后续全新 attention；任意状态都算存在。
      const hasContract = (ticketId: string, kind: 'followup_tail' | 'attention', ref?: string): boolean =>
        kind === 'attention'
          ? !!ref && !!store.contracts.byDedupe(`attention:${ticketId}:${ref}`)
          : store.contracts.bySource(ticketId, kind).length > 0
      const outbox = this.outbox = new Outbox({ store, effects, sources, commands, masterId, paused: () => this.paused(),
        mainConversations, hasContract,
        emit: event => { if (event.type === 'outbox.failed') this.maintenance?.onEvent(event.type) } })
      const { assessor, executor } = this
      const policy = () => settingsPolicy(store.settings(), sources)
      // The ticket's own request text: a follow-up ticket's words are the follow-ups its review listed, not the source
      // request its origin trigger names. Both its PR's terminal notice and a completed pass's receipt follow its language.
      const requestText = (ticket: Ticket): string =>
        ticket.origin.followupOf ? ticket.mandate.scope : store.triggers.get(ticket.origin.triggerId)?.text ?? ''
      const engine = this.engine = new Engine({ repo: store, scope: sources, policy, assessor, executor,
        outbox, prepareTicket: (ticket, outcome) => executor.prepare(ticket, outcome),
        prepareFollowup: (ticket, source) => executor.prepareFollowup(ticket, source),
        // 标签集归设置块的 followup 管（2026-12-12 主人定稿第 2 条）：review 归档时按它精确匹配。
        followupTags: () => store.settings().followup.tags,
        // 关单门卫（2026-12-23，工单 2d820e5a）：预结案与正式关单在 core 里读同一张看板，看板未完或席位还忙时拒收。
        swarmBoard: ticketId => swarm.board(ticketId).state,
        reviewEndNotices: ticket => reviewEndNotices(ticket, requestText(ticket)),
        repliesTo: trigger => repliedTo({ store, sources }, trigger),
        // 对内请示与超层尾巴在公开 GitHub 会话里没有落点时的内部去处：前厅会话（replySessionId || masterId，见 frontSession）。
        // Outbox 的 replySessionId 改道只改投递地址，不替代 mainChannel 本身；Router（masterId）无人值守，不得作为请人回答的落点。
        mainChannel: () => {
          const sessionId = frontSession(sources, masterId).sessionId
          return { source: 'session', thread: sessionId, address: { sessionId } }
        },
        mainConversations,
        hasContract,
        emit: event => {
          // 一张工单的动作刚落了库，先按实态复核它箱里的待发条目（2026-12-22）：已不欠的当场截掉，不等 2 秒窗口。
          // 放在下面重新投递之前：新的决策随后照常进箱，旧的不会借同一个事件再发一遍。
          if (event.type === 'ticket.ended' || event.type === 'ticket.resumed' || event.type === 'ticket.verified'
            || event.type === 'ticket.review_settled' || event.type === 'ticket.revoked') {
            this.inbox.recheckInbox(event.data.ticketId)
            if (event.type === 'ticket.ended') this.executor.wakeWaitingTickets(event.data.ticketId)
          }
          // A ticket the RSI Trigger opened is written back onto its assessment before any other bookkeeping (卷宗 §2.4.3).
          if (event.type === 'ticket.created') this.maintenance.bindAssessmentTicket(event.data.ticketId)
          // 主会话只收决策（见 notices.ts 的文件注释）：工单建立与结束不推给它，review 的结论留在工单链里。
          if (event.type === 'ticket.created' || event.type === 'ticket.ended') {
            const record = store.tickets.get(event.data.ticketId)
            // One scan feeds both decisions below: listing the table per decision made a single end cost several full scans.
            const records = record ? store.tickets.list() : []
            // 同一轮里 close-request 已经送达（decisionDelivered 有记录）：关单触发的余项决策压到 turn/end 的实态复核再发，
            // 不在两秒批窗口里把同一批余项再送一遍（2026-12-22 工单 d8e8a90f）。没有先送 close-request 的结束
            // （PR merged、执行体自己结束等）照旧立即送核验。
            const deferred = event.type === 'ticket.ended' && record?.ended !== undefined && this.inbox.closeRequestDelivered(record.id, record.ended.at)
            if (!deferred) {
              // The end's one decision: the follow-ups its review listed that no follow-up ticket has taken up yet need a new
              // ticket, which only the main Session can open.
              const decision = record ? followupDecision(record, unclaimedFollowups(record, records), records) : undefined
              if (decision) this.inbox.deliverDecision(decision)
              // 2026-12-06 主人定案：review 已完结的工单返回时主会话必须核验。这条与 followup 决策走同一条投递，不是新增
              // 结束通知——核对本身是只有主会话能做的决定（`orchestrator_verify`）。
              const verification = record ? verifyDecision(record, records) : undefined
              if (verification) this.inbox.deliverVerification(verification)
            }
          } else if (event.type === 'ticket.verified') {
            // 核过之后条目才进池（2026-12-07 主人定案：follow-up 是建单入口，进池前必须核过）：confirmed 的条目在
            // 这一步才变成主会话要开的单，判死的条目在这里就没有下文了。
            const record = store.tickets.get(event.data.ticketId)
            const records = record ? store.tickets.list() : []
            const decision = record ? followupDecision(record, unclaimedFollowups(record, records), records) : undefined
            if (decision) this.inbox.deliverDecision(decision)
          } else if (event.type === 'ticket.review_settled') {
            // review 结了（交卷待关单或报阻，2026-12-20）：决策与核验同一条 solo 投递，重启由 `replayDecisions` 重放。
            const record = store.tickets.get(event.data.ticketId)
            const decision = record ? reviewSettledDecision(record) : undefined
            if (decision) this.inbox.deliverSettled(decision)
          } else if (event.type === 'process.error') {
            // 同一类流程错误按稳定类别计数，满阈值时把一条可直接行动的消息送到主会话（见 `ProcessErrors`）。
            this.processErrors.record(event.data)
          } else if (event.type === 'followup.needsReply') {
            // 一次手工开单被链深闸住（2026-12-12 主人定稿第 6 条）：条目留在池里。阶段三起它是一件契约，
            // 前厅用 dragon_decide 决定说回来源会话、另开普通单还是关掉（见 `followupTailMatter`）。
            const gated = store.tickets.get(event.data.ticketId)
            const matter = gated ? followupTailMatter(gated) : undefined
            if (matter) this.attention.reportMatter(matter)
          } else if (!this.quiet) {
            const notice = eventNotice(event)
            if (notice) sessions.notify(...notice)
          }
          // A ready, blocked or failed report waits for the review layer: ask the reviewer Session to check the delivered
          // work, or to decide how the ticket continues.
          if (event.type === 'ticket.review') this.reviewRelay.raiseReview(event.data.ticketId, event.data.assignmentId, event.data.summary, event.data.at,
            event.data.state, event.data.by)
          // A worker's question goes to the review layer first: it decides, and only asks a person when it cannot.
          if (event.type === 'ticket.question') this.reviewRelay.raiseReview(event.data.ticketId, event.data.assignmentId, event.data.question, event.data.at, 'question')
          // 一条 attention 也是一件契约（阶段三）：写进契约台账，前厅从 dragon_inbox 一处看到它，不再另发一条纯文本 relay。
          // 一天后的重问只更新工单上的问次；契约按 attention id 幂等，不重复打扰。
          if (event.type === 'ticket.attention' && !this.quiet) {
            const asked = store.tickets.get(event.data.ticketId)
            const matter = asked ? attentionMatter(asked) : undefined
            if (matter) this.attention.reportMatter(matter)
            if (asked) this.attention.deliverAttentionAsk(asked)
          }
          // A person's message that reached an open ticket is the ticket's; the main Session hears of it in the same transaction,
          // and of one for an ended ticket once it resumes, unless it routed the message there itself.
          // 2026-12-20：受控重开（authorize）也发 ticket.resumed，但它没有人的消息可转达，只恢复会话与蜂群。
          const followedTrigger = event.type === 'trigger.received' || event.type === 'trigger.followup' ? event.data.triggerId
            : event.type === 'ticket.resumed' ? event.data.triggerId : undefined
          const followup = !this.quiet && followedTrigger ? followupNotice(store, sources, followedTrigger) : undefined
          if (followup) sessions.relay(followup.id, followup.text)
          // Notify the ticket's conversations whenever it ends: the session that opened it hears the verdict, and a pull
          // request's threads get their own notice. A conversation that is the main Session hears nothing (see `Outbox.send`).
          const ended = event.type === 'ticket.ended' ? store.tickets.get(event.data.ticketId) : undefined
          if (ended) {
            // A maintenance ticket's end closes the process-error cycle it repaired (see ProcessErrors.settled).
            this.processErrors.settled(ended)
            for (const channel of ended.channels) {
              if (channel.source !== 'session') continue
              outbox.send({ id: `end:${ended.id}:${channel.thread}`, channel, kind: 'notice', ticketId: ended.id,
                text: `工单 ${ended.id} 已结束（${ended.ended?.outcome ?? 'ended'}）：${ended.title}\n\n结论见工单结果；这条工单的链条到此闭环。` })
            }
            if (setup.configured()) {
              for (const message of pullEndNotices(ended, requestText(ended), setup.deployment.repository)) outbox.send(message)
            }
            // Shed the finished ticket from the sidebar: its Sessions are archived and their Workspace registration
            // dropped, with logs and directory kept for a resume (see `Sessions.archiveTicket`). The ticket's own
            // directory goes along, for a registration whose `sessionIds` no longer account its archived Sessions.
            void sessions.archiveTicket(ended.id, ended.execution?.directory).catch(error => { ctx.logger.warn('dsh-superagent: archiving ticket %s failed: %s', ended.id, String(error)) })
            // 蜂群：正式关单后写看板结案记录并清掉这张单的定时器与投影（见 `DshExecutor.closed`）。
            this.executor.closed?.(ended)
          }
          // A resumed ticket restores exactly what its end archived before its worker starts; `ensure` re-checks this
          // on the launch path in case the resume notice races the first wake.
          if (event.type === 'ticket.resumed') {
            const resumed = store.tickets.get(event.data.ticketId)
            if (resumed) {
              void sessions.restoreTicket(resumed.id, resumed.execution?.directory ?? '')
                .catch(error => { ctx.logger.warn('dsh-superagent: restoring ticket %s failed: %s', resumed.id, String(error)) })
              // 蜂群：重开的单要重建看板与调度，并把重开指令送回 review（见 `DshExecutor.resumed`）。
              this.executor.resumed?.(resumed)
            }
          }
          // 快通道（架构 §3.1）：已声明的领域事件交给维护面，防抖后跑一次定向快巡检；慢通道的记账与投递不受影响。
          if (event.type === 'ticket.ended' || event.type === 'process.error' || event.type === 'assignment.ended'
            || event.type === 'policy.changed' || (event.type === 'ticket.review' && event.data.state !== 'ready')) {
            this.maintenance?.onEvent(event.type)
          }
        } })
      // Update the `evals` health entry on every pass if an evaluation failed as unavailable within the last hour.
      const evals = board.claim('evals', { state: 'ready', detail: 'No unavailable Eval in the last hour' })
      const evaluateDue = () => { engine.evaluateDue(); evals.set(evalsHealth(store)); this.inbox.drainInbox() }
      const passes = this.passes = new Passes({ engine: { receive: trigger => engine.receive(trigger),
        attach: (ticketId, triggerId) => engine.attach(ticketId, triggerId), evaluateDue, assignmentHealth: () => engine.assignmentHealth(),
        attentionDue: () => engine.attentionDue(), aggregateFollowups: () => engine.aggregateFollowups() }, effects,
        reconcile: async () => {
          // Legacy stale attention (a later blocked review already superseded the question) is cleared before the
          // contract and candidate checks; each cleared ticket gets a swarm tick so its blocked decision can go out.
          for (const ticketId of this.engine.settleStaleAttention()) void this.executor.swarmTick(ticketId)
          await this.attention.reconcileCandidates()
          this.attention.reconcileContracts()
          this.attention.reconcileAttentionAsks()
          this.attention.reconcileMaintenanceReports()
        },
        reconcileExecutor: () => this.executor.reconcile(),
        maintenance: () => this.maintenance.due(),
        health: this.runtimeHealth, lifetime: this.lifetime, configured: () => setup.configured(), closing: () => this.closing() })
      this.sourceDeps = { store, engine, outbox, commands, sources, get ready() { return runtime.ready },
        get deployment() { return setup.deployment }, configured: () => setup.configured(),
        get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem }, receive: (trigger, attachTo) => passes.receive(trigger, attachTo) }
      // 「前厅」就是 Session 来源的回复集中目标 replySessionId，与 Outbox 认定的人读链条一致；没配置时回落到主会话 relay。
      // RSI 评审包与 dragon_report 的契约唤醒共用这一处：二者都只投内部会话，绝不落到 GitHub 或任何外部渠道。
      const deliverFront = (requestId: string, text: string): { channel: 'front'; sessionId: string } | { channel: 'relay' } => {
        const front = frontSession(sources, masterId)
        if (!front.replySessionId) { sessions.relay(requestId, text); return { channel: 'relay' } }
        sessions.front(requestId, front.sessionId, text)
        return { channel: 'front', sessionId: front.sessionId }
      }
      this.toolHost = { context: ctx, masterId: this.masterId, contracts: store.contracts, front: deliverFront, engine, store, prompts, sessions, settings: this.settings, assessor, resources,
        // The maintenance service is constructed after this host: the getter reads it when a tool runs, not when the host is built.
        get maintenance() { return runtime.maintenance },
        get github() { return runtime.context({ kind: 'github', health: ['github'] }) },
        requestPass: () => { passes.request() }, sendReplies: () => outbox.sent(), receive: trigger => passes.receive(trigger),
        deferAttentionReply: binding => this.attention.deferAttentionReply(binding),
        quietly: run => { this.quiet++; try { return run() } finally { this.quiet-- } } }
      // The fixed-prefix measurement the budget probe reads is the same one tests/tax.spec.ts asserts on: the role
      // tool surfaces come from the same factories the Sessions are given, so there is no second ruler.
      const toolSurface = () => {
        const agent = this.ctx.agents.get(this.masterId as SessionId) ?? { id: this.masterId } as Agent
        const main = mainTools(this.toolHost, agent)
        return { orchestrator: main, worker: executorTools(this.toolHost, { id: 'tax' } as Ticket),
          review: main.filter(tool => REVIEW_TOOLS.has(tool.name)) }
      }
      const baseUrl = this.ctx.baseUrl
      this.maintenance = new Maintenance({ store, engine, sessions, sources, settings: () => store.settings(), machine,
        // 2026-12-20（卷宗 §2.4.2）：RSI 评审包交前厅主会话（人读的那条会话），不直通 orchestrator 调度会话。
        // 投递目标与 dragon_report 共用 `deliverFront`：经 `Effects` 持久有序投递（重启后重试），不是即发即忘的 prompt。
        front: deliverFront,
        // 2026-12-20（卷宗 §2.4.3）：RSI 下放一律走正式管道，构造的 Trigger 由维护面给出，这里只接主管道的入口。
        receive: trigger => passes.receive(trigger),
        views: () => ({ store, sources, links: this.links(), masterId }),
        tax: () => staticPrefix(toolSurface()),
        events: () => this.maintenanceEvents(),
        mainPreset: () => sessions.mainPreset(),
        migrateMainPreset: () => sessions.migrateMainPreset(),
        log: message => { ctx.logger.info('dsh-superagent: %s', message) },
        // The deployment's own source is the shared checkout: the profile mounts it as an `@local` junction, so
        // packageRoot() is that source root - the arch scan reads it and a stored relative module path resolves on it.
        sharedDir: packageRoot(),
        // 中性多组件配置：由部署配置注入，组件根 / 排除匹配 / 分类目录 / 闲置包盘点目录不在代码里写死。
        archComponentRoots: machine.archComponentRoots,
        archExcludePatterns: machine.archExcludePatterns,
        archCatalogPath: machine.archCatalogPath,
        archBundleArchiveDir: machine.archBundleArchiveDir,
        rsiTargetsExportPath: machine.rsiTargetsExportPath,
        // The machine's file access for the probes. `list` is left out on purpose: the same object also reaches the
        // architecture scan (service.ts archScanSources), whose own listing is source-aware - it skips node_modules
        // and follows @local junctions - while the inspector's generic listing walks everything under a root.
        files: { read: machineFiles.read, size: machineFiles.size, hash: machineFiles.hash },
        ...baseUrl === undefined ? {} : { profileDir: fileURLToPath(new URL('.', baseUrl)) },
        closing: () => this.closing(),
        report: error => { ctx.logger.warn('dsh-superagent: maintenance round failed: %s', String(error)) } })
      this.ready = this.initialize()
      const heartbeat = setInterval(() => { if (!this.lifetime.aborted) { try { writeFileSync(join(machine.stateDir, 'heartbeat'), String(Date.now()), { mode: 0o600 }) } catch { /* Health remains available through the upstream board. */ } this.writeRuntimeStatus() } }, HEARTBEAT_MS)
      heartbeat.unref(); this.disposers.push(() => clearInterval(heartbeat))
      this.writeRuntimeStatus()
    } catch (error) {
      // Release the database and state lock if initialization fails so an in-process restart can reacquire them.
      try { opened?.close() } finally { release() }
      throw error
    }
  }
  get health(): Readonly<Record<string, Health>> { return this.board.all }
  /**
   * Rewrites the read-only status file: `<stateDir>/runtime-status.json` holds `at`, `pid`, `ready` (the runtime's
   * own entry is ready), every health entry's state/detail/at, the executor load, the open questions, the plugin
   * version and the code identity. Called immediately at startup, on every health change (the board's callback) and on
   * each heartbeat. Failures are swallowed inside `RuntimeStatus.write`: observation must not affect running.
   */
  private writeRuntimeStatus(): void {
    try {
      // 负载与面板 `GET /orchestrator/api/state` 同源：同一份 `executorLoad(store, activeCount(), settings.executor.swarm)`，
      // 不另写统计；`activeCount` 在蜂群下已含 review 与席位（见 `ExecutorDelivery.running`）。
      const executor = this.executor as DshExecutor | undefined
      const settings = this.store.settings()
      this.status?.write({ ready: this.runtimeHealth?.get()?.state === 'ready', health: this.board.all,
        load: { ...executorLoad(this.store, executor?.activeCount() ?? 0, settings.executor.swarm), maxWorkers: settings.executor.maxWorkers },
        // 打开工单上仍在的提问：面板 `/api` 对席位答 401（既有设计边界），这是席位能读到的实机通道。
        attention: this.store.tickets.open().flatMap(ticket => ticket.attention
          ? [{ ticketId: ticket.id, askedAt: ticket.attention.askedAt ?? null, question: preview(ticket.attention.question, ATTENTION_PREVIEW_CHARS) }]
          : []) })
    } catch { /* See RuntimeStatus.write. */ }
  }
  /** Aborted when dsh-superagent stops or loses its state directory lock, cancelling running reads and subprocesses. */
  get lifetime(): AbortSignal { return this.stopped.signal }
  context(kind: { kind: string; health: readonly string[] }): SourceContext { return sourceContextOf(this.sourceDeps, kind) }
  /** Resolved deployment; throws while waiting for setup (`!configured()`). */
  get deployment(): Deployment { return this.setup.deployment }
  configured(): boolean { return this.setup.configured() }
  get setupProblem(): SetupProblem | undefined { return this.setup.problem }
  /** Why the Feishu bot is unavailable even though the Feishu Source configures a CLI. */
  get feishuProblem(): SetupProblem | undefined { return this.setup.feishuProblem }
  links(): LinkTarget {
    const resolved = this.setup.configured() ? this.setup.deployment : undefined
    const links = resolved ? { repository: resolved.repository, ...(resolved.feishu ? { feishu: resolved.feishu } : {}) } : {}
    return channel => this.sources.link(channel, links)
  }
  ticketEnvironment(ticket: Ticket): Variable[] {
    const trigger = sourceTrigger(this, ticket)
    const { setup: { deployment }, sources } = this
    return ticketEnvironment({ deployment, sources, settings: this.store.settings(), ticket, ...trigger ? { trigger } : {} })
  }
  checkSetup(): void { this.setup.check() }
  receive(trigger: Trigger): ReceiveResult { return this.passes.receive(trigger) }
  /**
   * Waits until no pass, no effect that can start now, and no delivery this runtime started on its own (see `track`)
   * is still in flight. A review wake runs outside the effect queue, so passes and effects alone would call the
   * runtime idle while a Session is still being ensured or woken.
   */
  async idle(): Promise<void> {
    for (;;) {
      await this.passes.idle()
      const inFlight = [...this.inFlight]
      if (!inFlight.length) return
      await Promise.allSettled(inFlight)
    }
  }
  /** Tracks work started outside a pass so `idle` waits for it; the work reports its own failure to its caller. */
  private track(work: Promise<unknown>): void {
    this.inFlight.add(work)
    const settled = (): void => { this.inFlight.delete(work) }
    void work.then(settled, settled)
  }
  pump(): Promise<void> { return this.passes.pump() }
  sendReplies(): Promise<void> { return this.outbox.sent() }
  private closing(): boolean { return this.closingFlag }
  /** Hold evaluation, dispatch, and outbound delivery while paused or awaiting setup; sources still record incoming triggers. */
  private paused(): boolean { return !this.setup.configured() || this.store.settings().paused }

  /** Per-session read positions of the maintenance event stream, for this process only; the KV cursor is the watermark. */
  private readonly eventOffsets = new Map<string, number>()
  /** The last batch emitted but not yet visibly folded: once the KV cursor caught up to it, its offsets commit. */
  private pendingEvents?: { offsets: Map<string, number>; seq: number }

  /**
   * The read-only runtime events the maintenance telemetry folds in: the new lines of each live session's persisted
   * log, read through `sessionPersistence` (never written) and normalized by `maintenanceEventOf`. Lines at or before
   * the KV cursor's time are skipped, so a reload that lost the in-process offsets does not replay them, and each
   * emitted event takes the next position past the cursor. One round emits at most `MAINTENANCE_EVENT_CAP` events;
   * a longer backlog is scanned further on the next round. No readable log, no events: the metrics stay absent.
   */
  private async maintenanceEvents(): Promise<readonly MaintenanceEvent[]> {
    try {
      const persistence = this.ctx.sessionPersistence
      const cursor = this.store.get<{ seq: number; at: string }>(KV.maintenance.metricCursor) ?? { seq: 0, at: '' }
      if (this.pendingEvents && cursor.seq >= this.pendingEvents.seq) {
        for (const [id, offset] of this.pendingEvents.offsets) this.eventOffsets.set(id, offset)
        this.pendingEvents = undefined
      }
      const offsets = new Map(this.eventOffsets)
      const since = Date.parse(cursor.at)
      const events: MaintenanceEvent[] = []
      let seq = cursor.seq
      for (const id of [...this.sessions.liveSessions() ?? []].sort()) {
        await using handle = await persistence.open(id as SessionId, 'read')
        const calls = new Map<string, string>()
        let offset = offsets.get(id) ?? 0
        scanning: for (;;) {
          const { events: lines } = await handle.read(offset, 256)
          if (!lines.length) break
          for (const line of lines) {
            if (events.length >= MAINTENANCE_EVENT_CAP) break scanning
            offset += 1
            // A line carries no Session identity, but the reader knows which Session it is reading: the role is
            // passed in, so an aborted turn of a review Session counts as a review turn (reload.reviewTurns) and a
            // worker's does not.
            const event = maintenanceEventOf(line as SessionEventLike, calls, reviewOfSession(id) === undefined ? undefined : 'review')
            if (!event) continue
            const time = Date.parse(event.at)
            if (Number.isFinite(since) && Number.isFinite(time) && time <= since) continue
            events.push({ ...event, seq: ++seq })
          }
        }
        offsets.set(id, offset)
        if (events.length >= MAINTENANCE_EVENT_CAP) break
      }
      if (events.length) this.pendingEvents = { offsets, seq }
      return events
    } catch { return [] }
  }

  private async initialize(): Promise<void> {
    // Register management HTTP routes before setup completes so operators can fix setup problems in the UI.
    this.disposers.push(registerHttp(this.ctx, this.httpHost()))
    // Install the Session and Executor listeners, and re-decorate the Sessions already open, before awaiting setup:
    // a hot reload disposes the old instance's registrations first, and a Session mid-turn resolves tool names against
    // what is registered now. Waiting for Setup.run() (CLI probes, environment verification) left review Sessions with
    // no orchestrator tools, so their calls came back as UNKNOWN_TOOL (2026-12-08, host log .9.jsonl:2781).
    this.sessions.install()
    this.executor.install()
    if (!await this.setup.run(this.store.settings())) {
      this.runtimeHealth.set({ ...health('paused', 'setupPending'), at: now() })
      this.scheduleSetupRetry()
      return
    }
    // stop() may have run while setup awaited: the context is inactive by now, and touching it (ctx.on in watchCards)
    // throws INACTIVE_EFFECT as an unhandled rejection. Leave before any further registration.
    if (this.closing()) return
    // The pass `install` made before setup skipped the Sessions whose decoration reads the deployment (workers, see
    // `Sessions.configured`); complete them now, still before this method's other work.
    this.sessions.decorateOpen()
    await this.sessions.ensure(this.masterId, this.machine.stateDir, mainSessionTitle(), 'orchestrator')
    if (this.closing()) return
    this.watchCards()
    this.attention.recoverAttentionReplies()
    await this.attention.reconcileCandidates()
    // 结束工单不占默认侧栏：清掉历史残留的工作区注册（客户端对每个注册都出一组，0 个可见会话的组也显示）。
    // 只删注册，不碰会话日志与工单目录；追溯走 sessions.ts 的 TICKET_FOLDERS 索引。
    await this.sessions.pruneEndedRegistrations()
      .then((count) => { if (count > 0) this.ctx.logger.info('dsh-superagent: dropped %d ended-ticket Workspace registrations', count) })
      .catch((error: unknown) => { this.ctx.logger.warn('dsh-superagent: pruning ended-ticket Workspaces failed: %s', String(error)) })
    // 2026-11-29 的手工清场直接写入了结束字段，没有结束当时的 Assignment：会话都已归档或不存在的记录在这里幂等收尾。
    // 仍有未归档或活会话的工单保持告警，留给 `session.leftover-archive` 探针（见 `Sessions.settleLeftoverAssignments`）。
    await this.sessions.settleLeftoverAssignments()
      .then((ids) => { if (ids.length) this.ctx.logger.info('dsh-superagent: ended leftover Assignments on %d ended tickets', ids.length) })
      .catch((error: unknown) => { this.ctx.logger.warn('dsh-superagent: settling ended tickets\' leftover Assignments failed: %s', String(error)) })
    for (const id of this.settings.syncable()) await this.settings.sync(id).catch(() => { /* sync() records its failure in health. */ })
    // If stop() was called while awaiting setup, session creation, or policy sync, do not start background loops.
    if (this.closing()) return
    const staleAttention = this.engine.settleStaleAttention()
    if (staleAttention.length) {
      this.ctx.logger.info('dsh-superagent: cleared %d stale attention record(s): %s', staleAttention.length, staleAttention.join(', '))
    }
    this.executor.resume()
    // A restart replays what ended tickets still owe the main Session: the follow-ups no follow-up ticket has taken up yet
    // (the taken ones belong to the ticket that carries them, see `unclaimedFollowups`), and the ends whose verification is
    // still pending, each at most once however its earlier delivery ended (see `deliverDecision`).
    replayDecisions(this.store, (kind, decision) => {
      if (kind === 'decision') this.inbox.deliverDecision(decision)
      else this.inbox.deliverVerification(decision)
    }, ticket => ticket.ended !== undefined && this.inbox.closeRequestRecorded(ticket.id, ticket.ended.at))
    // 阶段三：attention 与被链深闸住的 followup 尾巴也是契约件；重启后把仍挂着的事项补报一遍
    // （去重键幂等，已经处理过的不再打扰，旧版本的存量也在这里补进台账）。
    for (const ticket of this.store.tickets.list()) {
      for (const matter of [attentionMatter(ticket), followupTailMatter(ticket)]) if (matter) this.attention.reportMatter(matter)
    }
    for (const ticket of this.store.tickets.open()) this.attention.deliverAttentionAsk(ticket)
    this.attention.reconcileContracts()
    // A reload can drop the review notice of a report that arrived mid-restart: re-raise it for every open ticket whose
    // latest assignment reported ready, blocked or failed (a notice already delivered is deduplicated by request id).
    for (const ticket of this.store.tickets.open()) {
      const latest = latestAssignment(ticket)
      const report = latest?.report
      if (latest && report && (report.state === 'ready' || report.state === 'blocked' || report.state === 'failed')) {
        this.reviewRelay.raiseReview(ticket.id, latest.id, report.summary, report.at, report.state, report.by)
      }
    }
    this.passes.start()
    // 插件热重载完成：已有持久状态的安装立刻排一次快巡检（首次启动不排，架构 §3.1）。
    this.maintenance.onStart()
    this.effects.start()
    this.runtimeHealth.set({ state: 'ready', detail: 'Orchestrator is ready', at: now() })
    // 插件从构造到 ready 的耗时（启动/热重载观测）：写进 KV，维护面按当天读成 perf.reloadMs。
    try { this.store.set(KV.maintenance.reload, { at: new Date().toISOString(), ms: Math.round(performance.now() - this.bootStarted) }) } catch { /* 观测不影响运行 */ }
  }
  /** Retries a failed setup on its own, backing off: a manual reload or settings save is no longer the only way out (see `passes` skipping work while unconfigured). */
  private scheduleSetupRetry(): void {
    if (this.closing()) return
    this.setupRetry = setTimeout(() => { void this.retrySetup() }, this.setupRetryMs)
    this.setupRetry.unref?.()
    this.setupRetryMs = Math.min(this.setupRetryMs * 2, SETUP_RETRY_MAX_MS)
  }
  /** Runs setup again; on success the plugin restarts into its normal start, on failure the next retry is scheduled. */
  private async retrySetup(): Promise<void> {
    this.setupRetry = undefined
    if (this.closing() || this.setup.configured()) return
    if (!await this.setup.run(this.store.settings())) { this.scheduleSetupRetry(); return }
    this.setup.restart()
  }
  /**
   * Follows the candidate cards the main Session holds: an Eval's deadline starts when its card enters the Session's
   * history (a `user/message`), and a card a refused or aborted step claimed, a clear dropped, a disposed Session took
   * away, or a failed turn left unassessed is recovered instead of waiting forever. A card still waiting in the inbox is
   * left to wait.
   */
  private watchCards(): void {
    if (this.closing()) return
    const ctx = this.ctx
    /** Cards this turn took into the history: once it ends they cannot be assessed any more. */
    const seenInTurn = new Set<string>()
    /** 关单/退回/核验的调用，按 callId 记着它点名的工单，结果回来时复核那张单的收件箱（见 `recheckInbox`）。 */
    const decidingCalls = new Map<string, string>()
    /** 主会话这一轮留给防空喊守卫的读数：轮次、调过的工具（callId → 名字）、是否成功动过手、最后一条正文、是否已纠偏（见 `correctAirAsk`）。 */
    const airAsk = { turn: 0, calls: new Map<string, string>(), acted: false, lastText: '', corrected: false }
    ctx.on('session/event', (session, event) => {
      // 执行体完成/退出通知（source kind `subagent-settled` / `tool-jobs`）也喂快通道，不等下一轮 15 分钟巡检（架构 §3.1）。
      if (event.type === 'user/message') {
        const settled = (event.data.source as { kind?: string } | undefined)?.kind
        if (settled === 'subagent-settled' || settled === 'tool-jobs') this.maintenance?.onEvent('executor-settled')
      }
      if (event.type === 'turn/end' && !this.closing()) {
        const ended = event.data as { turn?: number; reason?: unknown } | undefined
        try { this.attention.finishAttentionReplies(session.id, ended?.turn, ended?.reason) }
        catch (error) { ctx.logger.warn('dsh-superagent: attention reply binding failed: %s', String(error)) }
      }
      if (session.id !== this.masterId || this.closing()) return
      if (event.type === 'turn/start') {
        // The open round: the ended hook defers to its end only when one is known (see `closeRequestDelivered`).
        this.mainTurn = event.data.turn
        airAsk.turn = event.data.turn
        airAsk.calls.clear()
        airAsk.acted = false
        airAsk.lastText = ''
        airAsk.corrected = false
        return
      }
      if (event.type === 'tool/call') {
        airAsk.calls.set(event.data.callId, event.data.name)
        // 主会话刚请求了会改变欠项的工具：参数里点名的工单记到 callId 上，等它的结果落库后再复核。
        if (event.data.name === 'orchestrator_verify' || event.data.name === 'orchestrator_authorize') {
          const ticketId = ticketIdOfToolArguments(event.data.arguments)
          if (ticketId) decidingCalls.set(event.data.callId, ticketId)
        }
        return
      }
      if (event.type === 'assistant/message') {
        const text = event.data.message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n').trim()
        if (text) airAsk.lastText = text
        return
      }
      if (event.type === 'tool/result') {
        // 豁免只认成功的结果（按 callId 对回调用）：失败的工具调用没有办成任何事，收尾再问仍要纠偏。
        const called = airAsk.calls.get(event.data.message.toolCallId)
        airAsk.calls.delete(event.data.message.toolCallId)
        if (called && event.data.message.isError !== true && ACTED_TOOLS.has(called)) airAsk.acted = true
        const ticketId = decidingCalls.get(event.data.message.toolCallId)
        decidingCalls.delete(event.data.message.toolCallId)
        if (ticketId) this.inbox.recheckInbox(ticketId)
        return
      }
      if (event.type === 'turn/end') {
        this.attention.correctAirAsk(airAsk, session.id)
        decidingCalls.clear()
        // A claimed card the turn ends without taking can never arrive: a pre-step refused it, or an abort dropped it.
        for (const id of this.claimedCards) this.engine.candidateLost(id)
        this.claimedCards.clear()
        // A card the turn did take into its history is just as unreachable when the turn ends on a model error: the
        // request failed, so no later step of this turn can assess it. Recover it now rather than holding its deadline
        // (34 of 40 recorded timeouts ended this way, most with 429/451 or an unavailable account pool).
        if ((event.data as { reason?: { kind?: string } }).reason?.kind === 'error') for (const id of seenInTurn) this.engine.candidateLost(id)
        seenInTurn.clear()
        // 回合收尾兜底（2026-12-22）：本轮结束后按实态复核，仍欠而箱里/记录里都没有的决策补一次（见 `owedDecisions`）。
        // turnEndAt 只把“本轮结束前已消费进历史”的 close-request 视为已读未处理，排除异步窗口里新一轮刚取走的 close-request。
        this.track(this.inbox.owedDecisions(event.time ?? Date.now()))
        this.mainTurn = undefined
        return
      }
      if (event.type !== 'user/message') return
      this.claimedCards.delete(event.data.id)
      // Only this producer's messages can be candidate cards; a person's message is not one.
      const source = event.data.source as { kind: string; plugin?: unknown }
      if (source.kind !== 'dsh-superagent' && !(source.kind === 'plugin' && source.plugin === 'dsh-superagent')) return
      seenInTurn.add(event.data.id)
      this.engine.candidateSeen(event.data.id, new Date(event.time ?? Date.now()).toISOString())
    })
    ctx.on('agent/inbox/claimed', ({ agent, message }) => { if (agent.id === this.masterId && !this.closing()) this.claimedCards.add(message.id) })
    ctx.on('agent/status', ({ agent, status }) => {
      // 执行体空转/退出：快通道接到就检查假挂起，不等慢通道的时间判定。蜂群里在跑的是 review 与席位，
      // 所以只在这一刻确实没有占槽工单（`activeCount` 已含蜂群活跃 review 与席位）时才叫醒维护轮（2026-12-24，工单 e26a8bc8）。
      // A stopping instance has already released its Store: a late status emitted by a cancel must not read tickets.
      if (status === 'idle' && agent.id !== this.masterId && !this.closing() && this.executor.activeCount() === 0) this.maintenance?.onEvent('executor-idle')
      // The pass after the main Session's turn decides a card left undecided while it ran (see `reconcileCandidates`).
      if (agent.id !== this.masterId || status !== 'idle' || this.closing()) return
      if (!this.store.threads.active().some(thread => thread.evaluating?.card && !thread.evaluating.delivered)) return
      this.track(this.pump())
    })
    ctx.on('agent/inbox/discarded', ({ message }) => {
      if (this.closing()) return
      this.claimedCards.delete(message.id)
      this.engine.candidateLost(message.id)
    })
    ctx.on('agent/disposed', ({ agent }) => {
      // Shutdown disposes every agent; a card claimed at that point is not lost, so only a disposal while running counts.
      if (agent.id !== this.masterId || this.closing()) return
      for (const id of this.claimedCards) this.engine.candidateLost(id)
      this.claimedCards.clear()
    })
  }
  // Compatibility delegates for tests that introspect runtime internals.
  private reconcileContracts(): void { this.attention.reconcileContracts() }
  private reconcileAttentionAsks(): void { this.attention.reconcileAttentionAsks() }
  private reconcileMaintenanceReports(): void { this.attention.reconcileMaintenanceReports() }

  private httpHost(): HttpHost {
    const runtime = this
    const { store, sources, prompts, sessions, settings, engine, executor, health, machine, masterId, ready, sourceLinks, setup, passes,
      maintenance } = this
    return { store, sources, prompts, sessions, settings, engine, executor, maintenance, health, machine, masterId, ready, sourceLinks,
      get deployment() { return setup.deployment },
      get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem },
      configured: () => setup.configured(), links: () => runtime.links(), ticketEnvironment: ticket => runtime.ticketEnvironment(ticket),
      checkSetup: () => { setup.check() }, requestPass: () => { passes.request() }, models: () => readModelCatalog(this.ctx) }
  }
  /** Idempotent stop; concurrent or repeated calls share the same shutdown promise. */
  stop(): Promise<void> { return this.stopping ??= this.shutdown() }
  /**
   * 这次卸载是否就是宿主进程退出，而不是 dsh-superagent 在进程内重载（见 `keepingExecutors`）。
   *
   * 重载（hmr、`ctx.fiber.restart()`）只卸载插件自己的 fiber，根 fiber 仍是 ACTIVE。CLI 在 SIGINT/SIGTERM 时
   * dispose 根 fiber，所以插件关停时它已经是 UNLOADING（随后 DISPOSED）。这里只判根 fiber，宿主退出的语义不变。
   */
  private hostExiting(): boolean {
    try {
      // 根 fiber 由 parent 链走到（runtime 为 null 的那个），不读 `ctx.root`：宿主在 dispose 与 apply 期都会对
      // 未注入的 `root` 抛 `cannot get property "root" without inject`（reflect.ts:152；2026-12-21 实机）。
      let fiber = this.ctx.fiber
      for (let depth = 0; fiber.runtime && depth < 64; depth++) fiber = fiber.parent.fiber
      return fiber.state !== FIBER_ACTIVE
    } catch (error) {
      // 读不到就按「宿主要退出」处理：保守地全停，不把执行体留给一个证明不了的后继。
      this.ctx.logger.warn('dsh-superagent: cannot read the root fiber, treating the host as exiting: %s', String(error))
      return true
    }
  }
  /**
   * 这次卸载之后是否还会有后继实例加载本插件，也就是蜂群执行体是否该留给它续接。
   *
   * 宿主退出时没有后继（`hostExiting`）。在运行的宿主里，插件 fiber 卸载有两种来源：
   * - `restart()`／`update()` 不 dispose fiber：cordis 不清 `uid`（fiber.ts:768-774、:783-790），同一个 fiber 会重新加载；
   * - hmr 先从 registry 删掉插件、等旧 fiber 卸载，再重新挂载
   *   （cordis-plugin-loader src/index.ts:148-151「plugin hmr: delete(plugin) -> runtime dispose -> fiber dispose」）。
   *   真 dispose 时 cordis 先清 `uid`（fiber.ts:274），所以只能看 loader 条目：条目仍在所属 tree 的 store 里
   *   （tree.ts:50、group.ts:37-42）、未 disabled（entry.ts:76-85；在 dispose 事件里被置上见 index.ts:163-173）、
   *   且所属 tree 的 fiber 没有在卸载（index.ts:153-155）。
   * 证明不了后继（fiber 已 dispose 且无条目、条目已移除或禁用、所属 tree 在卸载）就一律全停：
   * 没有实例会来续接，执行体与作业留着只会失去主人。
   */
  private keepingExecutors(): boolean {
    try {
      if (this.hostExiting()) return false
      // 最小结构性类型：loader 只是 cordis 的可选 peer，不为读 `entry` 新增运行时依赖（字段见 `LoaderEntry`）。
      const fiber: { uid: number | null, entry?: LoaderEntry } = this.ctx.fiber
      if (fiber.uid !== null) return true
      const entry = fiber.entry
      if (!entry) return false
      const tree = entry.parent.tree
      return tree.store[entry.options.id] === entry && !entry.disabled && tree.ctx.fiber.uid !== null
    } catch (error) {
      // 判据读不到时保守地全停：重载不能因为这里抛错而卡住，shutdown 的 finally 还必须释放目录锁。
      this.ctx.logger.warn('dsh-superagent: cannot tell whether a successor instance follows, stopping everything: %s', String(error))
      return false
    }
  }
  private async shutdown(): Promise<void> {
    this.closingFlag = true; if (this.setupRetry !== undefined) { clearTimeout(this.setupRetry); this.setupRetry = undefined }
    try {
      // 有后继的重载保留执行体的轮次（见 `keepingExecutors`）：不取消它们，也不为它们等 idle。
      // 判据也在 try 里：它无论怎么失败，finally 都必须关掉 Store 并释放目录锁。
      const keeping = this.keepingExecutors()
      const passes = this.passes.stop(); this.stopped.abort(); this.inbox.settleInbox()
      this.assessor.stop()
      const ids = [this.masterId, ...this.store.tickets.list().map(ticket => workerSessionId(ticket.id))]
      const service = agentsOf(this.ctx)
      const agents = ids.map(id => service?.get(id as SessionId)).filter((agent): agent is Agent => agent !== undefined)
      // 重载时不碰主会话与 worker 的轮次：它们连同作业、子代理由后继实例接管（`DshExecutor.resume`）。
      // 宿主退出或无后继的卸载照旧取消并等 idle；review 轮次的判据在 `DshExecutor.shutdown`（ca14ef43、6072168b）。
      if (!keeping) for (const agent of agents) agent.cancel({ kind: 'user' }, { keepInbox: true })
      // The host's graceful window is 3s: a turn that never settles must not hold the release past it.
      const settled = await until(Promise.allSettled([passes, this.effects.drain(), this.maintenance.stop(),
        ...(keeping ? [] : agents.map(agent => agent.whenIdle()))]), undefined, SHUTDOWN_SETTLE_MS)
      if (settled === false) console.error('[superagent] 关停前等待超时，继续释放：', SHUTDOWN_SETTLE_MS, 'ms')
      // The workers' jobs and subagents stop too: their ends would start worker turns without the tool limits released below.
      // A reload in this process keeps the swarm's running executors; an unload with no successor stops them (see `keepingExecutors`).
      await this.executor.shutdown({ keepExecutors: keeping })
      this.executor.dispose()
      this.sessions.dispose()
      for (const dispose of this.disposers.reverse()) dispose()
      await this.ctx.sessionPersistence.flush()
    } finally {
      // Close the database before releasing the directory lock so another process cannot open the database mid-write; a compromised lock may already be released.
      this.setup.restore()
      try { this.store.close() } finally {
        const unreleased = (error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release its state directory lock: %s',
          String(error)) }
        await this.releaseLock?.().catch(unreleased)
      }
    }
  }
}
