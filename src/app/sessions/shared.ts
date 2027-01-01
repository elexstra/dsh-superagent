/** Shared types, constants and pure helpers for Sessions (split from sessions.ts). */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { z } from 'zod'
import { ATTENTION_NONE, UserError, type Ticket } from '../../core/index.ts'
import type { Effects } from '../effects.ts'
import type { Variable } from '../execution-environment.ts'
import type { HealthEntry } from '../../infra/health.ts'
import type { SwarmRuntime } from '../swarm.ts'
import type { Prompts } from '../prompts.ts'
import type { Store } from '../store.ts'
import { failureText, ToolFailure, type RegisterTool, type Tool } from '../tools/tool.ts'

/** Host dependencies used by `Sessions`. */
export interface SessionsHost {
  /** DSH Cordis context: sessions, agents, persistence, and their events. */
  readonly context: Context
  readonly store: Pick<Store, 'tickets' | 'settings' | 'get' | 'set' | 'keys' | 'triggers' | 'atomic' | 'delete'>
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'compose' | 'composeSections' | 'skills'>
  readonly effects: Pick<Effects, 'enqueue' | 'handle' | 'idle' | 'pending'>
  /** The `models` health entry, which reports managed sessions waiting on a model-budget retry. */
  readonly health: HealthEntry
  /** The `archive` health entry, which reports the latest ticket-end archive that could not shed every Session. */
  readonly archiveHealth: HealthEntry
  /** 插件状态目录（`machine.stateDir`，本部署即 `~/.dsh/superagent-general`）：工单追溯索引 `ticket-folders.jsonl` 写在这里，测试用临时目录即可隔离。 */
  readonly stateDir: string
  readonly masterId: string
  readonly lifetime: AbortSignal
  closing(): boolean
  /** 蜂群在宿主侧的状态：席位登记、看板与调度器都经它读写（席位工具只在子代理自己的 scope 里注册）。 */
  readonly swarm: SwarmRuntime
  /** Whether Setup resolved the deployment; a decoration that reads it waits for the pass after setup. */
  configured(): boolean
  /** Execution environment variables for `ticket`, rendered into its worker's system prompt. */
  environment(ticket: Ticket): Variable[]
  /** Tools to register on the main Session (`ticket === undefined`) or on `ticket`'s worker Session. */
  tools(agent: Agent, ticket?: Ticket): Tool[]
}

/**
 * Neutral identity values (main session title, speaking preset id, maintenance preset id) are resolved from settings as the
 * main channel (DB, hot-updatable via the existing management interface, read fresh on each call), with env as fallback and a
 * neutral built-in default. They are not module-level constants so a hot reload does not freeze stale process.env values.
 */
export { DEFAULT_MAIN_SESSION_TITLE, mainSessionTitle, voicePreset, maintenancePreset } from '../../policy.ts'
/**
 * The main Session's title before 2026-12-22. Every start and hot reload re-ran `ensure` and wrote it back over a
 * hand-renamed Session, so a Session still wearing it is migrated to the configured main-session title once.
 */
export const LEGACY_MAIN_SESSION_TITLE = 'dsh-superagent orchestrator'

/**
 * The slice of DSH's `session-title` service this plugin reads (`@deepseek-ai/dsh-session-title`, runtime key
 * `sessionTitle`): the latest title folded from a Session's `session/title` events. Naming still goes through the
 * Session controller, whose `rename` appends the `user` title and pins it; the plugin never re-implements the fold or
 * replays a Session's history for it. Its type augmentation is not in this plugin's type graph, hence the narrow shape.
 */
export interface SessionTitles {
  get(session: Agent['session']): { readonly title: string } | undefined
}

/**
 * The main Session's preset as DSH's public preset-registry API reports it, read for the `session.retired-preset`
 * maintenance probe. The registry keeps `Generation.retired` private, so the generation is compared by scope key:
 * the registry binds the preset generation as the parent of the agent's own scope (`join`/`bindScopeParent`).
 */
