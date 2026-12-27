#!/usr/bin/env node
/**
 * 共享 lib 的唯一部署入口。
 *
 * 为什么需要它：`vendor/superagent-general/lib` 是宿主直接加载的运行时产物。多张工单各自构建、
 * 各自复制过去时，最后复制的人决定线上代码（本单之前已记录三次互相覆盖）。这里把整段部署收进
 * 一个带锁的入口，并把每次部署的归属记进台账。
 *
 * 不变量（只在这里定义一次；AGENTS.md 与 prompts/work.md 指向本脚本，不复述）：
 * 1. 互斥：整段临界区（合流 → 构建 → 对齐共享 checkout → 安装 → 记账）由 proper-lockfile
 *    对 `<shared>/.git/superagent-deploy/deploy` 的锁保护（与 `src/app/runtime.ts` 锁 stateDir
 *    用的是同一个库）。第二个进程立刻失败并报出持有者（工单、提交、pid、开始时间）；
 *    持有者崩溃后，锁目录的 mtime 超过 stale 阈值即被下一次部署按 proper-lockfile 的
 *    stale 机制回收。
 * 2. 只从 main：锁内先把来源分支 ff-only 合入 main（来源落后或分叉时，先把 main merge 进
 *    来源分支，冲突就 abort 并拒绝），在 main 的 worktree 构建，安装前重读 main tip，
 *    构建提交必须等于它；main 在构建期间前进就拒绝并要求重建。main worktree 不干净时
 *    不合并、不构建。
 * 3. 归属：每次部署在台账追加一条（时间、工单、来源分支与提交、构建提交、逐文件哈希、
 *    index.js 哈希、pid）。安装前若 lib 与台账最后一条不一致（有人绕过入口覆盖过），
 *    报出差异并默认拒绝；只有显式 `--force` 才安装，并把被覆盖的内容记进台账。
 * 4. 共享 checkout 只承载 lib：共享 checkout 是 git 的主 worktree（`git-common-dir` 的上一级），
 *    但始终 detached，不承载 main 分支；main 的真实 worktree 是
 *    `vendor/superagent-wt/github-proxy`（`locate()` 按 `worktree list` 里的 `refs/heads/main`
 *    找，不按目录名猜）。安装时把它的 HEAD 对齐 main；有跟踪改动就拒绝，
 *    不覆盖别人的改动（`lib/` 被 gitignore，不算）。
 * 5. 来源必须有可部署内容：来源 worktree 就是共享 checkout、或来源是 detached HEAD 且与
 *    main 同 tip 时，拿锁之前就拒绝（否则只是把共享 lib 原样重装并触发一次无谓重载）。
 *
 * 用法：
 *   node scripts/deploy-lib.mjs deploy --ticket <工单> [--force]
 *   node scripts/deploy-lib.mjs status
 *
 * 退出码：0 成功或台账一致；1 拒绝或出错；2 另一个部署持有锁。
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import properLockfile from 'proper-lockfile'

const SCRIPT = fileURLToPath(import.meta.url)
/** 运行本脚本的 worktree 根目录（scripts/ 的上一级）。 */
const REPO = dirname(dirname(SCRIPT))
/** 锁超过这么久没有心跳就视为持有者已崩溃，可被回收；构建期间每 UPDATE_MS 刷新一次 mtime。 */
const STALE_MS = 120_000
const UPDATE_MS = 30_000
const CONTROL = 'superagent-deploy'
const LOCK_TARGET = 'deploy'
const HOLDER = 'holder.json'
const LEDGER = 'ledger.jsonl'

const WINDOWS = process.platform === 'win32'
const samePath = (a, b) => WINDOWS ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b)
/** 台账里的相对路径一律用 `/`，落地时再换成本平台分隔符。 */
const native = (rel) => rel.split('/').join(sep)
const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex').toUpperCase()

