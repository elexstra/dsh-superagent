/**
 * Read-only architecture health of the running installation: how big its modules are, how much of them is the same
 * export written twice, whether the maintenance round and the event loop stall, how many subscribed threads poll
 * without anything new, and whether the source only ever grows.
 *
 * Every reading is deterministic and bounded: it walks a capped file list, reads at most a capped number of bytes,
 * yields between files, and never calls a model. It reads files only through the injectable `ArchFileAccess` seam
 * (the inspector's `FileAccess` style) and the Store's thread table, so a test runs it on a virtual tree while a real
 * round reads the deployment's own source and the first-party plugins mounted in the installed profile.
 *
 * The file half is a weekly snapshot kept in KV: one full scan per week, and every day in between reads that snapshot
 * with its age. A metric with no source or no reading stays absent - a missing reading is never written as 0.
 */
import { readFileSync, statSync } from 'node:fs'
import { readFile, readdir, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import type { Thread } from '../core/index.ts'
import type { Store } from '../app/store.ts'
import { KV, type ArchitectureSnapshot } from '../kv.ts'
import type { FileAccess } from './inspector.ts'
import { eachYielding } from './scheduling.ts'
import { percentile } from './summary.ts'
import { ARCH_DUPLICATE_MIN_LINES, ARCH_IDLE_THREAD_WINDOW_MS, ARCH_LAG_SAMPLES, ARCH_LARGE_MODULE_LINES,
  ARCH_SCAN_MAX_FILES, ARCH_SCAN_MAX_FILE_BYTES, ARCH_SCAN_MAX_TOTAL_BYTES, ARCH_SNAPSHOT_STALE_MS,
  ARCH_SNAPSHOT_TTL_MS } from './thresholds.ts'
import type { MetricName } from './telemetry.ts'

/** The file seam the scan reads: text, listing and size. Tests inject a virtual tree; the defaults read the machine. */
export type ArchFileAccess = Pick<FileAccess, 'read' | 'list' | 'size'>

/** Source extensions the scan counts: shipped code, not declarations or minified bundles. */
const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.js', '.mjs', '.cjs'] as const
const isSource = (path: string): boolean => SOURCE_EXTENSIONS.some(extension => path.endsWith(extension))
  && !path.endsWith('.d.ts') && !path.endsWith('.min.js')

/**
 * A bounded listing of one root, first-party only.
 *
 * Inside a `node_modules` directory only `@local` is ours: those are the mounted bundle packages, while the pnpm
 * virtual store (`.pnpm`) and a package's own nested `node_modules` are dependencies of dependencies - third-party
 * code we do not optimize and cannot name as a proposal's target. A junction (`@local/x` points at its bundle) is
 * followed by its real path and remembered, so the same copy is never counted twice. A package directory that ships
 * both `src` and build output (`lib` / `dist`) is walked at its source only: the output is a generated copy, and the
 * largest of it can exceed the per-file cap and truncate every scan. A package that ships only `lib` has no source to
 * prefer, so `lib` is scanned - that is an installed plugin's published code. The walk stops at `maxFiles` source
 * files and at a fixed number of directory entries, so the listing is as bounded as the scan that consumes it.
 */
export async function listSourceFiles(dir: string, maxFiles = ARCH_SCAN_MAX_FILES): Promise<string[]> {
  const found: string[] = []
  const visited = new Set<string>()
  const pending: { path: string; dependency: boolean }[] = [{ path: dir, dependency: false }]
  let entriesSeen = 0
  const maxEntries = ARCH_SCAN_MAX_FILES * 4
  while (pending.length && found.length < maxFiles && entriesSeen < maxEntries) {
    const { path, dependency } = pending.shift()!
    let real: string
    try { real = await realpath(path) } catch { continue }
    if (visited.has(real)) continue
    visited.add(real)
    let entries
    try { entries = await readdir(real, { withFileTypes: true }) } catch { continue }
    entriesSeen += entries.length
    // Both names next to each other mark a package that keeps source and generated output together: prefer the source.
    const shipsSource = entries.some(entry => entry.name === 'src' && (entry.isDirectory() || entry.isSymbolicLink()))
    for (const entry of entries) {
      const child = join(real, entry.name)
      // A junction reports as a link, not as a directory: both are walked, and `realpath` above settles what is real.
      if (entry.isDirectory() || entry.isSymbolicLink()) {
        if (shipsSource && (entry.name === 'lib' || entry.name === 'dist')) continue
        if (entry.name === 'node_modules') {
          if (!dependency) pending.push({ path: join(child, '@local'), dependency: true })
          continue
        }
        if (entry.name === '.pnpm' || entry.name === '.git') continue
        pending.push({ path: child, dependency })
      } else if (entry.isFile() && isSource(child)) found.push(child)
    }
  }
  return found
}

const realFiles: ArchFileAccess = {
  read: async path => {
    try { return await readFile(path, 'utf8') } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
  },
  list: listSourceFiles,
  size: async path => {
    try { return (await stat(path)).size } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0; throw error }
  },
}
/** The seam with each missing part defaulted to the real machine, exactly as the inspector resolves its own. */
const filesOf = (files?: Partial<ArchFileAccess>): ArchFileAccess => ({ read: files?.read ?? realFiles.read,
  list: files?.list ?? realFiles.list, size: files?.size ?? realFiles.size })

