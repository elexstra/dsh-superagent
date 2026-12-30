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
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { lockSync } from 'proper-lockfile'
import { Engine, attentionMatter, contractOf, contractWake, followupTailMatter, key, latestAssignment, maintenanceTicket, reasonText, staleContractStatus, unclaimedFollowups, unclaimedFollowupsOf, type Attention, type ContractMatter, type EngineForSettings, type ReceiveResult, type Ticket, type Trigger } from '../core/index.ts'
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
import { endedWithoutReply, plain, textOf } from '../infra/session-message.ts'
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
import { batchNotice, closeRequestDecision, eventNotice, followupDecision, followupNotice, renderNotice,
  reviewBlockedDecision, reviewEndNotices, reviewSettledDecision, verifyDecision } from './notices.ts'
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
import { mainTools, type AttentionReplyRef, type MainToolsHost } from './tools/main.ts'
import { executorTools, type ExecutorToolsHost } from './tools/executor.ts'

/** How long an open maintenance ticket may stay unclosed after its worker reported ready before the orchestrator is nudged again. */
const MAINTENANCE_REPORT_NUDGE_MS = 30 * 60_000

/** The inbox a delivery takes: fixed, or read from the Session's status when it leaves (see `deliveryMode`). */
type InboxMode = 'queue' | 'steer' | (() => 'queue' | 'steer')
/** The inbox a delivery takes now: a fixed mode, or the one its source reads from the Session's status. */
const inboxMode = (mode: InboxMode): 'queue' | 'steer' => typeof mode === 'function' ? mode() : mode
/** One delivery the main Session owes, rendered once and waiting for the batch it leaves in (see `Runtime.deliver`). */
interface InboxItem {
  id: string
  text: string
  /** A lone candidate card picks its inbox when it leaves; a batch always queues for the next one. */
  mode: InboxMode
  /** Whether this item's source reads `decisionDelivered` as its record (see `Runtime.deliver`). */
  record: boolean
  /** The Eval a candidate card belongs to: its deadline starts when this message enters the main Session's history. */
  evalId?: string
  /** A step that leaves alone: it is never bundled with the decisions waiting beside it (see `Runtime.takeBatch`). */
  solo?: boolean
  done: Promise<void>
  resolve: () => void
  reject: (error: unknown) => void
}

// Source plugins interact with dsh-superagent exclusively through the `SourceHost` service interface.
declare module '@deepseek-ai/cordis' { interface Context { orchestrator: SourceHost } }
const now = (): string => new Date().toISOString()
/** 主会话的收件箱最多等这么久（从第一条进箱起算，后来的并入、不重新计时）再一起递出；2026-12-02 主人定稿：多条评估完成的待决策在一轮里一起评估。 */
const INBOX_WINDOW_MS = 2_000
/**
 * 一批最多几条、多少字节，两者取小：2026-12-02 只读查库 89 条 followup 决策实测，一条正文中位 664 字符 / 1186 字节、
 * p90 1074 / 2012、最大 1597 / 2908，5 条中位 3335 字符 / 5841 字节，正是一页 `orchestrator_read` 的规模（4000 字符），
 * 模型一次读得全；5 条最长的 6917 字符 / 12704 字节由 `INBOX_BYTES` 截到 2–3 条。上限不按窗口给：同一份日志里
 * orchestrator 的窗口是 1048576 token、最近一次请求占 435818（41.6%），按条数能装七十条——卡住的是一轮里逐条判断
 * 不漏条，不是窗口。
 */
const INBOX_ITEMS = 5
const INBOX_BYTES = 8_000
/**
 * 主会话决策的请求 id 前缀，形如 `<prefix><工单>:<状态时刻>`：这些 id 的条目在出门前按现成判据重算（见
 * `Runtime.inboxDecision`），已不欠的当场截掉。其它投递（候选卡、回执）没有可复核的判据，原样送。
 */
const DECISION_PREFIXES = ['close-request:', 'close-reminder:', 'review-blocked:', 'followups:', 'verify:'] as const
/**
 * 主会话一轮里**成功**调用过这些工具，就算这一轮已经动过手（上报前厅、回执、派单、裁决），收尾再问一句也不算对空气喊话。
 * 只认成功的调用：失败的工具调用没有办成任何事（见 `correctAirAsk`）。只读工具（`orchestrator_read`、
 * `orchestrator_eval`、`orchestrator_review_history`）与纯记账 / 配置类工具（ticket note、status request、
 * settings / policy / prompts 保存）不在内：读了、记了却没办，仍然算没着落。
 */
const ACTED_TOOLS = new Set(['dragon_report', 'orchestrator_reply', 'orchestrator_route', 'orchestrator_authorize', 'orchestrator_followup',
  'orchestrator_maintenance', 'orchestrator_maintenance_close', 'orchestrator_verify', 'orchestrator_revoke', 'orchestrator_rsi_review',
  'orchestrator_eval_decide', 'orchestrator_ticket_retry', 'orchestrator_ticket_interrupt', 'orchestrator_trigger_requeue',
  'orchestrator_thread_unsubscribe', 'swarm_decide', 'subagent'])
/**
 * 显性等回复的收尾句式（架构卷宗 §2.2）：说的是「等人点头」，不是陈述或提问事实。通配有界且不跨句号 / 换行，
 * 免得把一整篇报告算成一句等待。
 */
const WAITING_FOR_REPLY = [/你说[^。\n]{0,30}我就/, /等你(?:拍板|确认|回复|决定|点头)/, /要不要[^。\n]{0,30}开[^。\n]{0,10}单/,
  /请确认后我再/, /(?:静候|恭候|期待)你的?(?:回复|指示|确认|拍板)/]
/** 补投的唯一纠偏提醒：说清没人会回，并只给两条出路（直接办 / `dragon_report`）。 */
const AIR_ASK_REMINDER = '本轮你只在正文里等回复，但后台无人值守，没有人会回你。权限内可办的立刻调工具下放；超出权限或无法直接开单的立刻调 dragon_report 递交前厅。不要再问，直接办。'
/** 主会话的 orchestrator 工具参数里点名的工单，读不出就当作没有：只用于判定结果回来后复核哪张单的收件箱。 */
function ticketIdOfToolArguments(args: string | undefined): string | undefined {
  if (!args) return undefined
  try {
    const parsed = JSON.parse(args) as { ticket_id?: unknown }
    return typeof parsed.ticket_id === 'string' && parsed.ticket_id ? parsed.ticket_id : undefined
  } catch { return undefined }
}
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

/** A decision an ended ticket still owes the main Session: its request id and value (see `followupDecision`, `verifyDecision`). */
type StartupDecision = { id: string; value: Record<string, unknown> }
/**
 * Replays what ended tickets still owe the main Session after a restart: the follow-ups no follow-up ticket has taken
 * up yet (the taken ones belong to the ticket that carries them, see `unclaimedFollowups`), and the ends whose
 * verification is still pending, each at most once however its earlier delivery ended (see `deliverDecision`).
 * One ticket scan feeds every ticket: scanning the table inside the loop made a start quadratic in tickets
 * (546 scans of 546 tickets, 58.9 s measured on the 2026-12-09 store).
 * `skip` names the tickets whose following items the main Session already read in a close request: their end's
 * follow-up and verification decisions are not re-sent (`close-request` itself stays `deliver`'s business).
 */
export function replayDecisions(store: Pick<Store, 'tickets'>, deliver: (kind: 'decision' | 'verification' | 'close', decision: StartupDecision) => void,
  skip?: (ticket: Ticket) => boolean): void {
  const records = store.tickets.list()
  // 一次全表扫描算出每张单未接手的条目：逐单调用 `unclaimedFollowups` 会让开场变成 O(n²)（见 `unclaimedFollowupsOf`）。
  const unclaimed = unclaimedFollowupsOf(records)
  for (const ticket of records) {
    const skipped = skip?.(ticket) ?? false
    const decision = followupDecision(ticket, unclaimed.get(ticket.id) ?? [], records)
    if (decision && !skipped) deliver('decision', decision)
    // 被链深闸住的那一层，重启后由下面的契约补报接手，不再是主会话的一条决策。
    // review 已结的一轮（交卷待关单或报阻）同样欠一条决策（2026-12-20）：重启后 orchestrator 仍要关单、退回或裁决。
    const settled = reviewSettledDecision(ticket)
    if (settled) deliver('close', settled)
    const verification = verifyDecision(ticket, records)
    if (verification && !skipped) deliver('verification', verification)
  }
}