/** 可预期的拒绝：打印一句话，退出码 1，不打印堆栈。 */
class Refusal extends Error {}
function fail(message) {
  throw new Refusal(message)
}

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true })
  if (result.error) fail(`无法运行 git：${result.error.message}`)
  return result
}
/** 跑一条只读或必须成功的 git 命令，失败即拒绝；返回 trim 过的 stdout。 */
function mustGit(cwd, ...args) {
  const result = git(cwd, args)
  if (result.status !== 0) fail(`git ${args.join(' ')} 失败（${cwd}）：\n${(result.stderr || result.stdout).trim()}`)
  return result.stdout.trim()
}
function branchOf(cwd) {
  const result = git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  return result.status === 0 ? result.stdout.trim() : undefined
}
function isAncestor(cwd, ancestor, descendant) {
  const result = git(cwd, ['merge-base', '--is-ancestor', ancestor, descendant])
  if (result.status === 0) return true
  if (result.status === 1) return false
  fail(`git merge-base --is-ancestor 失败：${(result.stderr || result.stdout).trim()}`)
}
const short = (commit) => commit.slice(0, 7)

/** 递归列出目录下的文件，返回 `相对路径（/）→ SHA-256`，按路径排序。 */
function walk(dir, base = dir, files = {}) {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walk(full, base, files)
    else if (entry.isFile()) files[relative(base, full).split(sep).join('/')] = sha256(full)
  }
  return files
}
/** 一个 lib 目录的归属指纹：逐文件哈希加 index.js 哈希；目录不存在时为 null。 */
function hashLib(dir) {
  if (!existsSync(dir)) return null
  const files = walk(dir)
  return { files, index: files['index.js'] ?? null }
}

/** 台账/实际指纹之间的差异，一行一处；空数组表示一致。 */
function fingerprintDiff(expected, actual) {
  const want = expected?.files ?? {}
  const have = actual?.files ?? {}
  const rows = []
  for (const [file, hash] of Object.entries(want)) if (have[file] !== hash) rows.push(`${file}: 台账 ${hash} → 现在 ${have[file] ?? '缺失'}`)
  for (const file of Object.keys(have)) if (!(file in want)) rows.push(`${file}: 台账 无 → 现在 ${have[file]}`)
  return rows
}

function readLedger(file) {
  if (!existsSync(file)) return []
  const entries = []
  const lines = readFileSync(file, 'utf8').split(/\r?\n/)
  lines.forEach((line, index) => {
    if (!line.trim()) return
    try { entries.push(JSON.parse(line)) }
    catch (error) { fail(`台账 ${file} 第 ${index + 1} 行不是合法 JSON：${error.message}`) }
  })
  return entries
}
const entryLabel = (entry) => `工单 ${entry.ticket}，${entry.at}，构建 ${short(entry.build.commit)}，index.js ${entry.index}`

/**
 * 定位本仓库的布局：共享 checkout（git 的主 worktree，始终 detached，只承载 lib，不承载 main
 * 分支；main 的真实 worktree 是 `vendor/superagent-wt/github-proxy`）、main 的 worktree、本脚本
 * 所在的来源 worktree。main 按 `worktree list` 的 `refs/heads/main` 找，不按目录名猜。
 */
