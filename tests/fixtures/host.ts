/**
 * In-memory DSH host fixture (as in tests/runtime.spec.ts) running a configured Runtime with GitHub and Feishu sources,
 * allowed member Alice (`ou_alice`), listened chat `oc_team`, and `auto` eval mode. Stop it with `stop()`.
 */
import { Context, type Fiber } from '@deepseek-ai/cordis'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { vi, type Mock } from 'vitest'
import { AgentModel, modelSelectionProjectionDefinition, type ModelSelectionProjectionState } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { Runtime } from '../../src/app/runtime.ts'
import { Store } from '../../src/app/store.ts'
import { parseNotice } from './notices.ts'
import { SettingsSchema } from '../../src/policy.ts'
import { feishuKind, feishuTrigger } from '../../src/sources/feishu.ts'
import { githubKind } from '../../src/sources/github.ts'
import { Commands } from '../../src/infra/commands.ts'
import { credentialHelper, workerGitConfig } from '../../src/infra/environment.ts'
import type { Trigger } from '../../src/core/index.ts'
import { testMachine } from './deployment.ts'

/**
 * Removes one fixture's state directory and the lock directory `lockSync` puts beside it; both may already be gone.
 *
 * An open database makes `rmSync` fail with EPERM on Windows (measured 2026-12-06), so the database is closed first. No
 * hook covers a fixture whose test never reaches `stop()`: vitest terminates a fork worker once the run is done with it
 * without running an `exit`, `beforeExit`, `disconnect` or `SIGTERM` listener (measured 2026-12-06, the ticket's probe;
 * vitest-dev/vitest#3357), and a force-kill runs no JavaScript at all. `stop()` waiting for the archiving instead of a
 * hook is what keeps the directory from coming back.
 */
function removeStateDirectory(directory: string, store: Store | undefined): void {
  try { store?.close() } catch { /* stop() closed it already. */ }
  for (const path of [directory, `${directory}.lock`]) {
    // A teardown error would hide the test's own failure, so a directory Windows still holds open is left behind instead.
    try { rmSync(path, { recursive: true, force: true }) } catch { /* An open handle holds it until the process ends. */ }
  }
}

export const MEMBER = 'ou_alice'
export const CHAT = 'oc_team'

/** Build a Feishu mention trigger from Alice in `oc_team`, using the digits in `id` as the timestamp offset in seconds. */
export function feishu(id: string, text: string, overrides: Record<string, unknown> = {}): Trigger {
  const at = String(Date.parse('2026-09-09T00:00:00Z') + Number(id.replace(/\D/g, '') || 0) * 1000)
  return feishuTrigger({ message_id: `om_${id}`, chat_id: CHAT, chat_type: 'group', sender_id: MEMBER, sender_type: 'user', content: text, create_time: at,
    mentions: [{ id: 'ou_bot' }], ...overrides }, 'ou_bot', 'cli_bot')!
}

/**
 * 每条 follow-up 至少要有一个标签（2026-12-12 主人定稿第 1 条）：用例只关心路由时统一归到「测试」，要验标签判据的
 * 用例自己点名别的标签。设置里的默认标签集含「测试」（`DEFAULT_FOLLOWUP_TAGS`），所以这条不必先改设置。
 */
export const tagged = (items: readonly string[], tags: readonly string[] = ['测试']): { text: string; tags: string[] }[] =>
  items.map(text => ({ text, tags: [...tags] }))

/** The Session a `when` condition is judged against: DSH hands the condition the step's preparing agent. */
export type AgentRef = { readonly id: string }
export type RegisteredTool = { name: string; execute: (args: unknown, execution: { signal: AbortSignal, agent?: AgentRef }) => Promise<unknown> }
type FakeAgent = {
  id: string; status: string; inbox: { nextTurn: UserMessage[]; nextStep: UserMessage[] }
  cancel: Mock; inject: Mock<(message: UserMessage) => void>; steer: Mock<(message: UserMessage) => void>; followup: Mock<(message: UserMessage) => void>
  /** The Session header DSH keeps: a subagent child carries `origin: 'subagent'`, which subagent routing owns. */
  session?: { header?: { parentSession?: string; origin?: 'subagent'; [key: string]: unknown } }
}
/** A definition the plugin registered on its own context: offered to every Session, and admitted per step where `when` says so. */
export type GlobalTool<T extends RegisteredTool = RegisteredTool> = T & { when?: (context: { agent?: AgentRef }) => boolean }
/** One `restrict` a Session's scope carries: DSH filters what it inherits, never what its own scope registered. */
export type ToolRestriction = { allow?: readonly string[], deny?: readonly string[] }
/**
 * The tools one Session is offered: every global definition its step is admitted and no restriction of its scope hides, and
 * the ones its own scope registered, which shadow a global of the same name. DSH's registry composes all three per step, so a
 * test reads a Session's surface through this.
 */
export class SessionTools<T extends RegisteredTool = RegisteredTool> {
  constructor(private readonly local: Map<string, T>, private readonly global: Map<string, GlobalTool<T>>,
    private readonly agent: () => AgentRef | undefined, private readonly restrictions: () => readonly ToolRestriction[] = () => []) {}
  private admitted(name: string): GlobalTool<T> | undefined {
    const tool = this.global.get(name)
    if (!tool || (tool.when && !tool.when({ agent: this.agent() }))) return undefined
    for (const rule of this.restrictions()) {
      if (rule.allow && !rule.allow.includes(name)) return undefined
      if (rule.deny?.includes(name)) return undefined
    }
    return tool
  }
  get(name: string): T | undefined { return this.local.get(name) ?? this.admitted(name) }
  has(name: string): boolean { return this.get(name) !== undefined }
  get size(): number { return [...this.values()].length }
  keys(): IterableIterator<string> { return [...this.values()].map(tool => tool.name).values() }
  *values(): IterableIterator<T> {
    for (const name of this.global.keys()) {
      if (this.local.has(name)) continue
      const tool = this.admitted(name)
      if (tool) yield tool
    }
    for (const tool of this.local.values()) yield tool
  }
}
/** A text message, as DSH's job tools and subagents send their notices. */
const notice = (id: string, text: string) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'tool-jobs', form: 'notice' } }) as unknown as UserMessage
type HttpHandler = (req: unknown, res: unknown) => Promise<void>
type Delivery = { sessionId: string; mode: 'queue' | 'steer'; id: string; text: string }

