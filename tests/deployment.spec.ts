import { execFile } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Config, executable, machineOf, resolveDeployment, resolveFeishuBot, workerProbe, type Machine, type Probe } from '../src/deployment.ts'
import { gitEnv } from './fixtures/git.ts'
import { runPosix } from './fixtures/posix.ts'

const exec = promisify(execFile)
let dir: string
let path: string
const program = (file: string, body = ''): string => { writeFileSync(file, `#!/bin/sh\n${body}\n`); chmodSync(file, 0o755); return file }
/** Fake gh CLI signed in as `login` with configurable push access and visibility of acme/widgets (including its former name acme/gadgets). */
const gh = (file: string, login: string, push = true, isPrivate = false): string => program(file, `case "$*" in\n  "api user") echo '{"login":"${login}","id":7}' ;;\n  "api repos/acme/"*" --jq {name: .full_name, push: .permissions.push, private: .private}") echo '{"name":"acme/widgets","push":${push},"private":${isPrivate}}' ;;\n  *) exit 1 ;;\nesac`)
/** Fake lark-cli script body returning canned auth, strict-mode, and bot info responses. */
const lark = (status: object, mode = 'bot', bot: object = { bot: { open_id: 'ou_bot', app_name: 'Widgets Bot' }, code: 0 }): string =>
  `case "$*" in\n  "auth status") echo '${JSON.stringify(status)}' ;;\n  "config strict-mode") echo 'strict-mode: ${mode} (source: profile)' ;;\n  "api GET /open-apis/bot/v3/info --as bot --format ndjson") echo '${JSON.stringify(bot)}' ;;\nesac`
const minimal = (overrides: Record<string, unknown> = {}) => ({ stateDir: join(dir, 'state'), ...overrides })
const machine = (overrides: Partial<Machine> = {}): Machine => ({ ...machineOf(Config(minimal())), ...overrides })
/**
 * Runs commands like worker shells do, but locally: the stand-ins first on PATH, then the system's git. On Windows the `env`
 * command's assignments become this process's environment instead: Git's `sh` reads `env` as the name of a script, and the
 * binary behind that name is not a shell script.
 */
const probe: Probe = async argv => {
  const assignments: string[] = []
  let start = argv[0] === 'env' ? 1 : 0
  while (argv[start] !== undefined && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[start]!)) { assignments.push(argv[start]!); start++ }
  const env = { PATH: path, HOME: dir, ...Object.fromEntries(assignments.map(text => [text.slice(0, text.indexOf('=')), text.slice(text.indexOf('=') + 1)])) }
  return (await runPosix(argv[start]!, argv.slice(start + 1), { env })).stdout
}
const setupError = (place: string, code: string, values: Record<string, unknown> = {}) => expect.objectContaining({ place, code, values: expect.objectContaining(values) })

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'deployment-'))
  mkdirSync(join(dir, 'bin')); mkdirSync(join(dir, 'state', 'worker-bin'), { recursive: true }); mkdirSync(join(dir, 'widgets', 'src'), { recursive: true })
  path = [join(dir, 'state-link', 'worker-bin'), `${join(dir, 'state', 'worker-bin')}/`, join(dir, 'bin'), '/usr/bin', '/bin'].join(delimiter)
  gh(join(dir, 'bin', 'gh'), 'Agent-Bot')
  program(join(dir, 'bin', 'lark-cli'), lark({ appId: 'cli_bot', brand: 'lark', identities: { bot: { status: 'ready' } } }))
  // Stale worker shims with the same binary name must be skipped regardless of PATH normalization or symlinks.
  program(join(dir, 'state', 'worker-bin', 'gh'))
  symlinkSync(join(dir, 'state'), join(dir, 'state-link'))
  await exec('git', ['init', '-q', join(dir, 'widgets')], { env: gitEnv() })
  await exec('git', ['-C', join(dir, 'widgets'), 'remote', 'add', 'origin', 'git@github.com:acme/widgets.git'], { env: gitEnv() })
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

