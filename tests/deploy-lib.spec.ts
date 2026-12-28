/**
 * Tests for scripts/deploy-lib.mjs: the one entry point that deploys the shared lib.
 * Each test builds a throwaway repository with a detached primary checkout (the shared lib tree), a main worktree and a
 * feature worktree, and a fake `build` script, so no real lib is touched.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, relative, resolve, sep } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'

const ROOT = resolve(import.meta.dirname, '..')
const SCRIPT = join(ROOT, 'scripts', 'deploy-lib.mjs')

/** The fixture's build: writes a lib shaped by the built commit, can advance main or hold for a concurrent run. */
const FAKE_BUILD = `import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const tip = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
mkdirSync('lib', { recursive: true })
writeFileSync(join('lib', 'index.js'), '// built from ' + tip + '\\nexport const tip = ' + JSON.stringify(tip) + '\\n')
writeFileSync(join('lib', 'extra.js'), 'export const extra = 1\\n')
if (process.env.FAKE_BUILD_ADVANCE_MAIN) execFileSync('git', ['commit', '--allow-empty', '-m', 'advance during build'], { stdio: 'ignore' })
if (process.env.FAKE_BUILD_HOLD) {
  writeFileSync(process.env.FAKE_BUILD_STARTED, '')
  while (!existsSync(process.env.FAKE_BUILD_HOLD)) await new Promise(resolve => setTimeout(resolve, 50))
}
`

interface LedgerEntry {
  at: string
  ticket: string
  pid: number
  source: { branch: string; commit: string }
  build: { commit: string; worktree: string }
  files: Record<string, string>
  index: string
  forced?: { previous: { at: string; ticket: string; index: string; files: Record<string, string> } | null; diff: string[] }
}

let root: string
let repo: string
let origin: string
let mainWt: string
let srcWt: string
const children: ChildProcess[] = []