/**
 * DSH's job registry as the Executor uses it, with DSH's job tools: the jobs a Session can see, their events, a wait and a
 * kill. `run` starts a job a Session owns, `output` has one print, and `end` ends one, as its process does; an end no wait
 * collected reaches its owner, which it wakes when idle, as the job tools deliver it. `released` counts the waits ends
 * released.
 * @param owner - the agent of a Session, which an end reaches.
 */
export function jobRegistry(owner: (sessionId: string) => FakeAgent | undefined = () => undefined) {
  type Job = { id: string; owner: string; status: string; label?: string }
  const jobs = new Map<string, Job>()
  const listeners = new Set<{ owner: string; listener: (event: { type: string }) => void }>()
  const waits = new Map<string, ((job: Job) => void)[]>()
  let released = 0
  const emit = (job: Job, type: string) => { for (const listener of [...listeners]) if (listener.owner === job.owner) listener.listener({ type }) }
  const end = (id: string, status = 'completed') => {
    const job = jobs.get(id)!
    job.status = status
    const waiting = waits.get(id) ?? []
    waits.delete(id); released += waiting.length
    for (const wake of waiting) wake({ ...job })
    emit(job, 'settled')
    const agent = waiting.length ? undefined : owner(job.owner)
    const ended = notice(`notice-${id}`, `Job ${id} ended: ${status}`)
    if (agent?.status === 'idle') agent.followup(ended)
    else agent?.inject(ended)
  }
  const service = {
    list: vi.fn((caller: string) => [...jobs.values()].filter(job => job.owner === caller)),
    // A wait ends with the job, or fails once its signal aborts, which leaves the job's end uncollected.
    wait: vi.fn((id: string, _timeoutMs: number, _caller: string, signal?: AbortSignal) => new Promise<Job>((resolve, reject) => {
      const wake = (job: Job) => { signal?.removeEventListener('abort', abort); resolve(job) }
      const abort = () => { waits.set(id, (waits.get(id) ?? []).filter(item => item !== wake)); reject(new Error('wait aborted')) }
      waits.set(id, [...waits.get(id) ?? [], wake])
      signal?.addEventListener('abort', abort, { once: true })
    })),
    // A killed job ends a moment later, as its process does, also under a test's fake timers.
    kill: vi.fn((id: string) => { queueMicrotask(() => { end(id, 'killed') }); return 'requested' }) as Mock<(id: string) => string>,
    events: { subscribe: (filter: { owner: string }, listener: (event: { type: string }) => void) => {
      const entry = { owner: filter.owner, listener }
      listeners.add(entry)
      return () => { listeners.delete(entry) }
    } },
  }
  return { service, end, output: (id: string) => { emit(jobs.get(id)!, 'output') }, get released() { return released },
    run: (owner: string, label?: string) => { const id = `bash-${jobs.size + 1}`; jobs.set(id, { id, owner, status: 'running', label }); return id } }
}

/**
 * DSH's subagents as the Executor uses them. `spawn` starts a child of a Session, an agent while it lives, which a drain of
 * the Session's descendants refuses from then on; `settle` ends one, whose end wakes its idle parent or steers a running one
 * before a wait for the parent's tree work returns. Interrupting a child settles it, as stopping one's turn does; `hold` keeps
 * one from ending meanwhile. The catalog lists every child a Session had.
 */