/** The most events one maintenance round folds, so a backlog can never bloat the KV row or the round. */
const MAINTENANCE_EVENT_CAP = 500
/** The host's heartbeat beat: it rewrites `<stateDir>/heartbeat`, and the status file is refreshed on the same beat. */
const HEARTBEAT_MS = 10_000
/** 状态文件里一条提问的预览长度：一行足够分清旧问题与新问题，全文留在工单上。 */
const ATTENTION_PREVIEW_CHARS = 200
/** The read-only status file dsh-superagent keeps beside the heartbeat in `machine.stateDir` (see docs/ARCHITECTURE.md). */
export const RUNTIME_STATUS_FILE = 'runtime-status.json'

/** Which code this process loaded, hashed once at startup (see `codeIdentity`). */
type CodeIdentity = { version: string; module: { file: string; sha256: string }; entry: { file: string; sha256: string } }
/** 打开工单上仍挂着的一条提问，按状态文件读到的样子：`question` 是预览，不是全文。 */
type AttentionStatus = { ticketId: string; askedAt: string | null; question: string }
/**
 * What the status file reports: the runtime's own readiness, every entry on its health board, the executor load and the
 * open questions (a seat cannot read the panel's HTTP API, see docs/ARCHITECTURE.md).
 */
type RuntimeStatusView = { ready: boolean; health: Readonly<Record<string, Health>>
  load: ExecutorLoad & { maxWorkers: number }; attention: readonly AttentionStatus[] }

/** A file's SHA-256 as uppercase hex, the way the deployment ledger (`scripts/deploy-lib.mjs`) writes its hashes. */
function sha256(file: string): string { return createHash('sha256').update(readFileSync(file)).digest('hex').toUpperCase() }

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
 * The read-only status file at `<stateDir>/runtime-status.json`, documented in docs/ARCHITECTURE.md: a seat reads
 * it after an HMR reload to judge whether the plugin reloaded, is ready and healthy, without host logs or the
 * management HTTP API (which answers 401 outside the panel). It never replaces the heartbeat. Writes are atomic
 * (temporary file + rename) and never throw: a status file that cannot be written must not affect running.
 */