function sh(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed in ${cwd}:\n${result.stderr || result.stdout}`)
  return result.stdout.trim()
}
/** Independent oracle for the ledger: recursive relative path → SHA-256, the same shape the script records. */
function files(dir: string): Record<string, string> {
  const found: Record<string, string> = {}
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) found[relative(dir, full).split(sep).join('/')] = createHash('sha256').update(readFileSync(full)).digest('hex').toUpperCase()
    }
  }
  walk(dir)
  return found
}
const ledgerPath = () => join(repo, '.git', 'superagent-deploy', 'ledger.jsonl')
const ledger = (): LedgerEntry[] => existsSync(ledgerPath())
  ? readFileSync(ledgerPath(), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as LedgerEntry) : []
function runIn(cwd: string, script: string, args: string[] = ['deploy', '--ticket', 'ticket-1'], env: Record<string, string> = {}) {
  // One deploy exceeded 60 s in a fully loaded parallel run: the stale-lock test's run was killed at the old
  // 60_000 cap (status null), and the install test took 96.7 s in total (full-run-1.log, 2026-12-19).
  return spawnSync(process.execPath, [script, ...args],
    { cwd, encoding: 'utf8', timeout: 180_000, env: { ...process.env, PATH: `${join(root, 'bin')}${delimiter}${process.env.PATH}`, ...env } })
}
function run(args: string[] = ['deploy', '--ticket', 'ticket-1'], env: Record<string, string> = {}) {
  return runIn(srcWt, join(srcWt, 'scripts', 'deploy-lib.mjs'), args, env)
}
/**
 * Polls until the fixture reaches a state. Under a fully loaded parallel run the deploy's git and build steps take
 * tens of seconds before they touch the fixture: the lock test timed out after the old 15 s while its sibling tests
 * in the same file took 28-141 s, and one deploy alone took over 60 s (full-run-1.log, 2026-12-19). 120 s is that
 * measured floor with margin.
 */
async function waitFor(predicate: () => boolean, timeout = 120_000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeout) throw new Error('timed out waiting for the fixture')
    await new Promise(done => setTimeout(done, 50))
  }
}
/** A commit on the source branch, so the merge into main is not a no-op. */
function commitInSource(): void {
  writeFileSync(join(srcWt, 'work.txt'), 'work\n')
  sh(srcWt, 'add', 'work.txt')
  sh(srcWt, 'commit', '-qm', 'work')
}
/** Land the feature branch on origin/main the way a merged PR does: feature → main, then push. */
function mergeFeatureIntoOrigin(): void {
  sh(mainWt, 'merge', '--ff-only', 'feature')
  sh(mainWt, 'push', '-q', 'origin', 'main')
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'deploy lib '))
  repo = join(root, 'shared')
  origin = join(root, 'origin.git')
  mainWt = join(root, 'main-wt')
  srcWt = join(root, 'src-wt')
  mkdirSync(repo)
  sh(repo, 'init', '-q', '-b', 'main')
  sh(repo, 'config', 'user.email', 'deploy-lib@test.invalid')
  sh(repo, 'config', 'user.name', 'deploy-lib test')
  writeFileSync(join(repo, 'package.json'), `${JSON.stringify({ name: 'deploy-lib-fixture', private: true, scripts: { build: 'node build-fake.mjs' } }, null, 2)}\n`)
  writeFileSync(join(repo, 'build-fake.mjs'), FAKE_BUILD)
  writeFileSync(join(repo, '.gitignore'), 'lib/\n')
  writeFileSync(join(repo, 'README.md'), '# fixture\n')
  // The deploy script is tracked in every worktree, so deploying from the main worktree is a real case.
  mkdirSync(join(repo, 'scripts'))
  cpSync(SCRIPT, join(repo, 'scripts', 'deploy-lib.mjs'))
  sh(repo, 'add', '.')
  sh(repo, 'commit', '-qm', 'init')
  // A bare origin carries the remote main: the GitHub-shaped URL is rewritten to the local bare repo, so
  // fetch/push stay offline while the origin URL still names a GitHub repository for the gh gate.
  sh(root, 'init', '-q', '--bare', origin)
  sh(repo, 'remote', 'add', 'origin', 'https://github.com/acme/deploy-fixture.git')
  sh(repo, 'config', `url.file:///${origin.replaceAll('\\', '/')}/.insteadOf`, 'https://github.com/acme/deploy-fixture.git')
  sh(repo, 'push', '-q', 'origin', 'main')
  // The shared checkout stays detached; main lives in its own worktree, as on the real machine.
  sh(repo, 'checkout', '-q', '--detach')
  sh(repo, 'worktree', 'add', '-q', mainWt, 'main')
  sh(repo, 'worktree', 'add', '-q', '-b', 'feature', srcWt, 'main')
  // proper-lockfile resolves through this link, the way the real worktrees resolve it.
  symlinkSync(join(ROOT, 'node_modules'), join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
  // Stub package manager and gh keep each deploy fast, offline and independent of the machine: the package
  // manager only accepts `build`, and gh answers the merged-PR query from the environment.
  mkdirSync(join(root, 'bin'))
  if (process.platform === 'win32') {
    writeFileSync(join(root, 'bin', 'pnpm.cmd'), '@echo off\r\nif not "%1"=="build" exit /b 1\r\nnode build-fake.mjs\r\n')
    writeFileSync(join(root, 'bin', 'gh.cmd'), [
      '@echo off',
      'if not "%FAKE_GH_LOG%"=="" echo %* >>"%FAKE_GH_LOG%"',
      'if "%FAKE_GH_RESULT%"=="empty" goto empty',
      'if "%FAKE_GH_EXIT%"=="1" goto fail',
      'echo [{"number":7,"url":"https://github.com/acme/deploy-fixture/pull/7","mergedAt":"2026-01-01T00:00:00Z"}]',
      'exit /b 0',
      ':empty',
      'echo []',
      'exit /b 0',
      ':fail',
      'echo gh: not authenticated 1>&2',
      'exit /b 1',
      '',
    ].join('\r\n'))
  } else {
    writeFileSync(join(root, 'bin', 'pnpm'), '#!/bin/sh\n[ "$1" = build ] || exit 1\nexec node build-fake.mjs\n', { mode: 0o755 })
    writeFileSync(join(root, 'bin', 'gh'), [
      '#!/bin/sh',
      'if [ -n "$FAKE_GH_LOG" ]; then echo "$@" >> "$FAKE_GH_LOG"; fi',
      'if [ "$FAKE_GH_EXIT" = "1" ]; then echo "gh: not authenticated" >&2; exit 1; fi',
      'if [ "$FAKE_GH_RESULT" = "empty" ]; then echo "[]"; exit 0; fi',
      'echo \'[{"number":7,"url":"https://github.com/acme/deploy-fixture/pull/7","mergedAt":"2026-01-01T00:00:00Z"}]\'',
      '',
    ].join('\n'), { mode: 0o755 })
  }
})
/**
 * A loaded suite can make spawning git and the deploy script far slower than the 20 s default: in a fully loaded
 * parallel run the overwritten-lib test hit the old 120 s cap (`Test timed out in 120000ms`, reported as 141 s
 * including the teardown after it), while the other deploy-lib tests took 28-97 s (full-run-1.log, 2026-12-19).
 * The four-deploy test needs the most room, so 300 s covers it at that pace.
 */