export function subagentRuntime(agents: Map<string, FakeAgent>) {
  const children = new Map<string, { parent: string; live: boolean; settled: PromiseWithResolvers<void> }>()
  const closed = new Set<string>()
  const holds = new Map<string, PromiseWithResolvers<void>>()
  /** What a tree's messaging delivered, as `ctx.subagents.sendMessage` accepts it: one model-authored message. */
  const sent: { sender: string; targetId: string; text: string }[] = []
  /** The root a member belongs to: its creation ancestry walked through the loaded agents, as DSH resolves it. */
  const rootOf = (caller: FakeAgent): FakeAgent => {
    let current = caller
    for (let depth = 0; depth < 8; depth++) {
      const parent = current.session?.header?.parentSession
      const next = parent === undefined ? undefined : agents.get(parent)
      if (!next) break
      current = next
    }
    return current
  }
  const settle = (id: string, wake = true) => {
    const child = children.get(id)
    if (!child?.live) return
    child.live = false
    agents.delete(id)
    const parent = agents.get(child.parent), ended = notice(`settled-${id}`, `Subagent ${id} settled`)
    if (!wake) parent?.inject(ended)
    else if (parent?.status === 'idle') parent.followup(ended)
    else parent?.steer(ended)
    child.settled.resolve()
  }
  const service = {
    waitForTreeWork: vi.fn(async (parent: { id: string }) => {
      const live = [...children.values()].filter(child => child.parent === parent.id && child.live)
      await Promise.all(live.map(child => child.settled.promise))
      return live.length > 0
    }),
    listDescendants: vi.fn(async (id: string) => [...children].filter(([, child]) => child.parent === id)
      .map(([childId]) => ({ kind: 'child', id: childId }))),
    // The Executor must never drain a tree: DSH closes admission for one it drains, which a resumed worker still needs.
    drainDescendants: vi.fn(async (parents: readonly { id: string }[]) => {
      for (const parent of parents) {
        closed.add(parent.id)
        for (const [id, child] of children) if (child.parent === parent.id) settle(id, false)
      }
    }),
    interrupt: vi.fn((id: string) => { settle(id) }),
    // The continuation channel of a subagent tree (the host's send_message tool calls the same method).
    rootOf: vi.fn(rootOf),
    sendMessage: vi.fn(async (sender: FakeAgent, targetId: string, content: { type: string; text?: string }[]) => {
      sent.push({ sender: sender.id, targetId, text: content.map(block => block.type === 'text' ? block.text ?? '' : '').join('') })
      return `sent-${sent.length}`
    }),
  }
  const spawn = (parent: string) => {
    if (closed.has(parent)) throw new Error('DRAINING: the Session admits no new subagents')
    const id = `child-${children.size + 1}`
    children.set(id, { parent, live: true, settled: Promise.withResolvers<void>() })
    agents.set(id, { id, status: 'running', whenIdle: () => holds.get(id)?.promise ?? Promise.resolve(),
      session: { header: { parentSession: parent } } } as never)
    return id
  }
  /** Keeps `id` from ending, as a turn that takes a while to end does; the returned function lets it end. */
  const hold = (id: string) => {
    const gate = Promise.withResolvers<void>()
    holds.set(id, gate)
    return () => { holds.delete(id); gate.resolve() }
  }
  return { service, settle, spawn, hold, live: (id: string) => !!children.get(id)?.live, sent }
}

/**
 * @param seed - writes to the database before the Runtime opens it, such as records an earlier version stored.
 * @param options.directory - an earlier Runtime's state directory to open again, as a restart does; `stop()` removes it.
 * @param options.persisted - the Session events a restart reads back, by Session id: a test carries the map it was given
 *   into the next Runtime, whose history then holds what the earlier one's steps appended.
 * @param options.running - the Session id whose turn is already open when the Runtime starts, as a hot reload finds the
 *   main Session; its status reads `running` from the first pass.
 * @param options.pluginFiber - mounts the Runtime on a real child fiber of the root, as the loader mounts the plugin,
 *   and wires its stop to that fiber's unload as `src/index.ts` does; `unload()` disposes it. Off by default, so the
 *   other suites keep running the Runtime directly on the root context.
 * @param options.noSessionTitle - leaves DSH's `sessionTitle` service unmounted, as an older host that has no title
 *   service: `Sessions.ensure` then cannot read a current title.
 */