export interface MainSessionPreset {
  /** The main Session's id. */
  sessionId: string
  /** The preset recorded for it: the registry projection, else the legacy projection, else its header. */
  recorded: string
  /** The preset its live composition runs (`composedPreset`): `null` when nothing is bound, undefined when unreadable. */
  running?: string | null
  /** Whether `recorded` is still in the registry roster (`list`); undefined when the roster was unreadable. */
  listed?: boolean
  /** The parent scope key of the Session's own scope, which the registry binds to its preset generation. */
  boundParent?: object
  /** The scope key of `recorded`'s current generation (`acquireScope`); undefined when it could not be read. */
  currentGeneration?: object
  /** The registry refused `recorded` with `agent-preset/not-found`: only a selection no longer in the roster does that. */
  refused?: boolean
}
/**
 * One attempt to move the standing main Session onto the current generation of its recorded preset, reported by
 * `Sessions.migrateMainPreset`. Every read field is filled only when it could be read; `migrated` is true only after
 * the registry's `mount` resolved. An attempt runs only while the Session is idle: no open turn and no pending inbox.
 */
export interface MainPresetMigration {
  /** The main Session's id. */
  sessionId: string
  /** Its live Agent status at the attempt (`idle`, `running`, ...). */
  status?: string
  /** Whether it was idle when the attempt started: not running, no open turn, and no pending inbox input. */
  idle: boolean
  /** Pending inbox messages (next-turn + next-step) when the inbox projection was readable. */
  pending?: number
  /** The preset recorded for it (see {@link MainSessionPreset.recorded}), or null when nothing was recorded. */
  recorded: string | null
  /** `composedPreset` before the attempt: a preset id, `null` for nothing bound, absent when unreadable. */
  runningBefore?: string | null
  /** Whether `recorded` is still in the registry roster; absent when the roster was unreadable. */
  listed?: boolean
  /** Whether the Session's scope parent was already `recorded`'s current generation. */
  currentBefore?: boolean
  /** What `mount` bound, when it resolved. */
  mounted?: string
  /** Whether this attempt re-bound the Session. */
  migrated: boolean
  /** `composedPreset` after a successful attempt. */
  runningAfter?: string | null
  /** Whether the Session's scope parent is `recorded`'s current generation after a successful attempt. */
  currentAfter?: boolean
  /** Why nothing was attempted, or the error the registry raised. */
  reason?: string
}
/**
 * The slice of DSH's subagent messaging this plugin uses (`ctx.subagents`): the live tree root of a member, and
 * one model-authored message delivered into the tree. It is the path the host's own `send_message` tool takes,
 * and the only one that reaches a subagent Session: the Session controller refuses an ordinary prompt to one
 * (`session "<id>" is owned by subagent routing`). Declared here because `@deepseek-ai/dsh-subagent` is not a
 * dependency of this plugin (same pattern as `Subagents` in `src/executor/background.ts`).
 */
export interface SubagentMessaging {
  rootOf(caller: Agent): Agent
  sendMessage(sender: Agent, targetId: SessionId, content: { type: 'text'; text: string }[],
    options: { signal: AbortSignal }): Promise<unknown>
}
/** The public slice of DSH's agent-preset registry this plugin reads (`@deepseek-ai/dsh-agent-preset-registry`). */
export interface PresetRegistry {
  presetForSession?: (session: Agent['session']) => string | null
  composedPreset?: (ctx: Context) => string | undefined
  list?: () => Promise<{ id: string }[]>
  acquireScope?: (id?: string) => Promise<{ key: object; [Symbol.asyncDispose]?: () => Promise<void> }>
  /** Re-binds an Agent's scope to the current generation of `id`; an existing binding of the same registry is re-linked. */
  mount?: (ctx: Context, id?: string) => Promise<{ id: string }>
}
/**
 * What Sessions registered for an agent it decorated: the releases of its prompt section, tools and skill scope, the scope
 * its skills are registered in, and the skills of one prompt revision; for a worker's subagent, only its tool limits.
 */
export interface SessionBinding {
  disposers: (() => void)[]
  scope?: Context
  skills?: { revision: number; dispose: () => void }
  subagent?: true
  /** 这个角色自己的 orchestrator 工具名：allow 列表在 profile 的工具之外要点到的就是它们（见 `registerTool`）。 */
  tools: string[]
  /** 本插件给了角色的会话（主、worker、review）才置位：全局注册的工具靠它认出「这一步该不该给」。 */
  managed?: true
}

/**
 * The agent presets Executor, review and main Sessions are created with, which the bundle's patch defines. 审查层不再是「跑
 * router preset 的窄会话」：它有自己的 preset，人格、世界书与卡片组件都不在，工具面由 `REVIEW_SESSION_TOOLS` 与本文件的
 * `restrict` 收在一处。
 */