function locate() {
  const common = mustGit(REPO, 'rev-parse', '--path-format=absolute', '--git-common-dir')
  const shared = dirname(common)
  const source = mustGit(REPO, 'rev-parse', '--show-toplevel')
  const worktrees = []
  let current
  for (const line of mustGit(REPO, 'worktree', 'list', '--porcelain').split(/\r?\n/)) {
    if (line.startsWith('worktree ')) { current = { path: line.slice('worktree '.length) }; worktrees.push(current) }
    else if (line.startsWith('HEAD ') && current) current.head = line.slice('HEAD '.length)
    else if (line.startsWith('branch ') && current) current.branch = line.slice('branch '.length)
  }
  const main = worktrees.find(worktree => worktree.branch === 'refs/heads/main')
  if (!main) {
    // 清理构建目录后机器上可能一个 checkout main 的 worktree 都不剩；这里只给照着做就能恢复的命令，
    // 不自己建 worktree（自动兜底会在机器上遗留一个构建目录，正是要避免的那件事）。
    fail(
      '没有 checkout main 的 worktree，拒绝部署。\n'
      + '  补救：git worktree add C:/dsh-wt/main-deploy main\n'
      + `  （<路径> 换成任意目录即可，例如上面这个；部署完可以 git worktree remove 掉。）\n`
      + '  判据：本脚本按 worktree list 里的 refs/heads/main 找构建目录，不按目录名猜；'
      + '只有真正 checkout 了 main 分支的 worktree 才算（detached HEAD 不算，同名目录也不算）。',
    )
  }
  if (samePath(main.path, shared)) fail('共享 checkout 同时是 main 的 worktree：构建不能落在共享 checkout 里')
  const control = join(shared, '.git', CONTROL)
  return {
    shared, source, main: main.path, control,
    lockTarget: join(control, LOCK_TARGET),
    lockDir: join(control, `${LOCK_TARGET}.lock`),
    // 持有者信息放在锁目录之外：proper-lockfile 回收 stale 锁时要能直接 rmdir 空的锁目录。
    holderFile: join(control, HOLDER),
    ledger: join(control, LEDGER),
  }
}

/**
 * 拒绝没有可部署内容的来源：来源就是共享 checkout 时，构建的正是共享 lib 本身，装回去只会
 * 原样重装并触发一次无谓的 HMR 重载；来源是 detached HEAD 且与 main 同 tip 时也没有新内容。
 * 两者都在拿部署锁之前判断，不白占锁。`status` 不走这里，在共享 checkout 里仍可只读查看。
 */
function refuseEmptySource(paths) {
  const sourceTip = mustGit(paths.source, 'rev-parse', 'HEAD')
  if (samePath(paths.source, paths.shared)) {
    fail(`来源 worktree 就是共享 checkout（${paths.source}，${short(sourceTip)}）：部署只会把共享 lib 原样重装并触发无谓重载，请在工单 worktree 里部署`)
  }
  if (branchOf(paths.source)) return
  const mainTip = mustGit(paths.main, 'rev-parse', 'HEAD')
  if (sourceTip === mainTip) fail(`来源 worktree 是 detached HEAD（${paths.source}，${short(sourceTip)}）且与 main 同 tip（${short(mainTip)}）：没有可部署的新内容`)
}

function holderText(paths) {
  const rows = []
  try {
    const holder = JSON.parse(readFileSync(paths.holderFile, 'utf8'))
    rows.push(`  工单：${holder.ticket}`)
    rows.push(`  来源：${holder.sourceBranch}@${holder.sourceCommit ?? '?'}`)
    rows.push(`  pid：${holder.pid}`)
    rows.push(`  开始：${holder.startedAt}`)
  } catch {
    rows.push('  持有者信息缺失（holder.json 读不到）')
  }
  try { rows.push(`  锁目录 mtime：${statSync(paths.lockDir).mtime.toISOString()}`) } catch { /* 锁刚被释放 */ }
  return rows.join('\n')
}

/**
 * 取锁后执行 body；锁被占时打印持有者并以退出码 2 结束。
 * `realpath:false` 让锁目录固定为 `<target>.lock`：持有者检查与 stale 回收读的是同一个路径。
 */
async function withLock(paths, holder, body) {
  mkdirSync(paths.control, { recursive: true })
  if (!existsSync(paths.lockTarget)) writeFileSync(paths.lockTarget, '')
  let release
  try {
    release = await properLockfile.lock(paths.lockTarget, {
      realpath: false, stale: STALE_MS, update: UPDATE_MS, retries: 0,
      onCompromised: (error) => { console.error(`部署锁失效（被删除或替换）：${error.message}`); process.exit(1) },
    })
  } catch (error) {
    if (error?.code !== 'ELOCKED') throw error
    console.error('另一个部署正在运行，本进程未做任何改动：')
    console.error(holderText(paths))
    process.exitCode = 2
    return
  }
  try {
    writeFileSync(paths.holderFile, `${JSON.stringify(holder, null, 2)}\n`)
    await body()
  } finally {
    rmSync(paths.holderFile, { force: true })
    await release()
  }
}