export async function startRuntime(seed?: (store: Store) => void,
  options: { agentPresets?: Partial<{ select: (agent: unknown, preset: string) => Promise<string>; presetForSession: (session: unknown) => string | null;
    composedPreset: (ctx: unknown) => string | undefined; list: () => Promise<{ id: string }[]>; acquireScope: (id?: string) => Promise<{ key: object }>;
    mount: (ctx: unknown, id?: string) => Promise<{ id: string }> }>;
  directory?: string; persisted?: Map<string, unknown[]>; running?: string; pluginFiber?: boolean; noSessionTitle?: boolean } = {}) {
  const directory = options.directory ?? mkdtempSync(join(tmpdir(), 'orchestrator-host-'))
  const AGENT = join(directory, 'agent-gh'), BOT = join(directory, 'lark-bot')
  const repository = { default_branch: 'master', permissions: { push: true } }
  vi.spyOn(Commands.prototype, 'gh').mockImplementation(async args => args[1] === 'user' ? { login: 'agent-bot' } : repository)
  vi.spyOn(Commands.prototype, 'lark').mockResolvedValue({ users: [{ member_id: MEMBER, name: 'Alice' }], has_more: false })
  vi.spyOn(Commands.prototype, 'git').mockResolvedValue('')
  vi.spyOn(Commands.prototype, 'run').mockResolvedValue('{"ok":true,"data":{}}')
  const scoped = 'git config -z --show-scope --get-regexp ^(credential\\..*|http\\..*extraheader)$'
  const answers: Record<string, string> = {
    [`${AGENT} api user`]: '{"login":"agent-bot","id":7}',
    [`${AGENT} api repos/acme/widgets --jq {name: .full_name, push: .permissions.push, private: .private}`]: '{"name":"acme/widgets","push":true,"private":false}\n',
    [`${BOT} auth status`]: JSON.stringify({ appId: 'cli_bot', brand: 'feishu', identities: { bot: { status: 'ready' } } }),
    [`${BOT} config strict-mode`]: 'strict-mode: bot (source: profile)',
    [`${BOT} api GET /open-apis/bot/v3/info --as bot --format ndjson`]: '{"bot":{"open_id":"ou_bot"},"code":0,"msg":"ok"}',
    ['git config -z --show-origin --get-all credential.https://github.com.helper']: `file:${workerGitConfig(directory)}\0${credentialHelper(AGENT)}\0`,
    [scoped]: `global\0credential.helper\n\0global\0credential.https://github.com.helper\n${credentialHelper(AGENT)}\0`,
  }
  /** A prepare command (`sh -c`) waits for this while it is set; `maintenance` keeps an idle Session from starting a turn, as a maintenance job does while its status still reads idle. */
  const hooks: { prepare?: Promise<void>; maintenance?: boolean } = {}
  /** The Session events a step appended, by Session id, which a later Runtime reads back as its history. */
  const persisted = options.persisted ?? new Map<string, unknown[]>()
  const subprocess = { spawn: vi.fn((spec: { argv: readonly string[] }) => {
    const argv = [...spec.argv]
    while (argv[0] === 'env' || /^[A-Z_]+=/.test(argv[0] ?? '')) argv.shift()
    const reader = (text: string) => ({ readFrom: () => ({ text, nextOffset: text.length, lossy: false }) })
    const exited = { exitCode: 0, signal: null }
    const done = argv[0] === 'sh' && hooks.prepare ? hooks.prepare.then(() => exited) : Promise.resolve(exited)
    return { done, collected: { stdout: reader(answers[argv.join(' ')] ?? ''), stderr: reader('') } }
  }) }
  // DSH's agents service lists the live agents, which a reload of the plugin decorates again.
  const agents = Object.assign(new Map<string, FakeAgent>(), { list: () => [...agents.values()] })
  /** Each Session's next step, which takes the messages that wait for one, and its next turn, which also takes one queued message (and may claim it without taking it). */
  const steps = new Map<string, () => void>(), claims = new Map<string, () => void>(), turns = new Map<string, (cut?: boolean) => void>()
  const tools = new Map<string, SessionTools>()
  /** Each Session's `restrict` masks, which filter the tools it inherits; the Session's own scope is never masked. */
  const restrictions = new Map<string, ToolRestriction[]>()
  /** The plugin context's registry: what the plugin registers for every Session of the profile, with its per-step admission. */
  const globalTools = new Map<string, GlobalTool>()
  const registry = {
    register: (tool: GlobalTool, options?: { when?: GlobalTool['when'] }) => {
      globalTools.set(tool.name, { ...tool, ...(options?.when ? { when: options.when } : {}) })
      return () => { globalTools.delete(tool.name) }
    },
  }
  const deliveries = vi.fn<(request: Delivery) => void>()
  let http!: HttpHandler
  // DSH's Session controller owns no subagent Session: subagent routing does, and it refuses a plain prompt to
  // one (`@deepseek-ai/dsh-api-session-controller` `hasApiSessionSubagentOwner`).
  const resolveDefault = async (id: string) => {
    const agent = agents.get(id)
    if (!agent) return { error: { code: 'session/not-found' } }
    if (agent.session?.header?.origin === 'subagent') throw new Error(`session "${id}" is owned by subagent routing`)
    return { agent }
  }
  /** A Workspace registration as `Sessions` reads it: the record it stores and the `sessionIds` projection DSH filters
   *  by each Session's stored header cwd, which hides a Session whose header no longer names this path. */
  type FakeWorkspace = {
    id: string
    path: string
    record: { sessionIds: string[] }
    readonly sessionIds: readonly string[]
    attachSession: (sessionId: string) => Promise<void>
  }
  const workspaces = new Map<string, FakeWorkspace>()
  /** The registration order `list()` reports, which `insertBefore` rewrites as the sidebar orders Workspaces. */
  const workspaceOrder: string[] = []
  const archived = new Set<string>()
  /** The Workspace each Session was created in, which `attachSession` validates as DSH's stored header cwd does. */
  const sessionWorkspace = new Map<string, string>()
  /** DSH's registry as the archive path uses it: create, list, delete, archive and unarchive, and the archive set. */
  const workspaceRegistry = {
    create: vi.fn(async (cwd: string) => {
      const known = workspaces.get(cwd)
      if (known) return known
      const workspace: FakeWorkspace = { id: cwd, path: cwd, record: { sessionIds: [] },
        get sessionIds() { return workspace.record.sessionIds.filter(id => sessionWorkspace.get(id) === cwd) },
        attachSession: vi.fn(async (sessionId: string) => {
          if (sessionWorkspace.get(sessionId) !== cwd) throw new Error(`session '${sessionId}' was not created in '${cwd}'`)
          if (!workspace.record.sessionIds.includes(sessionId)) workspace.record.sessionIds.unshift(sessionId)
        }) }
      workspaces.set(cwd, workspace)
      workspaceOrder.push(workspace.id)
      return workspace
    }),
    // DSH's sidebar order: a registration goes before the anchor it names, and past the end when it names none.
    insertBefore: vi.fn(async (id: string, before?: string) => {
      const from = workspaceOrder.indexOf(id)
      if (from >= 0) workspaceOrder.splice(from, 1)
      const at = before === undefined ? -1 : workspaceOrder.indexOf(before)
      if (at < 0) workspaceOrder.push(id)
      else workspaceOrder.splice(at, 0, id)
    }),
    list: () => workspaceOrder.map(id => workspaces.get(id)!),
    delete: vi.fn(async (id: string) => {
      const from = workspaceOrder.indexOf(id)
      if (from >= 0) workspaceOrder.splice(from, 1)
      return workspaces.delete(id)
    }),
    // A Session the fixture never created has no log to archive, which DSH refuses as an unknown Session.
    // `stopActivity` writes the archive first and then asks the providers to stop, and the job admission stops by a bare
    // `kill`: no waiter collects the settlement, so DSH announces it to the Session it just archived.
    archiveSession: vi.fn(async (id: string, options?: { stopActivity?: boolean }) => {
      if (!agents.has(id)) throw Object.assign(new Error(`unknown session '${id}'`), { name: 'WorkspaceUnknownSessionError' })
      archived.add(id)
      if (options?.stopActivity !== true) return
      for (const job of jobs.service.list(id)) if (job.owner === id && job.status === 'running') jobs.service.kill(job.id)
    }),
    unarchiveSession: vi.fn(async (id: string) => { archived.delete(id) }),
    get archivedSessionIds(): readonly string[] { return [...archived] },
  }
  /**
   * DSH's `sessionTitle` service as the plugin reads it: the latest folded title of each Session, with its source.
   * `rename` is the host's own pin (a `session/title` event with the `user` source), and the controller's rename folds
   * through it, so a test seeds or reads a title directly on `titles`.
   */
  const titles = new Map<string, { title: string, source: { kind: 'user' | 'fallback' | 'provider' } }>()
  const sessionTitle = {
    get: vi.fn((session: { id: string }) => titles.get(session.id)),
    rename: vi.fn((session: { id: string }, title: string) => {
      const snapshot = { title, source: { kind: 'user' as const } }
      titles.set(session.id, snapshot)
      return snapshot
    }),
    titles,
  }
  const controller = {
    create: vi.fn(async ({ sessionId, workspaceId }: { sessionId: string; workspaceId?: string }) => {
      if (agents.has(sessionId)) return
      const agentCtx = new Context()
      const sessionTools = new Map<string, RegisteredTool>()
      tools.set(sessionId, new SessionTools(sessionTools, globalTools, () => agents.get(sessionId),
        () => restrictions.get(sessionId) ?? []))
      const register = (tool: RegisteredTool) => { sessionTools.set(tool.name, tool); return () => sessionTools.delete(tool.name) }
      const restrict = (rule: ToolRestriction) => {
        const masks = restrictions.get(sessionId) ?? []
        restrictions.set(sessionId, [...masks, rule])
        return () => { restrictions.set(sessionId, (restrictions.get(sessionId) ?? []).filter(item => item !== rule)) }
      }
      agentCtx.reflect.provide('tools', { register, get: () => undefined, restrict, guard: vi.fn(() => () => {}) })
      agentCtx.reflect.provide('skills', { register: () => () => {} })
      agentCtx.reflect.provide('systemPrompt', { section: () => () => {} })
      const inbox = { nextTurn: [] as UserMessage[], nextStep: [] as UserMessage[],
        // A pending message taken out, as DSH's inbox does by its id.
        remove: (id: string) => [inbox.nextTurn, inbox.nextStep].some(list => {
          const at = list.findIndex(message => message.id === id)
          if (at >= 0) list.splice(at, 1)
          return at >= 0
        }) }
      // A step claims each message once, all that wait for a step and, as a turn starts, the next queued one, and takes them into
      // the Session's history, unless it is `cut` off before, as a cancel in its pre-step does; DSH says each.
      const taken = new Set<string>()
      let turn = 0
      const take = (starts: boolean, cut = false) => {
        const agent = agents.get(sessionId)!
        const queued = starts ? inbox.nextTurn.filter(message => !taken.has(message.id)).slice(0, 1) : []
        for (const message of [...inbox.nextStep.filter(item => !taken.has(item.id)), ...queued]) {
          taken.add(message.id)
          ctx.emit('agent/inbox/claimed', { agent, message, turn } as never)
          if (cut) continue
          const event = { type: 'user/message', data: message, time: Date.now() }
          persisted.set(sessionId, [...persisted.get(sessionId) ?? [], event])
          ctx.emit('session/event', session as never, event as never)
        }
      }
      steps.set(sessionId, () => { take(false) })
      claims.set(sessionId, () => { take(false, true) })
      turns.set(sessionId, (cut = false) => { take(true, cut) })
      const deliver = (mode: 'queue' | 'steer') => vi.fn((message: UserMessage) => {
        inbox[mode === 'queue' ? 'nextTurn' : 'nextStep'].push(message)
        deliveries({ sessionId, mode, id: message.id, text: message.content.map(block => block.type === 'text' ? block.text : '').join('') })
        // A message wakes an idle agent: its turn starts at once, and DSH says so, and its first step takes what waits.
        // A maintenance job reports idle too but starts no turn, so `hooks.maintenance` keeps the message waiting.
        const agent = agents.get(sessionId)!
        if (agent.status !== 'idle' || hooks.maintenance) return
        agent.status = 'running'
        ctx.emit('agent/status', { agent, status: 'running' } as never)
        turn++
        take(true)
      })
      // 历史是这一步之前追加的事件（`persisted`），resume 类用例靠它读出上一轮是怎么结束的。header 是 DSH 的会话头：
      // 顶层会话没有 parentSession，子代理才有（`Sessions.limitSubagent` 与说话人判定都读它）。
      // 模型选择按宿主的方式折叠：测试种进 `persisted` 的历史（如子代理创建时的 initialModel）加上本夹具里
      // `agent.model.select` 记下的事件，经 DSH 自己的投影定义读出 pending / lastUsed。
      const recordedSelections: unknown[] = []
      const session = { id: sessionId, header: {},
        snapshotEvents: () => persisted.get(sessionId) ?? [],
        requestHeader: () => undefined,
        append: vi.fn((type: string, data: unknown) => { if (type === 'model/selection') recordedSelections.push({ type, data }) }) }
      const unmade: ModelSelectionProjectionState = { lastUsed: null, pending: null }
      const model = new AgentModel(
        () => [...(persisted.get(sessionId) ?? []), ...recordedSelections]
          .reduce<ModelSelectionProjectionState>((state, event) => modelSelectionProjectionDefinition.apply(state, event as never), unmade),
        session as never, {} as never)
      let status = 'idle'
      const idle: (() => void)[] = []
      // A cancel drops the inbox unless kept, and the turn it stops ends a moment later, which DSH says.
      const cancel = vi.fn((_cause: unknown, options?: { keepInbox?: boolean }) => {
        if (!options?.keepInbox) { inbox.nextTurn.length = 0; inbox.nextStep.length = 0 }
        if (status === 'idle') return
        queueMicrotask(() => {
          const agent = agents.get(sessionId)!
          if (agent.status === 'idle') return
          agent.status = 'idle'
          ctx.emit('agent/status', { agent, status: 'idle' } as never)
        })
      })
      // DSH attaches a Session to the Workspace it was created in, whose stored header cwd `attachSession` validates.
      if (workspaceId !== undefined) { sessionWorkspace.set(sessionId, workspaceId); await workspaces.get(workspaceId)?.attachSession(sessionId) }
      agents.set(sessionId, { id: sessionId, ctx: agentCtx, inbox, followup: deliver('queue'), steer: deliver('steer'), inject: vi.fn(), session, model, cancel,
        get status() { return status }, set status(next: string) { status = next; if (next === 'idle') for (const wake of idle.splice(0)) wake() },
        // Once its turn ended, as DSH's does.
        whenIdle: () => status === 'idle' ? Promise.resolve() : new Promise<void>(resolve => { idle.push(resolve) }) } as never)
      // A Session that is already running when a plugin starts, as a hot reload finds the main one: its turn is open.
      if (options.running === sessionId) agents.get(sessionId)!.status = 'running'
    }),
    selectModel: vi.fn(async () => {}), resolveAgent: vi.fn(resolveDefault), rename: vi.fn(async ({ sessionId, title }: { sessionId: string, title: string }) => {
      titles.set(sessionId, { title, source: { kind: 'user' } })
    }),
    // DSH's host-side selection install (ApiSessionAgentController.selectForNextRequest), which appends a
    // `model/selection` event and makes the next request use it without changing the deployment default.
    agents: { selectForNextRequest: vi.fn((_agent: unknown, _selection: unknown) => {}) },
    prompt: vi.fn(() => { throw new Error('Plugin delivery must not use user RPC') }),
  }
  // The Session history a restart reads back: the events steps appended, by Session id, as `options.persisted` carries them.
  const reader = (sessionId: string) => ({ read: async (offset: number, length = 512) => ({ eventState: 'shared', events: (persisted.get(sessionId) ?? []).slice(offset, offset + length) }),
    close: async () => {},
    [Symbol.asyncDispose]: async () => {} })
  const persistence = { flush: vi.fn(async () => {}), open: vi.fn(async (sessionId: string) => reader(sessionId)),
    // Metadata of one stored Session, which the Session Source reads to find the end without replaying it.
    stat: vi.fn(async (sessionId: string) => ({ header: { id: sessionId }, revision: `revision-${persisted.get(sessionId)?.length ?? 0}`,
      eventCount: persisted.get(sessionId)?.length ?? 0 })),
    // Every Session the fixture keeps is also what Session persistence holds; a test seeds no older logs.
    list: vi.fn(async () => [...agents.keys()].map(id => ({ header: { id } }))) }
  const webServer = { host: '127.0.0.1', port: 3082, register: (route: { handler: HttpHandler }) => { http = route.handler; return () => {} } }
  const jobs = jobRegistry(id => agents.get(id))
  const subagents = subagentRuntime(agents)
  const services = { agents, llm: { resolveCallConfig: vi.fn(async (value: unknown) => value) }, sessionController: controller,
    sessionPersistence: persistence, workspaceRegistry, permissionPresets: { set: () => {} }, subprocess, webServer, tools: registry,
    jobs: jobs.service, subagents: subagents.service, ...(options.agentPresets ? { agentPresets: options.agentPresets } : {}),
    ...(options.noSessionTitle ? {} : { sessionTitle }) }
  const ctx = new Context()
  // The host's services belong to its own plugin fibers, not to the root one: cordis unloads a dependent before its
  // providers, so a root fiber that unloads (a host exit) does not hide `agents`, `subagents` or `jobs` from the plugin's
  // shutdown. Providing them from a child fiber models that, and keeps the strict `ctx.get` of the stop path working.
  const provider = ctx.plugin((child: Context) => {
    for (const [name, service] of Object.entries(services)) child.reflect.provide(name, service)
  })
  await provider
  for (const cli of [AGENT, BOT]) writeFileSync(cli, '#!/bin/sh\n', { mode: 0o755 })
  const seeded = new Store(join(directory, 'orchestrator.sqlite'))
  const sources = { github: { enabled: true, config: { repository: 'acme/widgets', cli: AGENT } }, feishu: { enabled: true, config: { cli: BOT } } }
  // 旧路夹具：这里的绝大多数用例驱动的是 worker 会话，而 worker 只在 `swarm=false` 的回滚路径里启动
  // （2026-12-19 旧路退役，默认值为 true，见 src/policy.ts）。蜂群路径的用例自己 `swarm(true)`。
  const defaults = seeded.settings()
  seeded.saveSettings(SettingsSchema.parse({ ...defaults, executor: { ...defaults.executor, swarm: false }, sources }))
  seed?.(seeded)
  seeded.close()
  let runtime: Runtime
  /** The plugin's own fiber in `pluginFiber` mode, the one a reload or hmr disposes. */
  let plugin: Fiber | undefined
  if (options.pluginFiber) {
    let pluginCtx!: Context
    // The services the Runtime reads as context properties (not through `ctx.get`), as `src/index.ts:10` declares them;
    // systemPrompt and skills are the two the fixture provides per agent instead of globally.
    plugin = ctx.plugin(Object.assign((child: Context) => { pluginCtx = child },
      { inject: ['agents', 'sessionController', 'sessionPersistence', 'workspaceRegistry', 'permissionPresets', 'tools', 'webServer', 'llm', 'subprocess'] }))
    await plugin
    runtime = new Runtime(pluginCtx, testMachine({ stateDir: directory }), vi.fn())
    // As `src/index.ts:33` wires it: the Runtime stops when the plugin fiber unloads, so a real dispose runs `stop()`.
    pluginCtx.effect(() => async () => { await runtime.stop() })
  } else {
    runtime = new Runtime(ctx, testMachine({ stateDir: directory }), vi.fn())
  }
  await runtime.ready
  // A ticket ending fires its archiving without waiting for it (`Runtime`'s `void sessions.archiveTicket(…)`), and that
  // archive writes `ticket-folders.jsonl` into the state directory: a test that ends a ticket and stops right after used
  // to get the directory rebuilt behind `stop()` — the index-only `%TEMP%\orchestrator-host-*` leftovers. Keep those
  // promises so `stop()` joins them instead of guessing how long the write takes.
  const archiving = new Set<Promise<unknown>>()
  const archiveTicket = runtime.sessions.archiveTicket.bind(runtime.sessions)
  runtime.sessions.archiveTicket = (...args: Parameters<typeof archiveTicket>) => {
    const started = archiveTicket(...args)
    archiving.add(started)
    void started.catch(() => { /* the caller's own catch reports it. */ }).finally(() => { archiving.delete(started) })
    return started
  }
  runtime.sources.register(feishuKind); runtime.sources.register(githubKind)
  const settings = runtime.store.settings()
  runtime.store.saveSettings({ ...settings, eval: { ...settings.eval, mode: 'auto' },
    policy: { ...settings.policy, sources: { feishu: { allowed: [{ id: MEMBER, name: 'Alice' }], syncChat: CHAT }, github: { allowed: [{ id: 'alice' }] } } },
    sources: { ...sources, feishu: { enabled: true, config: { cli: BOT, chats: [{ chatId: CHAT, listen: 'all' }], directMessages: true } } } })
  deliveries.mockClear()

  /** 主会话收件箱的一批消息按条拆开：表头之后每条以 `【n】` 起头，续行按 `batchNotice` 缩进三格；其余文本原样一条。 */
  const itemTexts = (text: string): string[] => text.startsWith('这一批有 ')
    ? text.slice(text.indexOf('\n\n') + 2).split(/\n\n【\d+】/).map(item => item.replace(/^【\d+】/, '')
      .split('\n').map((line, index) => index ? line.replace(/^ {3}/, '') : line).join('\n'))
    : [text]
  /** Parsed payloads delivered to `sessionId`: JSON stays JSON, a noticeText-rendered card is parsed back into data, and a batch message yields one entry per item. */
  const relays = (sessionId: string) => deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === sessionId)
    .flatMap(call => itemTexts(call.text).map(item => parseNotice(item)))
  const candidates = () => relays(runtime.masterId).filter(item => item.kind === 'candidate').map(item => item.trigger_id)
  /** A tool call of the Session's running turn, which DSH records before the tool runs (see the Executor's stamp gate). */
  const requestCall = (sessionId: string, name: string, callId = `call-${name}`) =>
    ctx.emit('session/event', { id: sessionId } as never, { type: 'tool/call', data: { name, callId, turn: 1, step: 1 } } as never)
  /** The result of a call the Session made, which the stamp gate counts only when it came back without an error. */
  const returnedCall = (sessionId: string, callId: string, isError = false) =>
    ctx.emit('session/event', { id: sessionId } as never, { type: 'tool/result',
      data: { message: { id: `result-${callId}`, role: 'tool', content: [], source: { kind: 'tool', callId }, isError, toolCallId: callId } } } as never)
  /** A tool call the Session made and got back without an error, which a turn that ends shows of its stamping tool. */
  const called = (sessionId: string, name: string) => { requestCall(sessionId, name); returnedCall(sessionId, `call-${name}`) }
  /** A call whose result came back as an error: the gate counts no stamp from it. */
  const failedCall = (sessionId: string, name: string) => { requestCall(sessionId, name); returnedCall(sessionId, `call-${name}`, true) }
  const runTool = async (sessionId: string, name: string, args: unknown) => {
    const tool = tools.get(sessionId)?.get(name)
    if (!tool) throw new Error(`Tool ${name} is not registered for ${sessionId}`)
    // DSH records the call before running it and its result after, which a turn that ends must show of its stamping tool.
    requestCall(sessionId, name)
    try {
      // The calling agent travels with the call, as DSH's execution does: a global definition runs the caller's own tool.
      const result = await tool.execute(args, { signal: new AbortController().signal, agent: agents.get(sessionId) }) as Record<string, unknown>
      returnedCall(sessionId, `call-${name}`)
      return result
    } catch (error) {
      returnedCall(sessionId, `call-${name}`, true)
      throw error
    }
  }
  /** Route one decision with the main Session's orchestrator_route, answering its result; a refused one throws its reason. */
  async function route(item: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { results } = await runTool(runtime.masterId, 'orchestrator_route', { decisions: [item] }) as { results: Record<string, unknown>[] }
    if (results[0]!.refused) throw new Error(String(results[0]!.refused))
    return results[0]!
  }
  /** The ticket's review layer hands it to the worker: `orchestrator_authorize` on the review Session starts it. */
  async function dispatch(ticketId: string, instruction = 'Handle the ticket as its mandate says.') {
    const review = await runTool(`review-${ticketId}`, 'orchestrator_authorize', { ticket_id: ticketId, instruction }) as { ticket_id: string }
    // The authorize commits and queues the launch; wait for the launch itself, not only for the tool call.
    await runtime.idle()
    return review
  }
  /** 每张夹具工单用各自的 worktree 名：同名的第二张 accept 会被 `Evals.refuseDuplicates` 拒（工单 2071a2083）。 */
  let acceptedCount = 0
  async function acceptedTicket(trigger: Trigger) {
    runtime.receive(trigger)
    await runtime.idle()
    acceptedCount += 1
    const result = await route({ kind: 'accept', trigger_id: trigger.id, title: `Fix ${trigger.id}`, worktree_name: `fix-regression-${acceptedCount}`, acknowledgement: '收到，修复回归。', facts: '无事实断言（纯指令）' })
    await runtime.idle()
    const accepted = runtime.store.tickets.get((result.ticket as { ticket_id: string }).ticket_id)!
    // No worker starts before the review layer dispatches it (see `DshExecutor.startReview`), so every test that works
    // through the worker's tools asks the review Session first.
    await dispatch(accepted.id)
    const ticket = runtime.store.tickets.get(accepted.id)!
    return { trigger, ticket, sessionId: `worker-${ticket.id}` }
  }
  async function api(method: string, path: string, json?: unknown) {
    let status = 0, text = ''
    const chunks = json === undefined ? [] : [Buffer.from(JSON.stringify(json))]
    const req = { method, url: `/orchestrator/api/${path}`, headers: { host: '127.0.0.1:3082', 'x-orchestrator-request': '1' }, async *[Symbol.asyncIterator]() { yield* chunks } }
    await http(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
    return { status, body: JSON.parse(text) as Record<string, unknown> }
  }
  /**
   * Drains what the runtime started on its own. A ready report's review wake archives a Session and writes the directory
   * after the ticket ended, so a stop reads state only once that settled.
   */
  async function drain() {
    await runtime.idle()
    // `idle()` tracks what the runtime raised itself, not the archiving a ticket's end fires off without waiting for it
    // (`Runtime`'s `void sessions.archiveTicket(…)`), which is the one that writes `ticket-folders.jsonl` into a rebuilt
    // state directory after `stop()` — the index-only `%TEMP%\orchestrator-host-*` leftovers. Join those here, while the
    // store is still open (the archive writes through it) and before the removal.
    await Promise.allSettled([...archiving])
  }
  /**
   * Stops as an in-process reload of the plugin does: only the plugin's fiber unloads while the root fiber stays ACTIVE,
   * so the executor keeps the swarm's running executors for the next instance to resume. The state directory and the
   * mocks stay for the test; `stop()` removes them.
   */
  async function reload() {
    await drain()
    await runtime.stop()
  }
  /**
   * Unloads the plugin fiber with a real fiber dispose, as a reload or hmr of the plugin does: cordis clears `uid`
   * first (fiber.ts:274), unloads (fiber.ts:282) and runs the disposers (fiber.ts:720), one of which stops the Runtime.
   *
   * `entry` models what the loader left on `fiber.entry` at that moment, which is what the unload criterion reads:
   * - `kept`: an hmr entry, still registered in its tree and enabled (cordis-plugin-loader index.ts:148-151);
   * - `removed`: the loader unregistered the entry before disposing it (config/group.ts:37-42);
   * - `disabled`: the loader disabled the entry in the dispose event (index.ts:163-173);
   * - `tree-unloading`: the entry is still there but its tree's fiber is disposed (index.ts:153-155);
   * - `none`: the fiber was not mounted by the loader at all.
   * Needs `startRuntime(…, { pluginFiber: true })`.
   */
  async function unload(entry: 'kept' | 'removed' | 'disabled' | 'tree-unloading' | 'none' = 'none') {
    if (!plugin) throw new Error('unload() needs startRuntime(…, { pluginFiber: true })')
    if (entry !== 'none') {
      const record = { options: { id: 'dsh-superagent' }, disabled: entry === 'disabled',
        parent: { tree: { store: {} as Record<string, unknown>, ctx: entry === 'tree-unloading' ? { fiber: { uid: null } } : ctx } } }
      if (entry !== 'removed') record.parent.tree.store[record.options.id] = record
      // `ctx.plugin` returns a thenable wrapper (`Object.create(fiber)`, registry.ts:331), so the entry goes on the
      // fiber the plugin's own context reads, not on the wrapper.
      ;(plugin.ctx.fiber as Fiber & { entry?: unknown }).entry = record
    }
    await plugin.dispose()
  }
  /**
   * Stops as the host exiting does: the CLI disposes the root fiber on SIGINT/SIGTERM, so it is already unloading when
   * the plugin's shutdown runs. Then removes the state directory. Called twice, or with the directory already gone, it
   * settles either way.
   */
  async function stop() {
    await drain()
    // `FiberState.UNLOADING` of cordis 4.1.0: a `const enum` is erased at runtime, and its declaration order is
    // PENDING=0, LOADING=1, ACTIVE=2, FAILED=3, DISPOSED=4, UNLOADING=5 (node_modules/@deepseek-ai/cordis/src/fiber.ts).
    ;(ctx.root.fiber as unknown as { state: number }).state = 5
    await runtime.stop()
    vi.restoreAllMocks()
    removeStateDirectory(directory, runtime.store)
  }
  /** The Session's model takes its next step, which takes the messages steered in since its last. */
  const step = (sessionId: string) => { steps.get(sessionId)!() }
  /** The Session's next turn starts, which takes one queued message beside the steered ones, as a replay after maintenance does; `cut` claims it and drops it, as a refused pre-step does. */
  const turn = (sessionId: string, cut = false) => { turns.get(sessionId)!(cut) }
  /** A step of the worker claims what waits for it, and is cut off before the Session took it. */
  const claim = (sessionId: string) => { claims.get(sessionId)!() }
  return { runtime, ctx, directory, agents, tools, deliveries, relays, candidates, called, failedCall, runTool, route, dispatch, acceptedTicket, api, controller, persistence,
    subprocess, hooks, persisted, resolveDefault, stop, reload, unload, fiber: plugin, jobs, subagents, step, turn, claim, workspaces, workspaceRegistry, presets: options.agentPresets, sessionTitle }
}
export type Host = Awaited<ReturnType<typeof startRuntime>>