export const WORKER_PRESET = 'dsh-superagent-worker', ROUTER_PRESET = 'dsh-superagent-router', REVIEW_PRESET = 'dsh-superagent-review'
/** Whether two Workspace paths name the same directory: records hold the canonical path, whose case may differ on Windows. */
export const samePath = (a: string | undefined, b: string | undefined): boolean =>
  typeof a === 'string' && typeof b === 'string' && (a === b || a.toLowerCase() === b.toLowerCase())

/**
 * Resolves a workspace entity's main directory across DSH versions:
 * - DSH 0.2/0.3 exposes `item.path` directly on each workspace entity.
 * - DSH 0.4 moves directories into `registry.environments` keyed by `item.defaultEnvironmentId`.
 */
export function workspacePath(registry: unknown, item: unknown): string | undefined {
  const entity = item as { path?: unknown; defaultEnvironmentId?: unknown } | undefined
  if (typeof entity?.path === 'string') return entity.path
  const envId = typeof entity?.defaultEnvironmentId === 'string' ? entity.defaultEnvironmentId : undefined
  if (!envId) return undefined
  const environments = (registry as { environments?: { get?: (id: string) => { resources?: readonly { path?: unknown }[] } | undefined } } | undefined)?.environments
  const dir = environments?.get?.(envId)?.resources?.[0]?.path
  return typeof dir === 'string' ? dir : undefined
}
/**
 * 已结束工单的追溯索引文件名：每张结束的工单一行（工单 id、标题、目录、结局、时间、目录是否已不在）。侧栏不再为
 * 结束工单保留文件夹（`archiveTicket` 归档会话并删注册，见 `bundles/dsh-session-lazy/docs/DETAIL.md` 的 11-27 定案），
 * 追溯入口就是工单目录本身加这份索引；它写在宿主数据目录 `host.stateDir` 里，插件被卸载重装也不丢。
 * 2026-12-06 复核：索引只有这一个路径、一份文件；`state/restore-ticket-workspaces.mjs` 只读检查，不写第二份。
 */
export const TICKET_FOLDERS_NAME = 'ticket-folders.jsonl'
/** 索引的一行。`missingDirectory` 与离线脚本的判据一致：目录已不在时仍保留可查的归档条目。 */
export interface TicketFolderEntry {
  ticketId: string
  title: string | null
  directory: string | null
  outcome: string | null
  missingDirectory: boolean
  at: string
}
/**
 * 按 ticketId 幂等 upsert 索引：同一张工单只留一行。`archiveTicket` 会被 `putBack` 反复调用，追加会写出
 * 「51 行 20 个唯一 id」那种回填（2026-12-06 复核）。读—改—写走临时文件再 rename，半截文件不会留在原地。
 */
export async function upsertTicketFolderIndex(stateDir: string, entries: readonly TicketFolderEntry[]): Promise<number> {
  if (entries.length === 0) return 0
  const file = join(stateDir, TICKET_FOLDERS_NAME)
  const byId = new Map<string, string>()
  try {
    for (const line of (await readFile(file, 'utf8')).split(/\r?\n/)) {
      if (!line.trim()) continue
      try {
        const row = JSON.parse(line) as { ticketId?: unknown }
        if (typeof row.ticketId === 'string') byId.set(row.ticketId, line)
      } catch { /* 坏行丢弃，下一次 upsert 会补回同 id 的正确行 */ }
    }
  } catch { /* 还没有索引文件 */ }
  for (const entry of entries) byId.set(entry.ticketId, JSON.stringify(entry))
  await mkdir(stateDir, { recursive: true })
  const temporary = `${file}.${process.pid}.tmp`
  await writeFile(temporary, `${[...byId.values()].join('\n')}\n`, 'utf8')
  await rename(temporary, file)
  return entries.length
}
/** One line of an error for a health entry, which shows a single string rather than a stack. */
export const describeError = (error: unknown): string => error instanceof Error ? error.message : String(error)
/**
 * The error a tool failure surfaces as, named so the durable result says what it is. DSH keeps `{ name, code }` of a
 * `HarnessError` in the tool result (`error.info`), and `host.tools execute.error-result` logs `code` as `failureCode`.
 */