/** 把来源分支合进 main：main 已前进时先把 main merge 进来源分支，再 ff-only 合入；不改写 main 历史。 */
function mergeIntoMain(paths) {
  const sourceBranch = branchOf(paths.source)
  const mainTip = mustGit(paths.main, 'rev-parse', 'HEAD')
  let sourceTip = mustGit(paths.source, 'rev-parse', 'HEAD')
  if (sourceTip === mainTip) return
  if (!isAncestor(paths.source, mainTip, sourceTip)) {
    if (!sourceBranch) fail(`来源 worktree 是 detached HEAD（${short(sourceTip)}），落后或分叉于 main：先切到分支再部署`)
    console.log(`来源分支落后或分叉于 main，先 merge main 进 ${sourceBranch}…`)
    const merged = git(paths.source, ['merge', '--no-edit', 'main'])
    if (merged.status !== 0) {
      git(paths.source, ['merge', '--abort'])
      fail(`来源分支合流 main 失败，已 abort（历史未改）：\n${(merged.stdout + merged.stderr).trim()}`)
    }
    sourceTip = mustGit(paths.source, 'rev-parse', 'HEAD')
  }
  console.log(`合流 ${sourceBranch ?? 'detached'}@${short(sourceTip)} → main ${short(mainTip)}（ff-only）…`)
  mustGit(paths.main, 'merge', '--ff-only', sourceBranch ?? sourceTip)
}

/**
 * 在 main 的 worktree 里跑 package.json 的 build。用项目声明的包管理器 pnpm，不用 `node --run`：
 * 路径含非 ASCII 字符时 `node --run` 找不到包里的 package.json（nodejs/node#58764）。
 */
function build(main) {
  console.log(`从 ${main} 构建（pnpm build）…`)
  const result = spawnSync(WINDOWS ? 'pnpm.cmd' : 'pnpm', ['build'], { cwd: main, stdio: 'inherit', windowsHide: true, shell: WINDOWS })
  if (result.error) fail(`无法运行构建：${result.error.message}`)
  if (result.status !== 0) fail(`构建失败（exit ${result.status}）：pnpm build 于 ${main}`)
}

/** 共享 checkout 只承载 lib：HEAD 对齐 main，有跟踪改动就拒绝。 */
function alignShared(paths, commit) {
  const dirty = mustGit(paths.shared, 'status', '--porcelain', '--untracked-files=no')
  if (dirty) {
    fail(
      `共享 checkout 有跟踪改动，拒绝覆盖别人的改动：\n${dirty}\n`
      + '  处理：共享 checkout 只承载 lib；不要在共享 checkout 并行改动/构建；改动放工单 worktree；'
      + '若是别人未收尾的改动先由所属工单收尾/暂存，不要覆盖/回滚别人的改动。',
    )
  }
  const head = mustGit(paths.shared, 'rev-parse', 'HEAD')
  if (head !== commit) {
    console.log(`对齐共享 checkout HEAD：${short(head)} → ${short(commit)}（detached）…`)
    mustGit(paths.shared, 'checkout', '--detach', '--quiet', commit)
  }
  const after = mustGit(paths.shared, 'rev-parse', 'HEAD')
  if (after !== commit) fail(`共享 checkout HEAD 对齐失败：${short(after)} ≠ ${short(commit)}`)
}

