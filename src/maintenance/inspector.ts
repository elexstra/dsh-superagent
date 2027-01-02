/**
 * Deterministic, read-only inspection probes of the running installation: configuration and deployment,
 * Sessions and generations, channels, budgets, and pipeline governance.
 *
 * Every probe is pure TypeScript and costs no model call. It reads the Store and files through the injected
 * seams (`InspectorDeps`), never writes anything, and returns one finding per judged item: `ok` when it found
 * nothing, `warn` for a pre-red condition, and `mismatch` for a real inconsistency. A probe that throws is
 * degraded by `inspect` into a `warn` finding carrying its error as first-hand evidence, so an inspection can
 * never take the Runtime down.
 *
 * A probe that has nothing to read (no profile directory, no tax measurement) returns `undefined` and is
 * skipped rather than reporting a made-up `ok`; `src/CHANGELOG.md` records the boundaries of this round.
 */
import { createHash } from 'node:crypto'
import { readFile, readdir, stat } from 'node:fs/promises'
import { basename, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { holdSilenceMs, judgeHold, latestAssignment, liveMaintenance, MAINTENANCE_OCCURRENCES, maintenanceTicket, processErrorClosed, ticketIdMatches, ticketStage, threadKey, unclaimedFollowupsOf,
  HOLD_SCHEDULE_GRACE_MS, type HoldJudgement, type Ticket } from '../core/index.ts'
import { ERROR_CODE_LIMIT } from '../core/process-errors.ts'
import { KV } from '../kv.ts'
import { LIMITS } from '../limits.ts'
import type { Settings } from '../policy.ts'
import { policyVersion, parseSettingsSnapshot } from '../policy.ts'
import type { Machine } from '../deployment.ts'
import type { ProcessErrorOccurrences } from '../app/process-errors.ts'
import type { MainSessionPreset } from '../app/sessions.ts'
import { frontSessions } from '../app/front.ts'
import { withoutRetired, type Store } from '../app/store.ts'
import type { PrefixMeasure, PrefixRole } from '../app/tax.ts'
import type { MaintenanceProbeCategory, MaintenanceProbeFinding, MaintenanceSeverity } from '../app/views/maintenance.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import { SEVERITY_RANK } from './summary.ts'
import { FOLLOWUP_BACKLOG, TAX_PRESSURE } from './thresholds.ts'
import { eachYielding, yieldTo } from './scheduling.ts'

/** File system seams of the probes; the defaults read the real machine, tests inject a map. */
export interface FileAccess {
  /** File text, or `undefined` when it does not exist. */
  read(path: string): Promise<string | undefined>
  /** Every file under a directory, recursively; empty when it does not exist. */
  list(dir: string): Promise<string[]>
  /** File size in bytes; 0 when it does not exist. */
  size(path: string): Promise<number>
  /** SHA-256 of the file content, upper-case hex, the form the deployment ledger records. */
  hash(path: string): Promise<string>
}
/** Everything the probes may read; the Runtime passes the real Store, machine, profile and tax measurement. */
export interface InspectorDeps {
  store: Pick<Store, 'tickets' | 'threads' | 'read' | 'settings' | 'get' | 'keys' | 'blockRevision' | 'contracts' | 'receipts'>
  settings: () => Settings
  /** The Source registry the Runtime resolves the front-hall conversation through; absent skips the front-contract probe. */
  sources?: Pick<SourceRegistry, 'instance'>
  machine: Pick<Machine, 'stateDir'>
  /** The DSH profile directory whose YAML layers mount plugins; absent skips the mount probe. */
  profileDir?: string
  /** The shared checkout holding the deployed `lib/` and its deployment ledger; absent skips the ledger probe. */
  sharedDir?: string
  now?: () => Date
  files?: Partial<FileAccess>
  /** The fixed-prefix measurement (`staticPrefix`); absent skips the tax probe. */
  tax?: () => Record<PrefixRole, PrefixMeasure>
  /** A ticket silent this long is stalled; two hours by default, a day before 2026-12-19 (hold-wake: a day left zombie holds invisible). */
  staleMs?: number
  /** Live Session ids right now; absent (or unreadable) keeps the dead-hold and stale-ticket probes on the ticket's own assignments. */
  liveSessions?: () => ReadonlySet<string> | undefined
  /** The Sessions that count as a ticket's executors (worker, review chain, swarm seats); absent leaves the dead-hold and stale-ticket probes on Assignment inference. */
  executorSessions?: (ticketId: string) => readonly string[]
  /** Whether processing is paused, which suspends the stall judgement (a paused ticket is not stalled). */
  paused?: () => boolean
  /** The main Session's preset generation, read by the Runtime from DSH's public preset API; absent skips the retired-preset probe. */
  mainPreset?: MainSessionPreset
  /** The ticket table read once for this round and shared by every probe; absent reads the Store per probe. */
  tickets?: () => readonly Ticket[]
  /** The probes this round runs; absent runs every built-in probe. The fast channel runs a targeted subset. */
  probes?: readonly Probe[]
}
/** One deterministic check. Returning `undefined` means it had nothing to read in this environment. */
export interface Probe {
  readonly id: string
  readonly category: MaintenanceProbeCategory
  run(deps: InspectorDeps, at: string): MaintenanceProbeFinding[] | undefined | Promise<MaintenanceProbeFinding[] | undefined>
}

/** The round's ticket snapshot when the caller took one, else the Store's table. */
const ticketsOf = (deps: InspectorDeps): readonly Ticket[] => deps.tickets?.() ?? deps.store.tickets.list()

/** The machine's file access: the real file system behind every probe seam, and the host's `files` source. */
export const machineFiles: FileAccess = {
  read: async path => {
    try { return await readFile(path, 'utf8') } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
  },
  list: async dir => {
    try {
      if (!(await stat(dir)).isDirectory()) return []
      return (await readdir(dir, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name))
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
  },
  size: async path => {
    try { return (await stat(path)).size } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0; throw error }
  },
  hash: async path => createHash('sha256').update(await readFile(path)).digest('hex').toUpperCase(),
}
const filesOf = (deps: InspectorDeps): FileAccess => ({ read: deps.files?.read ?? machineFiles.read, list: deps.files?.list ?? machineFiles.list,
  size: deps.files?.size ?? machineFiles.size, hash: deps.files?.hash ?? machineFiles.hash })
const withinLimit = (value: string): string => value.length <= ERROR_CODE_LIMIT ? value : value.slice(0, ERROR_CODE_LIMIT)
/** A stable, short digest of untrusted text: fingerprints and codes keep ids and paths, never whole messages. */
const digest = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 12)
const hours = (ms: number): string => (ms / 3_600_000).toFixed(1)
/** How far back a history-scanning probe reads when no repair has closed: one day (架构 §3.2). */
export const HISTORY_WINDOW_MS = 24 * 60 * 60_000
/**
 * The first moment a history-scanning probe reads: just after its class's last closed repair, or the last 24 hours,
 * whichever is later. A record at or before it was repaired already (or is too old to still be live), so it must never
 * report a mismatch again; the repair bridge advances the watermark in KV when a repair ticket closes.
 */