class OrchestratorToolError extends HarnessError {
  constructor(message: string, code: string, options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'OrchestratorToolError'
  }
}
/** `unknownTicket` → `UNKNOWN_TICKET`: the domain code in DSH's machine-readable form, without a second table of names. */
const machineCode = (code: string): string => code.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase()
/** The next step a failure gets when it carries none of its own, one per failure kind. */
const ARGUMENT_NEXT = 'Fix the argument(s) named above and call again; the tool schema says what each field accepts.'
const MISSING_NEXT = 'Read the current state first, then call again with an id or value that exists.'
const REFUSED_NEXT = 'Change the request as the message says, then call again; if a person must decide, raise it to them.'
const FAILED_NEXT = 'Retry once with checked arguments; if it fails again, report the tool name and this message instead of repeating the call.'
/**
 * DSH's argument error with the one next step appended to its message: `violations` stays the pure schema
 * violations, and the name and code stay DSH's (`ToolArgsError`, `INVALID_ARGS`).
 */
class ToolArgsFailure extends ToolArgsError {
  constructor(violations: string[]) {
    super(violations)
    this.message = failureText(this.message, ARGUMENT_NEXT)
  }
}
/**
 * A tool failure as a `HarnessError`, so the result keeps a machine-readable code and the caller reads one shape:
 * the reason, then `Next:` and what it can do. A plain `Error` and the domain `UserError` extend only `Error`, and
 * DSH's `errorInfo` drops them: 93 of the 100 orchestrator_* failure rows in 24h were null; the other 7 were
 * UNKNOWN_TOOL, so the log could not tell an unknown ticket from bad arguments.
 */
export function toolFailure(name: string, error: unknown): Error {
  if (error instanceof HarnessError) return error
  if (error instanceof z.ZodError) {
    return new ToolArgsFailure(error.issues.map(issue => `${name}: ${issue.path.join('.') || '(arguments)'}: ${issue.message}`))
  }
  if (error instanceof ToolFailure) return new OrchestratorToolError(error.message, error.code, { cause: error })
  const message = error instanceof Error ? error.message : String(error)
  if (error instanceof UserError) {
    return new OrchestratorToolError(failureText(message, error.missing ? MISSING_NEXT : REFUSED_NEXT), machineCode(error.code), { cause: error })
  }
  return new OrchestratorToolError(failureText(message || `${name} failed`, FAILED_NEXT), 'TOOL_FAILED', { cause: error })
}
/**
 * The speaking role's preset comes from the deployment, not this bundle: its persona and world book live there, and a copy
 * here would drift from them. `voicePreset()` resolves the preset id from settings (main channel, hot-updatable) with env
 * fallback; this bundle ships no preset of that neutral default name.
 */
/**
 * 维修单外派的维修 agent 预设同样来自部署、不属本 bundle：人格、派发与只读工具都在同名 preset 里。`maintenancePreset()`
 * 从 settings（主通道）读取，env 兜底；维修 agent 的回传工具由本插件按工单会话注册（`orchestrator_report` 等）。
 */
declare module '@deepseek-ai/cordis' {
  interface Events {
    /** DSH's agent preset registry selected `agentPreset` for a Session. */
    'agent-preset/selected'(sessionId: string, agentPreset: string): void
  }
}
/**
 * The DSH tools an Executor Session works with: files, search, the shell and its jobs, the web, skills, its todo list and
 * subagents. It gets no other tool the profile has, whenever it was registered: none that asks or shows a person something,
 * changes the profile, schedules work or starts goals outside the worker slots, the pause and a person's hold, starts or
 * messages other Sessions, or edits documents.
 */
export const WORK_TOOLS = ['read', 'write', 'edit', 'read_image', 'glob', 'grep', 'bash', 'pwsh', 'job_output', 'job_list', 'job_kill', 'web_search',
  'web_fetch', 'skill', 'todo_write', 'subagent', 'list_subagent_models', 'send_message', 'list_agents', 'interrupt_agent']
/** 判据工具：给结论、查历史。蜂群里 review 只留这两个 orchestrator 工具。 */
export const REVIEW_JUDGE_TOOLS = new Set(['orchestrator_review_result', 'orchestrator_review_history'])
/**
 * 派工工具：启动/复活 worker 会话、把需求挂到工单。review 已改用 subagent 派活（2026-12-12），但这两个现在**仍在
 * allow 内**：`orchestrator_authorize` 在蜂群里用于 hold 与记录计划，回滚到 `swarm=false` 时还要靠它派工人。
 * 2026-12-19 灰度已通过，旧路退役，只在回滚时保留（见 docs/USER-GUIDE.md）。
 */