/** 把构建产物镜像进共享 lib：复制全部文件，删掉多出来的文件，不整目录删除（HMR 会丢监听）。 */
function installLib(from, to, shared) {
  // 删除/覆盖之前先核绝对路径：目标必须是共享 checkout 直接开出来的 lib/。
  if (basename(to) !== 'lib' || !samePath(dirname(to), shared)) fail(`安装目标不是共享 checkout 的 lib：${to}`)
  const wanted = walk(from)
  const existing = existsSync(to) ? walk(to) : {}
  for (const rel of Object.keys(wanted)) {
    const target = join(to, native(rel))
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(join(from, native(rel)), target)
  }
  for (const rel of Object.keys(existing)) if (!(rel in wanted)) rmSync(join(to, native(rel)), { force: true })
  pruneEmpty(to, to)
}
function pruneEmpty(dir, root) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) if (entry.isDirectory()) pruneEmpty(join(dir, entry.name), root)
  if (!samePath(dir, root) && readdirSync(dir).length === 0) rmSync(dir, { recursive: false })
}

function deploy(paths, ticket, force) {
  const mainBranch = branchOf(paths.main)
  if (mainBranch !== 'main') fail(`main 的 worktree（${paths.main}）不在 main 分支：当前 ${mainBranch ?? 'detached HEAD'}`)
  const mainDirty = mustGit(paths.main, 'status', '--porcelain')
  if (mainDirty) fail(`main 的 worktree 不干净，拒绝合并/构建：\n${mainDirty}`)
  const sourceDirty = mustGit(paths.source, 'status', '--porcelain', '--untracked-files=no')
  if (sourceDirty) fail(`来源 worktree 有未提交的跟踪改动，拒绝部署：\n${sourceDirty}`)

  mergeIntoMain(paths)
  const buildTip = mustGit(paths.main, 'rev-parse', 'HEAD')
  build(paths.main)
  const tipAfterBuild = mustGit(paths.main, 'rev-parse', 'HEAD')
  if (tipAfterBuild !== buildTip) {
    fail(`main 在构建期间前进（${short(buildTip)} → ${short(tipAfterBuild)}）：这份构建落后于 main，拒绝安装，请重新部署`)
  }
  const buildLib = join(paths.main, 'lib')
  if (!existsSync(join(buildLib, 'index.js'))) fail(`构建没有产出 ${join(buildLib, 'index.js')}`)

  alignShared(paths, buildTip)

  const sharedLib = join(paths.shared, 'lib')
  const current = hashLib(sharedLib)
  const entries = readLedger(paths.ledger)
  const last = entries.at(-1)
  let forced
  if (last) {
    const diff = fingerprintDiff(last, current)
    if (diff.length) {
      if (!force) {
        fail(`共享 lib 与台账最后一条不一致（有人绕过入口覆盖过），拒绝安装；确认要覆盖时加 --force：\n${diff.join('\n')}\n最后一条：${entryLabel(last)}`)
      }
      forced = { previous: { at: last.at, ticket: last.ticket, index: last.index, files: last.files }, diff }
    }
  } else if (current && Object.keys(current.files).length) {
    if (!force) {
      fail(`共享 lib 已存在但台账为空（来源不明），拒绝安装；确认要覆盖时加 --force：\n${fingerprintDiff({ files: {} }, current).join('\n')}`)
    }
    forced = { previous: null, diff: fingerprintDiff({ files: {} }, current) }
  }

  console.log(`安装 ${join(paths.main, 'lib')} → ${sharedLib} …`)
  installLib(buildLib, sharedLib, paths.shared)
  const installed = hashLib(sharedLib)
  const built = hashLib(buildLib)
  const mismatch = fingerprintDiff(built, installed)
  if (mismatch.length) fail(`安装后校验与构建产物不一致（共享 lib 已被改动，台账未写入）：\n${mismatch.join('\n')}`)

  const entry = {
    at: new Date().toISOString(),
    ticket,
    pid: process.pid,
    source: { branch: branchOf(paths.source) ?? '(detached)', commit: mustGit(paths.source, 'rev-parse', 'HEAD') },
    build: { commit: buildTip, worktree: paths.main },
    files: installed.files,
    index: installed.index,
    ...(forced ? { forced } : {}),
  }
  appendFileSync(paths.ledger, `${JSON.stringify(entry)}\n`)
  console.log(`已部署：工单 ${ticket}，构建 ${short(buildTip)}，index.js ${entry.index}，${Object.keys(installed.files).length} 个文件${forced ? '（--force 覆盖了台账外的内容，已记入台账）' : ''}`)
  console.log(`台账：${paths.ledger}`)
}

