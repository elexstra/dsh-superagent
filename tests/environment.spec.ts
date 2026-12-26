import { execFile, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SENSITIVE_ENV_PATTERN, type SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { GIT_LOCATION, agentVariables, credentialHelper, runAsWorker, verifyDirectory, withoutDirectory, workerBin, workerGitConfig, writeEnvironment }
  from '../src/infra/environment.ts'
import { CliError } from '../src/infra/commands.ts'
import { testDeployment } from './fixtures/deployment.ts'
import { gitEnv } from './fixtures/git.ts'
import { posixShell, runPosix } from './fixtures/posix.ts'

// Git and shell subprocesses can exceed the 5s default timeout when the test suite runs in parallel.
vi.setConfig({ testTimeout: 30_000 })
const exec = promisify(execFile)
let dir: string
const program = (path: string, body: string): string => { writeFileSync(path, `#!/bin/sh\n${body}\n`); chmodSync(path, 0o755); return path }
/** 这个平台 worker 的 shell 运行的那个 shim 文件：Windows 上 `pwsh` 与 `cmd` 按 PATHEXT 拿 `.cmd`，POSIX shell 跑无后缀脚本。 */
const shimName = (name: string): string => process.platform === 'win32' ? `${name}.cmd` : name
const shimNames = (...names: string[]): string[] => names.map(shimName).sort()
/** 按本平台 worker shell 的调法跑一个 shim：Windows 走 `cmd.exe`，其余走 POSIX shell。 */
const runShim = (bin: string, name: string, args: string[], options: { cwd?: string; env?: Record<string, string | undefined>; timeout?: number } = {}) =>
  process.platform === 'win32' ? exec('cmd.exe', ['/c', join(bin, shimName(name)), ...args], options) : runPosix(join(bin, shimName(name)), args, options)
/** 部署里被替换成的那个 CLI：按本平台 shell 的方式回显它的参数。 */
const cli = (file: string, label: string): string => process.platform === 'win32'
  ? (writeFileSync(`${file}.cmd`, `@echo off\r\necho ${label} %*\r\n`), `${file}.cmd`)
  : program(file, `echo ${label} "$@"`)
/** Worker shell environment after DSH strips credential-shaped variables. */
const workerEnv = (env: Record<string, string | undefined>): Record<string, string> =>
  Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined && !SENSITIVE_ENV_PATTERN.test(entry[0])))
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'environment-')); mkdirSync(join(dir, 'real')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

describe('worker shims', () => {
  // The shim strips its own directory by comparing each PATH entry against its Windows path, while MSYS's shell reads a
  // POSIX PATH (`/c/...`): the entry survives the comparison, so the wrapper resolves back to the shim and recurses.
  it.skipIf(process.platform === 'win32')('run a wrapper that calls `gh` by name without reaching the shim again, and keep the caller\'s other PATH entries', async () => {
    program(join(dir, 'real', 'gh'), 'echo "{\\"login\\":\\"agent-bot\\",\\"config\\":\\"$GH_CONFIG_DIR\\",\\"path\\":\\"$PATH\\"}"')
    const wrapper = program(join(dir, 'gh-agent'), `GH_CONFIG_DIR=${dir}/agent-config exec gh "$@"`)
    await writeEnvironment(testDeployment({ stateDir: dir, github: { ...testDeployment().github, cli: wrapper }, feishu: undefined }), [])
    const bin = workerBin(dir)
    const path = [bin, join(dir, 'venv'), join(dir, 'real'), '/usr/bin', '/bin'].join(delimiter)
    const { stdout } = await runPosix('gh', ['api', 'user'], { env: { LC_ALL: 'C', PATH: path }, timeout: 10_000 })
    expect(JSON.parse(stdout)).toEqual({ login: 'agent-bot', config: `${dir}/agent-config`, path: [join(dir, 'venv'), join(dir, 'real'), '/usr/bin', '/bin'].join(':') })
  })
  // Windows 上跑 shim 的是 `cmd`（`pwsh` 也按同一条 PATHEXT 路径解析）：wrapper 按名字找 `gh` 时不能又落回 shim。
  it.skipIf(process.platform !== 'win32')('run a wrapper that resolves `gh` by name without reaching the shim again, and keep the caller\'s other PATH entries', async () => {
    writeFileSync(join(dir, 'real', 'gh.cmd'), '@echo off\r\necho real\r\necho %PATH%\r\n')
    const wrapper = join(dir, 'gh-agent.cmd')
    writeFileSync(wrapper, '@echo off\r\ngh %*\r\n')
    await writeEnvironment(testDeployment({ stateDir: dir, github: { ...testDeployment().github, cli: wrapper }, feishu: undefined }), [])
    const system = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
    const env = { ...process.env, PATH: [workerBin(dir), join(dir, 'real'), system].join(delimiter) }
    const { stdout } = await runShim(workerBin(dir), 'gh', ['api', 'user'], { env, timeout: 10_000 })
    const [label, path] = stdout.trim().split('\r\n')
    expect(label).toBe('real')
    expect(path!.split(delimiter)).toEqual([join(dir, 'real'), system])
  })
  it('make `lark-cli` fail without a Feishu bot and each blocked command fail with the agent\'s login', async () => {
    await writeEnvironment(testDeployment({ stateDir: dir, feishu: undefined }), ['personal-gh'])
    const bin = workerBin(dir)
    await expect(runShim(bin, 'lark-cli', ['im', '+chat-list']))
      .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('lark-cli is unavailable: this installation has no Feishu bot.') })
    await expect(runShim(bin, 'personal-gh', []))
      .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('personal-gh is blocked in this installation; use gh, which acts as agent-bot.') })
  })
  it('keep `gh` and `lark-cli` working, and shim no `git`, when the blocked commands name the commands workers need', async () => {
    const gh = cli(join(dir, 'gh-agent'), 'gh'), lark = cli(join(dir, 'lark-bot'), 'lark')
    const base = testDeployment()
    await writeEnvironment(testDeployment({ stateDir: dir, github: { ...base.github, cli: gh }, feishu: { ...base.feishu!, cli: lark } }), ['gh', 'git', 'lark-cli'])
    const bin = workerBin(dir)
    expect([(await runShim(bin, 'gh', ['api', 'user'])).stdout.trim(), (await runShim(bin, 'lark-cli', ['im'])).stdout.trim()]).toEqual(['gh api user', 'lark im'])
    expect(readdirSync(bin)).not.toContain(shimName('git'))
  })
  it('replace only what dsh-superagent wrote and refuse anything else in its places', async () => {
    await writeEnvironment(testDeployment({ stateDir: dir }), ['old-cli'])
    await writeEnvironment(testDeployment({ stateDir: dir }), [])
    expect(readdirSync(workerBin(dir)).sort()).toEqual(shimNames('gh', 'lark-cli'))
    // A file that merely contains the marker on a later line, a symlink to a shim, and a foreign gitconfig are all rejected.
    writeFileSync(join(workerBin(dir), 'notes'), `notes\nmore\n${readFileSync(join(workerBin(dir), shimName('gh')), 'utf8').split('\n')[1]}\n`)
    await expect(writeEnvironment(testDeployment({ stateDir: dir }), [])).rejects.toThrow(`${join(workerBin(dir), 'notes')} was not written by dsh-superagent`)
    rmSync(join(workerBin(dir), 'notes'))
    symlinkSync(join(workerBin(dir), shimName('gh')), join(workerBin(dir), 'link'))
    await expect(writeEnvironment(testDeployment({ stateDir: dir }), [])).rejects.toThrow('link was not written by dsh-superagent')
    rmSync(join(workerBin(dir), 'link'))
    writeFileSync(workerGitConfig(dir), '[user]\n\tname = someone\n')
    await expect(writeEnvironment(testDeployment({ stateDir: dir }), [])).rejects.toThrow(`${workerGitConfig(dir)} was not written by dsh-superagent`)
    expect(readFileSync(workerGitConfig(dir), 'utf8')).toBe('[user]\n\tname = someone\n')
  })
  it('replaces the files it wrote under the project\'s earlier names', async () => {
    await writeEnvironment(testDeployment({ stateDir: dir }), ['old-cli', 'older-cli'])
    const legacy = (file: string, name: string) => writeFileSync(file, readFileSync(file, 'utf8').replace('Written by dsh-superagent', `Written by ${name}`))
    legacy(join(workerBin(dir), shimName('old-cli')), 'dsh-tag'); legacy(join(workerBin(dir), shimName('older-cli')), 'dsh-freelancer'); legacy(workerGitConfig(dir), 'dsh-go')
    await writeEnvironment(testDeployment({ stateDir: dir }), [])
    expect(readdirSync(workerBin(dir)).sort()).toEqual(shimNames('gh', 'lark-cli'))
    expect(readFileSync(workerGitConfig(dir), 'utf8')).toContain('Written by dsh-superagent')
  })
})