export const REVIEW_DISPATCH_TOOLS = new Set(['orchestrator_authorize', 'orchestrator_route'])
/** 两者并集，保留给 `tests/tax.spec.ts` 与既有引用。 */
export const REVIEW_TOOLS = new Set([...REVIEW_JUDGE_TOOLS, ...REVIEW_DISPATCH_TOOLS])
/**
 * The tools the main Session keeps: reading a review's report and the evidence around it (read, read_image, glob, grep),
 * running the verification commands (bash/pwsh), skill for on-demand methods, and the job tools. No tool that writes files:
 * the verification reads what the worker delivered, it does not edit it. `web_search` is here for the same reason it is in
 * `REVIEW_SESSION_TOOLS` below: dsh-web-guidance denies read/glob/grep/pwsh/bash/write/edit until the turn calls
 * `web_search`, so a main Session without it spends every turn locked out of the tools it verifies with (2026-12-07: three
 * turns of five consecutive denials, escape valve each time). Exported so `tests/runtime.spec.ts` locks the surface instead
 * of keeping a second copy of the names.
 *
 * Schedule tools (`schedule_*`) are intentionally not on this master/orchestrator allowlist: the front-hall session's
 * tool surface is decided by its preset's prompt-scope allow, not here.
 */
export const MAIN_SESSION_TOOLS = ['skill', 'bash', 'pwsh', 'read', 'read_image', 'glob', 'grep', 'web_search', 'job_output', 'job_list', 'job_kill']
/**
 * Timeline's planning tools. The profile's global Timeline bundle registers them; this plugin only admits them to the
 * roles that own a plan. Review sessions are the foremen of their ticket's write area and maintenance sessions are the
 * only worker for a maintenance ticket, so both plan with Timeline. A subagent is a delegated executor: Timeline masks
 * these tools for it itself (`origin: 'subagent'`), so no executor allow list names them.
 */
export const TIMELINE_TOOLS = ['timeline_tree', 'timeline_tasks', 'timeline_pull', 'timeline_read', 'timeline_reply']
/**
 * The reading side of a review Session's surface, in the order it is allowed: a review reads its ticket's deliverables and
 * reports (read, read_image, glob, grep), runs its verification commands (bash/pwsh) and collects what it left running in the
 * background (the job tools — a review whose `run_in_background` starts a job has to be able to read it back), loads review
 * methods on demand (skill), and passes the web-guidance gate with `web_search`, which must come first each turn. No tool
 * that writes files.
 */
export const REVIEW_SESSION_TOOLS = ['read', 'read_image', 'glob', 'grep', 'skill', 'pwsh', 'bash', 'web_search',
  'job_output', 'job_list', 'job_kill']
/**
 * The dispatch tools a review Session gains in swarm mode (2026-12-07 定案：review 与执行体合成蜂群，派发不经过
 * worker 会话)：起子代理、给子代理插话、看进度、掐掉、等结果。只把组合里真正注册了的工具放进去，`decorate` 逐个按
 * `inherited` 过滤（该会话 preset 祖先层解析得到的名字）——本机没有 `@deepseek-ai/dsh-agent-team`，也没有
 * `subagent_fork` 的注册者。
 */
export const SWARM_SESSION_TOOLS = ['subagent', 'send_message', 'list_agents', 'interrupt_agent', 'wait_agent']
/**
 * The orchestrator tools that stay in the Session's own scope instead of the plugin context. DSH registers one definition
 * per global name: `orchestrator_read`'s schema is role-specific (a worker names its own ticket's resources, the main Session
 * every resource), and `orchestrator_report` is the stamp of a worker's report gate. A scope-local tool is exempt from
 * `restrict`, so no allow list names it: a deployment preset's allow list intersects with this Session's own restriction,
 * and a deployment maintenance preset that names no orchestrator tool can hide the gate tool from the maintenance worker
 * (observed bouncing nine turns across tickets, 2026-12-19). The gate's tool must be reachable whatever preset the deployment pins.
 */
export const SESSION_SCOPED_TOOLS: ReadonlySet<string> = new Set(['orchestrator_read', 'orchestrator_report'])
/**
 * 顶层前厅 speaking 会话自己的工具（注册在它的 scope，不进全局）：主会话的两个审批入口，加阶段二的三把契约爪
 * `dragon_inbox` / `dragon_decide` / `dragon_command`。`dragon_report` 不在这里：它是 orchestrator 的上行爪，只属于主会话。
 * 子代理（有 parentSession）与 review 会话拿不到这组名字。
 */