const deployTest = (name: string, body: () => void | Promise<void>) => it(name, body, 300_000)

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue
    const closed = new Promise<void>(done => child.once('close', () => done()))
    // child.kill() ends only the deploy process: the build it runs through cmd.exe stays alive and keeps the
    // fixture directory open, which is what made rmSync fail with EPERM under load (full-run-1.log, 2026-12-19).
    // taskkill /T ends that tree as well; elsewhere kill() is the whole tree already.
    if (process.platform === 'win32' && child.pid) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    else child.kill()
    // A surviving grandchild can hold the inherited stdio open, so 'close' may never come: bound the wait.
    await Promise.race([closed, new Promise(done => setTimeout(done, 10_000))])
  }
  // As in tests/fixtures/host.ts:31-37, a teardown error must not hide the test's own failure, and rmSync retries
  // the short holds Windows puts on a directory whose processes just ended.
  try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) } catch { /* Windows still holds it; leave it behind. */ }
})

deployTest('installs the main build, and the ledger matches the installed files', () => {
  commitInSource()
  mergeFeatureIntoOrigin()
  const ghLog = join(root, 'gh-args.txt')
  const result = run(['deploy', '--ticket', 'ticket-1'], { FAKE_GH_LOG: ghLog })
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout).toContain('已部署')
  // The feature source is deployed only after the merged-PR gate found its PR on the remote.
  expect(result.stdout).toContain('来源分支 feature 已合并')
  const ghArgs = readFileSync(ghLog, 'utf8')
  expect(ghArgs).toContain('pr list')
  expect(ghArgs).toContain('--repo acme/deploy-fixture')
  expect(ghArgs).toContain('--head feature')
  expect(ghArgs).toContain('--state merged')
  const entries = ledger()
  expect(entries).toHaveLength(1)
  const entry = entries[0]!
  expect(entry.ticket).toBe('ticket-1')
  expect(entry.build.commit).toBe(sh(repo, 'rev-parse', 'main'))
  expect(entry.build.commit).toBe(sh(repo, 'rev-parse', 'origin/main'))
  const built = files(join(mainWt, 'lib'))
  expect(entry.files).toEqual(built)
  expect(entry.index).toBe(built['index.js'])
  expect(files(join(repo, 'lib'))).toEqual(built)
  // The shared checkout is detached at the built commit.
  expect(sh(repo, 'rev-parse', 'HEAD')).toBe(entry.build.commit)
  expect(sh(repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD')
  const checked = run(['status'])
  expect(checked.status, checked.stderr).toBe(0)
  expect(checked.stdout).toContain('与台账一致')
})

deployTest('status warns and exits non-zero when shared checkout has tracked dirty changes', () => {
  commitInSource()
  mergeFeatureIntoOrigin()
  expect(run().status).toBe(0)
  // Dirty a tracked file in the shared checkout (lib/ is gitignored, so touch a tracked file).
  writeFileSync(join(repo, 'README.md'), 'dirty\n')
  const checked = run(['status'])
  expect(checked.status, checked.stderr).toBe(1)
  expect(checked.stdout).toContain('警告：共享 checkout 有跟踪改动')
  expect(checked.stdout).toContain(repo)
  expect(checked.stdout).toContain('README.md')
  expect(checked.stdout).toContain('共享 checkout 只承载 lib')
  expect(checked.stdout).toContain('不要覆盖/回滚别人的改动')
  // The ledger report is still printed (the dirty warning does not replace it).
  expect(checked.stdout).toContain('台账最后一条')
})

deployTest('refuses a second deployment while one holds the lock, and reports the holder', async () => {
  commitInSource()
  mergeFeatureIntoOrigin()
  const started = join(root, 'build-started')
  const release = join(root, 'release-build')
  const child = spawn(process.execPath, [join(srcWt, 'scripts', 'deploy-lib.mjs'), 'deploy', '--ticket', 'ticket-1'], {
    cwd: srcWt, stdio: ['ignore', 'pipe', 'pipe'],
    // The stubs on root/bin must reach this child too: the feature source needs the fake gh, and builds use the fake pnpm.
    env: { ...process.env, PATH: `${join(root, 'bin')}${delimiter}${process.env.PATH}`, FAKE_BUILD_HOLD: release, FAKE_BUILD_STARTED: started },
  })
  children.push(child)
  const output: string[] = []
  child.stdout!.on('data', chunk => output.push(String(chunk)))
  child.stderr!.on('data', chunk => output.push(String(chunk)))
  const finished = new Promise<number | null>(done => child.on('close', code => done(code)))
  await waitFor(() => existsSync(started))
  const second = run()
  expect(second.status).toBe(2)
  expect(second.stderr).toContain('另一个部署正在运行')
  expect(second.stderr).toContain('ticket-1')
  expect(second.stderr).toMatch(/pid：\d+/)
  expect(second.stderr).toMatch(/开始：\d{4}-\d{2}-\d{2}T/)
  writeFileSync(release, '')
  expect(await finished, output.join('')).toBe(0)
})

deployTest('reclaims a stale lock left by a crashed holder', () => {
  const control = join(repo, '.git', 'superagent-deploy')
  mkdirSync(control, { recursive: true })
  writeFileSync(join(control, 'deploy'), '')
  const lockDir = join(control, 'deploy.lock')
  mkdirSync(lockDir)
  writeFileSync(join(control, 'holder.json'), `${JSON.stringify({ ticket: 'crashed', pid: 999_999, startedAt: '2026-01-01T00:00:00.000Z' })}\n`)
  const old = (Date.now() - 10 * 60_000) / 1000
  utimesSync(lockDir, old, old)
  commitInSource()
  mergeFeatureIntoOrigin()
  const result = run()
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout).toContain('已部署')
  expect(existsSync(lockDir)).toBe(false)
  expect(ledger()).toHaveLength(1)
})