// Setup spawns CLI subprocesses that can take several seconds when tests run in parallel.
vi.setConfig({ testTimeout: 30_000 })

describe('configuration schema', () => {
  it('requires only the state directory and reads the editable fields through references', () => {
    expect(Config({}).stateDir).toContain('superagent-general')
    const read = machineOf(Config({ stateDir: join(dir, 'state') }))
    // Limits are volatile references that the loader updates in place and callers read when used.
    expect({ ...read, promptMaxChars: read.promptMaxChars.get(), admissionContextMaxPages: read.admissionContextMaxPages.get(),
      admissionContextTimeoutMs: read.admissionContextTimeoutMs.get() })
      .toEqual({ stateDir: join(dir, 'state'), promptMaxChars: 100000, admissionContextMaxPages: 10, admissionContextTimeoutMs: 15000, githubProxy: '',
        archComponentRoots: [], archExcludePatterns: [], archCatalogPath: '', archBundleArchiveDir: '', rsiTargetsExportPath: '' })
    expect(() => Config(minimal({ stateDir: 'relative/dir' }))).toThrow()
    expect(() => Config(minimal({ stateDir: '~/dir' }))).toThrow()
  })
  it('carries the neutral architecture and targets settings through the machine, defaulting each one', () => {
    const configured = machineOf(Config(minimal({ archComponentRoots: ['roots/one', 'roots/two'], archExcludePatterns: ['skip-*'],
      archCatalogPath: 'catalog.json', archBundleArchiveDir: 'archive', rsiTargetsExportPath: 'targets.json' })))
    expect(configured).toMatchObject({ archComponentRoots: ['roots/one', 'roots/two'], archExcludePatterns: ['skip-*'],
      archCatalogPath: 'catalog.json', archBundleArchiveDir: 'archive', rsiTargetsExportPath: 'targets.json' })
    // An array setting rejects a bare string instead of silently wrapping it.
    expect(() => Config(minimal({ archComponentRoots: 'roots/one' }))).toThrow()
    expect(() => Config(minimal({ archExcludePatterns: [1] }))).toThrow()
  })
  it('names keys the configuration does not define, and where the values of older keys live now', () => {
    const raw = minimal({ repository: 'acme/widgets', repositoryPath: '/srv/widgets', blockedCommands: [], author: { name: 'Alice' }, extra: 1 })
    expect(() => machineOf(Config(raw))).toThrow('keys it does not use: repository (now on the GitHub Source), repositoryPath (now in the prepare command of the Execution settings), blockedCommands (now in the Execution settings), author (now prompt text), extra;')
  })
})