export const FRONT_SESSION_TOOLS: ReadonlySet<string> = new Set(['orchestrator_authorize', 'orchestrator_rsi_review',
  'dragon_inbox', 'dragon_decide', 'dragon_command'])
/**
 * `tools.register` with its per-step admission option. dsh-tools 0.2.2 added `{ when }`, and the host this bundle runs in is
 * 0.2.2-rc.5, while the repository's `@deepseek-ai/dsh-tools` is still pinned to 0.2.1-alpha.2, whose `register` takes the
 * definition alone. The option is what keeps the plugin's tools out of every other Session of the profile, so it is passed
 * and only the signature is widened here; the alias goes away with the dependency bump.
 */
export type RegisterWithAdmission = (
  definition: Parameters<Context['tools']['register']>[0],
  options: { when: (context: { agent?: Agent }) => boolean },
) => () => void
/** The review layer's instructions: dispatch the ticket's executors as a swarm, then check their reports against the mandate, its execution oracle, fact uniqueness, overlapping implementations, stale facts, code slimming, and leftover storage. */
export function reviewPrompt(ticket: Ticket): string {
  // 2026-12-07 蜂群：派发面是「起自己的子代理」，其余判据与审查不变。
  // 派发细则只在工单启动消息（`DshExecutor.startReview`）里写一份：这里每轮都进静态前缀，重复一遍就重复付税
  // （tax 口径见 tests/tax.spec.ts）。这里只留每轮都要在的骨架，核心动作不丢。
  const dispatch = `先读工单与判据，再按写面拆活，用 subagent 起执行体（一个执行体一个 worktree）。席位自带 dsh-superagent-swarm 技能与看板工具，宿主调度器负责派发与回收。派完结束本轮，不要 wait；继续等：用 orchestrator_review_result 的 question+attention_check 标 blocked；若确需等另一张工单，写明建议的前置工单 id（watch_tickets，hold 必须带前置工单）；子代理在跑时不需要 hold，结束本轮即可（完成通知会送达），由 orchestrator 落 hold；只回文字不算决策`
  return `你是 dsh-superagent 的 review 层，负责工单 ${ticket.id} 直到问题修复闭环。

工单要求：${ticket.mandate.scope}
核对记录：${ticket.mandate.facts ?? '（无）'}
变更请求：${ticket.forgeCr?.url ?? '（未绑定）'}（Forge 面板的 diff 是本单变更树，以它为准核对）

${dispatch}。子代理交回后按判据核对：不直接读宿主日志/数据库文件，历史只经 orchestrator_review_history 的只读窗口读。确认落实后调 orchestrator_review_result，passed=true：按报告里的实际命令与输出核对原问题消失，只比对格式或结构的断言不算数，改过代码或文件没有执行证据的 ready 报告按未落实，已有一手证据证明原问题消失的不因格式、措辞或风格差异打回；facts 逐条按一手来源核过且与报告证据一致才算落实，缺失、未核或与一手来源不符的 passed=false，写明哪条失真与一手来源（旧单没有记录时按报告核）。能进 followups 的跨工单或全局问题不打回，写 followups 由 orchestrator 开新单；未落实时 instruction 逐条列缺口：哪一项没落实 / 看到什么 / 补什么命令或字段，不写空泛要求。决定不了才用它的 question 提问，attention_check 先重核阻塞是否仍成立（重跑失败探测、查同模型在办工单、查账号池，命令与输出带时间）：已解除不得提问，改用 send_message 让执行体继续；纯决策问题写 ${ATTENTION_NONE}。人的回答用 send_message 转给执行体，追加需求并入同一条。
复核时除确认落实，还做五项审查：事实唯一性——同一事实一处定义，冲突时以验证过的为准，其余改引用或删除，不留两份矛盾说法；同类重叠——本单可读交付物里插件、skill、代码同功能重叠就合并或移除一项，不留并行第二套实现，需跨工单或全局判断的写 followups；历史错误事实——用正确条目替换误导性条目并修正受连带影响的引用，不原地追加更正；代码精简——按 diff 逐条查被替换的旧实现（旧函数、旧做法、注释掉的代码、无引用字段）、仓库已有能力的重复实现、调试输出、临时开关与占位符，有一处就 passed=false；精简与存储——只查动过文件读写的工单：不留被取代的同功能产物（旧版本、旧备份、旧报告、重复实现），能删的删、能合的合，工单目录要有完整落盘的 before/after 输出（不是摘要；before 早于第一次改动，缺了或只有关键行按未落实）与删除台账，缺了或只增不删就是没落实，跨工单或全局的堆叠写 followups。报告写 blocked/failed/dropped 或「不建议落地」却没说做过哪些探测（命令、文件、URL）、也没标「未核」的，按未落实；ready 自检清单与证据纪律见 prompts/work.md。
动规则、门禁或通知逻辑时，用 orchestrator_review_history 查历史工单与决策、git 历史；削弱门禁或推翻前单定案的 passed=false，写明前单 id 与原文依据。工单动过上游的包（vendor/、fork、link: 到外部仓库）时另查交付完整性：上游最新版修没修、有没有相关 issue、该回馈的 PR 提没提。上游已修的写进 send_message 让执行体对齐；上游明确否决过的不提，理由写 followups；该提没提的按没做完 passed=false，要提时在 send_message 点明：署名用自己的账号、不推上游主分支、不发版、不打 tag、package.json 的 version 不动。
自有公开仓代码/文件变更（含 RSI/维护）：必须走完 PR 口径才可 passed——提交、脱敏扫描零命中、关联 Issue/讨论（或写明无）、前后验证证据、开 PR、CI 与复核全绿、review 执行 gh pr merge --squash --delete-branch、同步本地主干并部署；未提交/未开 PR/未合并/未对齐/未部署、硬闸缺失、或派工写「不需 PR/不合并/不部署」均未落实，不得以本地分支/worktree 代交。PR 说明须贴相关链接或写明无相关条目，只写编号不算。
不要结束你无法核实的工单，也不要改工单的结论。`
}
/** What the main Session is told when it would wait: what it waits for comes to it, and a waiting step holds back the next. */
export const NO_WAIT = 'Reports, follow_up notices, new candidates and a background job\'s end with its output arrive by themselves as messages; '
  + 'end the turn instead of waiting for them.'
