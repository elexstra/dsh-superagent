/** Subprocess wrapper for running gh, lark-cli, and git commands under the deployment's configured accounts. */
import { FeishuApi } from '../sources/feishu-sdk.ts'
import { execFile } from 'node:child_process'
import { basename } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import type { Deployment } from '../deployment.ts'
import { ghProxyEnvironment } from './environment.ts'

const exec = promisify(execFile)
const TIMEOUT_MS = 90_000
/**
 * Error thrown by Commands when a CLI invocation fails, capturing stderr diagnostics, API error codes, and exit status without echoing command arguments.
 * Source channels and pollers inspect its code to distinguish deleted conversations from retryable failures.
 */
export class CliError extends Error {
  constructor(message: string, readonly code?: number, readonly exitCode?: number) { super(message) }
}
/** Extracts a sanitized error from a failed subprocess without echoing argv, which may contain message text. */
export function commandError(error: unknown, program = 'command'): Error {
  if (error instanceof Error && error.name === 'AbortError') return error
  const exitCode = error && typeof error === 'object' && 'code' in error && typeof error.code === 'number' ? error.code : undefined
  if (error && typeof error === 'object' && 'stderr' in error && typeof error.stderr === 'string') {
    const stderr = error.stderr.trim()
    let parsed: { error?: { code?: number; message?: string } } | undefined
    try { parsed = JSON.parse(stderr.slice(stderr.indexOf('{'))) as typeof parsed }
    catch { /* Non-JSON CLI diagnostics are retained below. */ }
    const code = parsed?.error?.code
    if (parsed?.error?.message) return new CliError(`${parsed.error.message}${code ? ` (${code})` : ''}`, code, exitCode)
    // `gh` exits non-zero on HTTP errors (such as `gh: Not Found (HTTP 404)`) and on `gh: HTTP 304`, which ETag polling relies on.
    if (stderr) return new CliError(stderr.slice(0, 2000), Number(/\bHTTP (\d{3})\b/.exec(stderr)?.[1]) || undefined, exitCode)
  }
  return new CliError(`${basename(program)} ${ended(error)}`, undefined, exitCode)
}
function ended(error: unknown): string {
  const { killed, signal, code } = (error ?? {}) as { killed?: boolean; signal?: string | null; code?: unknown }
  if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'printed more output than it may'
  // `execFile` timeout terminates the process with SIGTERM and sets `killed: true`.
  if (killed && signal === 'SIGTERM') return `timed out after ${TIMEOUT_MS / 1000} s`
  if (signal) return `was stopped by ${signal}`
  if (typeof code === 'number') return `exited with code ${code}`
  return typeof code === 'string' ? `could not run: ${code}` : 'failed'
}
export interface Tally { skipped: number }
/** Parses array elements against a schema, skipping invalid items and incrementing `tally.skipped`. */
export function validItems<T>(item: z.ZodType<T>, list: readonly unknown[], tally?: Tally): T[] {
  const items = list.flatMap(value => { const parsed = item.safeParse(value); return parsed.success ? [parsed.data] : [] })
  if (tally) tally.skipped += list.length - items.length
  return items
}
/** Rewrites Feishu error 232011 (bot not in chat) with remediation instructions. */
function membership(error: unknown): unknown {
  if (!(error instanceof CliError) || error.code !== 232011) return error
  const hint = 'The Feishu bot is not a member of the chat. Add the bot in the chat settings, then retry.'
  return new CliError(hint, error.code, error.exitCode)
}
/** A repository name as the GitHub API takes it in a path; anything else would leave the `repos/` namespace. */
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
/**
 * Endpoints read outside the configured repository: the account's own notification inbox, and the search/issues index
 * the review queue asks by viewer (review-requested:, author:, involves:) across every repository the account works in.
 * Any other account-level path is refused, so a read that names somebody else's repository goes through at().
 */