/** What the scan may read besides files: where to scan, the thread snapshot and the round's timing. */
export interface ArchSources {
  /** File access; absent reads the real machine. */
  files?: Partial<ArchFileAccess>
  /** The running deployment's own source root to scan; absent skips that source. */
  sourceDir?: string
  /** The installed profile whose plugin packages are scanned; absent skips that source. */
  pluginDir?: string
  /** The Store's thread table: a subscribed thread with no recent trigger is wasted polling. */
  threads?: readonly Pick<Thread, 'lastAt' | 'subscriptions'>[]
  /** The latest completed maintenance round's duration; absent leaves the hot-path reading out. */
  roundMs?: number
  /** Event-loop delay samples in ms; absent samples a few immediates on the real loop. */
  lagSamples?: readonly number[]
  /** The clock the weekly gate reads; defaults to the wall clock. */
  now?: Date
}

/** Lines of a text, ignoring the empty tail a trailing newline leaves. */
function lineCount(text: string): number {
  const lines = text.split(/\r?\n/)
  return lines.length - (lines.at(-1) === '' ? 1 : 0)
}

/**
 * One file's line count read synchronously, bounded by the scan's per-file cap:
 * - a number when it was read (0 when the file does not exist: a gone module is under every line);
 * - undefined when it could not be read (another I/O error, or a file past the cap the scan would skip too).
 * That is what the RSI liveness gate needs: a missing module is a definite "no longer over the line", an unreadable
 * one is no reading at all and must never be read as either.
 */
function linesAt(file: string): number | undefined {
  let size: number
  try { size = statSync(file).size } catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 0 : undefined }
  if (size > ARCH_SCAN_MAX_FILE_BYTES) return undefined
  try { return lineCount(readFileSync(file, 'utf8')) } catch { return undefined }
}

/**
 * A module's current line count for the live recheck of a weekly arch path, read synchronously because the RSI
 * liveness gate is called from the synchronous `reconcileStale` too. An absolute path is read as it is; a relative one
 * (an old snapshot may store it that way) is tried first as given, then under each of the roots the scan reads, so a
 * stored `src/x.ts` resolves against the deployment instead of the process directory alone.
 */
export function liveModuleLines(path: string, roots: readonly string[] = []): number | undefined {
  if (isAbsolute(path)) return linesAt(path)
  let missing = false
  for (const candidate of [path, ...roots.map(root => join(root, path))]) {
    const lines = linesAt(candidate)
    if (lines === undefined) continue
    if (lines > 0) return lines
    missing = true
  }
  return missing ? 0 : undefined
}