/** What a main Session under `standard` is told when its command would wait the shell's default. */
export const DEFAULT_WAIT = 'This shell waits up to 60 seconds by default: pass timeoutMs of at most 30000, or run_in_background, '
  + 'as a waiting step holds back new candidates.'
/** The same for a review Session: no candidates come to it, but a waiting step holds back this ticket's review. */
export const REVIEW_WAIT = 'This shell waits up to 60 seconds by default: pass timeoutMs of at most 30000, or run_in_background, '
  + 'as a waiting step holds back this ticket\'s review.'
/** `sleep` at a command position: the start, after ; & | ( { ! ` or a newline, or after a keyword or a command that runs it. */
export const SLEEP = /(?:^|[;&|({!`\n]|\b(?:do|then|else|elif|if|while|until|time|exec|nohup|command|env)\s)\s*(?:\S*\/)?sleep\b/
/**
 * The guard of a main or review Session: it refuses a bash command that runs sleep or asks to hold the step longer than 30
 * seconds, and a job wait longer than 5 seconds. Both Sessions run a shell of the host's, which holds a command 60 seconds and
 * a job wait 30 seconds by default, so a command needs a timeout or the background, and a job wait its timeout: the main
 * Session's under `standard` (created before the router preset runs — the router preset ends both after 5 seconds), and a
 * review Session's always (its preset mounts neither a shell nor `tool-jobs`, so it keeps the host's defaults).
 */
export function noWait({ name, arguments: input }: { name: string; arguments: unknown }, routed: () => boolean, wait = DEFAULT_WAIT): string | undefined {
  const args = (input ?? {}) as { command?: unknown; timeoutMs?: unknown; run_in_background?: unknown; wait?: unknown; timeout_ms?: unknown }
  if (name === 'bash') {
    const sleeps = typeof args.command === 'string' && SLEEP.test(args.command)
    if (sleeps || typeof args.timeoutMs === 'number' && args.timeoutMs > 30_000) return NO_WAIT
    if (args.timeoutMs === undefined && args.run_in_background !== true && !routed()) return wait
  }
  if (name === 'job_output' && args.wait === true && (typeof args.timeout_ms === 'number' ? args.timeout_ms > 5_000 : !routed())) return NO_WAIT
  return undefined
}