deployTest('refuses to deploy from the shared checkout itself, before taking the lock', () => {
  const result = runIn(repo, join(repo, 'scripts', 'deploy-lib.mjs'))
  expect(result.status, result.stderr).toBe(1)
  expect(result.stderr).toContain('来源 worktree 就是共享 checkout')
  expect(result.stderr).toContain(sh(repo, 'rev-parse', '--short=7', 'HEAD'))
  expect(ledger()).toEqual([])
  expect(existsSync(join(repo, 'lib'))).toBe(false)
  // No lock directory either: the refusal happens before withLock.
  expect(existsSync(join(repo, '.git', 'superagent-deploy'))).toBe(false)
})

deployTest('refuses a detached source at the main tip, before taking the lock', () => {
  sh(srcWt, 'checkout', '-q', '--detach')
  const result = run()
  expect(result.status, result.stderr).toBe(1)
  expect(result.stderr).toContain('detached HEAD')
  expect(result.stderr).toContain('与 main 同 tip')
  expect(ledger()).toEqual([])
  expect(existsSync(join(repo, 'lib'))).toBe(false)
  expect(existsSync(join(repo, '.git', 'superagent-deploy'))).toBe(false)
})

deployTest('refuses a detached source ahead of main, before taking the lock, and points at the PR path', () => {
  commitInSource()
  sh(srcWt, 'checkout', '-q', '--detach')
  const result = run()
  expect(result.status, result.stderr).toBe(1)
  expect(result.stderr).toContain('detached HEAD')
  expect(result.stderr).toContain('无法证明改动已经 PR 合并')
  expect(ledger()).toEqual([])
  expect(existsSync(join(repo, 'lib'))).toBe(false)
  expect(existsSync(join(repo, '.git', 'superagent-deploy'))).toBe(false)
})