/** The start of an exported declaration and the name it binds. */
const EXPORT_START = /^export\s+(?:default\s+)?(?:async\s+)?(?:function\*?|const|let|var|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/
/** One exported declaration of a file: its name and a body normalized for comparison. */
interface ExportBody { name: string; body: string; lines: number }

/**
 * A body normalized for duplicate comparison: trimmed lines, blank and comment-only lines dropped, inner whitespace
 * collapsed. Two bodies that differ only in indentation or comments are the same implementation. A line starting with
 * `*` is dropped only inside a block comment: outside one it is real code (a wrapped expression), and dropping it would
 * make two different implementations look the same.
 */
function normalizeBody(lines: readonly string[]): { body: string; lines: number } {
  const kept: string[] = []
  let inBlock = false
  for (const raw of lines) {
    const line = raw.trim()
    if (inBlock) { if (line.includes('*/')) inBlock = false; continue }
    if (line === '' || line.startsWith('//')) continue
    if (line.startsWith('/*')) { if (!line.includes('*/')) inBlock = true; continue }
    kept.push(line.replace(/\s+/g, ' '))
  }
  return { body: kept.join('\n'), lines: kept.length }
}

/** Every export of one file, split at top-level export starts and normalized for duplicate comparison. */
function exportsOf(text: string): ExportBody[] {
  const lines = text.split(/\r?\n/)
  const found: ExportBody[] = []
  let current: { name: string; from: number } | undefined
  const flush = (to: number): void => {
    if (!current) return
    const normalized = normalizeBody(lines.slice(current.from, to))
    if (normalized.lines) found.push({ name: current.name, ...normalized })
    current = undefined
  }
  for (let index = 0; index < lines.length; index++) {
    const name = EXPORT_START.exec(lines[index]!)?.[1]
    if (!name) continue
    flush(index)
    current = { name, from: index }
  }
  flush(lines.length)
  return found
}

/** What one bounded scan measured: module size, duplicate groups and the sample group that names real files. */
export interface ArchScan {
  /** Source files actually read (never more than `ARCH_SCAN_MAX_FILES`). */
  files: number
  lines: number
  maxModuleLines: number
  largestModule?: string
  largeModules: number
  duplicateGroups: number
  duplicateSample?: NonNullable<ArchitectureSnapshot['duplicateSample']>
  /** Files an I/O error kept from being read: they are missing from the totals, so those are a lower bound. */
  unreadable: number
  /** A cap (or an unreadable file) stopped the scan, so the totals are a lower bound. */
  truncated?: boolean
}

/** Whether `path` lies at or under `root`, compared by whole path segments (`a/bc` is not under `a/b`). */
function under(path: string, root: string): boolean {
  const rest = relative(root, path)
  return rest === '' || (rest !== '..' && !rest.startsWith(`..${sep}`) && !isAbsolute(rest))
}

/**
 * One root's bounded scan: at most `ARCH_SCAN_MAX_FILES` source files, `ARCH_SCAN_MAX_FILE_BYTES` each and
 * `ARCH_SCAN_MAX_TOTAL_BYTES` overall. `own` names the deployment root of the source root when this is the plugin
 * root: the installed profile mounts the deployment repository itself as an `@local` package, so files of it outside
 * the source root (tests, scripts) are not plugin code. The repository is measured once, by the source root.
 */
async function scanRoot(root: string, files: ArchFileAccess, seen: Set<string>, own?: { source: string; deployment: string }): Promise<ArchScan | undefined> {
  const listed = [...new Set((await files.list(root)).filter(isSource))]
    .filter(path => own === undefined || !under(path, own.deployment) || under(path, own.source))
    .sort()
  const bounded = listed.slice(0, ARCH_SCAN_MAX_FILES)
  let truncated = listed.length > bounded.length
  let scanned = 0, lines = 0, bytes = 0, maxModuleLines = 0, largeModules = 0, unreadable = 0
  let largestModule: string | undefined
  // name -> normalized body -> the files it appears in: a group spanning two files is a duplicated implementation.
  const groups = new Map<string, Map<string, Set<string>>>()
  await eachYielding(bounded, 20, async path => {
    if (seen.has(path)) return
    if (bytes >= ARCH_SCAN_MAX_TOTAL_BYTES) { truncated = true; return }
    seen.add(path)
    let size: number
    try { size = await files.size(path) } catch { unreadable += 1; truncated = true; return }
    if (!size) return
    if (size > ARCH_SCAN_MAX_FILE_BYTES) { truncated = true; return }
    if (bytes + size > ARCH_SCAN_MAX_TOTAL_BYTES) { truncated = true; return }
    let text: string | undefined
    try { text = await files.read(path) } catch { unreadable += 1; truncated = true; return }
    if (text === undefined) return
    bytes += size
    scanned += 1
    const count = lineCount(text)
    lines += count
    if (count > maxModuleLines) { maxModuleLines = count; largestModule = path }
    if (count >= ARCH_LARGE_MODULE_LINES) largeModules += 1
    for (const item of exportsOf(text)) {
      if (item.lines < ARCH_DUPLICATE_MIN_LINES) continue
      const bodies = groups.get(item.name) ?? new Map<string, Set<string>>()
      bodies.set(item.body, (bodies.get(item.body) ?? new Set<string>()).add(path))
      groups.set(item.name, bodies)
    }
  })
  if (!scanned) return undefined
  let duplicateGroups = 0
  let duplicateSample: ArchScan['duplicateSample']
  for (const name of [...groups.keys()].sort()) {
    const bodies = groups.get(name)!
    for (const body of [...bodies.keys()].sort()) {
      const holders = [...bodies.get(body)!].sort()
      if (holders.length < 2) continue
      duplicateGroups += 1
      duplicateSample ??= { name, files: holders.slice(0, 3), lines: body.split('\n').length }
    }
  }
  return { files: scanned, lines, maxModuleLines, ...largestModule === undefined ? {} : { largestModule }, largeModules,
    duplicateGroups, unreadable, ...duplicateSample === undefined ? {} : { duplicateSample }, ...truncated ? { truncated: true } : {} }
}

/**
 * One bounded scan of the given roots. Each root gets its own caps, so a root that fills its budget can never squeeze
 * another root to zero readings, and a file reached through two roots (a plugin junction into the deployment) is read
 * once. The plugin root never counts the deployment repository outside the source root again (see `scanRoot`).
 * Returns undefined when the roots hold no readable source at all, so no snapshot is written from nothing.
 */
export async function scanArchitecture(dirs: { sourceDir?: string; pluginDir?: string }, files: ArchFileAccess = realFiles): Promise<ArchScan | undefined> {
  const own = dirs.sourceDir === undefined ? undefined : { source: dirs.sourceDir, deployment: dirname(dirs.sourceDir) }
  const roots: { path: string; own?: typeof own }[] = []
  if (dirs.sourceDir !== undefined) roots.push({ path: dirs.sourceDir })
  if (dirs.pluginDir !== undefined) roots.push({ path: dirs.pluginDir, ...own === undefined ? {} : { own } })
  if (!roots.length) return undefined
  const seen = new Set<string>()
  const scans: ArchScan[] = []
  for (const root of roots) {
    const scan = await scanRoot(root.path, files, seen, root.own)
    if (scan) scans.push(scan)
  }
  if (!scans.length) return undefined
  const largest = scans.reduce((best, scan) => scan.maxModuleLines > best.maxModuleLines ? scan : best)
  const sample = scans.find(scan => scan.duplicateSample !== undefined)?.duplicateSample
  return {
    files: scans.reduce((sum, scan) => sum + scan.files, 0),
    lines: scans.reduce((sum, scan) => sum + scan.lines, 0),
    maxModuleLines: largest.maxModuleLines,
    ...largest.largestModule === undefined ? {} : { largestModule: largest.largestModule },
    largeModules: scans.reduce((sum, scan) => sum + scan.largeModules, 0),
    duplicateGroups: scans.reduce((sum, scan) => sum + scan.duplicateGroups, 0),
    unreadable: scans.reduce((sum, scan) => sum + scan.unreadable, 0),
    ...sample === undefined ? {} : { duplicateSample: sample },
    ...scans.some(scan => scan.truncated) ? { truncated: true } : {},
  }
}

/** Push-driven and internal sources that `pollThreads` (`src/sources/poll.ts`) never polls. */
const NON_POLLED_SOURCES: ReadonlySet<string> = new Set(['session', 'maintenance', 'contract'])

function isPolledThread(thread: Pick<Thread, 'lastAt' | 'subscriptions'> & Partial<Pick<Thread, 'key' | 'ref'>>): boolean {
  const source = thread.ref?.source ?? (thread.key?.includes(':') ? thread.key.slice(0, thread.key.indexOf(':')) : undefined)
  return source === undefined || !NON_POLLED_SOURCES.has(source)
}

/** Subscribed threads from polled sources whose newest trigger is older than the poll window, or that never had one: the polling is idle. */
export function idlePolledThreads(threads: readonly (Pick<Thread, 'lastAt' | 'subscriptions'> & Partial<Pick<Thread, 'key' | 'ref'>>)[], now: Date): number {
  const since = now.getTime() - ARCH_IDLE_THREAD_WINDOW_MS
  return threads.filter(thread => thread.subscriptions.length > 0 && isPolledThread(thread)
    && (thread.lastAt === undefined || Date.parse(thread.lastAt) < since)).length
}

/**
 * Event-loop delay samples: the time a queued immediate takes to run, which is the loop's queueing delay between two
 * turns. A long round that blocks the loop shows up here as a high P90.
 */
async function sampleEventLoopLag(samples = ARCH_LAG_SAMPLES): Promise<number[]> {
  const delays: number[] = []
  for (let index = 0; index < samples; index++) {
    const start = performance.now()
    await new Promise<void>(resolve => setImmediate(resolve))
    delays.push(Math.max(0, performance.now() - start))
  }
  return delays
}

/**
 * The ISO week (`YYYY-Www`) of a date: the fingerprint stamp of the weekly architecture assessment, so one snapshot
 * is evaluated at most once per week.
 */
export function weekStamp(at: Date): string {
  const date = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()))
  const day = date.getUTCDay() || 7
  date.setUTCDate(date.getUTCDate() + 4 - day)
  const year = date.getUTCFullYear()
  const week = Math.ceil(((date.getTime() - Date.UTC(year, 0, 1)) / 86_400_000 + 1) / 7)
  return `${year}-W${String(week).padStart(2, '0')}`
}