export function historySince(store: Pick<Store, 'get'>, probeId: string, now: number): number {
  const watermark = store.get(KV.maintenance.watermark(probeId))
  const closed = watermark === undefined ? Number.NaN : Date.parse(watermark.at)
  return Math.max(Number.isFinite(closed) ? closed : 0, now - HISTORY_WINDOW_MS)
}
const codeOf = (probe: Probe, name: string): string => withinLimit(`maintenance.probe.${probe.id}.${name}`)
function finding(probe: Probe, at: string, value: { severity: MaintenanceSeverity; summary: string; evidence: string; fingerprint: string;
  code?: string }): MaintenanceProbeFinding {
  return { probeId: probe.id, category: probe.category, severity: value.severity,
    code: value.code ?? codeOf(probe, value.severity === 'ok' ? 'ok' : 'mismatch'), summary: value.summary, evidence: value.evidence,
    fingerprint: value.fingerprint, checkedAt: at }
}
const healthy = (probe: Probe, at: string, evidence: string, summary = '未发现错配'): MaintenanceProbeFinding[] =>
  [finding(probe, at, { severity: 'ok', summary, evidence, fingerprint: `${probe.id}:ok` })]

/** One plugin mount line of a profile layer: the enclosing layer ids, the plugin name and the line it was read from. */
interface Mount { layer: string; name: string; line: number }

/**
 * Reads the plugin mounts of the YAML subset these files use: list items with `id:` and `name:`, under a
 * `plugins:` or `insert:` block. The layer of a mount is the enclosing ids joined with `/`, so the same plugin
 * mounted twice inside one preset is a double mount while two presets may each mount it once.
 */