/**
 * A machine can end up with no worktree on main at all (the build directory gets cleaned up), and the next deploy
 * would then be refused for good. The refusal therefore has to name the one command that restores the layout and the
 * rule the lookup follows, so it is recoverable without reading the script.
 */
deployTest('refuses when no worktree has main checked out, and names the command that restores one', () => {
  sh(mainWt, 'checkout', '-q', '--detach')
  const result = run()
  expect(result.status, result.stderr).toBe(1)
  expect(result.stderr).toContain('没有 checkout main 的 worktree')
  // The exact recovery command, and the rule behind the lookup (`refs/heads/main`, not a directory name).
  expect(result.stderr).toContain('git worktree add C:/dsh-wt/main-deploy main')
  expect(result.stderr).toContain('refs/heads/main')
  // The hint is advice only: no worktree is created behind the user's back, and no branch is checked out again.
  expect(sh(mainWt, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD')
  expect(sh(repo, 'worktree', 'list', '--porcelain').split('\n').filter(line => line === 'branch refs/heads/main')).toEqual([])
  // Nothing was deployed: no ledger, no shared lib, and no lock directory either (locate() refuses before withLock).
  expect(ledger()).toEqual([])
  expect(existsSync(join(repo, 'lib'))).toBe(false)
  expect(existsSync(join(repo, '.git', 'superagent-deploy'))).toBe(false)
})

deployTest('refuses to build when the main worktree is dirty', () => {
  writeFileSync(join(mainWt, 'README.md'), 'dirty\n')
  const result = run()
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('main 的 worktree 不干净')
})

deployTest('refuses deploy when shared checkout has tracked dirty changes, with recovery guidance', () => {
  commitInSource()
  mergeFeatureIntoOrigin()
  writeFileSync(join(repo, 'README.md'), 'dirty\n')
  const result = run()
  expect(result.status, result.stderr).toBe(1)
  expect(result.stderr).toContain('共享 checkout 有跟踪改动，拒绝覆盖别人的改动')
  expect(result.stderr).toContain('README.md')
  expect(result.stderr).toContain('共享 checkout 只承载 lib')
  expect(result.stderr).toContain('不要覆盖/回滚别人的改动')
  expect(result.stderr).toContain('改动放工单 worktree')
  // Nothing was installed and no ledger entry was written.
  expect(ledger()).toEqual([])
  expect(existsSync(join(repo, 'lib'))).toBe(false)
})

deployTest('refuses a build that main moved past', () => {
  commitInSource()
  mergeFeatureIntoOrigin()
  const result = run(['deploy', '--ticket', 'ticket-1'], { FAKE_BUILD_ADVANCE_MAIN: '1' })
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('main 在构建期间前进')
  expect(ledger()).toEqual([])
  expect(existsSync(join(repo, 'lib'))).toBe(false)
})

deployTest('detects a lib overwritten outside the entry point, and only --force overrides it, recorded in the ledger', () => {
  commitInSource()
  mergeFeatureIntoOrigin()
  expect(run().status).toBe(0)
  const indexPath = join(repo, 'lib', 'index.js')
  writeFileSync(indexPath, 'bypass\n')
  const refused = run()
  expect(refused.status).toBe(1)
  expect(refused.stderr).toContain('有人绕过入口覆盖过')
  expect(refused.stderr).toContain('index.js: 台账')
  expect(readFileSync(indexPath, 'utf8')).toBe('bypass\n')
  const forced = run(['deploy', '--ticket', 'ticket-2', '--force'])
  expect(forced.status, forced.stderr).toBe(0)
  const entries = ledger()
  expect(entries).toHaveLength(2)
  expect(entries[1]!.forced?.previous?.ticket).toBe('ticket-1')
  expect(entries[1]!.forced?.diff.join('\n')).toContain('index.js')
  expect(files(join(repo, 'lib'))).toEqual(files(join(mainWt, 'lib')))
  expect(run(['status']).status).toBe(0)
})

deployTest('refuses a local main ahead of origin/main, and names the PR workflow that fixes it', () => {
  writeFileSync(join(mainWt, 'local-only.txt'), 'local\n')
  sh(mainWt, 'add', 'local-only.txt')
  sh(mainWt, 'commit', '-qm', 'local only')
  const result = run()
  expect(result.status, result.stderr).toBe(1)
  expect(result.stderr).toContain('领先或分叉于 origin/main')
  expect(result.stderr).toContain('本地 main 不得含未进入 origin/main 的提交')
  expect(result.stderr).toContain('git fetch origin && git merge --ff-only origin/main')
  expect(ledger()).toEqual([])
  expect(existsSync(join(repo, 'lib'))).toBe(false)
})

deployTest('fast-forwards a local main behind origin/main before building', () => {
  commitInSource()
  mergeFeatureIntoOrigin()
  // Roll the local branch back: origin/main is ahead now, and the deploy must align before building.
  sh(mainWt, 'reset', '--hard', 'HEAD~1')
  const result = run()
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout).toContain('对齐本地 main → origin/main')
  expect(sh(mainWt, 'rev-parse', 'HEAD')).toBe(sh(repo, 'rev-parse', 'origin/main'))
  expect(ledger()[0]!.build.commit).toBe(sh(repo, 'rev-parse', 'origin/main'))
})

deployTest('refuses a feature branch with commits not in origin/main, even when gh reports a merged PR', () => {
  commitInSource()
  const result = run()
  expect(result.status, result.stderr).toBe(1)
  expect(result.stderr).toContain('有未进入 origin/main')
  expect(result.stderr).toContain('git fetch origin && git merge --ff-only origin/main')
  expect(ledger()).toEqual([])
  expect(existsSync(join(repo, 'lib'))).toBe(false)
})

deployTest('refuses a feature branch whose commits are in origin/main but has no merged PR on the remote', () => {
  commitInSource()
  mergeFeatureIntoOrigin()
  const result = run(['deploy', '--ticket', 'ticket-1'], { FAKE_GH_RESULT: 'empty' })
  expect(result.status, result.stderr).toBe(1)
  expect(result.stderr).toContain('没有已合并的 PR')
  expect(result.stderr).toContain('acme/deploy-fixture')
  expect(ledger()).toEqual([])
  expect(existsSync(join(repo, 'lib'))).toBe(false)
})

deployTest('refuses when gh fails, instead of treating the merge as proved', () => {
  commitInSource()
  mergeFeatureIntoOrigin()
  const result = run(['deploy', '--ticket', 'ticket-1'], { FAKE_GH_EXIT: '1' })
  expect(result.status, result.stderr).toBe(1)
  expect(result.stderr).toContain('gh pr list 失败')
  expect(result.stderr).toContain('gh: not authenticated')
  expect(ledger()).toEqual([])
  expect(existsSync(join(repo, 'lib'))).toBe(false)
})

deployTest('builds directly from the main worktree, without asking gh for a PR', () => {
  const ghLog = join(root, 'gh-args.txt')
  const result = runIn(mainWt, join(mainWt, 'scripts', 'deploy-lib.mjs'), ['deploy', '--ticket', 'ticket-1'], { FAKE_GH_LOG: ghLog })
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout).toContain('来源 worktree 在 main 分支')
  expect(existsSync(ghLog)).toBe(false)
  expect(ledger()).toHaveLength(1)
  expect(ledger()[0]!.source.branch).toBe('main')
  expect(ledger()[0]!.build.commit).toBe(sh(repo, 'rev-parse', 'origin/main'))
})