/**
 * The day's architecture metrics: rescans at most once a week (a snapshot younger than `ARCH_SNAPSHOT_TTL_MS` is
 * reused as is), keeps the weekly totals and the growth streak in KV, and adds the live readings (round time, event
 * loop delay, idle polling) from the sources it was given. Keys with no source or a zero reading stay absent.
 *
 * A scan that fails never fails the day's row: the arch keys are simply left out (or the previous snapshot's are
 * kept), because the rest of the telemetry is measured from sources that did not fail.
 */
export async function architectureMetrics(store: Pick<Store, 'get' | 'set'>, sources: ArchSources = {}): Promise<Record<string, number>> {
  const now = sources.now ?? new Date()
  const metrics: Record<string, number> = {}
  const level = (name: MetricName, value: number): void => { if (value) metrics[name] = value }
  const ageOf = (at: string | undefined): number => at === undefined ? Number.NaN : now.getTime() - Date.parse(at)
  let snapshot = store.get<ArchitectureSnapshot>(KV.maintenance.architecture)
  if (sources.sourceDir !== undefined || sources.pluginDir !== undefined) {
    const age = snapshot ? ageOf(snapshot.at) : Number.NaN
    // 坏掉的 at（Date.parse 为 NaN）与过期快照一样重扫：NaN >= TTL 是 false，不能让它被永久复用。
    const stale = !snapshot || !Number.isFinite(age) || age >= ARCH_SNAPSHOT_TTL_MS
    // 扫描失败只丢 arch 键，不让当天的整行遥测跟着失败（逐文件的 I/O 错误已在 scanRoot 里容错并计入 unreadable）。
    if (stale) snapshot = await scanAndStore(store, sources, now) ?? snapshot
  }
  if (snapshot) {
    level('arch.maxModuleLines', snapshot.maxModuleLines)
    level('arch.largeModules', snapshot.largeModules)
    level('arch.duplicateGroups', snapshot.duplicateGroups)
    level('arch.sourceLines', snapshot.sourceLines)
    level('arch.sourceFiles', snapshot.sourceFiles)
    level('arch.growthStreak', snapshot.growthStreak)
    level('arch.unreadableFiles', snapshot.unreadableFiles ?? 0)
    const age = ageOf(snapshot.at)
    // 新鲜与陈旧显式互斥，且都只写成立的 1：level 的口径会省略 0，写 0 等于没写，面板就看不到「不新鲜」。
    // 坏掉的 at 写不出年龄，但也绝不写「新鲜」：没有有限年龄就是陈旧读数，规则据此不评估。
    if (Number.isFinite(age)) level('arch.snapshotAgeHours', Math.round(Math.max(0, age) / 3_600_000))
    if (Number.isFinite(age) && age <= ARCH_SNAPSHOT_STALE_MS) level('arch.snapshotFresh', 1)
    else level('arch.snapshotStale', 1)
  }
  if (sources.roundMs !== undefined) level('arch.maintenanceRoundMs', Math.round(sources.roundMs))
  if (sources.threads !== undefined) level('arch.idlePolledThreads', idlePolledThreads(sources.threads, now))
  const lag = sources.lagSamples === undefined ? await sampleEventLoopLag() : sources.lagSamples
  if (lag.length) level('arch.eventLoopLagP90Ms', percentile(lag, 0.9))
  return metrics
}