export function pluginMounts(path: string, text: string): Mount[] {
  const mounts: Mount[] = []
  const stack: { indent: number; id: string }[] = []
  let block: { indent: number; layer: string } | undefined
  text.split(/\r?\n/).forEach((line, index) => {
    if (!line.trim() || /^\s*#/.test(line)) return
    const indent = line.length - line.trimStart().length
    if (block && indent <= block.indent) block = undefined
    const id = /^\s*(?:-\s+)?id:\s*['"]?([^'"\s]+)/.exec(line)
    if (id) {
      while (stack.length && stack.at(-1)!.indent >= indent) stack.pop()
      stack.push({ indent, id: id[1]! })
      return
    }
    const list = /^(\s*)(?:-\s+)?(plugins|insert):\s*$/.exec(line)
    if (list) {
      block = { indent: list[1]!.length, layer: `${basename(path)}#${stack.map(item => item.id).join('/')}` }
      return
    }
    const name = /^\s*(?:-\s+)?name:\s*['"]?([^'"\s]+)/.exec(line)
    if (name && block) mounts.push({ layer: block.layer, name: name[1]!, line: index + 1 })
  })
  return mounts
}

/** Profile and bundle layers: their id lists mount the same plugin twice when one appears twice in one layer. */
const configDuplicateMount: Probe = { id: 'config.duplicate-mount', category: 'config', async run(deps, at) {
  if (!deps.profileDir) return undefined
  const files = filesOf(deps)
  const paths = (await files.list(deps.profileDir)).filter(path => /\.ya?ml$/.test(path) && !path.includes(`${sep}node_modules${sep}`)).slice(0, 200)
  const mounts: (Mount & { path: string })[] = []
  // The YAML layers are read in chunks so a big profile's file reads do not hold the loop in one block.
  await eachYielding(paths, 20, async path => {
    const text = await files.read(path) ?? ''
    for (const mount of pluginMounts(path, text)) mounts.push({ ...mount, path })
  })
  const counts = new Map<string, typeof mounts>()
  for (const mount of mounts) {
    const id = `${mount.path}|${mount.layer}|${mount.name}`
    counts.set(id, [...counts.get(id) ?? [], mount])
  }
  const doubled = [...counts.values()].filter(group => group.length > 1)
  if (!doubled.length) return healthy(this, at, `profile ${deps.profileDir}：${paths.length} 个 YAML 层，${mounts.length} 处挂载，无重复`)
  return doubled.map(group => finding(this, at, { severity: 'mismatch', summary: `同一层重复挂载插件 ${group[0]!.name}`,
    evidence: `${group[0]!.path}:${group.map(item => item.line).join(',')} 在层 ${group[0]!.layer} 挂载 ${group[0]!.name} ${group.length} 次`,
    fingerprint: `config:duplicate-mount:${basename(group[0]!.path)}:${group[0]!.layer}:${group[0]!.name}` }))
} }

/** The shared checkout the running bundle lives in: `<shared>/lib/…`, or nothing when running from source. */
function sharedFromModule(): string | undefined {
  const here = fileURLToPath(import.meta.url)
  const marker = `${sep}lib${sep}`
  return here.includes(marker) ? here.slice(0, here.indexOf(marker)) : undefined
}

/** Compares the last deployment ledger entry with the files actually in the shared `lib/`. */
const configLibLedger: Probe = { id: 'config.lib-ledger', category: 'config', async run(deps, at) {
  const shared = deps.sharedDir ?? sharedFromModule()
  if (!shared) return undefined
  const files = filesOf(deps)
  const ledger = join(shared, '.git', 'superagent-deploy', 'ledger.jsonl')
  const lib = join(shared, 'lib')
  const text = await files.read(ledger)
  if (text === undefined) return [finding(this, at, { severity: 'warn', summary: '部署台账不存在，无法归属共享 lib',
    evidence: `${ledger} 不存在；${lib} 有 ${(await files.list(lib)).length} 个文件`, fingerprint: 'config:lib-ledger' })]
  const lines = text.split(/\r?\n/).filter(line => line.trim())
  let entry: { at?: string; ticket?: string; files?: Record<string, string>; build?: { commit?: string } } | undefined
  try { entry = JSON.parse(lines.at(-1) ?? '') as typeof entry } catch { entry = undefined }
  if (!entry) return [finding(this, at, { severity: 'warn', summary: '部署台账最后一行不是合法 JSON',
    evidence: `${ledger}:${lines.length} 最后一行无法解析`, fingerprint: 'config:lib-ledger' })]
  const expected = entry.files ?? {}
  const actual: Record<string, string> = {}
  // Hashing one file at a time yields the loop between files instead of reading the whole lib in one block.
  await eachYielding(await files.list(lib), 20, async path => { actual[relative(lib, path).split(sep).join('/')] = await files.hash(path) })
  const diff = [...Object.entries(expected).flatMap(([name, hash]) => actual[name] === hash ? [] : [`${name}: 台账 ${hash} → 现在 ${actual[name] ?? '缺失'}`]),
    ...Object.keys(actual).filter(name => !(name in expected)).map(name => `${name}: 台账无 → 现在 ${actual[name]}`)]
  const label = `${ledger}:${lines.length}（${entry.at ?? '未知时间'}，工单 ${entry.ticket ?? '未知'}，构建 ${entry.build?.commit?.slice(0, 7) ?? '未知'}）`
  if (!diff.length) return healthy(this, at, `${label} 与 ${lib} 一致：${Object.keys(expected).length} 个文件哈希相同`)
  return [finding(this, at, { severity: 'mismatch', summary: '共享 lib 与部署台账不一致（改源码后未走部署入口）',
    evidence: `${label} 与 ${lib} 实测不一致：${diff.slice(0, 5).join('；')}${diff.length > 5 ? `（共 ${diff.length} 处）` : ''}`,
    fingerprint: 'config:lib-ledger' })]
} }

/** Compares the newest settings revision snapshot with the settings the runtime reads now. */
const configSettingsDrift: Probe = { id: 'config.settings-drift', category: 'config', run(deps, at) {
  const revision = deps.store.get(KV.settings.revision)
  if (revision === undefined) return healthy(this, at, `${KV.settings.revision} 未写入：没有可对比的修订`)
  const snapshot = deps.store.get(KV.settings.version(revision))
  if (!snapshot) return [finding(this, at, { severity: 'mismatch', summary: '设置修订号指向的快照不存在',
    evidence: `${KV.settings.revision}=${revision}，但 ${KV.settings.version(revision)} 不存在`, fingerprint: `config:settings-drift:${revision}` })]
  let storedSettings: Settings
  try { storedSettings = parseSettingsSnapshot(withoutRetired(snapshot.settings)) } catch (error) {
    return [finding(this, at, { severity: 'warn', summary: '最新设置快照无法按当前 schema 解析',
      evidence: `${KV.settings.version(revision)}（${snapshot.savedAt}）解析失败：${error instanceof Error ? error.message : String(error)}`,
      fingerprint: `config:settings-drift:${revision}` })]
  }
  const currentSettings = deps.settings()
  const storedVersion = policyVersion(storedSettings), currentVersion = policyVersion(currentSettings)
  if (JSON.stringify(storedSettings) === JSON.stringify(currentSettings)) {
    return healthy(this, at, `${KV.settings.revision}=${revision}（${snapshot.savedAt}）与当前设置一致，policyVersion ${currentVersion}`)
  }
  return [finding(this, at, { severity: 'mismatch', summary: '设置修订快照与运行态设置漂移',
    evidence: `${KV.settings.version(revision)} policyVersion ${storedVersion} ≠ 当前 ${currentVersion}；修订 ${revision} 保存于 ${snapshot.savedAt}`,
    fingerprint: `config:settings-drift:${revision}` })]
} }

/** Default silence after which an open ticket without a hold is a stall: two hours (2026-12-19, hold-wake; it was a day). */
export const STALE_TICKET_MS = 2 * 60 * 60_000
/** A hold waiting on its own executors is an anomaly after four hours without progress (架构 §2.3, 2026-12-20). */
export const LONG_HOLD_WORKERS_MS = 4 * 3_600_000
/** Any other hold warns at twelve hours and is a mismatch at twenty-four: a declared wait is not a licence to wait forever. */
export const LONG_HOLD_WARN_MS = 12 * 3_600_000
export const LONG_HOLD_MISMATCH_MS = 24 * 3_600_000
/**
 * The start of a hold's current continuous stretch: the core's `hold.sinceAt` (first start of this hold, which
 * refreshing or rewriting the hold never resets), or the hold's own time on records that predate the field.
 */
export const holdSince = (hold: NonNullable<Ticket['hold']>): string => hold.sinceAt ?? hold.at
/**
 * Which liveness criterion judged a ticket, spelled out in every evidence line: the live Session set only decides when
 * the ticket's executor list is known too, and a real-machine inspection must show which of the two it used.
 */
function livenessCriterion(live: ReadonlySet<string> | undefined, executors: readonly string[]): string {
  if (!live) return '判据 Assignment 推断（宿主未提供活会话集合）'
  if (!executors.length) return '判据 Assignment 推断（无执行体会话列表）'
  return `判据 活会话集合（执行体会话 ${executors.length} 个，在跑 ${executors.filter(id => live.has(id)).length} 个）`
}
/** One problem the dead-hold judgement found: how its finding is named and what it reports. */
export interface DeadHoldProblem {
  state: 'problem'
  /** Suffix of the finding fingerprint: `session:dead-hold:<ticketId>:<code>`. */
  code: string
  /** Name of the repair-request error code: `maintenance.probe.session.dead-hold.<errorCode>`. */
  errorCode: string
  severity: MaintenanceSeverity
  summary: string
  /** What the judgement read, appended to the probe's evidence line. */
  why: string
}
/**
 * What one hold is, as the dead-hold probe and the RSI stale filter read it: `none` when the hold is gone or a later
 * report, Input or authorization moved the ticket past it; `waiting` when it is a legitimate wait still inside its
 * length limits; `problem` when it waits on something already gone or has lasted too long. The code is the finding's
 * fingerprint suffix and the error code names the repair request - this function is their one definition, shared by
 * the probe (which supplies the liveness seams it can read) and the RSI filter (which supplies only the store's).
 */
export type DeadHoldVerdict = { state: 'none'; why: string } | { state: 'waiting'; why: string } | DeadHoldProblem
export function deadHoldOf(ticket: Ticket, input: HoldJudgement): DeadHoldVerdict {
  const hold = ticket.hold
  if (!hold) return { state: 'none', why: 'hold 已解除' }
  const verdict = judgeHold(ticket, input)
  if (verdict.state === 'none') {
    return { state: 'none', why: ticket.ended ? '工单已结束' : 'hold 已被更晚的报告/输入/授权推进，不再覆盖当前步骤' }
  }
  if (verdict.state === 'wake') {
    const code = verdict.kind === 'workers' ? 'dead_hold_workers' : verdict.kind === 'tickets' ? 'dead_hold_prereq' : 'dead_hold_schedule'
    const summary = code === 'dead_hold_workers' ? `挂起等执行体但无活执行体/活席位（${ticket.id}）`
      : code === 'dead_hold_prereq' ? `挂起的前置工单条件不成立（没有指名或所引前置单均已结束）（${ticket.id}）`
        : `挂起的 wakeAt 已过期未唤醒（${ticket.id}）`
    return { state: 'problem', code, errorCode: code, severity: 'mismatch', summary, why: verdict.why }
  }
  if (verdict.state === 'warn' || verdict.state === 'stuck') {
    return { state: 'problem', code: 'unstructured', errorCode: verdict.state === 'stuck' ? 'dead_hold_unstructured' : 'dead_hold_warn',
      severity: verdict.state === 'stuck' ? 'mismatch' : 'warn', summary: `无结构挂起长时间静默且未声明外部等待（${ticket.id}）`, why: verdict.why }
  }
  // 2026-12-20（架构 §2.3）：a declared wait is no longer passed silently for ever. The stretch is timed from
  // `hold.sinceAt` - refreshing or rewriting the hold never resets it - and a hold waiting on its own executors is
  // judged sooner than one declaring an external, scheduled or prerequisite wait.
  // 2026-12-23（维修单 fe1f6f04）：a hold that declares its own abandonment window (`HoldRequest.staleAfterMs`, kept
  // on the hold) is judged by it here too. The field was documented for every hold but only `waiting_workers` read it,
  // so a declared seven-day external wait was reported as a mismatch from its 24th hour on, every round.
  const since = Date.parse(holdSince(hold))
  const lasting = Number.isFinite(since) ? Math.max(0, input.now - since) : 0
  const onWorkers = hold.kind === 'waiting_workers'
  const declared = !onWorkers && hold.staleAfterMs !== undefined && hold.staleAfterMs > 0 ? hold.staleAfterMs : undefined
  const mismatchAt = declared ?? LONG_HOLD_MISMATCH_MS
  const warnAt = Math.min(LONG_HOLD_WARN_MS, mismatchAt)
  const severity: MaintenanceSeverity | undefined = onWorkers
    ? lasting >= LONG_HOLD_WORKERS_MS ? 'mismatch' : undefined
    : lasting >= mismatchAt ? 'mismatch' : lasting >= warnAt ? 'warn' : undefined
  if (!severity) return { state: 'waiting', why: verdict.why }
  const code = onWorkers ? 'long_hold_workers' : 'long_hold'
  const limit = onWorkers ? LONG_HOLD_WORKERS_MS : severity === 'mismatch' ? mismatchAt : warnAt
  return { state: 'problem', code, errorCode: code, severity,
    summary: onWorkers ? `挂起等执行体连续 ${hours(lasting)}h 无进展（${ticket.id}）` : `挂起连续 ${hours(lasting)}h 未结束（${ticket.id}）`,
    why: `连续挂起 ${hours(lasting)}h（sinceAt ${Number.isFinite(since) ? new Date(since).toISOString() : '不可解析'}，`
      + `kind ${hold.kind ?? '无结构'}，阈值 ${hours(limit)}h${declared === undefined ? '' : `（mismatch 阈值取 hold 声明的 staleAfterMs ${hours(declared)}h）`}）` }
}
/**
 * Open tickets whose last write is older than the stall threshold and whose hold does not cover them. A ticket with a
 * live executor Session is skipped: the Session works in its worktree without writing the ticket row, so silence alone
 * cannot tell a stall from a running executor (2026-12-19, ticket 7549b13e).
 */
const sessionStaleTicket: Probe = { id: 'session.stale-ticket', category: 'session', run(deps, at) {
  if (deps.paused?.()) return healthy(this, at, '处理已暂停：暂停期间不判僵单')
  const now = deps.now?.() ?? new Date()
  const threshold = deps.staleMs ?? STALE_TICKET_MS
  const open = deps.store.tickets.open()
  const live = deps.liveSessions?.()
  const findings: MaintenanceProbeFinding[] = []
  for (const ticket of open) {
    // A maintenance ticket is the orchestrator's own repair, watched through its own reports; a stalled one must not
    // open another maintenance ticket (that would be a maintenance loop).
    if (maintenanceTicket(ticket) || ticket.hold || ticket.pausedAt) continue
    // Waiting on a person is a legitimate wait, not a stall: the attention question is already the ticket's state.
    if (ticketStage(ticket).stage === 'person') continue
    const silence = now.getTime() - Date.parse(ticket.updatedAt)
    if (!(silence >= threshold)) continue
    const executors = deps.executorSessions?.(ticket.id) ?? []
    // Only a readable live set with a known executor list may skip; a miss keeps the Assignment judgement.
    if (live && executors.some(id => live.has(id))) continue
    const latest = latestAssignment(ticket)
    findings.push(finding(this, at, { severity: 'mismatch', summary: `在办工单 ${ticket.id} 超静默且无 hold`,
      evidence: `ticket ${ticket.id}（${ticket.title.slice(0, 60)}）最后更新 ${ticket.updatedAt}，静默 ${hours(silence)}h ≥ 阈值 ${hours(threshold)}h；`
        + `最新 assignment ${latest?.id ?? '无'} 状态 ${latest?.state ?? '-'}；无 hold；${livenessCriterion(live, executors)}`,
      fingerprint: `session:stale-ticket:${ticket.id}` }))
  }
  return findings.length ? findings : healthy(this, at, `在办 ${open.length} 张，无超静默且无 hold 的僵单（阈值 ${hours(threshold)}h，`
    + `${live && deps.executorSessions ? '判据 活会话集合' : '判据 Assignment 推断'}）`)
} }

/**
 * Open tickets whose hold is not a valid wait (2026-12-27: a hold waits only for the prerequisite tickets it names):
 * none named, or every watched ticket ended. A hold still waiting on a live prerequisite is also judged by its length:
 * over twelve (warn) and twenty-four hours (mismatch) is an anomaly instead of a licence to wait for ever. A
 * maintenance ticket is skipped, as in the stall probe: the repair must not open a repair for itself.
 */
const sessionDeadHold: Probe = { id: 'session.dead-hold', category: 'session', run(deps, at) {
  if (deps.paused?.()) return healthy(this, at, '处理已暂停：暂停期间不判挂起')
  const now = (deps.now?.() ?? new Date()).getTime()
  const tickets = ticketsOf(deps)
  const ended = (id: string): boolean | undefined => { const watched = tickets.find(item => ticketIdMatches(id, item.id)); return watched ? watched.ended !== undefined : undefined }
  const open = tickets.filter(ticket => !ticket.ended && !maintenanceTicket(ticket))
  const held = open.filter(ticket => ticket.hold !== undefined)
  const live = deps.liveSessions?.()
  const findings: MaintenanceProbeFinding[] = []
  for (const ticket of held) {
    const hold = ticket.hold!
    const executors = deps.executorSessions?.(ticket.id) ?? []
    const verdict = deadHoldOf(ticket, { now, ended, scheduleGraceMs: HOLD_SCHEDULE_GRACE_MS,
      ...live ? { liveSessions: live } : {}, ...deps.executorSessions ? { executorSessions: executors } : {} })
    if (verdict.state !== 'problem') continue
    const latest = latestAssignment(ticket)
    const detail = `ticket ${ticket.id}（${ticket.title.slice(0, 60)}）hold at ${hold.at}，kind ${hold.kind ?? '无结构'}，`
      + `静默 ${hours(holdSilenceMs(ticket, now))}h；最新 assignment ${latest?.id ?? '无'} 状态 ${latest?.state ?? '-'}；${livenessCriterion(live, executors)}`
    findings.push(finding(this, at, { severity: verdict.severity, summary: verdict.summary, evidence: `${detail}；${verdict.why}`,
      fingerprint: `session:dead-hold:${ticket.id}:${verdict.code}`, code: codeOf(this, verdict.errorCode) }))
  }
  return findings.length ? findings : healthy(this, at, `在办 ${open.length} 张、挂起 ${held.length} 张，无等待对象已结束的挂起`
    + `（${live && deps.executorSessions ? '判据 活会话集合' : '判据 Assignment 推断'}）`)
} }

/** Ended tickets whose worker Session still has an unfinished Assignment: the Session was never archived with the end. */
const sessionLeftoverArchive: Probe = { id: 'session.leftover-archive', category: 'session', run(deps, at) {
  const now = Date.now()
  const ended = ticketsOf(deps).filter(ticket => ticket.ended && !maintenanceTicket(ticket))
  const findings: MaintenanceProbeFinding[] = []
  for (const ticket of ended) {
    // The end archives asynchronously; give it a few minutes before calling the rest residue.
    if (now - Date.parse(ticket.ended!.at) < 5 * 60_000) continue
    const residue = ticket.assignments.filter(item => item.state === 'running' || item.state === 'pending')
    if (!residue.length) continue
    findings.push(finding(this, at, { severity: 'mismatch', summary: `已结束工单 ${ticket.id} 残留未归档会话`,
      evidence: `ticket ${ticket.id} 于 ${ticket.ended!.at} 结束（${ticket.ended!.outcome}），assignment ${residue.map(item => `${item.id}=${item.state}`).join(', ')} 仍未结束`,
      fingerprint: `session:leftover-archive:${ticket.id}` }))
  }
  return findings.length ? findings : healthy(this, at, `已结束工单 ${ended.length} 张，无残留未结束的 assignment`)
} }

/**
 * Whether the standing main Session is stuck on a retired preset generation: its recorded preset is no longer in the
 * roster (or the registry refuses it), the scope it is bound to is not that preset's current generation, or its live
 * composition runs a different preset than its log records. The registry keeps `Generation.retired` private, so the
 * generation is compared by scope key instead. With nothing readable the probe is skipped, never reported as ok.
 */
const sessionRetiredPreset: Probe = { id: 'session.retired-preset', category: 'session', run(deps, at) {
  const fact = deps.mainPreset
  if (!fact) return undefined
  const roster = fact.listed === undefined ? '未知' : fact.listed ? '在册' : '不在册'
  const running = fact.running === undefined ? '读不到' : fact.running ?? '未绑定'
  const generation = fact.boundParent === undefined || fact.currentGeneration === undefined ? '无法比较'
    : fact.boundParent === fact.currentGeneration ? '与当前代际一致' : '仍绑旧代际'
  const evidence = `会话 ${fact.sessionId}：记录 preset ${fact.recorded}，运行态 ${running}，名册 ${roster}，代际 ${generation}`
  const fingerprint = `session:retired-preset:${fact.sessionId}`
  if (fact.refused || fact.listed === false) return [finding(this, at, { severity: 'mismatch',
    summary: `主会话的记录 preset ${fact.recorded} 已退役`,
    evidence: `${evidence}（${fact.refused ? 'registry 以 agent-preset/not-found 拒收' : '名册已无这个 preset'}）`, fingerprint })]
  if (generation === '仍绑旧代际') return [finding(this, at, { severity: 'mismatch',
    summary: `主会话仍绑在 ${fact.recorded} 的旧代际`, evidence, fingerprint })]
  // An unreadable running preset is not drift: only a read answer (a preset id, or null for "nothing bound") is judged.
  if (fact.running !== undefined && fact.running !== fact.recorded) return [finding(this, at, { severity: 'mismatch',
    summary: `主会话运行态 preset 与记录漂移（记录 ${fact.recorded}，运行 ${running}）`, evidence, fingerprint })]
  if (fact.listed === true && generation === '与当前代际一致' && fact.running === fact.recorded) return healthy(this, at, evidence)
  return undefined
} }

/** The same message received twice within milliseconds: one inbound event delivered twice. */
const channelDoubleSend: Probe = { id: 'channel.double-send', category: 'channel', run(deps, at) {
  const recent = deps.store.read.recentTriggers(0, 200)
  const groups = new Map<string, typeof recent>()
  for (const trigger of recent) {
    const id = [trigger.source, trigger.actor.source, trigger.actor.id, threadKey(trigger.threads[0]), trigger.text].join('|')
    groups.set(id, [...groups.get(id) ?? [], trigger])
  }
  const findings: MaintenanceProbeFinding[] = []
  for (const group of groups.values()) {
    if (group.length < 2) continue
    const sorted = [...group].sort((a, b) => a.at.localeCompare(b.at))
    for (let index = 1; index < sorted.length; index++) {
      const gap = Date.parse(sorted[index]!.at) - Date.parse(sorted[index - 1]!.at)
      if (!(gap >= 0 && gap <= 2_000)) continue
      const [first, second] = [sorted[index - 1]!, sorted[index]!]
      findings.push(finding(this, at, { severity: 'mismatch', summary: '同一入站消息毫秒级双发',
        evidence: `trigger ${first.id} 与 ${second.id} 内容相同（${threadKey(first.threads[0]) || '无 thread'}，${first.actor.source}:${first.actor.id}），`
          + `相隔 ${gap}ms：${first.at} / ${second.at}`,
        fingerprint: `channel:double-send:${digest(`${first.source}|${first.actor.id}|${threadKey(first.threads[0])}|${first.text}`)}` }))
    }
  }
  return findings.length ? findings : healthy(this, at, `最近 ${recent.length} 条 trigger，无同内容毫秒级双发`)
} }

/**
 * The request-id shapes that name one ticket event: `<kind>:<ticket>:<at>`, where `at` is the ISO time the event
 * happened (see `closeRequestDecision`, `followupDecision` and `verifyDecision` in app/notices.ts).
 */
const TICKET_DECISION_ID = /^(close-request|close-reminder|followups|verify):(.*):(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)$/
/**
 * One ticket's same event announced twice under two decision ids: the review's pre-close went out as a
 * `close-request` decision, and after the ticket ended the follow-up / verification decision sent the same items again;
 * a `close-reminder` re-sent for the same pre-close is the same class (same ticket, same `proposedAt`).
 *
 * Why the timestamp is the identity and no window is guessed: the orchestrator closes a pre-close through
 * `Tickets.close`, which ends the ticket at `pendingClose.at` (core/tickets.ts), the very time the close-request id is
 * built from (`close-request:<ticket>:<proposedAt>`). The end's follow-up and verification ids are built from
 * `ticket.ended.at` (`followups:<ticket>:<at>`, `verify:<ticket>:<at>`), and a close-reminder reuses the same
 * `pendingClose.proposedAt` (`close-reminder:<ticket>:<proposedAt>`), so a resend of the same proposal carries the
 * timestamp of its close-request verbatim. Measured 2026-12-22 on a read-only copy of the live store (this ticket's
 * evidence/probe/real-store.log): 27 exact pairs and no pair with a different timestamp; a ticket ended by another
 * path (a pull request, a revoke) has a different `ended.at` and is not paired. A changed follow-up list is a new
 * proposal with a new `proposedAt` (core/tickets.ts compares outcome, summary and followups), so two legitimate rounds
 * never share a timestamp either.
 *
 * The records are immutable history: `historySince` keeps the scan to the last repair or 24 hours, and a fingerprint
 * whose repair ticket has ended is not reported again (same ledger rule as `channel.injected-block`).
 */
const channelDecisionResend: Probe = { id: 'channel.decision-resend', category: 'channel', run(deps, at) {
  const since = historySince(deps.store, this.id, Date.parse(at))
  const tickets = new Map(ticketsOf(deps).map(ticket => [ticket.id, ticket]))
  // 账本里已了结的指纹：维修单已结束（或从未开单），同一份不可变记录不再报。
  const settled = new Set<string>()
  for (const name of deps.store.keys(KV.maintenance.mismatch)) {
    const record = deps.store.get(name)
    if (record && !(record.ticketId && !tickets.get(record.ticketId)?.ended)) settled.add(name.slice(KV.maintenance.mismatch.prefix.length))
  }
  interface Announced { ticket: string; at: string; close?: string; resends: { kind: string; delivered: string }[] }
  const announced = new Map<string, Announced>()
  let matched = 0
  for (const name of deps.store.keys(KV.runtime.decisionDelivered)) {
    const match = TICKET_DECISION_ID.exec(name.slice(KV.runtime.decisionDelivered.prefix.length))
    if (!match) continue
    matched++
    const kind = match[1]!, ticket = match[2]!, eventAt = match[3]!
    const id = `${ticket}|${eventAt}`
    const group = announced.get(id) ?? { ticket, at: eventAt, resends: [] }
    const delivered = deps.store.get(name) ?? '未知时间'
    if (kind === 'close-request') group.close = delivered
    else group.resends.push({ kind, delivered })
    announced.set(id, group)
  }
  const findings: MaintenanceProbeFinding[] = []
  for (const group of announced.values()) {
    if (!group.close || !group.resends.length) continue
    if (Date.parse(group.at) < since) continue
    const fingerprint = `channel:decision-resend:${group.ticket}:${group.at}`
    if (settled.has(fingerprint)) continue
    const ticket = tickets.get(group.ticket)
    const resends = group.resends.map(item => `${item.kind}:${group.ticket}:${group.at} 于 ${item.delivered} 又送达`).join('、')
    findings.push(finding(this, at, { severity: 'mismatch',
      summary: `工单 ${group.ticket} 同一批收尾余项跨窗口重发（close-request → ${group.resends.map(item => item.kind).join('/')}）`,
      evidence: `工单 ${group.ticket}${ticket ? `（${ticket.title.slice(0, 60)}）` : '（工单表无此单）'}：`
        + `close-request:${group.ticket}:${group.at} 于 ${group.close} 送达，${resends}；`
        + `ticket.ended.at=${ticket?.ended?.at ?? '无'}，与两条决策 id 的时间戳相同（close 以 pendingClose.at 结束工单）`,
      fingerprint }))
  }
  return findings.length ? findings : healthy(this, at, `匹配 close-request/close-reminder/followups/verify 的决策记录 ${matched} 条，水位线 ${new Date(since).toISOString()} 之后无同一提议的 close-request 后重发`)
} }

/**
 * Host or plugin injection blocks that leaked into an inbound trigger instead of being filtered at the source.
 *
 * A trigger's text never changes after it is stored, so one leaked trigger is one problem reported once: its
 * fingerprint's mismatch record is the ledger of that report. While the repair ticket is live the finding stays
 * (the probe must not re-green an open repair); once it ends, or when it never opened one, the same immutable
 * trigger is not reported again - a new leak is a new trigger with a new fingerprint. The records this probe
 * first reported were delivered before the intake filter knew their source kinds (fixed 2026-12-18, a6e8ea3),
 * so they are history, not a live channel fault.
 *
 * Every leaked trigger is reported, never a slice of them: the ledger only covers fingerprints that were actually
 * reported, so a capped report leaves the rest of the same immutable batch to reappear as new fingerprints after
 * the ticket closes - one repair ticket per slice, forever. The cap is on the ticket, not on this list: the bridge
 * opens one ticket per error class and appends the rest of the round's evidence to it.
 */
const INJECTION = /<system-reminder>|<snapshot[\s>]|\[snapshot\]/i
const channelInjectedBlock: Probe = { id: 'channel.injected-block', category: 'channel', run(deps, at) {
  // 历史表探针强制水位线（架构 §3.2）：只扫维修结案/24 小时之后的新 trigger，旧账绝不复报。
  const since = historySince(deps.store, this.id, Date.parse(at))
  const recent = deps.store.read.recentTriggers(0, 200).filter(trigger => trigger.source !== 'maintenance' && Date.parse(trigger.at) >= since)
  const tickets = new Map(deps.store.tickets.list().map(ticket => [ticket.id, ticket]))
  const reported = new Set<string>()
  for (const name of deps.store.keys(KV.maintenance.mismatch)) {
    const record = deps.store.get(name)
    // 工单在办时照报（探针不替在办的维修单判复绿）；工单已结束或从未开单时，这条指纹已经报过一次。
    if (record && !(record.ticketId && !tickets.get(record.ticketId)?.ended)) reported.add(name.slice(KV.maintenance.mismatch.prefix.length))
  }
  const leaked = recent.flatMap(trigger => {
    const match = INJECTION.exec(trigger.text)
    return match && !reported.has('channel:injected-block:' + trigger.id) ? [{ trigger, match }] : []
  })
  if (!leaked.length) return healthy(this, at, `水位线 ${new Date(since).toISOString()} 之后 ${recent.length} 条 trigger，无新未拦住的注入块`)
  // 不截断：截掉的指纹不进账本，关单后它们又是「新」泄漏，同一批历史会按每轮 10 条循环开单。
  return leaked.map(({ trigger, match }) => finding(this, at, { severity: 'mismatch', summary: '入站 trigger 混入未拦住的注入块',
    evidence: `trigger ${trigger.id}（source ${trigger.source}，thread ${threadKey(trigger.threads[0]) || '无'}，${trigger.at}）含 ${match[0]}：`
      + `${trigger.text.replace(/\s+/g, ' ').slice(0, 120)}`,
    fingerprint: `channel:injected-block:${trigger.id}` }))
} }

/** Outbox delivery effects: a growing backlog, repeated failures, and dead letters. */
const channelOutbox: Probe = { id: 'channel.outbox', category: 'channel', run(deps, at) {
  const waiting = deps.store.read.replyEffects()
  const oldest = waiting[0]?.since ?? ''
  const failed = waiting.filter(item => item.attempts > 0)
  const findings: MaintenanceProbeFinding[] = []
  if (waiting.length >= 20) findings.push(finding(this, at, { severity: waiting.length >= 100 ? 'mismatch' : 'warn',
    summary: `outbox 回复积压 ${waiting.length} 条`, evidence: `effect kind=reply 共 ${waiting.length} 条，最早 since ${oldest}；连续失败 ${failed.length} 条`,
    fingerprint: 'channel:outbox-backlog' }))
  for (const item of failed.slice(0, 10)) findings.push(finding(this, at, { severity: item.attempts >= 3 ? 'mismatch' : 'warn',
    summary: `outbox 回复连续失败 ${item.attempts} 次`, evidence: `effect reply ${item.key} attempts=${item.attempts} since ${item.since} due ${new Date(item.due).toISOString()} 最后错误：${item.error.slice(0, 200)}`,
    fingerprint: `channel:outbox-failed:${item.key}` }))
  return findings.length ? findings : healthy(this, at, `effect reply 队列 ${waiting.length} 条，无连续失败的回复`)
} }

/**
 * followup_tail 与 attention 都经契约总线送达前厅：目标前厅主会话、且同事项契约已存在时，任何一条经 outbox 的
 * 纯文本都是双发。attention 按 receipt 对应的 attentionId 精确匹配同一条契约，不误伤同工单后续全新 attention。
 * 判据与闸门一致（`src/app/outbox.ts` 的 `contractBusDuplicate`）。
 *
 * 扫的是**已落 receipt 的全部状态**（`sent` 才是真双发发生的那一刻，只看待发的 `waiting()` 只能看见还没出门的一半），
 * 唯一排除的是被闸门正确拦下的那批：`dropped` + `contractBusDuplicate` 正是这道闸的产物，不是双发。
 */
export const FRONT_CONTRACT_SCAN = 2000
const channelFrontContractDuplicate: Probe = { id: 'channel.front-contract-duplicate', category: 'channel', run(deps, at) {
  const masterId = deps.store.get(KV.runtime.masterId)
  if (!deps.sources || !masterId) return undefined
  const front = frontSessions(deps.sources, masterId)
  if (!front.size) return undefined
  const scanned = deps.store.receipts.recent(FRONT_CONTRACT_SCAN).filter(r => {
    if (r.purpose !== 'followup' && r.purpose !== 'attention') return false
    if (r.channel.source !== 'session' || r.ticketId === undefined) return false
    const sessionId = r.channel.address.sessionId
    if (sessionId === undefined || !front.has(sessionId)) return false
    return !(r.status === 'dropped' && r.dropped?.reason === 'contractBusDuplicate')
  })
  if (!scanned.length) return healthy(this, at, `前厅会话 ${[...front].join(',')}：最近 ${FRONT_CONTRACT_SCAN} 条 receipt 里没有向前厅投递的 followup/attention 纯文本`)
  const bad = scanned.filter(r => {
    if (r.purpose === 'followup') return deps.store.contracts.bySource(r.ticketId!, 'followup_tail').length > 0
    // attention: only the same attention id's contract counts (a later fresh attention must not be flagged).
    const attentionId = r.attentionId
    return !!attentionId && !!deps.store.contracts.byDedupe(`attention:${r.ticketId}:${attentionId}`)
  })
  if (!bad.length) return healthy(this, at, `前厅会话 ${[...front].join(',')}：${scanned.length} 条向前厅的 followup/attention receipt，同事项契约均不存在`)
  return bad.map(r => {
    const kind = r.purpose === 'attention' ? 'attention' : 'followup_tail'
    return finding(this, at, { severity: 'mismatch', summary: `契约已存在但 outbox 仍向前厅投递过 ${r.purpose} 纯文本（${r.status}）`,
      evidence: `outbox ${r.id} → ${r.channel.source}:${r.channel.thread} ticket=${r.ticketId} purpose=${r.purpose} status=${r.status}`
        + `${r.dropped ? ` dropped=${r.dropped.reason}` : ''}；同事项 ${kind} 契约已存在（contract bus 应是唯一通道）`,
      fingerprint: `channel:front-contract-duplicate:${r.id}` })
  })
} }

/** Measures the three roles' fixed prefix against `LIMITS.staticPrefix`, warning before the red line. */
const budgetStaticPrefix: Probe = { id: 'budget.static-prefix', category: 'budget', run(deps, at) {
  const measured = deps.tax?.()
  if (!measured) return undefined
  return (Object.keys(measured) as PrefixRole[]).map(role => {
    const limit = LIMITS.staticPrefix[role], size = measured[role]
    const ratio = Math.max(size.chars / limit.chars, size.bytes / limit.bytes)
    const detail = `${size.chars}/${limit.chars} 字符、${size.bytes}/${limit.bytes} 字节（${(ratio * 100).toFixed(1)}%；`
      + `提示词 ${size.prompts.chars} 字符、技能 ${size.skills.chars}、工具 ${size.tools.chars}）`
    return finding(this, at, { severity: ratio > 1 ? 'mismatch' : ratio >= TAX_PRESSURE ? 'warn' : 'ok',
      summary: ratio > 1 ? `${role} 固定前缀超上限` : ratio >= TAX_PRESSURE ? `${role} 固定前缀接近上限` : `${role} 固定前缀有余量`,
      evidence: `${role} 固定前缀 ${detail}，上限见 src/limits.ts LIMITS.staticPrefix`,
      fingerprint: `budget:static-prefix:${role}` })
  })
} }

/** The SQLite database and its write-ahead log, the only files this plugin grows without bound. */
const DATABASE_WARN = 256 * 1024 * 1024
const DATABASE_MISMATCH = 1024 * 1024 * 1024
const budgetDatabase: Probe = { id: 'budget.database', category: 'budget', async run(deps, at) {
  const files = filesOf(deps)
  const path = join(deps.machine.stateDir, 'orchestrator.sqlite')
  const size = await files.size(path), wal = await files.size(`${path}-wal`)
  const total = size + wal
  const severity: MaintenanceSeverity = total >= DATABASE_MISMATCH ? 'mismatch' : total >= DATABASE_WARN ? 'warn' : 'ok'
  return [finding(this, at, { severity, summary: severity === 'ok' ? '数据库体积有余量' : `数据库体积 ${(total / 1048576).toFixed(1)} MiB`,
    evidence: `${path} ${size} 字节，WAL ${wal} 字节，合计 ${total} 字节（warn ${DATABASE_WARN} / mismatch ${DATABASE_MISMATCH}）`,
    fingerprint: 'budget:database' })]
} }

/** A process-error class that reached the maintenance threshold while no maintenance ticket is live. */
const flowProcessError: Probe = { id: 'flow.process-error', category: 'flow', run(deps, at) {
  const tickets = ticketsOf(deps)
  const names = deps.store.keys(KV.processErrors.occurrences)
  const findings: MaintenanceProbeFinding[] = []
  for (const name of names) {
    const record = deps.store.get<ProcessErrorOccurrences>(name)
    if (!record || record.count < MAINTENANCE_OCCURRENCES) continue
    const code = name.slice(KV.processErrors.occurrences.prefix.length)
    // A count whose repair cycle ended is history: the record waits for the next error, not for a ticket.
    if (liveMaintenance(tickets, code) || processErrorClosed(record, code, tickets)) continue
    findings.push(finding(this, at, { severity: 'mismatch', summary: `流程错误 ${code} 已计 ${record.count} 次却无在办维修单`,
      evidence: `${name} count=${record.count} 首次 ${record.firstAt} 最近 ${record.lastAt}；在办维修单：无`,
      fingerprint: `flow:process-error:${code}` }))
  }
  return findings.length ? findings : healthy(this, at, `流程错误计数 ${names.length} 类，满阈值的都有在办维修单或已结束`)
} }

/** One source ticket that fanned out into many follow-up tickets inside a short window. */
const SPLIT_WINDOW_MS = 10 * 60_000
const SPLIT_LIMIT = 6
const flowSplitBurst: Probe = { id: 'flow.split-burst', category: 'flow', run(deps, at) {
  const tickets = ticketsOf(deps)
  // 同一道水位线：结案/24 小时之前的裂变是历史，不按新错配重报。
  const since = historySince(deps.store, this.id, Date.parse(at))
  const children = new Map<string, Ticket[]>()
  for (const ticket of tickets) {
    const parent = ticket.origin.followupOf
    if (parent) children.set(parent, [...children.get(parent) ?? [], ticket])
  }
  const findings: MaintenanceProbeFinding[] = []
  for (const [parent, group] of children) {
    const times = group.map(ticket => Date.parse(ticket.createdAt)).filter(at => Number.isFinite(at) && at >= since).sort((a, b) => a - b)
    let burst: number[] = []
    for (let start = 0, end = 0; end < times.length; end++) {
      while (times[end]! - times[start]! > SPLIT_WINDOW_MS) start++
      if (end - start + 1 > burst.length) burst = times.slice(start, end + 1)
    }
    if (burst.length < SPLIT_LIMIT) continue
    findings.push(finding(this, at, { severity: 'mismatch', summary: `源单 ${parent} 短时裂变 ${burst.length} 张子单`,
      evidence: `origin.followupOf=${parent}：${new Date(burst[0]!).toISOString()}–${new Date(burst.at(-1)!).toISOString()} 内 ${burst.length} 张`
        + `（阈值 ${SPLIT_LIMIT} 张 / ${SPLIT_WINDOW_MS / 60_000} 分钟）`,
      fingerprint: `flow:split-burst:${parent}` }))
  }
  return findings.length ? findings : healthy(this, at, `来源单 ${children.size} 个，水位线 ${new Date(since).toISOString()} 之后无 10 分钟内裂出 ${SPLIT_LIMIT} 张以上的子单`)
} }

/** The follow-up pool: tails of ended tickets no ticket has taken up. */
const flowTailBacklog: Probe = { id: 'flow.tail-backlog', category: 'flow', run(deps, at) {
  const tickets = ticketsOf(deps)
  // One table-wide scan of what children took up, shared by every ended ticket: per-ticket scans were quadratic.
  const unclaimed = unclaimedFollowupsOf(tickets)
  const tails = tickets.filter(ticket => ticket.ended).map(ticket => ({ id: ticket.id, count: unclaimed.get(ticket.id)?.length ?? 0 }))
    .filter(item => item.count > 0)
  const total = tails.reduce((sum, item) => sum + item.count, 0)
  const severity: MaintenanceSeverity = total >= 50 ? 'mismatch' : total >= FOLLOWUP_BACKLOG ? 'warn' : 'ok'
  const listed = tails.sort((a, b) => b.count - a.count).slice(0, 5).map(item => `${item.id}:${item.count}`).join(', ')
  return [finding(this, at, { severity, summary: severity === 'ok' ? '尾巴池有余量' : `尾巴池积压 ${total} 条未接`,
    evidence: `未接 tail 共 ${total} 条，来自 ${tails.length} 张已结束工单（${listed || '无'}；warn ${FOLLOWUP_BACKLOG} / mismatch 50）`,
    fingerprint: 'flow:tail-backlog' })]
} }

/** Every built-in probe, in reading order by category. */
export const PROBES: readonly Probe[] = [configDuplicateMount, configLibLedger, configSettingsDrift, sessionStaleTicket, sessionDeadHold, sessionLeftoverArchive,
  sessionRetiredPreset, channelDoubleSend, channelDecisionResend, channelInjectedBlock, channelOutbox, channelFrontContractDuplicate, budgetStaticPrefix, budgetDatabase, flowProcessError,
  flowSplitBurst, flowTailBacklog]

/** The overall health of a round: the worst severity any finding reported. */
export function healthOf(findings: readonly MaintenanceProbeFinding[]): MaintenanceSeverity {
  return findings.reduce<MaintenanceSeverity>((worst, item) => SEVERITY_RANK[item.severity] > SEVERITY_RANK[worst] ? item.severity : worst, 'ok')
}
/**
 * Runs every probe once and returns its findings, one per fingerprint (the worst when a probe reports the same
 * fingerprint twice). A probe that throws contributes a `warn` finding with its error as evidence instead of
 * failing the round.
 */
export async function inspect(deps: InspectorDeps): Promise<MaintenanceProbeFinding[]> {
  const at = (deps.now?.() ?? new Date()).toISOString()
  const findings: MaintenanceProbeFinding[] = []
  for (const probe of deps.probes ?? PROBES) {
    try { findings.push(...((await probe.run(deps, at)) ?? [])) } catch (error) {
      findings.push(finding(probe, at, { severity: 'warn', summary: `探针 ${probe.id} 执行失败`,
        evidence: `${probe.id} 于 ${at} 抛错：${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
        fingerprint: `probe-error:${probe.id}`, code: codeOf(probe, 'error') }))
    }
    // One probe is one synchronous stretch at most: let queued requests and timers run before the next.
    await yieldTo()
  }
  const worst = new Map<string, MaintenanceProbeFinding>()
  for (const item of findings) {
    const seen = worst.get(item.fingerprint)
    if (!seen || SEVERITY_RANK[item.severity] > SEVERITY_RANK[seen.severity]) worst.set(item.fingerprint, item)
  }
  return [...worst.values()]
}
/** What one pre-request re-verification found: the findings to hand on, and the fingerprints that no longer report. */
export interface ReverifyResult {
  /** The round's findings with every re-run probe replaced by its fresh answer. */
  findings: MaintenanceProbeFinding[]
  /** Mismatch fingerprints whose probe re-ran and no longer reports them: their repair request is written off. */
  healed: string[]
}
/**
 * Re-runs, just before their repair requests would be sent, only the probes that reported a mismatch in this round
 * (架构 §3.2「派单前实时复核」). A fingerprint the probe no longer reports is healed: the caller drops it instead of
 * requesting a repair, so a problem fixed between the inspection and the bridge never reaches the orchestrator. Probes
 * that reported nothing are not run again, and a probe that throws keeps its original findings - an unreadable
 * re-check is not a green.
 */
export async function reverify(deps: InspectorDeps, findings: readonly MaintenanceProbeFinding[]): Promise<ReverifyResult> {
  const at = (deps.now?.() ?? new Date()).toISOString()
  const rerun = new Set(findings.filter(item => item.severity === 'mismatch').map(item => item.probeId))
  const fresh: MaintenanceProbeFinding[] = []
  const reran = new Set<string>()
  for (const probe of deps.probes ?? PROBES) {
    if (!rerun.has(probe.id)) continue
    try { fresh.push(...((await probe.run(deps, at)) ?? [])); reran.add(probe.id) } catch { /* Its original finding is kept below. */ }
    await yieldTo()
  }
  const still = new Set(fresh.filter(item => item.severity !== 'ok').map(item => item.fingerprint))
  const healed = findings.filter(item => item.severity === 'mismatch' && reran.has(item.probeId) && !still.has(item.fingerprint))
    .map(item => item.fingerprint)
  return { findings: [...findings.filter(item => !reran.has(item.probeId)), ...fresh], healed }
}