const ACCOUNT_PATH = /^(?:notifications|search\/issues)(?:\?|$)/
/** A path that leaves the namespace it is joined into: absolute, a URL, or a `.`/`..` step. */
const OUTSIDE = /^\/|^[a-z]+:|(^|\/)\.{1,2}(\/|\?|$)/i
/**
 * Executes gh, lark-cli, and git subprocesses with deployment account credentials, timeouts, and abort signals.
 * Restricts GitHub API calls to one repository (`at()` moves it) apart from the account's notifications, and translates CLI
 * failures into CliError instances for Sources, MasterAssessor, Outbox, and Settings.
 */
export class Commands {
  /**
   * @param resolved - returns the resolved deployment setup, or throws while setup is still pending.
   * @param environment - variables overriding `process.env` for every command (such as isolated git settings).
   * @param elsewhere - the repository this view acts in, when it is not the configured one (see `at()`).
   */
  constructor(private readonly resolved: () => Deployment, private readonly environment: Record<string, string | undefined>, private readonly signal: AbortSignal,
    private readonly elsewhere?: string) {}
  get deployment(): Deployment { return this.resolved() }
  get repository(): string { return this.elsewhere ?? this.deployment.repository }
  withSignal(signal?: AbortSignal): Commands {
    return signal ? new Commands(this.resolved, this.environment, AbortSignal.any([this.signal, signal]), this.elsewhere) : this
  }
  /** The same CLI acting in another repository, for reading an Issue or PR the account is notified about outside the configured one. */
  at(repository: string): Commands {
    if (!REPOSITORY.test(repository) || OUTSIDE.test(repository)) throw new Error(`${repository} is not a repository name`)
    return new Commands(this.resolved, this.environment, this.signal, repository)
  }
  async run(program: string, args: string[], cwd?: string): Promise<string> {
    // `execFile('')` throws `ERR_INVALID_ARG_VALUE` from Node itself; name the real problem instead.
    if (!program) throw new CliError('GitHub CLI 未配置：在设置的 GitHub 来源里填入 CLI（如 gh）并重启 dsh-superagent', undefined, undefined)
    try {
      const { stdout } = await exec(program, args, { cwd, signal: this.signal, timeout: TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, ...this.environment, ...this.proxyFor(program), GH_PROMPT_DISABLED: '1', LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1' } })
      return stdout
    } catch (error) { throw commandError(error, program) }
  }
  /**
   * 只有 GitHub CLI 的进程拿 githubProxy 生成的环境变量：git 读 worker-gitconfig 的按 URL 段，
   * lark-cli 与 GitHub 无关。setup 尚未解析完成时没有部署值可读，照旧不覆盖环境。
   */
  private proxyFor(program: string): Record<string, string> {
    try { return program === this.deployment.github.cli ? ghProxyEnvironment(this.deployment.githubProxy) : {} }
    catch { return {} }
  }
  /** Runs the agent's GitHub CLI and parses its JSON output; callers should prefer `api`, which is restricted to the configured repository and validates output. */
  async gh<T>(args: string[]): Promise<T> { return JSON.parse(await this.run(this.deployment.github.cli, args)) as T }
  /**
   * Calls the GitHub API on a path within the configured repository, validating JSON output when a schema is provided
   * or returning raw CLI output (such as raw files or `--include` headers) when omitted.
   * @throws CliError with GitHub's HTTP status as `code` on failure.
   */
  async api<T>(schema: z.ZodType<T>, path: string, ...flags: string[]): Promise<T>
  async api(path: string, ...flags: string[]): Promise<string>
  async api<T>(schema: z.ZodType<T> | string, ...rest: string[]): Promise<T | string> {
    if (typeof schema === 'string') return this.run(this.deployment.github.cli, ['api', this.path(schema), ...rest])
    const [path = '', ...flags] = rest
    return schema.parse(await this.gh(['api', this.path(path), ...flags]))
  }
  /** Fetches all pages of a GitHub API list within the configured repository, skipping items that fail schema validation. */
  async pages<T>(item: z.ZodType<T>, path: string, tally?: Tally): Promise<T[]> {
    const pages = z.array(z.array(z.unknown())).parse(await this.gh(['api', this.path(path), '--paginate', '--slurp']))
    return validItems(item, pages.flat(), tally)
  }
  /**
   * Calls an account-level GitHub endpoint, which names no repository: the notification inbox, and the search index the
   * review queue reads its lists from. Nothing else is account-level, so the Source follows the account's own work in
   * repositories it does not configure, plus the pull requests it is asked to review there.
   */
  async account<T>(schema: z.ZodType<T>, path: string, ...flags: string[]): Promise<T>
  async account(path: string, ...flags: string[]): Promise<string>
  async account<T>(schema: z.ZodType<T> | string, ...rest: string[]): Promise<T | string> {
    if (typeof schema === 'string') return this.run(this.deployment.github.cli, ['api', this.inbox(schema), ...rest])
    const [path = '', ...flags] = rest
    return schema.parse(await this.gh(['api', this.inbox(path), ...flags]))
  }
  /** Fetches all pages of an account-level list, skipping items that fail schema validation. */
  async accountPages<T>(item: z.ZodType<T>, path: string, tally?: Tally): Promise<T[]> {
    const pages = z.array(z.array(z.unknown())).parse(await this.gh(['api', this.inbox(path), '--paginate', '--slurp']))
    return validItems(item, pages.flat(), tally)
  }
  /**
   * Reads the account's own repository list (`user/repos`), the one account-level endpoint outside the inbox:
   * paginated, read-only, and restricted to that path so a scan cannot name somebody else's repository.
   */
  async ownRepositories<T>(item: z.ZodType<T>, path = 'user/repos', tally?: Tally): Promise<T[]> {
    if (OUTSIDE.test(path) || !/^user\/repos(?:\?|$)/.test(path)) throw new Error('The account repository scan reads user/repos only')
    const pages = z.array(z.array(z.unknown())).parse(await this.gh(['api', path, '--paginate', '--slurp']))
    return validItems(item, pages.flat(), tally)
  }
  private path(path: string): string {
    if (OUTSIDE.test(path)) throw new Error('GitHub calls are restricted to the configured repository')
    return path ? `repos/${this.repository}/${path}` : `repos/${this.repository}`
  }
  /** Rejects every account-level path but the notification inbox, and any path that would leave its namespace. */
  private inbox(path: string): string {
    if (OUTSIDE.test(path) || !ACCOUNT_PATH.test(path)) throw new Error('GitHub calls outside the configured repository read notifications and the search index only')
    return path
  }
  /**
   * Runs the Feishu bot's `lark-cli` and returns the JSON `data` payload.
   * @throws CliError with Feishu's error code on failure (rewriting 232011 when the bot is not in the chat).
   */
  async lark<T>(args: string[], cwd?: string): Promise<T> {
    const bot = this.deployment.feishu
    if (!bot) throw new Error('请先在设置中连接飞书应用。')
    if (bot.appSecret) return new FeishuApi(bot.appId, bot.appSecret).compat<T>(args, cwd, this.signal)
    const output = await this.run(bot.cli, [...args, '--as', 'bot', '--format', 'json'], cwd)
      .catch((error: unknown) => { throw membership(error) })
    const result = JSON.parse(output) as { ok: boolean; data: T; error?: { code?: number; message?: string } }
    const code = result.error?.code
    if (!result.ok) throw membership(new CliError(`${result.error?.message ?? 'Feishu command failed'}${code ? ` (${code})` : ''}`, code))
    return result.data
  }
  /** Runs `git` on PATH using the agent's isolated git environment and credential helper. */
  async git(args: string[], cwd: string): Promise<string> { return this.run('git', args, cwd) }
}