function status(paths) {
  const dirty = mustGit(paths.shared, 'status', '--porcelain', '--untracked-files=no')
  if (dirty) {
    console.log(`警告：共享 checkout 有跟踪改动，巡检应介入（${paths.shared}）`)
    console.log('  处理：共享 checkout 只承载 lib；不要在共享 checkout 并行改动/构建；改动放工单 worktree；若是别人未收尾的改动先由所属工单收尾/暂存，不要覆盖/回滚别人的改动。')
    console.log('  跟踪改动：')
    for (const line of dirty.split(/\r?\n/).filter(Boolean)) console.log(`    ${line}`)
    process.exitCode = 1
  }
  const entries = readLedger(paths.ledger)
  const current = hashLib(join(paths.shared, 'lib'))
  const describe = (fingerprint) => fingerprint ? `${Object.keys(fingerprint.files).length} 个文件，index.js ${fingerprint.index}` : '不存在'
  if (!entries.length) {
    console.log(`台账：空（${paths.ledger}）`)
    console.log(`当前 lib：${describe(current)}（${join(paths.shared, 'lib')}）`)
    process.exitCode = 1
    return
  }
  const last = entries.at(-1)
  const diff = fingerprintDiff(last, current)
  console.log(`台账最后一条（共 ${entries.length} 条，${paths.ledger}）：`)
  console.log(`  时间：${last.at}`)
  console.log(`  工单：${last.ticket}`)
  console.log(`  来源：${last.source.branch}@${last.source.commit}`)
  console.log(`  构建提交：${last.build.commit}（${last.build.worktree}）`)
  console.log(`  pid：${last.pid}`)
  console.log(`  index.js：${last.index}`)
  if (last.forced) console.log(`  这次是 --force 安装：覆盖 ${last.forced.diff.length} 处台账外内容`)
  if (diff.length) {
    console.log(`当前 lib：与台账不一致（${describe(current)}）`)
    for (const row of diff) console.log(`  ${row}`)
    process.exitCode = 1
  } else {
    console.log(`当前 lib：与台账一致（${describe(current)}）`)
  }
}

function parseArgs(argv) {
  const [command = 'deploy', ...rest] = argv
  const options = { force: false, ticket: undefined }
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index]
    if (arg === '--force') options.force = true
    else if (arg === '--ticket') options.ticket = rest[++index]
    else if (arg.startsWith('--ticket=')) options.ticket = arg.slice('--ticket='.length)
    else fail(`未知参数：${arg}`)
  }
  return { command, options }
}

async function main() {
  const { command, options } = parseArgs(process.argv.slice(2))
  const paths = locate()
  if (command === 'status') return status(paths)
  if (command !== 'deploy') fail(`未知子命令：${command}（可用：deploy、status）`)
  if (!options.ticket) fail('deploy 需要 --ticket <工单>')
  refuseEmptySource(paths)
  const holder = {
    ticket: options.ticket,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    sourceBranch: branchOf(paths.source) ?? '(detached)',
    sourceCommit: mustGit(paths.source, 'rev-parse', 'HEAD'),
    command: process.argv.slice(2).join(' '),
  }
  await withLock(paths, holder, () => deploy(paths, options.ticket, options.force))
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(SCRIPT)) {
  main().catch((error) => {
    console.error(error instanceof Refusal ? `拒绝：${error.message}` : error)
    process.exitCode = 1
  })
}