class RuntimeStatus {
  constructor(private readonly directory: string, private readonly identity: CodeIdentity) {}
  get path(): string { return join(this.directory, RUNTIME_STATUS_FILE) }
  write(view: RuntimeStatusView, at = now()): void {
    const value = { at, pid: process.pid, ready: view.ready,
      health: Object.fromEntries(Object.entries(view.health).map(([name, item]) => [name, { state: item.state, detail: item.detail, at: item.at ?? null }])),
      load: view.load, attention: view.attention,
      ...this.identity }
    const temporary = `${this.path}.${process.pid}.tmp`
    try {
      writeFileSync(temporary, `${JSON.stringify(value, undefined, 2)}\n`, { mode: 0o600 })
      renameSync(temporary, this.path)
    } catch {
      try { rmSync(temporary, { force: true }) } catch { /* Nothing left to clean. */ }
    }
  }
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
  /** Deliveries waiting for the main Session, by their own request id, in arrival order (see `deliver`). */
  private readonly inbox = new Map<string, InboxItem>()
  /** The batch window's one timer, armed by the first delivery and never pushed back; `undefined` once it fired. */
  private inboxTimer?: ReturnType<typeof setTimeout>
  /** The flush in progress, so the timer and a resuming pass never deliver the same items twice. */
  private flushing?: Promise<void>
  /** The batch being sent now: out of `inbox` but not yet settled, so a stop can settle it too (see `settleInbox`). */
  private sending: InboxItem[] = []
  /** Candidate cards the main Session claimed, by message id: a step that claimed one and ended without taking it can never deliver it. */
  private readonly claimedCards = new Set<string>()
  /** The main Session's open turn, from its `turn/start`/`turn/end` events; `undefined` when the host never reported one (see `closeRequestDelivered`). */
  private mainTurn?: number
  /** Last ready-report nudge per maintenance ticket, so an ignored report is reminded without a message storm. */
  private readonly maintenanceNudges = new Map<string, { key: string; at: number }>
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
        deliver: (id, value, evalId) => this.deliver(id, value, () => deliveryMode(this.ctx.agents.get(this.masterId as SessionId)?.status), false, false, evalId), candidateCard: candidate => candidateCard(links, candidate),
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
            this.recheckInbox(event.data.ticketId)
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
            const deferred = event.type === 'ticket.ended' && record?.ended !== undefined && this.closeRequestDelivered(record.id, record.ended.at)
            if (!deferred) {
              // The end's one decision: the follow-ups its review listed that no follow-up ticket has taken up yet need a new
              // ticket, which only the main Session can open.
              const decision = record ? followupDecision(record, unclaimedFollowups(record, records), records) : undefined
              if (decision) this.deliverDecision(decision)
              // 2026-12-06 主人定案：review 已完结的工单返回时主会话必须核验。这条与 followup 决策走同一条投递，不是新增
              // 结束通知——核对本身是只有主会话能做的决定（`orchestrator_verify`）。
              const verification = record ? verifyDecision(record, records) : undefined
              if (verification) this.deliverVerification(verification)
            }
          } else if (event.type === 'ticket.verified') {
            // 核过之后条目才进池（2026-12-07 主人定案：follow-up 是建单入口，进池前必须核过）：confirmed 的条目在
            // 这一步才变成主会话要开的单，判死的条目在这里就没有下文了。
            const record = store.tickets.get(event.data.ticketId)
            const records = record ? store.tickets.list() : []
            const decision = record ? followupDecision(record, unclaimedFollowups(record, records), records) : undefined
            if (decision) this.deliverDecision(decision)
          } else if (event.type === 'ticket.review_settled') {
            // review 结了（交卷待关单或报阻，2026-12-20）：决策与核验同一条 solo 投递，重启由 `replayDecisions` 重放。
            const record = store.tickets.get(event.data.ticketId)
            const decision = record ? reviewSettledDecision(record) : undefined
            if (decision) this.deliverSettled(decision)
          } else if (event.type === 'process.error') {
            // 同一类流程错误按稳定类别计数，满阈值时把一条可直接行动的消息送到主会话（见 `ProcessErrors`）。
            this.processErrors.record(event.data)
          } else if (event.type === 'followup.needsReply') {
            // 一次手工开单被链深闸住（2026-12-12 主人定稿第 6 条）：条目留在池里。阶段三起它是一件契约，
            // 前厅用 dragon_decide 决定说回来源会话、另开普通单还是关掉（见 `followupTailMatter`）。
            const gated = store.tickets.get(event.data.ticketId)
            const matter = gated ? followupTailMatter(gated) : undefined
            if (matter) this.reportMatter(matter)
          } else if (!this.quiet) {
            const notice = eventNotice(event)
            if (notice) sessions.notify(...notice)
          }
          // A ready, blocked or failed report waits for the review layer: ask the reviewer Session to check the delivered
          // work, or to decide how the ticket continues.
          if (event.type === 'ticket.review') this.raiseReview(event.data.ticketId, event.data.assignmentId, event.data.summary, event.data.at,
            event.data.state, event.data.by)
          // A worker's question goes to the review layer first: it decides, and only asks a person when it cannot.
          if (event.type === 'ticket.question') this.raiseReview(event.data.ticketId, event.data.assignmentId, event.data.question, event.data.at, 'question')
          // 一条 attention 也是一件契约（阶段三）：写进契约台账，前厅从 dragon_inbox 一处看到它，不再另发一条纯文本 relay。
          // 一天后的重问只更新工单上的问次；契约按 attention id 幂等，不重复打扰。
          if (event.type === 'ticket.attention' && !this.quiet) {
            const asked = store.tickets.get(event.data.ticketId)
            const matter = asked ? attentionMatter(asked) : undefined
            if (matter) this.reportMatter(matter)
            if (asked) this.deliverAttentionAsk(asked)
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
      const evaluateDue = () => { engine.evaluateDue(); evals.set(evalsHealth(store)); this.drainInbox() }
      const passes = this.passes = new Passes({ engine: { receive: trigger => engine.receive(trigger), evaluateDue, assignmentHealth: () => engine.assignmentHealth(),
        attentionDue: () => engine.attentionDue(), aggregateFollowups: () => engine.aggregateFollowups() }, effects,
        reconcile: async () => {
          // Legacy stale attention (a later blocked review already superseded the question) is cleared before the
          // contract and candidate checks; each cleared ticket gets a swarm tick so its blocked decision can go out.
          for (const ticketId of this.engine.settleStaleAttention()) void this.executor.swarmTick(ticketId)
          await this.reconcileCandidates()
          this.reconcileContracts()
          this.reconcileAttentionAsks()
          this.reconcileMaintenanceReports()
        },
        reconcileExecutor: () => this.executor.reconcile(),
        maintenance: () => this.maintenance.due(),
        health: this.runtimeHealth, lifetime: this.lifetime, configured: () => setup.configured(), closing: () => this.closing() })
      this.sourceDeps = { store, engine, outbox, commands, sources, get ready() { return runtime.ready },
        get deployment() { return setup.deployment }, configured: () => setup.configured(),
        get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem }, receive: trigger => passes.receive(trigger) }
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
        deferAttentionReply: binding => this.deferAttentionReply(binding),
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
    this.recoverAttentionReplies()
    await this.reconcileCandidates()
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
      if (kind === 'decision') this.deliverDecision(decision)
      else this.deliverVerification(decision)
    }, ticket => ticket.ended !== undefined && this.closeRequestRecorded(ticket.id, ticket.ended.at))
    // 阶段三：attention 与被链深闸住的 followup 尾巴也是契约件；重启后把仍挂着的事项补报一遍
    // （去重键幂等，已经处理过的不再打扰，旧版本的存量也在这里补进台账）。
    for (const ticket of this.store.tickets.list()) {
      for (const matter of [attentionMatter(ticket), followupTailMatter(ticket)]) if (matter) this.reportMatter(matter)
    }
    for (const ticket of this.store.tickets.open()) this.deliverAttentionAsk(ticket)
    this.reconcileContracts()
    // A reload can drop the review notice of a report that arrived mid-restart: re-raise it for every open ticket whose
    // latest assignment reported ready, blocked or failed (a notice already delivered is deduplicated by request id).
    for (const ticket of this.store.tickets.open()) {
      const latest = latestAssignment(ticket)
      const report = latest?.report
      if (latest && report && (report.state === 'ready' || report.state === 'blocked' || report.state === 'failed')) {
        this.raiseReview(ticket.id, latest.id, report.summary, report.at, report.state, report.by)
      }
    }
    this.passes.start()
    // 插件热重载完成：已有持久状态的安装立刻排一次快巡检（首次启动不排，架构 §3.1）。
    this.maintenance.onStart()
    this.effects.start()
    this.runtimeHealth.set({ state: 'ready', detail: 'Orchestrator is ready', at: now() })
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
        try { this.finishAttentionReplies(session.id, ended?.turn, ended?.reason) }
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
        if (ticketId) this.recheckInbox(ticketId)
        return
      }
      if (event.type === 'turn/end') {
        this.correctAirAsk(airAsk, session.id)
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
        this.owedDecisions()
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
  /**
   * 登记一件已结算的 attention 契约：它的询问已清，等这一轮结束时把前厅的最终 assistant 回复（非人回复）Trigger
   * 绑上去。不要求也不取本轮的人话；同一轮多件契约共享这一轮的同一条助手回复。
   */
  private deferAttentionReply(binding: AttentionReplyRef): void {
    const key = KV.runtime.attentionReply(binding.sessionId, binding.turn)
    this.store.atomic(() => {
      const current = this.store.get(key)
      const bindings = current?.bindings ?? []
      if (bindings.some(item => item.contractId === binding.contractId)) return
      this.store.set(key, { sessionId: binding.sessionId, turn: binding.turn,
        bindings: [...bindings, { contractId: binding.contractId, ticketId: binding.ticketId, attentionId: binding.attentionId }] })
    })
  }
  /**
   * 回合结束时把该轮最后一条助手回复做成 Session 来源的 agent_reply Trigger（id=那条助手消息、human:false、
   * owner 会话才带 owner），落库并把它的 id 补回契约 resolution.replyTriggerId。人话与助手回复被合成一条人
   * Trigger 的那种记录不参与这里：绑的只是助手回复本身。回合以 blocked/aborted/error 收尾时没有可绑的最终回复，
   * 清掉待绑记录即可；没有待绑记录的回合不做事。
   */
  private finishAttentionReplies(sessionId: string, turn: number | undefined, reason: unknown): void {
    if (typeof turn !== 'number') return
    const key = KV.runtime.attentionReply(sessionId, turn)
    const pending = this.store.get(key)
    if (!pending?.bindings.length) return
    this.store.delete(key)
    if (endedWithoutReply(reason)) return
    const reply = this.lastAssistantReply(sessionId, turn)
    if (!reply) {
      this.ctx.logger.warn('dsh-superagent: no assistant reply found to bind %d attention contract(s) of %s turn %d',
        pending.bindings.length, sessionId, turn)
      return
    }
    const trigger = this.attentionReplyTrigger(sessionId, reply, pending.bindings.map(item => item.contractId))
    if (!this.store.triggers.get(trigger.id)) {
      // Let the Session Source's turn/end handler receive the same agent_reply first when it is going to: saving the
      // Trigger synchronously here would make its Intake.receive return duplicate and swallow that candidate. The
      // microtask saves it only when no Source handler stored it (structured turns and tests without a Session Source).
      queueMicrotask(() => {
        try { if (!this.closing() && !this.store.triggers.get(trigger.id)) this.store.triggers.save(trigger) }
        catch (error) { this.ctx.logger.warn('dsh-superagent: saving attention reply Trigger failed: %s', String(error)) }
      })
    }
    for (const binding of pending.bindings) {
      const contract = this.store.contracts.get(binding.contractId)
      if (!contract || contract.status !== 'answered' || !contract.resolution) continue
      if (contract.resolution.replyTriggerId === trigger.id) continue
      try { this.store.contracts.update(contract.id, { resolution: { ...contract.resolution, replyTriggerId: trigger.id } }) }
      catch (error) { this.ctx.logger.warn('dsh-superagent: binding reply %s to contract %s failed: %s', trigger.id, contract.id, String(error)) }
    }
  }
  /** The Session events of one open turn's last assistant message carrying text; the assistant reply, never a human message. */
  private lastAssistantReply(sessionId: string, turn: number): { id: string; text: string } | undefined {
    const agent = this.ctx.agents.get(sessionId as SessionId)
    const events = (agent?.session.snapshotEvents() ?? []) as readonly { type?: string; data?: unknown }[]
    let current: number | undefined
    let reply: { id: string; text: string } | undefined
    for (const event of events) {
      const data = event.data as { turn?: number; message?: { id?: unknown; content?: unknown } } | undefined
      if (event.type === 'turn/start') { current = typeof data?.turn === 'number' ? data.turn : undefined; continue }
      if (event.type !== 'assistant/message') continue
      const messageTurn = typeof data?.turn === 'number' ? data.turn : current
      if (messageTurn !== turn) continue
      const id = data?.message?.id
      if (typeof id !== 'string') continue
      const text = textOf(data?.message?.content)
      if (text) reply = { id, text }
    }
    return reply
  }
  /** Same shape the Session Source would give the turn's agent reply Trigger, saved without routing a second candidate. */
  private attentionReplyTrigger(sessionId: string, reply: { id: string; text: string }, contractIds: string[]): Trigger {
    const config = this.sources.instance<{ replySessionId?: string; addressed?: string;
      sessionIds?: { id?: string; owner?: unknown }[] }>('session')?.config
    const target = config?.replySessionId || sessionId
    const owner = config?.sessionIds?.some(entry => entry?.id?.trim() === sessionId
      && (entry.owner === true || String(entry.owner).trim().toLowerCase() === 'true')) ?? false
    return { id: reply.id, source: 'session', threads: [{ source: 'session', id: sessionId }],
      actor: { source: 'session', id: '' }, human: false, ...(owner ? { owner: true as const } : {}),
      ...(config?.addressed === 'direct' ? { addressed: 'direct' as const } : {}), at: now(), text: plain(reply.text),
      channel: { source: 'session', thread: target, address: { sessionId: target } },
      meta: { sessionId, agent_reply: true, attentionContractIds: contractIds } }
  }
  /** 复制重载后补收在启动空窗里已经结束的待绑回合；仍在进行中的回合留给 turn/end 监听。 */
  private recoverAttentionReplies(): void {
    for (const key of this.store.keys(KV.runtime.attentionReply)) {
      const pending = this.store.get(key)
      if (!pending) continue
      const agent = this.ctx.agents.get(pending.sessionId as SessionId)
      const events = (agent?.session.snapshotEvents() ?? []) as readonly { type?: string; data?: unknown }[]
      const ended = events.find(event => event.type === 'turn/end'
        && (event.data as { turn?: number } | undefined)?.turn === pending.turn)
      if (!ended) continue
      const reason = (ended.data as { reason?: unknown } | undefined)?.reason
      try { this.finishAttentionReplies(pending.sessionId, pending.turn, reason) }
      catch (error) { this.ctx.logger.warn('dsh-superagent: recovering attention reply binding failed: %s', String(error)) }
    }
  }
  /**
   * 回合末防空喊（架构卷宗 §2.2 的机械守卫）：后台调度无人值守，正文里的「你说开我就开」没有人会回答，问题就此沉底。
   * 这一轮既没有**成功**调用上行 / 派单工具（`ACTED_TOOLS`，失败的结果不算）、最后一条正文又在显性等回复
   * （`WAITING_FOR_REPLY`）时，补投一次纠偏提醒并记告警；同一轮最多一次（`corrected`，防死循环）。
   * 判据只用主会话自己的回合事件，由 `watchCards` 记下。
   */
  private correctAirAsk(turn: { turn: number; acted: boolean; lastText: string; corrected: boolean }, sessionId: string): void {
    if (turn.corrected || turn.acted) return
    if (!WAITING_FOR_REPLY.some(pattern => pattern.test(turn.lastText))) return
    turn.corrected = true
    this.ctx.logger.warn('dsh-superagent: the orchestrator ended turn %d asking for a reply nobody will send (no acting tool called): %s',
      turn.turn, turn.lastText.slice(0, 200))
    this.sessions.prompt(sessionId, `air-ask:${sessionId}:${turn.turn}`, AIR_ASK_REMINDER, 'queue')
      .catch(error => { this.ctx.logger.warn('dsh-superagent: delivering the air-ask reminder failed: %s', String(error)) })
  }
  /**
   * Reconciles the Evals whose card went out but was never seen, at every start and every pass: a card already in the
   * main Session history counts as seen at that step's time (not at this pass or restart), one still waiting in the
   * inbox waits, and one in neither is recovered within `REQUEUES`. An Eval whose card was never sent keeps its
   * `assessment` effect; a missing one is enqueued again, as the schema migration once did for every such Eval.
   */
  private async reconcileCandidates(): Promise<void> {
    if (this.closing()) return
    for (const thread of this.store.threads.active()) {
      const evaluation = thread.evaluating
      if (!evaluation || evaluation.delivered) continue
      if (evaluation.card === undefined) {
        if (!this.effects.pending('assessment', evaluation.id)) this.effects.enqueue('assessment', evaluation.id, { triggerId: evaluation.triggerIds[0]! })
        continue
      }
      // A card the inbox is sending or a claimed step may still take is not lost.
      if (this.claimedCards.has(evaluation.card) || this.effects.pending('assessment', evaluation.id)) continue
      const place = await this.sessions.locate(this.masterId, evaluation.card)
      if (place.where === 'history') this.engine.candidateSeen(evaluation.card, new Date(place.at).toISOString())
      // A hot reload forgets the claims made before it: a card of a step still running is then in neither place, and judging
      // it lost would requeue it while the same card is on its way into history. Decide it after the Session is idle.
      else if (place.where === 'none' && this.ctx.agents.get(this.masterId as SessionId)?.status !== 'running') this.engine.candidateLost(evaluation.card)
    }
  }
  /**
   * Auto-consumes front-hall contracts whose source matter the ticket pipeline already handled: an attention
   * replaced by a newer question, a question cleared/ended without needing the front hall, or a follow-up tail whose
   * items were all taken up or closed. It never consumes a live matter; those still wait for the front hall.
   */
  private reconcileContracts(): void {
    if (this.closing()) return
    const pending = this.store.contracts.pending()
    if (!pending.length) return
    const tickets = this.store.tickets.list()
    for (const contract of pending) {
      const ticket = contract.sourceTicketId ? tickets.find(item => item.id === contract.sourceTicketId) : undefined
      const status = staleContractStatus(contract, ticket, tickets)
      if (!status) continue
      try { this.store.contracts.update(contract.id, { status }) } catch (error) {
        // A concurrent reader/decision may already have settled or moved it; the next pass sees the fresh row.
        this.ctx.logger.warn('dsh-superagent: settling stale contract %s failed: %s', contract.id, String(error))
      }
    }
  }

  /**
   * Reminds the orchestrator about an open maintenance ticket whose latest report is ready but which was never
   * closed (a steered turn or a lost relay left it silent). The normal maintenance report path still carries the
   * full body; this is only the periodic floor, at most once per nudge window.
   */
  private reconcileMaintenanceReports(): void {
    if (this.closing()) return
    const nowMs = Date.now()
    for (const ticket of this.store.tickets.list()) {
      if (!maintenanceTicket(ticket) || ticket.ended || ticket.revoked || ticket.hold || ticket.attention) continue
      const assignment = latestAssignment(ticket)
      const report = assignment?.report
      if (!assignment || !report) continue
      const reportAt = Date.parse(report.at)
      if (!Number.isFinite(reportAt) || nowMs - reportAt < MAINTENANCE_REPORT_NUDGE_MS) continue
      const reportKey = `${assignment.id}:${report.state}:${report.at}`
      const last = this.maintenanceNudges.get(ticket.id)
      if (last?.key === reportKey && nowMs - last.at < MAINTENANCE_REPORT_NUDGE_MS) continue
      const window = String(Math.floor(nowMs / MAINTENANCE_REPORT_NUDGE_MS))
      if (report.state === 'ready') {
        this.maintenanceNudges.set(ticket.id, { key: reportKey, at: nowMs })
        this.sessions.relay(key('maintenance-nudge', ticket.id, reportKey, window),
          `【维修单续办】维修单 ${ticket.id} 的 worker 已报 ready（assignment ${assignment.id}，${report.at}），但工单仍未关闭。\n`
          + `报告摘要：${report.summary.slice(0, 1500)}\n`
          + '请按维护流程复核并调用 orchestrator_maintenance_close（带重跑命令与实际输出）关单，或用 orchestrator_authorize 继续派工；不要只结束本轮。')
      } else if ((report.state === 'blocked' || report.state === 'failed')
        && assignment.state === 'running' && ticket.undelivered.length === 0
        && this.ctx.agents.get(workerSessionId(ticket.id) as SessionId)?.status !== 'running') {
        // 2026-12-27（维修单 6ae40692）：worker 报 blocked/failed 后工单归 orchestrator 裁决；它可能把工单挂在
        // 前置工单的 hold 上，而前置结案解除 hold 后没有任何输入会再叫醒 worker，orchestrator 又误以为它会自己复测。
        // 在这里补一条待指令提醒，逼它 authorize 下一步或按 ready 报告关单，不再让维修单在队列里空转。
        const release = ticket.holdReleases?.at(-1)
        this.maintenanceNudges.set(ticket.id, { key: reportKey, at: nowMs })
        this.sessions.relay(key('maintenance-wait', ticket.id, reportKey, release?.at ?? '', window),
          `【维修单待指令】维修单 ${ticket.id} 的 worker 已报 ${report.state} 后停住（assignment ${assignment.id}，${report.at}），`
          + `当前无 hold、无待投递输入，worker 也不在运行${release ? `；上次 hold 已于 ${release.at} 自动解除` : ''}。它不会自己复测或交 ready。\n`
          + `报告摘要：${report.summary.slice(0, 1500)}\n`
          + '请裁决：要它继续就用 orchestrator_authorize 把下一步写成 instruction（例如按一手来源重跑探针并报 ready）；'
          + '只有最新报告是 ready 后才能用 orchestrator_maintenance_close 关单，确需人拍板的按既有提问流程上报。')
      }
    }
  }

  private attentionAskId(attention: Attention): string {
    const count = attention.askCount ?? 1
    return count > 1 ? key('attention-reply', attention.id, String(count)) : key('attention-reply', attention.id)
  }

  /**
   * Delivers the plain-text ask for a ticket's current attention to non-front channels once: the receipt under the
   * ask's deterministic id gates repeats, and the front-hall contract bus is the only front-hall path (Replies/Outbox
   * drop a front-hall duplicate when that attention's contract already exists). The ask is the question itself.
   */
  private deliverAttentionAsk(ticket: Ticket): void {
    const attention = ticket.attention
    if (!attention) return
    const id = this.attentionAskId(attention)
    if (this.store.receipts.get(id)) return
    try {
      this.engine.reply({ purpose: 'attention', ticketId: ticket.id, question: attention.question, text: attention.question })
    } catch (error) {
      this.ctx.logger.warn('dsh-superagent: delivering attention ask for %s failed: %s', ticket.id, String(error))
    }
  }

  /** Re-delivers any open ticket attention whose ask has no receipt yet (startup/reconcile 补投). */
  private reconcileAttentionAsks(): void {
    for (const ticket of this.store.tickets.open()) this.deliverAttentionAsk(ticket)
  }

  /**
   * Writes one front-hall matter into the contract ledger and wakes the front hall once with its minimal signature
   * (阶段三): the contract is the one record the front hall reads with `dragon_inbox`, replacing the separate text
   * relays. A repeated dedupe key writes nothing and wakes nobody again.
   */
  private reportMatter(matter: ContractMatter): void {
    const saved = this.store.contracts.save(contractOf(matter, new Date().toISOString()))
    if (saved.created) this.toolHost.front(`contract:${saved.contract.id}`, contractWake(saved.contract))
  }
  /**
   * Delivers a ticket end's follow-up decision to the main Session, and records the delivery under its request id so no
   * later start sends it again.
   *
   * The record is what a restart can rely on: a decision the main Session already received leaves nothing in its inbox
   * or history once a cancel dropped it, which is exactly the case `AgentDelivery.holds` cannot recognize — a start then
   * took it for a decision never delivered and sent it again (2026-11-30: 108 canceled decisions piled up in the main
   * Session's `next-turn` queue, 110 sent on 11-29 and 109 on 11-30, each start adding one per ended ticket). The
   * record is written after the delivery resolves: a crash before it leaves either the message in the inbox, which
   * `holds` deduplicates, or no message at all, which is what the replay is for.
   *
   * 2026-12-02：决策不再各自一条消息递出——它进收件箱，等窗口里的同伴一起走（见 `deliver`）；凭据由 `record` 按条写。
   */
  private deliverDecision(decision: { id: string; value: Record<string, unknown> }): void {
    if (this.store.get(KV.runtime.decisionDelivered(decision.id)) !== undefined) return
    this.track(this.deliver(decision.id, decision.value, 'queue', true)
      .catch(error => { this.ctx.logger.warn('dsh-superagent: delivering the follow-up decision %s failed: %s', decision.id, String(error)) }))
  }
  /**
   * 核验决策（2026-12-06 主人定案：review 已完结的工单返回时主会话必须核验）不并进收件箱的批：它是每条完结固定的一步，
   * 不与同窗口的 followup 决策争批位。它仍走收件箱这条路，因此与 followup 决策同享暂停与失败重试：暂停时留在箱里、
   * 由恢复的那一趟补发；被拒收后留在箱里，窗口到点单独再试（见 `takeBatch` 的 `solo`）。请求 id 与凭据按条记，重启由
   * `initialize` 重放仍 pending 的核验。
   */
  private deliverVerification(decision: { id: string; value: Record<string, unknown> }): void {
    this.deliverSolo(decision, 'verification')
  }
  /**
   * review 已结的一轮（2026-12-20）：交卷待关单的，orchestrator 决定正式关单还是退回；报阻的，由它决定继续、挂起、
   * 转人工或关单。与核验同一条 solo 投递路径，重启由 `replayDecisions` 重放。
   */
  private deliverSettled(decision: { id: string; value: Record<string, unknown> }): void {
    this.deliverSolo(decision, 'review settled')
  }
  /** One fixed step of a ticket's lifecycle, delivered alone rather than batched with the decisions of a window. */
  private deliverSolo(decision: { id: string; value: Record<string, unknown> }, what: string): void {
    this.track(this.deliver(decision.id, decision.value, 'queue', true, true)
      .catch(error => { this.ctx.logger.warn('dsh-superagent: delivering the %s decision %s failed: %s', what, decision.id, String(error)) }))
  }
  /**
   * 回合收尾兜底（2026-12-22）：主会话一轮结束时按实态复核一次。
   * - 已结束的单：close-request 曾经送达过的不再重发同一批余项的 followups/verify——那些条目已逐条列在
   *   close-request 正文里，主会话可以带 verdicts 裁决或另调 orchestrator_followup；没送达过 close-request 的结束
   *   （PR merged、执行体自己结束等）照旧送核验。
   * - 仍在待关单的单：close-request 没送达就送它；已送达而这一轮既没关也没退的，只再提醒一次 close-request 本身
   *   （`close-reminder:<工单>:<预结案时刻>`，同一状态一次），不生成 followups/verify 对。
   * 每条用自己的请求 id，它带着算出它的状态时刻：同一欠项同一状态只补一次，状态变了才有新身份。
   */
  private owedDecisions(): void {
    if (this.closing() || this.paused()) return
    replayDecisions(this.store, (kind, decision) => {
      // 已在箱里等窗口的那条不再跟踪一次：窗口到点时它自己会走（出门前仍会复核）。
      if (this.inbox.has(decision.id)) return
      if (kind === 'decision') this.deliverDecision(decision)
      else if (kind === 'verification') this.deliverVerification(decision)
      else this.deliverSettled(decision)
    }, ticket => ticket.ended !== undefined && this.closeRequestDelivered(ticket.id, ticket.ended.at))
    // 待关单且原决策已送达：提醒一次它本身，不再重复余项。
    for (const ticket of this.store.tickets.list()) {
      if (ticket.ended || ticket.revoked || !ticket.pendingClose) continue
      const decision = closeRequestDecision(ticket)
      if (!decision) continue
      // 原决策还在箱里或从未送达：上面那条重放就是它的投递，这里不抢。
      if (this.inbox.has(decision.id) || !this.closeRequestRecorded(ticket.id, ticket.pendingClose.proposedAt)) continue
      const reminder = this.closeReminder(ticket, decision)
      if (this.inbox.has(reminder.id) || this.store.get(KV.runtime.decisionDelivered(reminder.id)) !== undefined) continue
      this.deliverSettled(reminder)
    }
  }
  /** The once-per-state reminder of a pre-close the main Session has read but neither closed nor returned. */
  private closeReminder(ticket: Ticket, decision: StartupDecision): StartupDecision {
    return { id: `close-reminder:${ticket.id}:${ticket.pendingClose!.proposedAt}`, value: decision.value }
  }
  /**
   * The decision family and ticket an inbox id names (`<prefix><ticket>:<state at>`); `undefined` for any other
   * delivery (a candidate card, a receipt). One parse serves both the send-time re-check and the per-ticket sweep.
   */
  private decisionOf(id: string): { prefix: typeof DECISION_PREFIXES[number]; ticketId: string } | undefined {
    const prefix = DECISION_PREFIXES.find(item => id.startsWith(item))
    if (!prefix) return undefined
    const ticketId = id.slice(prefix.length, id.indexOf(':', prefix.length))
    return ticketId ? { prefix, ticketId } : undefined
  }
  /**
   * The decision a waiting delivery names, recomputed from the store as it is now: `null` when the id is not one of
   * `DECISION_PREFIXES` (a candidate card or a receipt is not re-checked), `undefined` when the decision is no longer
   * owed, and the fresh decision when it is. Each prefix uses the function that raised it
   * (`closeRequestDecision` / `reviewBlockedDecision` / `followupDecision` + `unclaimedFollowups` / `verifyDecision`):
   * there is no second rule for what an entry is worth.
   */
  private inboxDecision(id: string, records?: readonly Ticket[]): StartupDecision | undefined | null {
    // 关停途中库可能已经关了：把条目留给 `settleInbox` 去 reject，不在这里读库。
    if (this.closing()) return null
    const named = this.decisionOf(id)
    if (!named) return null
    const ticket = this.store.tickets.get(named.ticketId)
    // 单都不在了，就没有什么可决定的。
    if (!ticket) return undefined
    // 按前缀各用各的生成函数：close-request 与 review-blocked 可以在同一张单上并存
    // （提问分支与 reviewGateFailed 都不清 pendingClose），拿 reviewSettledDecision 一把判会把仍欠的那条截掉，
    // 而重放只重算 blocked，等于丢单。
    if (named.prefix === 'close-request:') return closeRequestDecision(ticket)
    if (named.prefix === 'review-blocked:') return reviewBlockedDecision(ticket)
    if (named.prefix === 'close-reminder:') {
      const pending = ticket.pendingClose
      if (!pending || ticket.ended || ticket.revoked) return undefined
      const decision = closeRequestDecision(ticket)
      return decision ? { id: `close-reminder:${ticket.id}:${pending.proposedAt}`, value: decision.value } : undefined
    }
    const all = records ?? this.store.tickets.list()
    return named.prefix === 'followups:'
      ? followupDecision(ticket, unclaimedFollowups(ticket, all), all)
      : verifyDecision(ticket, all)
  }
  /**
   * Whether this end's pre-close decision was recorded as delivered: its id is
   * `close-request:<ticket>:<pendingClose.proposedAt>`, and `Tickets.close` ends the ticket at `pendingClose.at`
   * (the two are written equal).
   */
  private closeRequestRecorded(ticketId: string, at: string): boolean {
    return this.store.get(KV.runtime.decisionDelivered(`close-request:${ticketId}:${at}`)) !== undefined
  }
  /**
   * Whether this ticket's pre-close decision already reached the main Session before this end, judged within a known
   * open turn: a caller whose host reports no turn events (tests, or a host that never sends them) keeps the old
   * immediate delivery instead of being held on a round the runtime cannot judge (see `mainTurn`).
   */
  private closeRequestDelivered(ticketId: string, endedAt: string): boolean {
    if (this.mainTurn === undefined) return false
    return this.closeRequestRecorded(ticketId, endedAt)
  }
  /**
   * 出门前复核一条待发投递：已不欠的当场截掉（来源 resolve，什么都不发，也不为没发出去的东西写 `decisionDelivered`
   * 记录）。id 变了说明旧条目已被新的状态取代（预结案换了 proposedAt、followup 清单换了结束时刻、blocked 与待关单
   * 互换），同样丢掉：新条目由状态变化的那条投递路径（事件或 turn/end 兜底）重新送来，这里不改写它的身份。
   * 仍欠且 id 相同的按当前决策重渲染，等它的时候清单缩了也不会把旧清单发出去。
   * @returns 条目是否留在收件箱里。
   */
  private recheck(item: InboxItem, records?: readonly Ticket[]): boolean {
    const current = this.inboxDecision(item.id, records)
    if (current === null) return true
    if (!current || current.id !== item.id) { this.drop(item); return false }
    item.text = renderNotice(current.value)
    return true
  }
  /** 截掉一条待发投递，不发送、不记账：它有了结果，但什么都没有递出去。 */
  private drop(item: InboxItem): void {
    if (!this.inbox.delete(item.id)) return
    item.resolve()
  }
  /**
   * 复核待发投递，一张单的或全部的：这张单上一个动作已经办完的部分当场截掉，不等窗口（见 `recheck`）；
   * 仍欠的留着。正在发送的那批不碰：它已经在路上，截不掉。
   */
  private recheckInbox(ticketId?: string): void {
    const sending = new Set(this.sending.map(item => item.id))
    // 一趟只读一次工单表：逐条调用判据时共用这份快照，不每条全表扫描。
    let records: Ticket[] | undefined
    for (const item of [...this.inbox.values()]) {
      if (sending.has(item.id)) continue
      if (ticketId !== undefined && this.decisionTicket(item.id) !== ticketId) continue
      records ??= this.store.tickets.list()
      this.recheck(item, records)
    }
  }
  /** The ticket a waiting decision names, from its request id; `undefined` for any other delivery. */
  private decisionTicket(id: string): string | undefined {
    return this.decisionOf(id)?.ticketId
  }
  /**
   * Hands one delivery to the main Session's inbox and resolves once a message carrying it went out. Deliveries leave in a
   * window that starts with the first one (`INBOX_WINDOW_MS`) and in batches of `INBOX_ITEMS` / `INBOX_BYTES`, so the
   * decisions an evaluation leaves pending are assessed in one turn instead of one turn each (2026-12-02 主人定稿).
   *
   * 批是投递形态，不是关系数据：一批只装「恰好一起到达的待办」，不改工单上的任何字段；多条需求并进一张工单是
   * `origin.links`（多单链接）管的事，这里绝不碰——把几条并成一件的活儿，留给拿到整批的那一轮主会话去判断。
   * 两条投递只有请求 id 相同才算同一条，这里不比较正文。
   *
   * `record` says who keeps the record of "this one went out": a decision's record is `decisionDelivered`, which is what
   * makes a restart skip it; a candidate card's is the `card` on its Eval (see `Evals.sent`), so the inbox must not write one
   * under its own name — that record would suppress the next card the same trigger deserves.
   */
  private deliver(id: string, value: Record<string, unknown>, mode: InboxMode, record: boolean, solo = false, evalId?: string): Promise<void> {
    // A delivery already recorded is one this inbox does not owe, whichever start wrote the record.
    if (record && this.store.get(KV.runtime.decisionDelivered(id)) !== undefined) return Promise.resolve()
    const waiting = this.inbox.get(id)
    if (waiting) return waiting.done
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    this.inbox.set(id, { id, text: renderNotice(value), mode, record, ...(solo ? { solo } : {}), ...(evalId ? { evalId } : {}), done: promise, resolve, reject })
    // A `solo` step is one fixed step of every end, not one of the decisions a window gathers: it leaves as soon as no batch
    // is under way, never joining one. Only that item leaves, so the decisions beside it keep their window; it still leaves
    // alone, still waits while paused, and its failures are retried below.
    if (solo) this.track(this.flushSolo(id))
    else this.armInbox()
    return promise
  }
  /**
   * A `solo` step leaves at once, after a delivery already under way: it waits for that one rather than the window, so a
   * verification is never held two seconds behind a batch that started before it. Should a window start in between and take
   * its item with it, the window's own order applies instead (the item still leaves alone, see `takeBatch`).
   */
  private async flushSolo(id: string): Promise<void> {
    if (this.flushing) await this.flushing.catch(() => {})
    if (this.inbox.has(id)) await this.flushInbox(id)
  }
  /** Arms the batch window once, from the first waiting delivery: a later one joins it rather than postponing it. */
  private armInbox(): void {
    if (this.inboxTimer) return
    const timer = this.inboxTimer = setTimeout(() => { this.inboxTimer = undefined; this.track(this.flushInbox()) }, INBOX_WINDOW_MS)
    // A waiting batch must not hold the process open: each item's source keeps its own record for the next start.
    timer.unref()
  }
  /**
   * Delivers what the inbox holds, one batch at a time, until nothing is left. While processing is paused nothing leaves
   * the inbox — the pass that resumes processing delivers it (see `drainInbox`) — and a stop leaves the items to their
   * sources: an end replays at the next start and a candidate card keeps its `assessment` effect row.
   */
  private flushInbox(only?: string): Promise<void> {
    return this.flushing ??= this.sendBatches(only).finally(() => {
      this.flushing = undefined
      // 被拒收的那条留在箱里、窗口到点再单独试一次，不跟已经到过的那些捆在一起重投。
      if (this.inbox.size && !this.paused() && !this.closing()) this.armInbox()
    })
  }
  private async sendBatches(only?: string): Promise<void> {
    while (this.inbox.size && !this.paused() && !this.closing()) {
      const batch = this.sending = this.takeBatch(only)
      if (!batch.length) return
      const settled = await this.deliverBatch(batch)
      this.sending = []
      if (!settled) return
    }
  }
  /**
   * The oldest deliveries one message carries: `INBOX_ITEMS` at most, `INBOX_BYTES` of text at most, and one oversized one
   * alone. A `solo` step never joins a batch: with `only` it is that one item, and otherwise it is left for a later round of
   * the same flush, after the decisions around it went out in theirs.
   */
  private takeBatch(only?: string): InboxItem[] {
    // 出门前按实态复核（2026-12-22）：等窗口的这些条目可能已经被这一轮的别的动作办完了。
    if (only) {
      const item = this.inbox.get(only)
      if (item && !this.recheck(item)) return []
    } else this.recheckInbox()
    const items = [...this.inbox.values()].filter(item => !only || item.id === only)
    if (only) return items.filter(item => item.solo)
    const batch: InboxItem[] = []
    let bytes = 0
    for (const item of items) {
      if (item.solo) continue
      const size = Buffer.byteLength(item.text, 'utf8')
      if (batch.length >= INBOX_ITEMS) break
      if (batch.length && bytes + size > INBOX_BYTES) break
      bytes += size
      batch.push(item)
    }
    const solo = items.find(item => item.solo)
    return batch.length ? batch : solo ? [solo] : []
  }
  /**
   * Sends one batch as one message and records every delivery it carried. A lone delivery goes under its own request id
   * and mode, exactly as it did before batches existed. A message the Session refuses is retried item by item under each
   * item's own request id: one message carrying five decisions would otherwise sink four that would have arrived. The ones
   * that do arrive get their record; the refused one stays in the inbox and keeps none, so the next window sends it again
   * alone and never repeats the others.
   *
   * @returns whether every delivery of the batch settled; a held-back one stays in the inbox for the next window.
   */
  private async deliverBatch(batch: readonly InboxItem[]): Promise<boolean> {
    const id = batch.length === 1 ? batch[0]!.id : `batch:${key(...batch.map(item => item.id))}`
    const mode = batch.length === 1 ? inboxMode(batch[0]!.mode) : 'queue'
    // The card's Eval keeps its message id, so a step that takes it starts the deadline and a card that never arrives is recovered.
    const card = this.sessions.promptedId(id)
    for (const item of batch) if (item.evalId) this.engine.candidateSent(item.evalId, card)
    try {
      await this.sessions.prompt(this.masterId, id, batchNotice(batch.map(item => item.text)), mode)
    } catch (error) {
      // A send that stored the message and then failed leaves it in the history: `holds` says so, and recording the items
      // is what keeps a retry from saying the same thing twice.
      if (await this.sessions.holds(this.masterId, id).catch(() => false)) { this.record(batch); return true }
      this.ctx.logger.warn('dsh-superagent: delivering %d main-Session decision(s) as one message failed, sending them one by one: %s', batch.length, String(error))
      let settled = true
      for (const item of batch) if (!await this.deliverAlone(item)) settled = false
      return settled
    }
    this.record(batch)
    return true
  }
  /** Sends one delivery on its own, under the request id it carries in a batch too, and records it; `false` keeps it in the inbox. */
  private async deliverAlone(item: InboxItem): Promise<boolean> {
    if (item.evalId) this.engine.candidateSent(item.evalId, this.sessions.promptedId(item.id))
    try {
      await this.sessions.prompt(this.masterId, item.id, item.text, inboxMode(item.mode))
    } catch (error) {
      this.ctx.logger.warn('dsh-superagent: delivering the main-Session decision %s on its own failed, keeping it for the next window: %s', item.id, String(error))
      return false
    }
    this.record([item])
    return true
  }
  /** Records deliveries that went out and settles their sources: one record each, so a batch never marks a missed item as sent. */
  private record(items: readonly InboxItem[]): void {
    for (const item of items) {
      if (item.record) this.store.set(KV.runtime.decisionDelivered(item.id), now())
      this.inbox.delete(item.id)
      item.resolve()
    }
  }
  /** Delivers what waited while processing was paused, from the pass that resumes it: nothing else would wake the inbox. */
  private drainInbox(): void {
    if (!this.inbox.size || this.paused() || this.inboxTimer || this.flushing) return
    this.track(this.flushInbox())
  }
  /** Settles what a stop left in the inbox or mid-send, so no source waits for a batch that will not go out; the sources retry at the next start. */
  private settleInbox(): void {
    if (this.inboxTimer) { clearTimeout(this.inboxTimer); this.inboxTimer = undefined }
    const error = new Error('Orchestrator stopped before this delivery went out')
    for (const item of [...this.inbox.values(), ...this.sending]) item.reject(error)
    this.inbox.clear()
    this.sending = []
  }
  /**
   * Asks a ticket's review Session to check a ready report, to decide how a blocked or failed one continues (2026-11-24
   * 主人定稿：遇阻不再把活推给主人，先由 review 判断能否自行解除), or to answer a worker's question (2026-11-16 主人定稿：
   * worker 的提问先由 review 决策，review 决定不了才用 review_result 的 question 上报人工). The request id carries the
   * assignment, the report state and the report time: a second report of the same assignment (the reviewer sent it back,
   * the worker redid the work) must wake the reviewer again, and a notice re-raised at startup is deduplicated when the
   * reviewer already has it. A maintenance ticket's report goes to the Session that opened it instead: no review layer
   * stands between an orchestrator and the repair of its own flow (2026-12-06 主人定案：维修工单由 orchestrator 派工与关闭).
   */
  private raiseReview(ticketId: string, assignmentId: string, summary: string, at: string,
    kind: 'ready' | 'blocked' | 'failed' | 'question' = 'ready', by?: 'review'): void {
    const ticket = this.store.tickets.get(ticketId)
    // A ready report for a ticket that already ended is a stale event; it must not wake the review layer again.
    if (!ticket || ticket.ended) return
    const reported = ticket.assignments.find(item => item.id === assignmentId)?.report
    const body = kind === 'question' ? summary : reportBody(reported) || summary
    if (maintenanceTicket(ticket)) { this.relayMaintenance(ticket, assignmentId, kind, body, at); return }
    // 2026-11-25：review 自己的失败不再投回同一个 review 会话。此前它每失败一次就写一条 failed，failed 又被当成
    // worker 的失败投回去，于是同一个失败的 turn 自己复燃（14:36–14:38 的 turn 12–17 都烧在同一处 429 上）。
    if (by === 'review' && kind === 'failed') return
    // 每个工单一个 review 会话（与 worker 同绑定），它负责这张工单的链条，直到问题修复闭环。
    const reviewSession = reviewSessionId(ticket.id)
    const requestId = kind === 'question' ? `review-question:${ticket.id}:${assignmentId}:${at}`
      : kind === 'ready' ? `review:${ticket.id}:${assignmentId}:${at}` : `review:${ticket.id}:${assignmentId}:${kind}:${at}`
    // The wake's body is what the review layer can actually read: its tools hold no `orchestrator_read`, so the
    // command and its actual output go into the message itself (2026-12-01 复核退回的第 1 项).
    const message = kind === 'question'
      ? `工单 ${ticket.id} 的 worker 提问待你决断：${body}\n\n你是这张工单的 review 层，负责这张工单的链条直到问题修复闭环。先读工单与报告自己判断：能决定的就用 orchestrator_authorize（instruction 写清你的决定）把答案下发给 worker，或 orchestrator_route attach 追加需求；只有你决定不了、必须问人时，才调 orchestrator_review_result 的 question 参数上报人工：上报前用一手来源重核这个问题里的阻塞现在是否仍成立（重跑那次失败的探测、查同模型在办工单最近一次报告、查账号池现状），命令与实际输出带时间写进 attention_check，最后一行写 → 仍在 或 → 无阻塞；阻塞已解除不得提问，改用 instruction 让 worker 继续。人的回答会回到你这里，再由你落成 instruction 下发给 worker。`
      : kind === 'ready'
        ? `工单 ${ticket.id} 报 ready 待验收：${body}\n\n你是这张工单的 review 层，负责这张工单的链条直到问题修复闭环。核对交付物是否满足工单要求（mandate 与判据）。若修复未落实或未完成，派 worker 继续修复（orchestrator_authorize 复活工单，或 orchestrator_route attach 追加需求），直到问题真正修复；确认修复已落实后调 orchestrator_review_result 给出结论：passed=true 结束工单（关闭理由必须是「问题已修复」），false 带上退回说明。自有公开仓代码/文件变更未提交/未开 PR/未合并/未同步 main/未部署的，不得 passed；派工不得写「不需 PR/不合并/不部署」。`
        // 2026-11-24：遇阻报告也先到这里。能自愈的一律自己决定，别把它转成人的手工步骤。
        : `工单 ${ticket.id} 的 worker 报 ${kind}：${body}\n\n你是这张工单的 review 层，负责这张工单的链条直到问题修复闭环。${kind} 报告只到你这里，不生成人工问题：先读工单与报告判断能不能自行解除——换方法、缩范围、补前提、重派 worker、改用已有授权都算；能继续就用 orchestrator_authorize 把决定写成 instruction 下发给 worker。确实只有主人能决定时，先按一手来源重核这个阻塞现在是否仍成立（重跑那次失败的探测、查同模型在办工单最近一次报告、查账号池现状），命令与实际输出带时间写进 attention_check，最后一行写 → 仍在 或 → 无阻塞；阻塞已解除不得提问，改用 instruction 继续；阻塞仍在的，才用 orchestrator_review_result 的 question 上报人工，人的回答会回到你这里，再由你落成 instruction。`
    // The wake runs outside the effect queue, so `idle` tracks it (see `track`) and a test that waits for the runtime
    // to settle also waits for the reviewer to be ensured and woken, whatever the load.
    this.track(this.wakeReview(ticket, reviewSession, requestId, message)
      .catch(error => { if (!this.closing()) console.error('[superagent] review 会话准备异常', ticket.id, error) }))
  }
  /**
   * The report of a maintenance ticket, steered back to the Session that opened it (2026-12-06 主人定案：维修工单只有执行中
   * 与完成两态，由 orchestrator 自己派工、自己核对、自己关闭): the orchestrator re-runs the flow the error stopped and closes
   * the ticket with `orchestrator_maintenance_close`, or authorizes the next step; a repair report never waits behind a
   * review layer this ticket does not have.
   */
  private relayMaintenance(ticket: Ticket, assignmentId: string, kind: 'ready' | 'blocked' | 'failed' | 'question', body: string, at: string): void {
    const { problem, occurrences } = ticket.maintenance!
    // 报告时间戳进 requestId：同一个 assignment 下发回重修后还会再报一次 ready，键若不含 `at`，第二次就被投递层按
    // messageId 去重静默吞掉，orchestrator 永远等不到回音（2026-12-06 复核退回的硬缺陷）。
    const requestId = `maintenance:${ticket.id}:${assignmentId}:${kind}:${at}`
    const next = kind === 'ready'
      ? `先按一手来源重跑当初卡住的流程（命令与实际输出带时间）：修复成立就调 orchestrator_maintenance_close（ticket_id="${ticket.id}"，recheck 写重跑的命令与实际输出，或写清还有什么未核）；不成立就调 orchestrator_authorize 把要补的修法写成 instruction 继续派工。`
      : kind === 'question'
        ? `这是维修 agent 的问题：能决断就用 orchestrator_authorize 把答案写成 instruction 下发；确实只有主人能决定时，按你的裁决转给主人。`
        : `维修 agent 报 ${kind}：判断能否自行解除（换方法、补前提、重派），能继续就用 orchestrator_authorize 把决定写成 instruction；维修单没有 dropped 这一态，修复到 ready 再关闭。`
    this.sessions.relay(requestId, `维修单 ${ticket.id}（流程错误 ${problem.code}，同类错误 ${occurrences} 次）报告：\n\n${body}\n\n${next}`)
  }
  /**
   * The wake `raiseReview` starts: ensure the ticket's review Session and steer the request into it. The ticket may end
   * at any await in between — its review layer's own pass is what usually ends it — and a wake that reaches that point
   * afterwards must neither wake the ended ticket's Session nor leave it out of the archive its end made: the ended
   * check holds again after every await, `Sessions.ensure` and `Sessions.prompt` refuse an ended ticket before they
   * touch the archive, and whatever a late restore already unarchived goes back through `Sessions.putBack`, the one
   * place that undoes it (a second archive leaves it unharmed) (2026-11-29: a wake that resumed `review-<id>` after
   * the end left it unarchived, failing the follow-up tests under parallel load).
   *
   * The wake carries the report body (`cards.ts` 的 `reportBody`), not just its summary: the review layer reads the
   * command and its actual output in the message it receives, because no review tool exposes `orchestrator_read`.
   * 2026-12-01 复核退回：oracle 只写进 `ticket/<id>/result` 时 review 根本读不到，按报告核对就落空。
   */
  private async wakeReview(ticket: Ticket, reviewSession: string, requestId: string, message: string): Promise<void> {
    const ended = (): boolean => !!this.store.tickets.get(ticket.id)?.ended
    for (let attempt = 0; ; attempt++) {
      // 宿主关停后 store 已关闭，重试与兜底都无处落笔：直接退出，不制造 unhandled rejection。
      if (this.closing()) return
      // The ticket may have ended during the backoff of an earlier attempt.
      if (ended()) { await this.sessions.putBack(reviewSession); return }
      try {
        await this.sessions.ensure(reviewSession, this.machine.stateDir, `review:${ticket.id}`, 'reviewer')
        if (ended()) { await this.sessions.putBack(reviewSession); return }
        // A running reviewer takes a steer: a queued prompt waits for its whole turn to end, so by the time it is
        // delivered the worker has already finished and the check is stale, while a steer reaches it at the next
        // step boundary and keeps the check inside the run it is meant to verify. An idle reviewer has no open Turn
        // to join, so it takes a followup, which certainly wakes it (`deliveryMode`).
        await this.sessions.prompt(reviewSession, requestId, message, deliveryMode(this.ctx.agents.get(reviewSession as SessionId)?.status))
        if (ended()) { await this.sessions.putBack(reviewSession); return }
        if (this.reviewHealth.get()?.state === 'error') this.reviewHealth.set({ state: 'ready', detail: 'Every review layer started', at: new Date().toISOString() })
        return
      } catch (error) {
        if (this.closing()) return
        // A wake the end refused is not a review layer that failed to start: leave the end's archive as it is.
        if (ended()) { await this.sessions.putBack(reviewSession); return }
        // `threadClosed` no longer ends a ready ticket, so a review layer that never starts would leave the ticket
        // waiting forever: retry with backoff, then report the failure and ask a person instead of ending it here.
        if (attempt < 2) { await new Promise(resolve => setTimeout(resolve, 1000 * 2 ** attempt)); continue }
        const detail = error instanceof Error ? error.message : String(error)
        this.reviewHealth.set({ state: 'error', detail: `review 会话起不来：${detail}`, at: new Date().toISOString() })
        console.error('[superagent] review 会话准备失败，已转为人工待办', ticket.id, error)
        try { this.engine.attention(ticket.id, `review 层无法启动（${detail}），工单正等一条 review 结论`) }
        catch (inner) { if (!this.closing()) console.error('[superagent] review 兜底未写入工单', ticket.id, inner) }
        return
      }
    }
  }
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
      const passes = this.passes.stop(); this.stopped.abort(); this.settleInbox()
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