/**
 * One bounded scan of the sources, stored as the weekly snapshot (the TTL path and the forced refresh share it).
 * Undefined when the roots hold no readable source: the stored snapshot is then left alone, never replaced by
 * nothing. The growth streak keeps its rule: only a period that grew in lines without losing files advances it, a
 * truncated one is a lower bound and keeps the previous count, any other resets it.
 */
async function scanAndStore(store: Pick<Store, 'get' | 'set'>, sources: ArchSources, now: Date): Promise<ArchitectureSnapshot | undefined> {
  let scan: ArchScan | undefined
  try { scan = await scanArchitecture({ sourceDir: sources.sourceDir, pluginDir: sources.pluginDir }, filesOf(sources.files)) } catch { scan = undefined }
  if (!scan) return undefined
  const previous = store.get<ArchitectureSnapshot>(KV.maintenance.architecture)
  const growthStreak = scan.truncated ? previous?.growthStreak ?? 0
    : previous && scan.lines > previous.sourceLines && scan.files >= previous.sourceFiles ? previous.growthStreak + 1 : 0
  const snapshot: ArchitectureSnapshot = { at: now.toISOString(), sourceFiles: scan.files, sourceLines: scan.lines, maxModuleLines: scan.maxModuleLines,
    ...scan.largestModule === undefined ? {} : { largestModule: scan.largestModule }, largeModules: scan.largeModules,
    duplicateGroups: scan.duplicateGroups, ...scan.duplicateSample === undefined ? {} : { duplicateSample: scan.duplicateSample },
    ...scan.unreadable ? { unreadableFiles: scan.unreadable } : {}, growthStreak }
  store.set(KV.maintenance.architecture, snapshot)
  return snapshot
}

/**
 * Forces one fresh architecture snapshot and stores it, ignoring the weekly TTL: the RSI live recheck calls it when a
 * weekly path names a module that is no longer over its line, so the snapshot is suspect, not merely old. Undefined
 * when there is nothing to scan or no readable source (the stored snapshot stays).
 */
export async function refreshArchitecture(store: Pick<Store, 'get' | 'set'>, sources: ArchSources = {}): Promise<ArchitectureSnapshot | undefined> {
  if (sources.sourceDir === undefined && sources.pluginDir === undefined) return undefined
  return scanAndStore(store, sources, sources.now ?? new Date())
}
