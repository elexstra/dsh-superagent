/** Plugin configuration and startup verification for repository access and agent CLI identities. */
import { LIMITS } from './limits.ts'
import { accessSync, constants, statSync, readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { FeishuApi, storedCredentials } from './sources/feishu-sdk.ts'
import { delimiter, extname, isAbsolute, join } from 'node:path'
import type { Volatile } from '@deepseek-ai/cordis'
import s from '@deepseek-ai/schemastery'
import { z } from 'zod'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { runAsWorker, ghProxyEnvironment, sameDirectory, withoutDirectory, workerBin } from './infra/environment.ts'
import { sameName } from './infra/text.ts'
import { SetupError } from './setup.ts'

const reason = (error: unknown): string => error instanceof Error ? error.message : String(error)
// 绝对路径的判据跟着平台走：POSIX 以 `/` 开头，Windows 是盘符加分隔符。
// 上游只认 `/^\//`，于是 `stateDir` 的默认值（`join(homedir(), …)`，在 Windows 上形如
// `D:\state\.dsh\superagent-general`）**自己就过不了自己的校验**，插件在 Windows 上根本起不来。
// 2026-11-12 实测：`tests/deployment.spec.ts` 五个用例全红，报的都是
// `$.stateDir expect string to match regexp /^(\/|$)/`。
const ABSOLUTE = /^(\/|[A-Za-z]:[\\/])/
const absolute = (description: string) => s.string().pattern(ABSOLUTE).description(`${description} Absolute path.`)
/** Plugin configuration of the dsh-superagent entry. Volatile fields apply without a restart because dsh-superagent reads them on each use; changing `stateDir` remounts the plugin. */
export interface DeploymentInput {
  stateDir?: string
  promptMaxChars?: number
  admissionContextMaxPages?: number
  admissionContextTimeoutMs?: number
  githubProxy?: string
  archComponentRoots?: string[]
  archExcludePatterns?: string[]
  archCatalogPath?: string
  archBundleArchiveDir?: string
  rsiTargetsExportPath?: string
}
export interface DeploymentConfig {
  stateDir: string
  promptMaxChars: Volatile<number>
  admissionContextMaxPages: Volatile<number>
  admissionContextTimeoutMs: Volatile<number>
  githubProxy: string
  archComponentRoots: string[]
  archExcludePatterns: string[]
  archCatalogPath: string
  archBundleArchiveDir: string
  rsiTargetsExportPath: string
}
export const Config = s.object({
  stateDir: s.string().pattern(/^(\/|[A-Za-z]:[\\/]|$)/).default(join(homedir(), '.dsh', 'superagent-general')).description('保存运行记录与任务文件的位置，留空使用默认目录。'),
  promptMaxChars: s.number().min(LIMITS.promptMaxChars.min).max(LIMITS.promptMaxChars.max).step(1).default(100000)
    .description('Largest saved prompt configuration, in characters.').volatile(),
  admissionContextMaxPages: s.number().min(LIMITS.admissionContextMaxPages.min).max(LIMITS.admissionContextMaxPages.max).step(1).default(10)
    .description('Pages of thread context one assessment may read.').volatile(),
  admissionContextTimeoutMs: s.number().min(LIMITS.admissionContextTimeoutMs.min).max(LIMITS.admissionContextTimeoutMs.max).step(1)
    .default(15000).description('Time limit of one context read during an assessment, in milliseconds.').volatile(),
  // 值原样写进 worker-gitconfig 的 `[http "https://<主机>"] proxy`（github.com、api.github.com、codeload.github.com）
  // 与 gh 的代理环境变量，不校验 scheme：git 还接受不带 scheme 的 `host:port`，收窄成白名单反而会拒掉能用的写法，
  // 由配置者保证地址可用。
  githubProxy: s.string().default('').description('agent 的 git 与 gh 访问 GitHub（含 api/codeload）时使用的代理，留空直连。'),
  // 架构体检的中性多组件配置：组件根、排除匹配、分类目录与闲置包盘点目录全部由配置注入，代码里不写任何机器路径或清单。
  archComponentRoots: s.array(s.string()).default([]).description('架构体检额外纳入的组件根目录（每个根算一个组件；留空只扫部署源码与 profile 挂载的组件）。'),
  archExcludePatterns: s.array(s.string()).default([]).description('架构体检跳过的组件名或路径匹配：不含 * 为子串，含 * 为整值通配。'),
  archCatalogPath: s.string().default('').description('可选的组件分类目录（JSON）：把组件归类为 own_public / local_bundle / upstream_pr_eligible / third_party_readonly。'),
  archBundleArchiveDir: s.string().default('').description('可选的组件包存档目录：子目录含 package.json 且 profile 未挂载的只计数并列清单，绝不删除文件。'),
  rsiTargetsExportPath: s.string().default('').description('RSI 瓶颈靶标单的导出路径；留空使用数据目录下的 rsi-bottleneck-targets.json。'),
}) as Schemastery<DeploymentInput, DeploymentConfig>
export interface Machine {
  stateDir: string
  promptMaxChars: Volatile<number>
  admissionContextMaxPages: Volatile<number>
  admissionContextTimeoutMs: Volatile<number>
  githubProxy: string
  archComponentRoots: string[]
  archExcludePatterns: string[]
  archCatalogPath: string
  archBundleArchiveDir: string
  rsiTargetsExportPath: string
}
const MOVED: Record<string, string> = {
  repository: 'on the GitHub Source', branchPrefix: 'in the prepare command of the Execution settings', github: 'on the GitHub Source',
  feishu: 'on the Feishu Source', author: 'prompt text', repositoryPath: 'in the prepare command of the Execution settings',
  worktreeRoot: 'the ticket directory of the Execution settings', blockedCommands: 'in the Execution settings',
}

/** Read machine settings and reject unknown configuration keys (naming where deprecated keys moved). */
export function machineOf(config: DeploymentConfig): Machine {
  const unknown = Object.keys(config).filter(key => !(key in (Config.dict ?? {})))
  if (unknown.length) throw new Error(`dsh-superagent configuration has keys it does not use: ${unknown.map(key => MOVED[key] ? `${key} (now ${MOVED[key]})` : key).join(', ')}; docs/USER-GUIDE.md lists the keys`)
  const { stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs, githubProxy, archComponentRoots,
    archExcludePatterns, archCatalogPath, archBundleArchiveDir, rsiTargetsExportPath } = config
  return { stateDir: stateDir || join(homedir(), '.dsh', 'superagent-general'), promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs,
    githubProxy: githubProxy || '', archComponentRoots: archComponentRoots ?? [], archExcludePatterns: archExcludePatterns ?? [],
    archCatalogPath: archCatalogPath ?? '', archBundleArchiveDir: archBundleArchiveDir ?? '', rsiTargetsExportPath: rsiTargetsExportPath ?? '' }
}

const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
/** Case-insensitive de-duplication of repository names, keeping the spelling of each first occurrence. */
function uniqueRepositories(names: readonly string[]): string[] {
  const seen = new Set<string>()
  return names.filter(name => {
    const key = name.toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}
/**
 * Normalizes the GitHub Source's repository settings before schema validation.
 * A legacy configuration without `repositories` watches its single `repository`; once `repositories` is present it is
 * the exact active list (empty included), while `repository` stays the anchor of old threads and bare numbers when set.
 * When the anchor is empty, the first active repository becomes the anchor. Names are trimmed and de-duplicated
 * case-insensitively; invalid entries are kept so validation reports them instead of silently dropping them.
 */
export function normalizeGithubRepositories(input: unknown): unknown {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return input
  const record = { ...input as Record<string, unknown> }
  const repository = typeof record.repository === 'string' ? record.repository.trim() : record.repository
  let repositories: unknown
  if (record.repositories === undefined) {
    repositories = typeof repository === 'string' && repository ? [repository] : []
  } else if (Array.isArray(record.repositories)) {
    const seen = new Set<string>()
    repositories = record.repositories.flatMap(item => {
      if (typeof item !== 'string') return [item]
      const name = item.trim(), key = name.toLowerCase()
      if (seen.has(key)) return []
      seen.add(key)
      return [name]
    })
  } else {
    repositories = record.repositories
  }
  const anchor = typeof repository === 'string' && repository
    ? repository
    : Array.isArray(repositories) && repositories.length > 0 ? repositories[0] : repository ?? ''
  return { ...record, repository: anchor, repositories }
}
/**
 * The active repository list of a configuration: an explicit `repositories` (including empty) is authoritative,
 * while a legacy value without it watches its single `repository`.
 */
export function repositoriesOf(value: { repositories?: string[] | undefined; repository?: string | undefined }): string[] {
  return value.repositories !== undefined ? value.repositories : value.repository ? [value.repository] : []
}
export const GithubAccountsSchema = z.object({
  repository: z.string().trim().regex(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?$/, 'owner/name').default(''),
  repositories: z.array(z.string().trim().regex(REPOSITORY, 'owner/name')).max(20, 'at most 20 repositories').default([]),
  cli: z.string().trim().default(''),
})
export const FeishuBotSchema = z.object({ cli: z.string().trim().default(''), appId: z.string().trim().default(''), appSecret: z.string().default(''), credentialVersion: z.string().default('') })
/** Source configuration keys that affect deployment setup and trigger a restart when changed. */
export const SETUP_FIELDS: Readonly<Record<string, readonly string[]>> = { github: Object.keys(GithubAccountsSchema.shape), feishu: Object.keys(FeishuBotSchema.shape) }

export interface Deployment extends Machine {
  repository: string
  /** Active repositories watched in full, in configured order; `repository` is the anchor of old threads. */
  repositories: string[]
  github: { cli: string; login: string; noreply: string }
  /**
   * Visibility of the repositories the setup probe read, by lowercased `owner/name`: true when GitHub reports the
   * repository as private. A repository absent here is unknown, and every outbound rule reads unknown as public
   * (fail closed), so only knowledge ever marks a GitHub conversation as private (see `publicChannel` in core).
   */
  visibility?: Record<string, boolean>
  feishu?: FeishuBot
}
export interface FeishuBot { appSecret?: string; cli: string; appId: string; brand: 'feishu' | 'lark'; botId: string; name: string }

// Windows 查找命令名要按 PATHEXT 补扩展名：PATH 里没有无后缀的 `gh`，只有 `gh.exe`，
// 不补就 statSync 不到，`gh` 明明在 PATH 上也被判成缺失（2026-11-17 实测：设置里 cli 写 `gh`，
// `C:\Program Files\GitHub CLI\gh.exe` 在 PATH 上，仍报 agentCliMissing）。
const PATHEXT = process.platform === 'win32'
  ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
  : []
/** 候选文件的同一位置按 PATHEXT 展开；已经带扩展名的不再展开。 */
const extensions = (candidate: string): string[] => PATHEXT.length === 0 || extname(candidate) !== '' ? [candidate] : [candidate, ...PATHEXT.map(extension => candidate + extension)]

/** Resolve a command name or absolute path to an executable file, ignoring the worker shim directory. */
export function executable(name: string, path: string, exclude?: string): string {
  if (name.includes('/') && !isAbsolute(name)) throw new Error(`${name} must be a command name or an absolute path`)
  const candidates = isAbsolute(name) ? [name] : path.split(delimiter).filter(dir => isAbsolute(dir) && !(exclude && sameDirectory(dir, exclude))).map(dir => join(dir, name))
  for (const candidate of candidates) {
    for (const file of extensions(candidate)) {
      try { if (statSync(file).isFile()) { accessSync(file, constants.X_OK); return file } }
      catch { /* Not an executable file here; try the next candidate. */ }
    }
  }
  throw new Error(`${name} is not an executable file${isAbsolute(name) ? '' : ' on PATH'}`)
}

export type Probe = (argv: string[]) => Promise<string>
/** 把 `env` 风格的 `NAME=value` 前缀折成环境变量，返回剩下的命令。 */
function assignments(argv: string[]): { env: Record<string, string>; command: string[] } {
  const rest = argv[0] === 'env' ? argv.slice(1) : argv
  const env: Record<string, string> = {}
  let index = 0
  while (index < rest.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(rest[index]!)) {
    const text = rest[index]!
    env[text.slice(0, text.indexOf('='))] = text.slice(text.indexOf('=') + 1)
    index++
  }
  return { env, command: rest.slice(index) }
}

/**
 * Run startup checks through DSH's worker subprocess service with worker shims removed from PATH so a `gh` wrapper script reaches the real binary.
 *
 * Windows 没有 `env` 命令：`spawn('env', …)` 直接 ENOENT，部署因此一直停在「读不到账号」
 * （2026-11-17 实测 `spawn env ENOENT`）。那里把赋值前缀折成 spawn 的环境变量——subprocess 的
 * `env` 叠在 ambient scrub 之后，与 POSIX 上 `env NAME=value` 同义。
 */
export function workerProbe(subprocess: SubprocessRuntime, stateDir: string, cwd: string, signal: AbortSignal): Probe {
  const path = withoutDirectory(process.env.PATH ?? '', workerBin(stateDir))
  const deadline = (): AbortSignal => AbortSignal.any([signal, AbortSignal.timeout(60_000)])
  if (process.platform === 'win32') return argv => {
    const { env, command } = assignments(argv)
    return runAsWorker(subprocess, command, cwd, deadline(), { PATH: path, ...env })
  }
  return argv => runAsWorker(subprocess, ['env', `PATH=${path}`, ...argv], cwd, deadline())
}

const GithubUser = z.object({ login: z.string().regex(/^[A-Za-z0-9-]+$/), id: z.number().int().positive() })
const RepositoryAccess = z.object({ name: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/), push: z.boolean().nullable(),
  // 可见性是外发规则的依据，不是权限：老版本 GH 或缺少字段时读作未知，由外发规则按公开处理（fail closed）。
  private: z.boolean().nullish() })
function parsed<T>(schema: z.ZodType<T>, text: string): T | undefined {
  let value: unknown
  try { value = JSON.parse(text) } catch { return undefined /* Non-JSON output; the caller surfaces the setup failure. */ }
  const result = schema.safeParse(value)
  return result.success ? result.data : undefined
}
/**
 * Verify the agent's GitHub CLI identity and push access to the watched repositories.
 * Every active repository must be readable and allow pushes. The anchor repository is resolved on a best-effort basis
 * when it is not in the active list (it may be gone or lose push access without stopping the remaining repositories),
 * keeping its configured name when it cannot be resolved. Returns canonical GitHub names so notifications match.
 */
export async function resolveDeployment(machine: Machine, github: unknown, probe: Probe, path = process.env.PATH ?? ''): Promise<Deployment> {
  const { stateDir } = machine
  const accounts = GithubAccountsSchema.parse(normalizeGithubRepositories(github ?? {}))
  const anchorInput = accounts.repository
  const activeInputs = accounts.repositories
  if (!anchorInput && activeInputs.length === 0) return { ...machine, repository: '', repositories: [], github: { cli: '', login: '', noreply: '' }, visibility: {} }
  if (!accounts.cli) throw new SetupError('agentCliUnset')
  let cli: string
  try { cli = executable(accounts.cli, path, workerBin(stateDir)) } catch (error) { throw new SetupError('agentCliMissing', { output: reason(error) }) }
  // 这里的探针同样经代理：api.github.com 若只能经代理访问，setup 会在拿到部署值之前就失败。
  const proxy = ghProxyEnvironment(machine.githubProxy)
  const ghProbe: Probe = Object.keys(proxy).length
    ? argv => probe([...Object.entries(proxy).map(([name, value]) => `${name}=${value}`), ...argv])
    : probe
  const text = await ghProbe([cli, 'api', 'user']).catch((error: unknown) => { throw new SetupError('agentCliSignedOut', { output: reason(error) }) })
  const agent = parsed(GithubUser, text)
  if (!agent) throw new SetupError('agentCliNoAccount')
  const anchorActive = !!anchorInput && activeInputs.some(name => sameName(name, anchorInput))
  const targets = uniqueRepositories([...(anchorInput ? [anchorInput] : []), ...activeInputs])
  const canonical = new Map<string, string>()
  // 可见性按仓库记：私有写 true，公开写 false，探针拿不到就不记（未知由外发规则当公开）。
  const visibility: Record<string, boolean> = {}
  for (const target of targets) {
    // An anchor removed from the active list is only looked up for its canonical name; a failure leaves it as configured.
    const anchor = !!anchorInput && sameName(target, anchorInput)
    const soft = anchor && !anchorActive
    let access: z.infer<typeof RepositoryAccess> | undefined
    try {
      const answer = await ghProbe([cli, 'api', `repos/${target}`, '--jq', '{name: .full_name, push: .permissions.push, private: .private}'])
      access = parsed(RepositoryAccess, answer)
    } catch (error) {
      if (soft) continue
      throw new SetupError('repositoryUnreadable', { account: agent.login, repository: target, output: reason(error) })
    }
    if (!access) {
      if (soft) continue
      throw new SetupError('repositoryUnreported', { repository: target })
    }
    if (!soft && access.push !== true) throw new SetupError('repositoryReadOnly', { account: agent.login, repository: target })
    canonical.set(target.toLowerCase(), access.name)
    if (access.private !== undefined && access.private !== null) visibility[access.name.toLowerCase()] = access.private
  }
  const anchorCanonical = anchorInput
    ? canonical.get(anchorInput.toLowerCase()) ?? anchorInput
    : canonical.get(activeInputs[0]!.toLowerCase()) ?? activeInputs[0]!
  const repositories = uniqueRepositories(activeInputs.map(name => canonical.get(name.toLowerCase()) ?? name))
  return { ...machine, repository: anchorCanonical, repositories, github: { cli, login: agent.login, noreply: `${agent.id}+${agent.login}@users.noreply.github.com` }, visibility }
}

const AuthStatus = z.object({ appId: z.string().regex(/^cli_[A-Za-z0-9]+$/), brand: z.enum(['feishu', 'lark']).default('feishu'), identities: z.object({ bot: z.object({ status: z.string() }) }) })
const BotInfo = z.object({ bot: z.object({ open_id: z.string().regex(/^ou_[A-Za-z0-9]+$/), app_name: z.string().default('') }) })
/**
 * Verify that the configured Feishu CLI is authenticated as a bot and restricted to strict mode `bot`.
 * Workers invoke this CLI as `lark-cli`, so a CLI that also permits a user identity would let workers act as that user.
 */
export async function resolveFeishuBot(machine: Machine, feishu: unknown, probe: Probe, path = process.env.PATH ?? ''): Promise<FeishuBot | undefined> {
  const input = FeishuBotSchema.parse(feishu ?? {})
  const stored = storedCredentials(machine.stateDir)
  if (input.appId) {
    const secret = input.appSecret || (stored?.appId === input.appId ? stored.appSecret : '')
    if (!secret) throw new SetupError('feishuSecretMissing')
    const api = new FeishuApi(input.appId, secret)
    const bot = await api.identity().catch(() => { throw new SetupError('feishuCredentialsInvalid') })
    return { cli: '', appId: input.appId, appSecret: secret, brand: 'feishu', botId: bot.open_id, name: bot.app_name ?? '' }
  }
  const { cli: name } = input
  if (!name) return undefined
  const fail = (error: unknown): never => { throw error instanceof SetupError ? error : new SetupError('feishuCliFailed', { output: reason(error) }) }
  let cli = ''
  try { cli = executable(name, path, workerBin(machine.stateDir)) } catch (error) { fail(error) }
  const run = (...args: string[]): Promise<string> => probe(['env', 'LARKSUITE_CLI_NO_UPDATE_NOTIFIER=1', 'LARKSUITE_CLI_NO_SKILLS_NOTIFIER=1', cli, ...args]).catch(fail)
  const text = await run('auth', 'status')
  const status = parsed(AuthStatus, text.slice(text.indexOf('{')))
  if (!status) return fail(new SetupError('feishuNoApp'))
  if (status.identities.bot.status !== 'ready') fail(new SetupError('feishuBotNotReady', { app: status.appId, status: status.identities.bot.status }))
  const mode = /strict-mode:\s*(\w+)/.exec(await run('config', 'strict-mode'))?.[1]
  if (mode !== 'bot') fail(new SetupError('feishuUserIdentity', { mode: mode ?? 'unknown' }))
  // `--format json` unwraps only `data`, whereas this endpoint returns the payload under `bot`.
  const info = parsed(BotInfo, (await run('api', 'GET', '/open-apis/bot/v3/info', '--as', 'bot', '--format', 'ndjson')).split('\n')[0] ?? '')
  if (!info) return fail(new SetupError('feishuNoBot'))
  return { cli, appId: status.appId, brand: status.brand, botId: info.bot.open_id, name: info.bot.app_name }
}