describe('setup', () => {
  it('reads the repository from the GitHub Source and the accounts from their CLIs, skipping the worker shims', async () => {
    const deployment = await resolveDeployment(machine(), { repository: 'acme/widgets', cli: 'gh' }, probe, path)
    expect(deployment).toMatchObject({ repository: 'acme/widgets', repositories: ['acme/widgets'], github: { cli: join(dir, 'bin', 'gh'), login: 'Agent-Bot', noreply: '7+Agent-Bot@users.noreply.github.com' } })
    expect(deployment.github).toEqual({ cli: join(dir, 'bin', 'gh'), login: 'Agent-Bot', noreply: '7+Agent-Bot@users.noreply.github.com' })
    expect(deployment).not.toHaveProperty('feishu')
    // A renamed repository is still resolved by its old name; notifications carry GitHub's current full_name.
    expect((await resolveDeployment(machine(), { repository: 'acme/gadgets', cli: 'gh' }, probe, path)).repository).toBe('acme/widgets')
  })
  it('names what setup needs and where it is set', async () => {
    const needs = (place: string, code: string, values: Record<string, unknown>, github: unknown) =>
      expect(resolveDeployment(machine(), github, probe, path)).rejects.toEqual(setupError(place, code, values))
    const repository = 'acme/widgets'
    const none = await resolveDeployment(machine(), { cli: 'gh' }, probe, path)
    expect(none.repository).toBe('')
    expect(none.repositories).toEqual([])
    await needs('github', 'agentCliUnset', {}, { repository })
    await needs('github', 'agentCliMissing', { output: `${join(dir, 'missing')} is not an executable file` }, { repository, cli: join(dir, 'missing') })
    await needs('github', 'agentCliMissing', { output: 'bin/gh must be a command name or an absolute path' }, { repository, cli: 'bin/gh' })
    await needs('github', 'agentCliSignedOut', {}, { repository, cli: program(join(dir, 'bin', 'gh-broken'), 'exit 1') })
    await needs('github', 'repositoryReadOnly', { account: 'Agent-Bot', repository: 'acme/widgets' }, { repository, cli: gh(join(dir, 'bin', 'gh-reader'), 'Agent-Bot', false) })
    // Signed in, but the account cannot read the repository, or the CLI names no account.
    const unreadable = program(join(dir, 'bin', 'gh-outsider'),
      `case "$*" in\n  "api user") echo '{"login":"Agent-Bot","id":7}' ;;\n  *) echo 'HTTP 404' >&2; exit 1 ;;\nesac`)
    const output = expect.stringContaining('HTTP 404') as unknown
    await needs('github', 'repositoryUnreadable', { account: 'Agent-Bot', repository: 'acme/widgets', output }, { repository, cli: unreadable })
    await needs('github', 'agentCliNoAccount', {}, { repository, cli: program(join(dir, 'bin', 'gh-anonymous'), `echo '{}'`) })
    expect(() => executable('nothing-here', join(dir, 'bin'))).toThrow('nothing-here is not an executable file on PATH')
  })
  /** Fake gh answering `api user` and the repository probes in `answers`; any other API call fails. */
  const multiGh = (name: string, answers: Record<string, { name: string; push: boolean }>) => program(join(dir, 'bin', name), [
    'case "$1 $2" in',
    '  "api user") echo \'{"login":"Agent-Bot","id":7}\' ;;',
    ...Object.entries(answers).map(([repo, answer]) => `  "api repos/${repo}") echo '${JSON.stringify(answer)}' ;;`),
    '  *) echo "unexpected GitHub API call: $*" >&2; exit 1 ;;',
    'esac',
  ].join('\n'))
  it('resolves every watched repository, keeps canonical names, and probes each repository once', async () => {
    multiGh('gh-multi', { 'acme/widgets': { name: 'acme/widgets', push: true }, 'acme/gadgets': { name: 'acme/tools', push: true } })
    const calls: string[][] = []
    const deployment = await resolveDeployment(machine(), { repository: 'acme/widgets',
      repositories: ['acme/widgets', 'acme/gadgets'], cli: 'gh-multi' }, async argv => { calls.push(argv); return probe(argv) }, path)
    expect(calls.map(argv => argv[2])).toEqual(['user', 'repos/acme/widgets', 'repos/acme/gadgets'])
    expect(deployment).toMatchObject({ repository: 'acme/widgets', repositories: ['acme/widgets', 'acme/tools'], github: { login: 'Agent-Bot' } })
    multiGh('gh-dedup', { 'acme/widgets': { name: 'acme/widgets', push: true }, 'acme/gadgets': { name: 'acme/gadgets', push: true } })
    calls.length = 0
    const deduped = await resolveDeployment(machine(), { repository: 'acme/widgets',
      repositories: ['ACME/Widgets', 'acme/widgets', 'acme/gadgets', 'ACME/GADGETS'], cli: 'gh-dedup' },
    async argv => { calls.push(argv); return probe(argv) }, path)
    expect(calls.map(argv => argv[2])).toEqual(['user', 'repos/acme/widgets', 'repos/acme/gadgets'])
    expect(deduped.repositories).toEqual(['acme/widgets', 'acme/gadgets'])
  })
  it('requires push access to every watched repository and names the repository that failed', async () => {
    multiGh('gh-partial', { 'acme/widgets': { name: 'acme/widgets', push: true }, 'acme/gadgets': { name: 'acme/gadgets', push: false } })
    await expect(resolveDeployment(machine(), { repository: 'acme/widgets', repositories: ['acme/widgets', 'acme/gadgets'], cli: 'gh-partial' }, probe, path))
      .rejects.toEqual(setupError('github', 'repositoryReadOnly', { account: 'Agent-Bot', repository: 'acme/gadgets' }))
    multiGh('gh-anchor-strict', { 'acme/widgets': { name: 'acme/widgets', push: false }, 'acme/gadgets': { name: 'acme/gadgets', push: true } })
    await expect(resolveDeployment(machine(), { repository: 'acme/widgets', repositories: ['acme/widgets', 'acme/gadgets'], cli: 'gh-anchor-strict' }, probe, path))
      .rejects.toEqual(setupError('github', 'repositoryReadOnly', { account: 'Agent-Bot', repository: 'acme/widgets' }))
  })
  it('resolves an anchor outside the watched list on a best-effort basis without blocking the watched repositories', async () => {
    multiGh('gh-anchor-gone', { 'acme/gadgets': { name: 'acme/gadgets', push: true } })
    const calls: string[][] = []
    const gone = await resolveDeployment(machine(), { repository: 'old/gone', repositories: ['acme/gadgets'], cli: 'gh-anchor-gone' },
      async argv => { calls.push(argv); return probe(argv) }, path)
    expect(calls.map(argv => argv[2])).toEqual(['user', 'repos/old/gone', 'repos/acme/gadgets'])
    expect(gone).toMatchObject({ repository: 'old/gone', repositories: ['acme/gadgets'], github: { login: 'Agent-Bot' } })
    // A readable anchor without push access still contributes its canonical name; push is only checked for watched repositories.
    multiGh('gh-anchor-readonly', { 'old/gone': { name: 'acme/renamed', push: false }, 'acme/gadgets': { name: 'acme/gadgets', push: true } })
    const renamed = await resolveDeployment(machine(), { repository: 'old/gone', repositories: ['acme/gadgets'], cli: 'gh-anchor-readonly' }, probe, path)
    expect(renamed).toMatchObject({ repository: 'acme/renamed', repositories: ['acme/gadgets'] })
    multiGh('gh-anchor-only', { 'old/gone': { name: 'old/gone', push: false } })
    const empty = await resolveDeployment(machine(), { repository: 'old/gone', repositories: [], cli: 'gh-anchor-only' }, probe, path)
    expect(empty).toMatchObject({ repository: 'old/gone', repositories: [], github: { login: 'Agent-Bot' } })
  })
  it('keeps each repository\'s visibility for the outbound rules, and leaves it unknown when the CLI does not report it', async () => {
    // 公开仓记 false，私有仓记 true：外发规则只认「已知私有」，未知一律按公开（fail closed）。
    expect((await resolveDeployment(machine(), { repository: 'acme/widgets', cli: 'gh' }, probe, path)).visibility).toEqual({ 'acme/widgets': false })
    gh(join(dir, 'bin', 'gh-private'), 'Agent-Bot', true, true)
    expect((await resolveDeployment(machine(), { repository: 'acme/widgets', cli: 'gh-private' }, probe, path)).visibility).toEqual({ 'acme/widgets': true })
    // 老 CLI 的 jq 不返回 private：账里没有这条，不猜。
    multiGh('gh-silent', { 'acme/widgets': { name: 'acme/widgets', push: true } })
    expect((await resolveDeployment(machine(), { repository: 'acme/widgets', cli: 'gh-silent' }, probe, path)).visibility).toEqual({})
  })
  it('reads the Feishu bot from a bot-only lark-cli, or finds none when the Feishu Source names no CLI', async () => {
    expect(await resolveFeishuBot(machine(), {}, probe, path)).toBeUndefined()
    expect(await resolveFeishuBot(machine(), { cli: 'lark-cli' }, probe, path)).toEqual({ cli: join(dir, 'bin', 'lark-cli'), appId: 'cli_bot', brand: 'lark', botId: 'ou_bot', name: 'Widgets Bot' })
    const refuses = async (code: string, values: Record<string, unknown> = {}) => expect(resolveFeishuBot(machine(), { cli: 'lark-cli' }, probe, path)).rejects.toEqual(setupError('feishu', code, values))
    program(join(dir, 'bin', 'lark-cli'), lark({ identities: { bot: { status: 'ready' } } }))
    await refuses('feishuNoApp')
    program(join(dir, 'bin', 'lark-cli'), lark({ appId: 'cli_bot', identities: { bot: { status: 'missing' } } }))
    await refuses('feishuBotNotReady', { app: 'cli_bot', status: 'missing' })
    program(join(dir, 'bin', 'lark-cli'), lark({ appId: 'cli_bot', identities: { bot: { status: 'ready' } } }, 'off'))
    await refuses('feishuUserIdentity', { mode: 'off' })
    program(join(dir, 'bin', 'lark-cli'), lark({ appId: 'cli_bot', identities: { bot: { status: 'ready' } } }, 'bot', { code: 0, data: {} }))
    await refuses('feishuNoBot')
    program(join(dir, 'bin', 'lark-cli'), 'echo "not configured" >&2; exit 1')
    await refuses('feishuCliFailed', { output: expect.stringContaining('not configured') })
  })
})