describe('agent git configuration', () => {
  it('writes the configured GitHub proxy into the agent git configuration for github, api and codeload, and no such key without one', async () => {
    const git = async (...args: string[]): Promise<string> =>
      (await exec('git', ['config', '--file', workerGitConfig(dir), ...args], { cwd: dir, env: workerEnv({ PATH: process.env.PATH, ...agentVariables(dir) }) })).stdout.trim()
    const keys = ['http.https://github.com.proxy', 'http.https://api.github.com.proxy', 'http.https://codeload.github.com.proxy']
    await writeEnvironment(testDeployment({ stateDir: dir, githubProxy: 'http://127.0.0.1:7897' }), [])
    for (const key of keys) expect(await git('--get', key)).toBe('http://127.0.0.1:7897')
    // An empty setting must leave no `[http "..."]` section at all, not an empty proxy value.
    await writeEnvironment(testDeployment({ stateDir: dir }), [])
    for (const key of keys) await expect(git('--get', key)).rejects.toMatchObject({ code: 1 })
  })

  it('passes the configured proxy to the gh shim, and no proxy variables without one', async () => {
    const printsProxy = process.platform === 'win32'
      ? (file: string): string => (writeFileSync(`${file}.cmd`, '@echo off\r\necho HTTPS=%HTTPS_PROXY%\r\necho HTTP=%HTTP_PROXY%\r\n'), `${file}.cmd`)
      : (file: string): string => program(file, 'printf \'HTTPS=%s\\nHTTP=%s\\n\' "$HTTPS_PROXY" "$HTTP_PROXY"')
    const cliPath = printsProxy(join(dir, 'gh-proxy'))
    const base = testDeployment()
    const env = workerEnv({ PATH: process.env.PATH, HTTPS_PROXY: undefined, HTTP_PROXY: undefined })
    const read = async (): Promise<string[]> => (await runShim(workerBin(dir), 'gh', [], { env })).stdout.trim().split(/\r?\n/)
    await writeEnvironment(testDeployment({ stateDir: dir, githubProxy: 'http://127.0.0.1:7897',
      github: { ...base.github, cli: cliPath } }), [])
    expect(await read()).toEqual(['HTTPS=http://127.0.0.1:7897', 'HTTP=http://127.0.0.1:7897'])
    // 空值不设代理变量：gh 看到的是未设置，而不是空串或别的来源。
    await writeEnvironment(testDeployment({ stateDir: dir, github: { ...base.github, cli: cliPath } }), [])
    expect(await read()).toEqual(['HTTPS=', 'HTTP='])
  })

  it('refuses a github proxy value the shim cannot carry as one line, before writing anything', async () => {
    for (const value of ['http://127.0.0.1:7897/a"b', 'http://127.0.0.1:7897/a\nb', 'http://127.0.0.1:7897/a\rb', 'http://127.0.0.1:7897/a\0b']) {
      await expect(writeEnvironment(testDeployment({ stateDir: dir, githubProxy: value }), []))
        .rejects.toMatchObject({ code: 'githubProxyUnencodable', message: expect.stringMatching(/githubProxy[\s\S]*percent-encode/) })
      expect(existsSync(workerBin(dir)), JSON.stringify(value)).toBe(false)
      expect(existsSync(workerGitConfig(dir)), JSON.stringify(value)).toBe(false)
    }
  })

  it('writes a github proxy with percent, caret, ampersand and exclamation characters into the git configuration verbatim', async () => {
    const value = 'http://user:p%40ss@127.0.0.1:7897/a^b&c!d'
    await writeEnvironment(testDeployment({ stateDir: dir, githubProxy: value }), [])
    const { stdout } = await exec('git', ['config', '--file', workerGitConfig(dir), '--get', 'http.https://github.com.proxy'], { cwd: dir })
    expect(stdout.trim()).toBe(value)
  })

  // `%` must be doubled for the batch `set`; `^ & !` stay literal inside its quotes. The CLI prints with `set NAME`, which
  // does not re-parse the value the way `echo %NAME%` would.
  it.skipIf(process.platform !== 'win32')('passes a github proxy with percent, caret, ampersand and exclamation characters through the gh shim verbatim', async () => {
    const value = 'http://user:p%40ss@127.0.0.1:7897/a^b&c!d'
    const print = join(dir, 'gh-proxy')
    writeFileSync(`${print}.cmd`, '@echo off\r\nset HTTPS_PROXY\r\nset HTTP_PROXY\r\n')
    const base = testDeployment()
    await writeEnvironment(testDeployment({ stateDir: dir, githubProxy: value, github: { ...base.github, cli: `${print}.cmd` } }), [])
    const env = workerEnv({ PATH: process.env.PATH, HTTPS_PROXY: undefined, HTTP_PROXY: undefined })
    const { stdout } = await runShim(workerBin(dir), 'gh', [], { env })
    expect(stdout.trim().split(/\r?\n/)).toEqual([`HTTPS_PROXY=${value}`, `HTTP_PROXY=${value}`])
  })

  it('ignores the operator\'s global and system git configuration, also after DSH drops credential-shaped variables', async () => {
    const home = join(dir, 'home'); mkdirSync(home)
    // Operator configuration that rewrites HTTPS to SSH, enables commit signing, and sets a credential helper.
    writeFileSync(join(home, '.gitconfig'), '[url "git@github.com:"]\n\tinsteadOf = https://github.com/\n[commit]\n\tgpgsign = true\n[credential]\n\thelper = osxkeychain\n')
    const deployment = testDeployment({ stateDir: dir, github: { ...testDeployment().github, cli: '/opt/agent tools/gh' } })
    await writeEnvironment(deployment, [])
    // Operator identity variables and git's fallback from the OS username must not apply to worker commits.
    const env = workerEnv({ PATH: process.env.PATH, HOME: home, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.abbrev', GIT_CONFIG_VALUE_0: '12', GIT_AUTHOR_NAME: 'Operator', GIT_COMMITTER_EMAIL: 'operator@example.com', ...agentVariables(dir) })
    const git = async (...args: string[]): Promise<string> => (await exec('git', args, { cwd: dir, env })).stdout.trim()
    await git('init', '-q', 'repo')
    await exec('git', ['-C', 'repo', 'remote', 'add', 'origin', 'git@github.com:acme/widgets.git'], { cwd: dir, env })
    expect(await git('-C', 'repo', 'remote', 'get-url', '--push', 'origin')).toBe('https://github.com/acme/widgets.git')
    // git 在 `--show-origin` 里给含反斜杠的 Windows 路径加引号并转义，所以先还原再比较。
    const [origin, ...helper] = (await git('config', '--show-origin', '--get-all', 'credential.https://github.com.helper')).split('\t')
    expect(origin!.replace(/^file:"(.*)"$/, (_, inner: string) => `file:${inner.replace(/\\(.)/g, '$1')}`)).toBe(`file:${workerGitConfig(dir)}`)
    expect(helper.join('\t')).toBe(credentialHelper('/opt/agent tools/gh'))
    expect(await git('config', '--get-all', 'credential.helper')).toBe('')
    await expect(git('config', 'commit.gpgsign')).rejects.toThrow()
    await expect(git('config', 'core.abbrev')).rejects.toThrow()
    expect(env).not.toHaveProperty('GIT_AUTHOR_NAME')
    expect(env).not.toHaveProperty('GIT_COMMITTER_EMAIL')
    await expect(git('-C', 'repo', 'commit', '--allow-empty', '-q', '-m', 'without identity')).rejects.toMatchObject({ stderr: expect.stringMatching(/no email was given|未提供邮件地址/) })
    await git('-C', 'repo', '-c', 'user.name=Alice', '-c', 'user.email=alice@example.com', 'commit', '--allow-empty', '-q', '-m', 'with identity')
    expect(await git('-C', 'repo', 'log', '-1', '--format=%an <%ae> / %cn <%ce>')).toBe('Alice <alice@example.com> / Alice <alice@example.com>')
  })
})

it('fails instead of asking the operator\'s askpass helpers when the agent\'s credential helper has no answer', async () => {
  const log = join(dir, 'asked')
  const askpass = program(join(dir, 'askpass'), `echo asked >> ${log}; echo operator-secret`)
  const agent = program(join(dir, 'real', 'gh'), 'exit 0')
  const deployment = testDeployment({ stateDir: dir, github: { ...testDeployment().github, cli: agent } })
  await writeEnvironment(deployment, [])
  const env = workerEnv({ PATH: process.env.PATH, HOME: dir, GIT_ASKPASS: askpass, SSH_ASKPASS: askpass, ...agentVariables(dir) })
  await exec('git', ['init', '-q', 'repo'], { cwd: dir, env })
  await exec('git', ['-C', 'repo', 'config', 'core.askPass', askpass], { cwd: dir, env })
  const fill = exec('git', ['-C', 'repo', 'credential', 'fill'], { cwd: dir, env, timeout: 10_000 })
  fill.child.stdin?.end('protocol=https\nhost=github.com\n\n')
  await expect(fill).rejects.toMatchObject({ stderr: expect.stringContaining('terminal prompts disabled') })
  expect(() => readFileSync(log, 'utf8')).toThrow()
})

it('removes every spelling of a directory from PATH and keeps the other entries', () => {
  mkdirSync(join(dir, 'state', 'worker-bin'), { recursive: true })
  symlinkSync(join(dir, 'state'), join(dir, 'link'))
  const bin = join(dir, 'state', 'worker-bin')
  const entries = [bin, join(dir, 'link', 'worker-bin'), '/usr/bin', 'node_modules/.bin']
  expect(withoutDirectory(entries.join(delimiter), bin)).toBe(['/usr/bin', 'node_modules/.bin'].join(delimiter))
})

/** Minimal SubprocessRuntime backed by child_process.spawn with an isolated global git config. */
const subprocess = (config: string): SubprocessRuntime => ({
  spawn: ({ argv, cwd }: { argv: readonly string[]; cwd: string }) => {
    const child = spawn(argv[0]!, argv.slice(1), { cwd, env: gitEnv({ GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' }) })
    const output = { stdout: '', stderr: '' }
    child.stdout.on('data', chunk => { output.stdout += String(chunk) })
    child.stderr.on('data', chunk => { output.stderr += String(chunk) })
    const reader = (name: 'stdout' | 'stderr') => ({ readFrom: () => ({ text: output[name], nextOffset: 0, lossy: false }) })
    const done = new Promise(resolve => child.on('close', code => resolve({ exitCode: code, signal: null })))
    return { done, collected: { stdout: reader('stdout'), stderr: reader('stderr') } }
  },
}) as unknown as SubprocessRuntime
describe('ticket directory check', () => {
  const signal = new AbortController().signal
  const env = () => gitEnv({ GIT_CONFIG_GLOBAL: join(dir, 'global'), GIT_CONFIG_NOSYSTEM: '1' })
  const git = (...args: string[]) => exec('git', args, { cwd: dir, env: env() })
  const check = (directory: string) => verifyDirectory(join(dir, directory), subprocess(join(dir, 'global')), signal)
  beforeEach(() => { writeFileSync(join(dir, 'global'), '[credential]\n\thelper = global-helper\n') })
  it('passes a directory whose repository adds no credentials, and one outside any repository', async () => {
    await git('init', '-q', 'repo')
    await expect(check('repo')).resolves.toBeUndefined()
    // When no config key matches at all, git config --get-regexp exits with status 1.
    writeFileSync(join(dir, 'global'), '')
    await expect(check('real')).resolves.toBeUndefined()
  })
  it('names the credential settings of the repository\'s own configuration', async () => {
    await git('init', '-q', 'repo')
    await git('-C', 'repo', 'config', 'http.https://github.com/.extraheader', 'AUTHORIZATION: basic x')
    await expect(check('repo')).rejects.toThrow('sets http.https://github.com/.extraheader')
  })
  it('fails when git cannot read the repository\'s configuration, instead of passing it', async () => {
    await git('init', '-q', 'repo')
    writeFileSync(join(dir, 'repo', '.git', 'config'), '[core\n')
    await expect(check('repo')).rejects.toThrow(/bad config/)
  })
  it('reports a failed command\'s exit status', async () => {
    const failing = [posixShell(), '-c', 'echo nope >&2; exit 3']
    const error = await runAsWorker(subprocess(join(dir, 'global')), failing, dir, signal).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(CliError)
    expect(error).toMatchObject({ message: 'nope', exitCode: 3 })
  })
})

describe('the repository the host\'s environment names', () => {
  it('is left alone by the tests\' git and named in no worker\'s environment, as when they run inside `git rebase --exec`', async () => {
    // A scratch repository stands for the one under test, which `git rebase --exec` names in GIT_DIR and GIT_WORK_TREE.
    await exec('git', ['init', '-q', 'scratch'], { cwd: dir, env: gitEnv() })
    const config = () => readFileSync(join(dir, 'scratch', '.git', 'config'), 'utf8')
    const before = config()
    vi.stubEnv('GIT_DIR', join(dir, 'scratch', '.git')); vi.stubEnv('GIT_WORK_TREE', join(dir, 'scratch'))
    // The operator's limit on git's search for a repository names none, and stays.
    vi.stubEnv('GIT_CEILING_DIRECTORIES', dir)
    try {
      // What the tests do: a repository of their own, checked as a ticket directory.
      await exec('git', ['init', '-q', 'repo'], { cwd: dir, env: gitEnv({ GIT_CONFIG_GLOBAL: join(dir, 'global'), GIT_CONFIG_NOSYSTEM: '1' }) })
      writeFileSync(join(dir, 'global'), '')
      await expect(verifyDirectory(join(dir, 'repo'), subprocess(join(dir, 'global')), new AbortController().signal)).resolves.toBeUndefined()
      expect(readdirSync(join(dir, 'repo'))).toContain('.git')
      expect(config()).toBe(before)
      // The worker environment, which workers' shells and the host's own commands get, names no repository.
      const env = workerEnv({ ...process.env, ...agentVariables(dir) })
      for (const name of GIT_LOCATION) expect(env, name).not.toHaveProperty(name)
      expect(env.GIT_CEILING_DIRECTORIES).toBe(dir)
    } finally { vi.unstubAllEnvs() }
  })
})