describe('worker probe', () => {
  /** Records how the probe spawns its command: argv, and the environment layered after the ambient scrub. */
  const recording = () => {
    const calls: { argv: string[]; env?: Record<string, string> }[] = []
    const subprocess = {
      spawn: (options: { argv: string[]; env?: Record<string, string> }) => {
        calls.push({ argv: options.argv, env: options.env })
        return {
          done: Promise.resolve({ exitCode: 0 }),
          collected: { stdout: { readFrom: () => ({ text: '{"login":"Agent-Bot","id":7}' }) }, stderr: { readFrom: () => ({ text: '' }) } },
        }
      },
    } as unknown as Parameters<typeof workerProbe>[0]
    return { calls, subprocess }
  }

  // 2026-11-17 实测：Windows 上 `spawn('env', …)` 直接 ENOENT，部署停在「读不到账号」。赋值前缀
  // 只能折成 spawn 的环境变量。
  it('probes without the worker shim directory and without an env command on Windows', async () => {
    const { calls, subprocess } = recording()
    await workerProbe(subprocess, join(dir, 'state'), dir, new AbortController().signal)(['env', 'LARKSUITE_CLI_NO_UPDATE_NOTIFIER=1', 'gh', 'api', 'user'])
    const call = calls[0]!
    if (process.platform === 'win32') {
      expect(call.argv).toEqual(['gh', 'api', 'user'])
      expect(call.env?.PATH?.split(delimiter)).not.toContain(join(dir, 'state', 'worker-bin'))
      expect(call.env?.LARKSUITE_CLI_NO_UPDATE_NOTIFIER).toBe('1')
    } else {
      expect(call.argv[0]).toBe('env')
      expect(call.argv).toContain('LARKSUITE_CLI_NO_UPDATE_NOTIFIER=1')
      expect(call.argv.join(delimiter)).not.toContain(join(dir, 'state', 'worker-bin'))
    }
  })
})

it('probes the GitHub CLI through the configured proxy, and without one by default', async () => {
  const calls: string[][] = []
  const recording: Probe = async argv => { calls.push(argv); return probe(argv) }
  const remote = { repository: 'acme/widgets', cli: 'gh' }
  const prefix = ['HTTPS_PROXY=http://127.0.0.1:7897', 'HTTP_PROXY=http://127.0.0.1:7897']
  await resolveDeployment(machine({ githubProxy: 'http://127.0.0.1:7897' }), remote, recording, path)
  expect(calls).toHaveLength(2)
  for (const argv of calls) expect(argv.slice(0, 2)).toEqual(prefix)
  calls.length = 0
  await resolveDeployment(machine(), remote, recording, path)
  expect(calls).toHaveLength(2)
  for (const argv of calls) expect(argv[0]).not.toContain('PROXY=')
})
