/**
 * Dimension 7 (architecture health) tests: the bounded read-only first-party scan over a virtual tree and a real
 * directory, the weekly snapshot and its growth streak, the missing-reading convention, the arch.optimize rule's
 * thresholds and 1-2 path cap, the seven-dimension panel projection, and the maintenance service's arch wiring
 * (present sources vs absent ones).
 *
 * They run on a real Store in a temporary directory with injected file trees and clocks, so nothing here reads the
 * machine's own source tree, waits for a week, or depends on the wall clock.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { KV, type MaintenancePerf } from '../src/kv.ts'
import { Store } from '../src/app/store.ts'
import type { ViewHost } from '../src/app/views/records.ts'
import { dimensionViews, type MaintenanceMetricDay, type MaintenanceOptimizationPath } from '../src/app/views/maintenance.ts'
import { architectureMetrics, idlePolledThreads, listSourceFiles, liveModuleLines, refreshArchitecture, scanArchitecture, weekStamp,
  type ArchFileAccess } from '../src/maintenance/architecture.ts'
import { dailyMetrics, METRICS, recordMetrics } from '../src/maintenance/telemetry.ts'
import { Maintenance, type MaintenanceHost } from '../src/maintenance/service.ts'
import { RSI_RULES, Rsi, dimensionStateOf, riskOfPath, verifyClassOf, type RsiContext } from '../src/maintenance/rsi.ts'
import { ARCH_COMPONENT_TOP, ARCH_DUPLICATE_GROUPS, ARCH_EVENT_LOOP_LAG_P90_MS, ARCH_GROWTH_STREAK, ARCH_IDLE_POLLED_THREADS,
  ARCH_IDLE_THREAD_WINDOW_MS, ARCH_LARGE_MODULES, ARCH_LARGE_MODULE_LINES, ARCH_MAX_MODULE_LINES, ARCH_MAX_PATHS,
  ARCH_ROUND_MS, ARCH_SCAN_BUDGET_FILES, ARCH_SCAN_MAX_FILE_BYTES, ARCH_SCAN_MAX_FILES, ARCH_SNAPSHOT_STALE_MS, ARCH_SNAPSHOT_TTL_MS } from '../src/maintenance/thresholds.ts'

const NOW = '2026-12-23T12:00:00.000Z'
const DAY = 86_400_000
const at = (iso: string): Date => new Date(iso)
const plusDays = (days: number): Date => new Date(Date.parse(NOW) + days * DAY)

let directory: string
let store: Store
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'dsh-superagent-arch-')); store = new Store(join(directory, 'orchestrator.sqlite')) })
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })

/**
 * A virtual file tree behind the scan's file seam: keys are `/`-separated paths, and every read is recorded so a test
 * can prove a cached week read nothing. Directory prefixes are normalized, so a Windows `join` root still matches.
 */
const tree = (files: Record<string, string>): ArchFileAccess & { reads: string[] } => {
  const reads: string[] = []
  return { reads,
    read: async path => { reads.push(path); return files[path] },
    list: async dir => {
      const prefix = `${dir.replace(/\\/g, '/')}/`
      return Object.keys(files).filter(path => path.startsWith(prefix))
    },
    size: async path => files[path] === undefined ? 0 : Buffer.byteLength(files[path]!) }
}

/** A source file of `lines` numbered lines, so a module's size is exact. */
const moduleOf = (lines: number, name = 'module'): string =>
  Array.from({ length: lines }, (_, index) => `export const ${name}${index} = ${index}`).join('\n')

/** One export whose body is `bodyLines` distinct lines, the same text in every file that gets it. */
const exported = (name: string, bodyLines: number, marker = ''): string =>
  [`export function ${name}() {`, ...Array.from({ length: bodyLines }, (_, index) => `  const v${index} = ${index}${marker}`), '  return 0', '}'].join('\n')

/** An export long enough to be compared for duplicates, whose wrapped last expression differs by `factor`. */
const wrapped = (factor: number): string => ['export function scale(factor: number) {',
  ...Array.from({ length: 8 }, (_, index) => `  const v${index} = factor + ${index}`),
  '  const scaled = factor', `    * ${factor}`, '  return scaled + v0', '}'].join('\n')

const thread = (subscriptions: string[], lastAt?: string): { subscriptions: string[]; createdAt: string; lastAt?: string } =>
  ({ subscriptions, createdAt: '2026-01-01T00:00:00.000Z', ...lastAt === undefined ? {} : { lastAt } })

const day = (date: string, metrics: Record<string, number>): MaintenanceMetricDay => ({ date, metrics })
const context = (overrides: Partial<RsiContext> = {}): RsiContext => ({ now: at(NOW), days: [], inspections: [], tickets: [], outbox: [], ...overrides })
const runRule = (id: string, ctx: RsiContext) => RSI_RULES.find(rule => rule.id === id)!.run(ctx)
const snapshot = (overrides: Record<string, unknown> = {}) => ({ at: NOW, sourceFiles: 100, sourceLines: 50_000, maxModuleLines: 1900,
  largestModule: 'src/maintenance/rsi.ts', largeModules: 3, duplicateGroups: 4, duplicateSample: { name: 'shared', files: ['src/a.ts', 'src/b.ts'], lines: 24 },
  growthStreak: 3, ...overrides })

/** Every arch bottleneck below its line: the rule must propose nothing on it. */
const calmSnapshot = (): ReturnType<typeof snapshot> => snapshot({ maxModuleLines: 400, largeModules: 0, duplicateGroups: 0, growthStreak: 0 })
const calmDay = (): MaintenanceMetricDay => day('2026-12-23', { 'arch.snapshotFresh': 1, 'arch.maxModuleLines': 400, 'arch.largeModules': 0,
  'arch.duplicateGroups': 0, 'arch.growthStreak': 0, 'arch.eventLoopLagP90Ms': 3, 'arch.maintenanceRoundMs': 1000, 'arch.idlePolledThreads': 0 })

/** Every arch bottleneck over its line at once: the rule must still keep at most `ARCH_MAX_PATHS` of them. */
const hotDay = (): MaintenanceMetricDay => day('2026-12-23', { 'arch.snapshotFresh': 1, 'arch.maxModuleLines': 1900, 'arch.largeModules': 3,
  'arch.duplicateGroups': 4, 'arch.growthStreak': 3, 'arch.eventLoopLagP90Ms': 120, 'arch.maintenanceRoundMs': 200_000, 'arch.idlePolledThreads': 9 })

/** A tree that fills the scan's total byte budget exactly, so one more file would have to be read past it. */
const overBudgetTree = (): Record<string, string> => {
  const files: Record<string, string> = {}
  for (let index = 0; index < 17; index++) files[`v/src/big${index}.ts`] = 'x'.repeat(ARCH_SCAN_MAX_FILE_BYTES)
  return files
}

/** A snapshot as the store keeps it, all readings below their lines unless overridden. */
const storedSnapshot = (overrides: Record<string, unknown> = {}) => ({ at: NOW, sourceFiles: 1, sourceLines: 10, maxModuleLines: 10,
  largeModules: 0, duplicateGroups: 0, growthStreak: 0, ...overrides })

/** A file seam whose `read` refuses one path, as an unreadable file of the real machine does. */
const deniedTree = (files: Record<string, string>): ArchFileAccess => {
  const real = tree(files)
  return { list: real.list, size: real.size, read: async path => {
    if (path.endsWith('denied.ts')) throw Object.assign(new Error('denied'), { code: 'EACCES' })
    return real.read(path)
  } }
}

describe('architecture scan (bounded, read-only, deterministic)', () => {
  it('reads a virtual tree once: the biggest module, the large modules and the total size', async () => {
    const files = tree({ 'v/src/small.ts': moduleOf(10), 'v/src/big.ts': moduleOf(1200), 'v/src/notes.md': 'not source' })
    const scan = await scanArchitecture({ sourceDir: 'v/src' }, files)
    expect(scan).toMatchObject({ files: 2, maxModuleLines: 1200, largestModule: 'v/src/big.ts', largeModules: 1, unreadable: 0 })
    expect(scan!.lines).toBe(1210)
    // Read-only: the scan never writes, and it only read the two source files (the Markdown is not a module). The
    // component manifest probes (package.json, tsconfig, ...) go through the same seam and are not source files.
    expect(files.reads.filter(path => path.endsWith('.ts')).sort()).toEqual(['v/src/big.ts', 'v/src/small.ts'])
  })

  it('counts a same-named export written identically in two files, and ignores a short body', async () => {
    const files = tree({ 'v/src/a.ts': `${exported('shared', 12)}\n${exported('tiny', 1)}`,
      'v/src/b.ts': `${exported('shared', 12)}\n${exported('tiny', 1)}`, 'v/src/c.ts': exported('shared', 12),
      'v/src/d.ts': exported('shared', 12, ' // other') })
    const scan = await scanArchitecture({ sourceDir: 'v/src' }, files)
    // shared appears identically in three files; tiny's body is too short, and d's body differs by its marker.
    expect(scan!.duplicateGroups).toBe(1)
    expect(scan!.duplicateSample).toMatchObject({ name: 'shared', files: ['v/src/a.ts', 'v/src/b.ts', 'v/src/c.ts'] })
  })

  it('keeps a wrapped expression that starts with *: only a real block comment is dropped', async () => {
    // Both bodies have the same normalized lines once `* factor` is dropped, so the old filter called them a duplicate.
    const scan = await scanArchitecture({ sourceDir: 'v/src' }, tree({ 'v/src/a.ts': wrapped(2), 'v/src/b.ts': wrapped(3) }))
    expect(scan!.duplicateGroups).toBe(0)
    // The same wrapped line in both files is still one real duplicate.
    const same = await scanArchitecture({ sourceDir: 'v/src' }, tree({ 'v/src/a.ts': wrapped(2), 'v/src/b.ts': wrapped(2) }))
    expect(same!.duplicateGroups).toBe(1)
    // A JSDoc block inside the body is still dropped, so its prose cannot split a real duplicate.
    const doc = (note: string): string => ['export function noted() {', '  /**', `   * ${note}`, '   */',
      ...Array.from({ length: 10 }, (_, index) => `  const v${index} = ${index}`), '  return 0', '}'].join('\n')
    const commented = await scanArchitecture({ sourceDir: 'v/src' }, tree({ 'v/src/a.ts': doc('one'), 'v/src/b.ts': doc('two') }))
    expect(commented!.duplicateGroups).toBe(1)
  })

  it('counts subscribed threads with no trigger inside the poll window, from the thread table alone', () => {
    const old = new Date(Date.parse(NOW) - ARCH_IDLE_THREAD_WINDOW_MS - DAY).toISOString()
    const recent = new Date(Date.parse(NOW) - DAY).toISOString()
    expect(idlePolledThreads([thread(['t1'], old), thread(['t1']), thread(['t1'], recent), thread([], old)], at(NOW))).toBe(2)
  })

  it('ignores push-driven and internal thread sources (session, maintenance, contract) when counting idle polled threads', () => {
    const old = new Date(Date.parse(NOW) - ARCH_IDLE_THREAD_WINDOW_MS - DAY).toISOString()
    const typed = (source: string, id: string) => ({ ...thread(['t1'], old), key: `${source}:${id}`, ref: { source, id } })
    expect(idlePolledThreads([
      typed('session', 's1'),
      typed('maintenance', 'm1'),
      typed('contract', 'c1'),
      typed('github', 'owner/repo#1'),
      typed('feishu', 'oc_123'),
    ], at(NOW))).toBe(2)
  })

  it('keeps one snapshot for a week, then rescans and counts consecutive growth', async () => {
    const first = tree({ 'v/src/a.ts': moduleOf(100) })
    const metrics = await architectureMetrics(store, { sourceDir: 'v/src', files: first, lagSamples: [], now: at(NOW) })
    expect(metrics).toMatchObject({ 'arch.sourceFiles': 1, 'arch.maxModuleLines': 100, 'arch.snapshotFresh': 1 })
    expect(metrics['arch.snapshotStale']).toBeUndefined()
    const kept = store.get<{ at: string; growthStreak: number }>(KV.maintenance.architecture)!
    expect(kept.growthStreak).toBe(0)
    // Six days later the tree changed, but the week's snapshot is reused and nothing is read again.
    const second = tree({ 'v/src/a.ts': moduleOf(200) })
    const same = await architectureMetrics(store, { sourceDir: 'v/src', files: second, lagSamples: [], now: plusDays(6) })
    expect(same['arch.maxModuleLines']).toBe(100)
    expect(second.reads).toEqual([])
    // On the seventh day it rescans: the growth streak counts this period.
    const week = await architectureMetrics(store, { sourceDir: 'v/src', files: second, lagSamples: [], now: plusDays(7) })
    expect(week).toMatchObject({ 'arch.maxModuleLines': 200, 'arch.growthStreak': 1 })
    // A shrinking period resets the streak.
    const smaller = tree({ 'v/src/a.ts': moduleOf(50) })
    await architectureMetrics(store, { sourceDir: 'v/src', files: smaller, lagSamples: [], now: plusDays(14) })
    expect(store.get<{ growthStreak: number }>(KV.maintenance.architecture)!.growthStreak).toBe(0)
    expect(Date.parse(store.get<{ at: string }>(KV.maintenance.architecture)!.at)).toBe(plusDays(14).getTime())
    expect(ARCH_SNAPSHOT_TTL_MS).toBe(7 * DAY)
  })

  it('advances the streak only when lines grew and files did not shrink', async () => {
    store.set(KV.maintenance.architecture, storedSnapshot({ at: plusDays(-7).toISOString(), sourceFiles: 2, sourceLines: 10, growthStreak: 1 }))
    await architectureMetrics(store, { sourceDir: 'v/src', files: tree({ 'v/src/a.ts': moduleOf(20), 'v/src/b.ts': moduleOf(20) }), lagSamples: [], now: at(NOW) })
    expect(store.get<{ growthStreak: number }>(KV.maintenance.architecture)!.growthStreak).toBe(2)
    // More lines, fewer files: not the same source growing, so the streak goes back to 0.
    store.set(KV.maintenance.architecture, storedSnapshot({ at: plusDays(-7).toISOString(), sourceFiles: 3, sourceLines: 10, growthStreak: 1 }))
    await architectureMetrics(store, { sourceDir: 'v/src', files: tree({ 'v/src/a.ts': moduleOf(20), 'v/src/b.ts': moduleOf(20) }), lagSamples: [], now: at(NOW) })
    expect(store.get<{ growthStreak: number }>(KV.maintenance.architecture)!.growthStreak).toBe(0)
  })

  it('does not advance the growth streak on a truncated scan', async () => {
    store.set(KV.maintenance.architecture, storedSnapshot({ at: plusDays(-7).toISOString(), sourceFiles: 1, sourceLines: 10, growthStreak: 2 }))
    const metrics = await architectureMetrics(store, { sourceDir: 'v/src', files: tree(overBudgetTree()), lagSamples: [], now: at(NOW) })
    // 16 one-line files read against a 10-line period would look like growth, but the scan was cut at the byte cap.
    expect(metrics['arch.sourceLines']).toBe(16)
    expect(store.get<{ growthStreak: number }>(KV.maintenance.architecture)!.growthStreak).toBe(2)
  })

  it('rescans a snapshot whose at does not parse instead of reusing it forever', async () => {
    store.set(KV.maintenance.architecture, storedSnapshot({ at: 'not-a-date', maxModuleLines: 400, growthStreak: 2 }))
    const files = tree({ 'v/src/a.ts': moduleOf(120) })
    const metrics = await architectureMetrics(store, { sourceDir: 'v/src', files, lagSamples: [], now: at(NOW) })
    expect(files.reads.filter(path => path.endsWith('.ts'))).toEqual(['v/src/a.ts'])
    expect(metrics['arch.maxModuleLines']).toBe(120)
    expect(store.get<{ at: string }>(KV.maintenance.architecture)!.at).toBe(NOW)
    // With no source to rescan from, a corrupt at yields no age, no freshness and an explicit stale reading.
    store.set(KV.maintenance.architecture, storedSnapshot({ at: 'not-a-date' }))
    const alone = await architectureMetrics(store, { lagSamples: [], now: at(NOW) })
    expect(alone['arch.snapshotAgeHours']).toBeUndefined()
    expect(alone['arch.snapshotFresh']).toBeUndefined()
    expect(alone['arch.snapshotStale']).toBe(1)
  })

  it('writes the age and the stale flag of a stale snapshot but never its freshness', async () => {
    // A stored snapshot with no source directory to rescan from: the week is not re-read, the old reading is judged.
    store.set(KV.maintenance.architecture, storedSnapshot({ at: new Date(Date.parse(NOW) - 9 * DAY).toISOString(), maxModuleLines: 100 }))
    const metrics = await architectureMetrics(store, { lagSamples: [], now: at(NOW) })
    expect(metrics['arch.snapshotAgeHours']).toBe(216)
    expect(metrics['arch.snapshotStale']).toBe(1)
    expect(metrics['arch.snapshotFresh']).toBeUndefined()
  })

  it('encodes freshness and staleness exclusively at the stale line', async () => {
    // Exactly at the line is still fresh (the rule uses the same `<=`); one millisecond past it is stale.
    const edge = new Date(Date.parse(NOW) - ARCH_SNAPSHOT_STALE_MS).toISOString()
    store.set(KV.maintenance.architecture, storedSnapshot({ at: edge }))
    const fresh = await architectureMetrics(store, { lagSamples: [], now: at(NOW) })
    expect(fresh['arch.snapshotFresh']).toBe(1)
    expect(fresh['arch.snapshotStale']).toBeUndefined()
    store.set(KV.maintenance.architecture, storedSnapshot({ at: new Date(Date.parse(edge) - 1).toISOString() }))
    const stale = await architectureMetrics(store, { lagSamples: [], now: at(NOW) })
    expect(stale['arch.snapshotStale']).toBe(1)
    expect(stale['arch.snapshotFresh']).toBeUndefined()
  })

  it('writes no arch metric when there is no source and no reading', async () => {
    expect(await architectureMetrics(store, { lagSamples: [], now: at(NOW) })).toEqual({})
    expect(store.get(KV.maintenance.architecture)).toBeUndefined()
  })

  it('adds the live readings only when their sources are given', async () => {
    const withSources = await architectureMetrics(store, { threads: [thread(['t1'])], roundMs: 90_000, lagSamples: [5, 10, 80], now: at(NOW) })
    expect(withSources).toMatchObject({ 'arch.idlePolledThreads': 1, 'arch.maintenanceRoundMs': 90_000, 'arch.eventLoopLagP90Ms': 80 })
    expect(await architectureMetrics(store, { lagSamples: [], now: at(NOW) })).toEqual({})
  })

  it('clears stale same-day arch.* readings when a later recordMetrics round measures them at 0', async () => {
    store.maintenance.metrics.save(day('2026-12-23', {
      'arch.idlePolledThreads': 23,
      'arch.snapshotStale': 1,
      'arch.snapshotAgeHours': 165,
      'context.compactions': 4,
    }))
    const files = tree({ 'v/src/a.ts': moduleOf(50) })
    const saved = await recordMetrics(store, at(NOW), {
      arch: { sourceDir: 'v/src', files, threads: [], lagSamples: [], now: at(NOW) },
    })
    expect(saved.metrics['arch.idlePolledThreads']).toBeUndefined()
    expect(saved.metrics['arch.snapshotStale']).toBeUndefined()
    expect(saved.metrics['arch.snapshotAgeHours']).toBeUndefined()
    expect(saved.metrics['arch.snapshotFresh']).toBe(1)
    // Event-folded non-arch keys from earlier in the same day are still preserved.
    expect(saved.metrics['context.compactions']).toBe(4)
  })

  it('forces a fresh snapshot on demand inside the week, keeping the growth-streak rule', async () => {
    store.set(KV.maintenance.architecture, storedSnapshot({ at: NOW, maxModuleLines: 10, sourceLines: 10, sourceFiles: 1 }))
    const files = tree({ 'v/src/a.ts': moduleOf(120) })
    const next = await refreshArchitecture(store, { sourceDir: 'v/src', files, now: plusDays(1) })
    expect(files.reads.filter(path => path.endsWith('.ts'))).toEqual(['v/src/a.ts'])
    expect(next).toMatchObject({ at: plusDays(1).toISOString(), sourceFiles: 1, sourceLines: 120, maxModuleLines: 120, growthStreak: 1 })
    expect(store.get(KV.maintenance.architecture)).toEqual(next)
    // 没有可扫的目录：不重扫、不写 KV。
    expect(await refreshArchitecture(store, { now: plusDays(2) })).toBeUndefined()
    expect(store.get<{ at: string }>(KV.maintenance.architecture)!.at).toBe(plusDays(1).toISOString())
  })

  it('reads a module line count synchronously: the roots resolve a relative path, 0 when gone, no reading past the file cap', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-arch-live-'))
    try {
      mkdirSync(join(root, 'src'), { recursive: true })
      const shipped = join(root, 'src', 'live-probe.ts')
      writeFileSync(shipped, moduleOf(42))
      expect(liveModuleLines(shipped)).toBe(42)
      // 相对路径（旧快照可能存的形态）按扫描的根解析。
      expect(liveModuleLines('src/live-probe.ts', [root])).toBe(42)
      // 文件不在了是 0 行：对「是否仍越线」是明确的否，不是没有读数。
      expect(liveModuleLines(join(root, 'src', 'gone.ts'))).toBe(0)
      // 超过单文件上限不整读：没有读数，交给调用方保守处理。
      writeFileSync(join(root, 'src', 'huge.ts'), 'x'.repeat(ARCH_SCAN_MAX_FILE_BYTES + 1))
      expect(liveModuleLines(join(root, 'src', 'huge.ts'))).toBeUndefined()
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('stops at the file and byte caps instead of reading an unbounded tree', async () => {
    const many: Record<string, string> = {}
    for (let index = 0; index < ARCH_SCAN_MAX_FILES + 5; index++) many[`v/src/f${index}.ts`] = 'export const x = 1'
    const capped = await scanArchitecture({ sourceDir: 'v/src' }, tree(many))
    expect(capped!.files).toBe(ARCH_SCAN_MAX_FILES)
    expect(capped!.truncated).toBe(true)
  })

  it('skips an oversized file without truncating the scan and records the oversized sample', async () => {
    // One oversized generated file is skipped (never read whole) but the scan keeps going: it is not a cap that
    // cuts the scan short, it is a file the scan refuses to read in full. The totals and netLineDelta stay valid.
    const huge = tree({ 'v/src/huge.ts': 'x'.repeat(ARCH_SCAN_MAX_FILE_BYTES + 1), 'v/src/ok.ts': moduleOf(3) })
    const scan = await scanArchitecture({ sourceDir: 'v/src' }, huge)
    expect(scan!.files).toBe(1)
    expect(scan!.lines).toBe(3)
    expect(scan!.truncated).toBeUndefined()
    expect(scan!.oversizedFiles).toBe(1)
    expect(scan!.oversizedFileSamples).toEqual(['v/src/huge.ts'])
    expect(huge.reads.filter(path => path.endsWith('.ts'))).toEqual(['v/src/ok.ts'])
  })

  it('stops at the total byte cap and reads nothing past it', async () => {
    const files = tree(overBudgetTree())
    const scan = await scanArchitecture({ sourceDir: 'v/src' }, files)
    // 16 files of exactly the per-file cap fill the total cap; the 17th is not even sized or read.
    expect(scan!.files).toBe(16)
    expect(scan!.truncated).toBe(true)
    expect(files.reads.filter(path => path.endsWith('.ts')).length).toBe(16)
  })

  it('caps each root on its own: a full root never squeezes another to 0', async () => {
    const many: Record<string, string> = {}
    for (let index = 0; index < ARCH_SCAN_MAX_FILES + 5; index++) many[`v/one/src/f${index}.ts`] = 'export const x = 1'
    many['v/two/kept.ts'] = moduleOf(5)
    const scan = await scanArchitecture({ sourceDir: 'v/one/src', pluginDir: 'v/two' }, tree(many))
    expect(scan!.files).toBe(ARCH_SCAN_MAX_FILES + 1)
  })

  it('never counts the deployment repository outside its source root as plugin code', async () => {
    // The installed profile mounts the deployment itself as an @local package, so the plugin walk reaches the
    // repository root: its tests must not enter the plugin half of the totals (the source root already covers src).
    const content: Record<string, string> = {
      'v/shared/src/a.ts': moduleOf(10),
      'v/shared/tests/big.spec.ts': moduleOf(1200),
      'v/profile/node_modules/@local/p/index.ts': moduleOf(5),
    }
    const list = async (dir: string): Promise<string[]> => dir === 'v/profile'
      ? ['v/shared/src/a.ts', 'v/shared/tests/big.spec.ts', 'v/profile/node_modules/@local/p/index.ts']
      : Object.keys(content).filter(path => path.startsWith(`${dir}/`))
    const files: ArchFileAccess = { list, read: async path => content[path],
      size: async path => content[path] === undefined ? 0 : Buffer.byteLength(content[path]!) }
    const scan = await scanArchitecture({ sourceDir: 'v/shared/src', pluginDir: 'v/profile' }, files)
    expect(scan).toMatchObject({ files: 2, maxModuleLines: 10, largeModules: 0 })
    expect(scan!.lines).toBe(15)
    // With no source root there is no deployment root to keep out: the mounted repository is all there is to read.
    const alone = await scanArchitecture({ pluginDir: 'v/profile' }, files)
    expect(alone).toMatchObject({ files: 3, maxModuleLines: 1200, largeModules: 1 })
  })

  it('reads past one unreadable file and reports it instead of failing the scan', async () => {
    const scan = await scanArchitecture({ sourceDir: 'v/src' }, deniedTree({ 'v/src/denied.ts': moduleOf(3), 'v/src/ok.ts': moduleOf(5) }))
    expect(scan!.files).toBe(1)
    expect(scan!.unreadable).toBe(1)
    expect(scan!.truncated).toBe(true)
  })

  it('lists only first-party source on the real machine: own files and @local packages, never the store or nested dependencies', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-arch-list-'))
    const bundle = mkdtempSync(join(tmpdir(), 'dsh-arch-bundle-'))
    const slash = (path: string): string => path.replace(/\\/g, '/')
    try {
      mkdirSync(join(root, 'src'), { recursive: true })
      writeFileSync(join(root, 'src', 'own.ts'), 'export const a = 1')
      writeFileSync(join(bundle, 'index.ts'), 'export const b = 2')
      const local = join(root, 'node_modules', '@local')
      mkdirSync(local, { recursive: true })
      const link = process.platform === 'win32' ? 'junction' : 'dir'
      // Two names for the same bundle: followed by its real path, the second one is not counted again.
      symlinkSync(bundle, join(local, 'linked-a'), link)
      symlinkSync(bundle, join(local, 'linked-b'), link)
      mkdirSync(join(root, 'node_modules', '.pnpm', 'pkg'), { recursive: true })
      writeFileSync(join(root, 'node_modules', '.pnpm', 'pkg', 'index.ts'), 'export const d = 4')
      mkdirSync(join(root, 'node_modules', 'third-party'), { recursive: true })
      writeFileSync(join(root, 'node_modules', 'third-party', 'index.ts'), 'export const e = 5')
      mkdirSync(join(root, 'node_modules', '@local', 'linked-a', 'node_modules', 'dep'), { recursive: true })
      writeFileSync(join(root, 'node_modules', '@local', 'linked-a', 'node_modules', 'dep', 'index.ts'), 'export const f = 6')
      const listed = (await listSourceFiles(root)).map(slash).sort()
      expect(listed).toEqual([slash(join(bundle, 'index.ts')), slash(join(root, 'src', 'own.ts'))].sort())
      // The listing is bounded too: it stops at the requested number of files.
      expect((await listSourceFiles(root, 1)).length).toBe(1)
    } finally { rmSync(root, { recursive: true, force: true }); rmSync(bundle, { recursive: true, force: true }) }
  })

  it('scans a package at its src when it ships lib or dist too, and still scans a lib-only package', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-arch-prefer-src-'))
    const slash = (path: string): string => path.replace(/\\/g, '/')
    try {
      // A package that keeps source and build output together: the generated copies are never listed.
      for (const output of ['lib', 'dist']) {
        mkdirSync(join(root, `with-${output}`, 'src'), { recursive: true })
        mkdirSync(join(root, `with-${output}`, output), { recursive: true })
        writeFileSync(join(root, `with-${output}`, 'src', 'own.ts'), 'export const a = 1')
        writeFileSync(join(root, `with-${output}`, output, 'own.js'), 'export const a = 1')
      }
      // An installed plugin publishes build output only: lib is its code, so it is still listed.
      mkdirSync(join(root, 'lib-only', 'lib'), { recursive: true })
      writeFileSync(join(root, 'lib-only', 'lib', 'index.js'), 'export const b = 2')
      const listed = (await listSourceFiles(root)).map(slash).sort()
      expect(listed).toEqual([
        slash(join(root, 'lib-only', 'lib', 'index.js')),
        slash(join(root, 'with-dist', 'src', 'own.ts')),
        slash(join(root, 'with-lib', 'src', 'own.ts')),
      ].sort())
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})

describe('dimension 7 telemetry', () => {
  it('defines every arch metric once in METRICS, under dimension 7', () => {
    const arch = Object.entries(METRICS).filter(([key]) => key.startsWith('arch.'))
    expect(arch.map(([key]) => key).sort()).toEqual(['arch.deadExports', 'arch.duplicateGroups', 'arch.eventLoopLagP90Ms',
      'arch.growthStreak', 'arch.idlePolledThreads', 'arch.largeModules', 'arch.maintenanceRoundMs', 'arch.maxModuleLines',
      'arch.netLineDelta', 'arch.orphanFiles', 'arch.snapshotAgeHours', 'arch.snapshotFresh', 'arch.snapshotStale',
      'arch.sourceFiles', 'arch.sourceLines', 'arch.unreadableFiles', 'arch.unusedBundles'].sort())
    for (const [, spec] of arch) expect('dimension' in spec ? spec.dimension : undefined).toBe(7)
  })

  it('merges the arch readings into the day row through TelemetryOptions.arch', async () => {
    const row = await dailyMetrics(store, at(NOW), { tickets: [], arch: { sourceDir: 'v/src', files: tree({ 'v/src/a.ts': moduleOf(1200) }),
      lagSamples: [], now: at(NOW) } })
    expect(row.metrics['arch.maxModuleLines']).toBe(1200)
    expect(row.metrics['arch.largeModules']).toBe(1)
    // No source: the keys stay absent, never 0.
    const empty = await dailyMetrics(store, at(NOW), { tickets: [] })
    expect(empty.metrics['arch.maxModuleLines']).toBeUndefined()
    expect(empty.metrics['arch.sourceFiles']).toBeUndefined()
  })

  it('keeps the rest of the day row when the architecture scan fails', async () => {
    const denied: ArchFileAccess = { read: async () => 'x', list: async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }) }, size: async () => 1 }
    const size = { chars: 1, bytes: 2 }
    const row = await dailyMetrics(store, at(NOW), { tickets: [],
      tax: () => ({ orchestrator: { chars: 5, bytes: 9, skills: size, tools: size, prompts: size },
        worker: { ...size, skills: size, tools: size, prompts: size }, review: { ...size, skills: size, tools: size, prompts: size } }),
      arch: { sourceDir: 'v/src', files: denied, lagSamples: [], now: at(NOW) } })
    expect(row.metrics['tax.orchestratorChars']).toBe(5)
    expect(Object.keys(row.metrics).filter(key => key.startsWith('arch.'))).toEqual([])
    // The same failure through architectureMetrics: no throw, no snapshot written.
    expect(await architectureMetrics(store, { sourceDir: 'v/src', files: denied, lagSamples: [], now: at(NOW) })).toEqual({})
    expect(store.get(KV.maintenance.architecture)).toBeUndefined()
  })

  it('stores the count of unreadable files so the lower bound is visible', async () => {
    const metrics = await architectureMetrics(store, { sourceDir: 'v/src', files: deniedTree({ 'v/src/denied.ts': moduleOf(3), 'v/src/ok.ts': moduleOf(5) }),
      lagSamples: [], now: at(NOW) })
    expect(metrics['arch.unreadableFiles']).toBe(1)
  })

  it('projects all seven dimensions, the seventh carrying the arch metrics', () => {
    const views = dimensionViews({ 'arch.maxModuleLines': 1900, 'arch.eventLoopLagP90Ms': 120 }, {})
    expect(views.map(view => view.dimension)).toEqual([1, 2, 3, 4, 5, 6, 7])
    const seven = views.find(view => view.dimension === 7)!
    expect(seven.metrics.find(metric => metric.key === 'arch.maxModuleLines')).toMatchObject({ window7: 1900, direction: 'lower' })
    expect(seven.readings).toBe(2)
  })
})

describe('arch.optimize rule', () => {
  it('proposes nothing below every line', () => {
    expect(runRule('arch.optimize', context({ architecture: calmSnapshot(), days: [calmDay()] }))).toEqual([])
  })

  it('keeps the heaviest one or two paths, each with hard baselines, a real target and a weekly fingerprint', () => {
    const paths = runRule('arch.optimize', context({ architecture: snapshot(), days: [hotDay()] }))
    expect(paths.length).toBeGreaterThanOrEqual(1)
    expect(paths.length).toBeLessThanOrEqual(ARCH_MAX_PATHS)
    const week = weekStamp(at(NOW))
    for (const path of paths) {
      expect(path.fingerprint.startsWith(`arch:optimize:${week}:`)).toBe(true)
      expect(path.target.startsWith('src/')).toBe(true)
      expect(Object.keys(path.baselineMetrics).length).toBeGreaterThan(0)
      expect(path.expectedDelta.length).toBeGreaterThan(0)
      expect(path.risk).toMatch(/low|medium|high/)
    }
    // The heaviest of the hot readings (lag 120ms against 50ms) is first; the cap keeps only the heaviest two.
    expect(paths[0]!.fingerprint).toContain('event-loop-lag')
    // A code refactor is a medium-risk landing by the existing grading, and the rule keeps that grade instead of
    // downgrading it to low (README.md:45: riskOfPath only ever grades up, never down).
    expect(paths[0]!.risk).toBe('medium')
  })

  it('reads the file half from the snapshot, never from an older window day', () => {
    // The counterexample: a window day claims growth 3 while the current snapshot says 0.
    const older = day('2026-12-20', { 'arch.growthStreak': 3 })
    expect(runRule('arch.optimize', context({ architecture: calmSnapshot(), days: [older] }))).toEqual([])
    // And a live gauge is read from the newest row only: an older reading never stands in for a measured 0.
    const stale = day('2026-12-21', { 'arch.eventLoopLagP90Ms': 120 })
    const today = day('2026-12-23', {})
    expect(runRule('arch.optimize', context({ architecture: calmSnapshot(), days: [stale, today] }))).toEqual([])
    // The newest row's own reading still counts.
    expect(runRule('arch.optimize', context({ architecture: calmSnapshot(), days: [day('2026-12-23', { 'arch.eventLoopLagP90Ms': 120 })] }))).toHaveLength(1)
  })

  it('judges staleness on exact milliseconds, not on the rounded hour metric', () => {
    const freshEdge = new Date(Date.parse(NOW) - (8 * DAY - 1)).toISOString()
    const staleEdge = new Date(Date.parse(NOW) - (8 * DAY + 1)).toISOString()
    expect(runRule('arch.optimize', context({ architecture: snapshot({ at: freshEdge }), days: [hotDay()] })).length).toBeGreaterThan(0)
    expect(runRule('arch.optimize', context({ architecture: snapshot({ at: staleEdge }), days: [hotDay()] }))).toEqual([])
    // The hour metric rounds both to 192, which is why the table must not judge on it.
    expect(Math.round((8 * DAY + 1) / 3_600_000)).toBe(192)
  })

  it('evaluates a stale snapshot not at all, and stamps a new week as a new fingerprint', () => {
    const stale = new Date(Date.parse(NOW) - 9 * DAY).toISOString()
    expect(runRule('arch.optimize', context({ architecture: snapshot({ at: stale }), days: [hotDay()] }))).toEqual([])
    const thisWeek = runRule('arch.optimize', context({ architecture: snapshot(), days: [hotDay()] }))
    const nextWeek = runRule('arch.optimize', context({ architecture: snapshot({ at: new Date(Date.parse(NOW) + 7 * DAY).toISOString() }), days: [hotDay()] }))
    expect(thisWeek[0]!.fingerprint).not.toBe(nextWeek[0]!.fingerprint)
  })

  it('grades arch proposals as a long verification and keeps the dimension state honest', () => {
    expect(verifyClassOf(['arch.maxModuleLines'], 'arch:optimize:2026-W52:module-lines')).toBe('long')
    expect(dimensionStateOf('arch:optimize:2026-W52:module-lines', { 'arch.snapshotFresh': 1, 'arch.maxModuleLines': 1900 })).toBe('live')
    expect(dimensionStateOf('arch:optimize:2026-W52:module-lines', { 'arch.snapshotFresh': 1, 'arch.maxModuleLines': 10 })).toBe('green')
    // No fresh snapshot reading is unknown, never green.
    expect(dimensionStateOf('arch:optimize:2026-W52:module-lines', { 'arch.maxModuleLines': 1900 })).toBeUndefined()
  })

  it('clears a fresh reading the newest day row still carries once the snapshot is stale', () => {
    const rsi = new Rsi({ store, relay: () => {}, now: () => at(NOW) })
    store.set(KV.maintenance.architecture, storedSnapshot({ at: new Date(Date.parse(NOW) - 9 * DAY).toISOString(), maxModuleLines: 10 }))
    store.maintenance.metrics.save(day('2026-12-23', { 'arch.snapshotFresh': 1, 'arch.maxModuleLines': 10 }))
    // The row's fresh=1 predates the snapshot aging out: the dimension reads unknown (kept live), never a green
    // that would mark the proposal obsolete.
    expect(rsi.isStillLive({ fingerprint: 'arch:optimize:2026-W52:module-lines', suggestedPath: 'src/a.ts' })).toEqual({ state: 'live' })
  })

  it('judges the dimension by the same lines the rule uses', () => {
    const lines: [string, number][] = [['arch.maxModuleLines', ARCH_MAX_MODULE_LINES], ['arch.largeModules', ARCH_LARGE_MODULES],
      ['arch.duplicateGroups', ARCH_DUPLICATE_GROUPS], ['arch.eventLoopLagP90Ms', ARCH_EVENT_LOOP_LAG_P90_MS],
      ['arch.maintenanceRoundMs', ARCH_ROUND_MS], ['arch.idlePolledThreads', ARCH_IDLE_POLLED_THREADS], ['arch.growthStreak', ARCH_GROWTH_STREAK]]
    for (const [metric, line] of lines) {
      expect(dimensionStateOf('arch:optimize:2026-W52:test', { 'arch.snapshotFresh': 1, [metric]: line })).toBe('live')
      expect(dimensionStateOf('arch:optimize:2026-W52:test', { 'arch.snapshotFresh': 1, [metric]: line - 1 })).toBe('green')
    }
  })

  it('stamps the ISO week across a year boundary', () => {
    // 2025-12-29 is the Monday of ISO week 2026-W01.
    expect(weekStamp(new Date('2025-12-29T00:00:00.000Z'))).toBe('2026-W01')
    expect(weekStamp(new Date('2026-01-04T00:00:00.000Z'))).toBe('2026-W01')
    expect(weekStamp(new Date('2026-01-05T00:00:00.000Z'))).toBe('2026-W02')
  })

  it('is one of the registered rules', () => {
    expect(RSI_RULES.some(rule => rule.id === 'arch.optimize')).toBe(true)
    expect(ARCH_LARGE_MODULE_LINES).toBeLessThan(ARCH_MAX_MODULE_LINES)
  })
})

describe('arch wiring through the maintenance service', () => {
  const viewHost = (): ViewHost => ({ store, sources: { kind: () => undefined },
    links: () => () => ({ url: '', label: { zh: '', en: '' } }) }) as unknown as ViewHost
  const hostOf = (extra: Partial<MaintenanceHost> = {}): MaintenanceHost => ({ store, machine: { stateDir: directory },
    settings: () => store.settings(), engine: { note: () => { throw new Error('no repair in this test') } },
    sessions: { relay: () => {}, executorSessions: () => [], liveSessions: () => undefined }, views: viewHost,
    now: () => at(NOW), closing: () => false, probes: [], ...extra })

  it('records arch metrics when the host has a source directory and a file seam', async () => {
    const files = tree({ 'C:/shared/src/a.ts': moduleOf(1200) })
    await new Maintenance(hostOf({ sharedDir: 'C:/shared', files })).inspect({ autoRepair: false })
    const metrics = store.maintenance.metrics.list()[0]!.metrics
    expect(metrics['arch.maxModuleLines']).toBe(1200)
    expect(metrics['arch.sourceFiles']).toBe(1)
    expect(files.reads.filter(path => path.endsWith('.ts'))).toEqual(['C:/shared/src/a.ts'])
  })

  it('records no arch metric when the host has nothing to read', async () => {
    await new Maintenance(hostOf()).inspect({ autoRepair: false })
    const metrics = store.maintenance.metrics.list()[0]!.metrics
    expect(Object.keys(metrics).filter(key => key.startsWith('arch.'))).toEqual([])
  })

  it('scans the configured component roots through the service and records the round sample with stage timings', async () => {
    const disk = virtualDisk({
      'extra/one/package.json': json({ name: 'extra-one', main: './index.ts' }),
      'extra/one/index.ts': 'export const extra = 1',
    })
    let tick = 0
    const clock = (): Date => new Date(Date.parse(NOW) + (++tick) * 1000)
    const maintenance = new Maintenance(hostOf({ files: disk, archComponentRoots: ['extra/one'], now: clock }))
    await maintenance.inspect({ autoRepair: false })
    const snapshot = store.get<{ components?: { name: string; repoClass: string }[] }>(KV.maintenance.architecture)!
    // componentRoot 默认归类为 third_party_readonly（中性观测根）；catalog 可覆盖为可修改类。
    expect(snapshot.components).toEqual([expect.objectContaining({ name: 'extra-one', repoClass: 'third_party_readonly' })])
    const perf = store.get<MaintenancePerf>(KV.maintenance.perf)!
    expect(perf.date).toBe('2026-12-23')
    expect(perf.rounds.length).toBe(1)
    expect(perf.stages).toMatchObject({ inspectProbesMs: expect.any(Number), archScanMs: expect.any(Number),
      metricsMs: expect.any(Number), rsiCycleMs: expect.any(Number) })
    expect(['inspectProbesMs', 'archScanMs', 'metricsMs', 'rsiCycleMs']).toContain(perf.slowestStage)
    // The next round's day row reads the stored sample and reports the process / Store occupancy.
    await maintenance.inspect({ autoRepair: false })
    const metrics = store.maintenance.metrics.list().at(-1)!.metrics
    expect(metrics['perf.roundSamples']).toBe(1)
    expect(metrics['perf.roundP50Ms']).toBeGreaterThan(0)
    expect(metrics['perf.rssMb']).toBeGreaterThan(0)
    expect(metrics['perf.heapUsedMb']).toBeGreaterThan(0)
    expect(metrics['perf.dbSizeMb']).toBeGreaterThan(0)
  })

  it('re-scans a suspect snapshot through the service and re-points the arch path', async () => {
    const OLD = 'C:/shared/src/old.ts'
    const NEXT = 'C:/shared/src/next.ts'
    const content: Record<string, string> = { [OLD]: moduleOf(800), [NEXT]: moduleOf(1600) }
    const files = tree(content)
    const fileLines = (path: string): number | undefined => content[path] === undefined ? 0 : content[path]!.split('\n').length
    store.set(KV.maintenance.architecture, storedSnapshot({ at: NOW, maxModuleLines: 2000, largestModule: OLD, largeModules: 3 }))
    store.maintenance.sheets.add({ sheetId: 'insp-20261223-1200', seq: 1, startedAt: NOW, finishedAt: NOW, durationMs: 1, trigger: 'scheduled',
      health: 'ok', status: 'completed', archivedAt: NOW, stallCheck: { scanned: 0, holds: 0, stuck: 0, woken: [], repairs: [], unresolved: [] },
      findings: [], optimizationPaths: [{ fingerprint: `arch:optimize:${weekStamp(at(NOW))}:module-lines`, area: 'arch', symptom: 's',
        evidence: 'e', suggestedPath: OLD, severity: 'warn', snapshotAt: NOW } as MaintenanceOptimizationPath], rsiBatchId: null, errors: [] })
    await new Maintenance(hostOf({ sharedDir: 'C:/shared', files, fileLines })).evaluate()
    expect(store.get<{ at: string; maxModuleLines: number; largestModule?: string }>(KV.maintenance.architecture))
      .toMatchObject({ maxModuleLines: 1600, largestModule: NEXT })
    // 评估单也不再点名已拆完的旧文件，而是新快照的最大模块。
    const assessment = store.maintenance.rsiBatches.list()[0]!
    expect(assessment.paths.map(path => path.suggestedPath)).not.toContain(OLD)
    expect(assessment.paths.map(path => path.suggestedPath)).toContain(NEXT)
  })
})

/**
 * A virtual disk for the component scan: keys and link targets are `/`-separated, reads follow a link's target, a
 * listing is every key under the (resolved) directory, and `listDirs` reads the explicit children map. Nothing here
 * writes, so a test can also prove the archive inventory only ever reads.
 */
const virtualDisk = (entries: Record<string, string>, options: { links?: Record<string, string>; children?: Record<string, string[]> } = {}) => {
  const reads: string[] = []
  const links = Object.entries(options.links ?? {}).map(([from, to]) => [from.replace(/\\/g, '/'), to.replace(/\\/g, '/')] as const)
  const files = new Map(Object.entries(entries).map(([path, text]) => [path.replace(/\\/g, '/'), text]))
  const children = new Map(Object.entries(options.children ?? {}).map(([path, list]) => [path.replace(/\\/g, '/'), list]))
  const resolve = (path: string): string => {
    const key = path.replace(/\\/g, '/')
    let found: readonly [string, string] | undefined
    for (const link of links) {
      if (key !== link[0] && !key.startsWith(`${link[0]}/`)) continue
      if (!found || link[0].length > found[0].length) found = link
    }
    return found ? `${found[1]}${key.slice(found[0].length)}` : key
  }
  const access: ArchFileAccess & { reads: string[] } = {
    reads,
    read: async path => { reads.push(path); return files.get(resolve(path)) },
    size: async path => { const text = files.get(resolve(path)); return text === undefined ? 0 : Buffer.byteLength(text) },
    list: async dir => { const prefix = `${resolve(dir)}/`; return [...files.keys()].filter(key => key.startsWith(prefix)) },
    realpath: async path => resolve(path),
    listDirs: async dir => children.get(resolve(dir)) ?? [],
  }
  return access
}

const json = (value: unknown): string => JSON.stringify(value)

describe('components, dead exports and orphan files', () => {
  it('counts dead named exports and orphan files of one component, honouring entries, tests and config references', async () => {
    const disk = virtualDisk({
      'repo/package.json': json({ name: 'kernel', main: './src/index.ts' }),
      // A tsconfig that names one source file: the file is referenced by a config, so it is not an orphan.
      'repo/tsconfig.json': json({ include: ['src'], files: ['src/declared.ts'] }),
      // A mount point of the composition config is an entry: excluded from both readings.
      'repo/cordis.patch.yml': 'plugins:\n  - ./src/mounted.ts\n',
      // `require` rather than an `import ... from` literal: the docs spec scans every test for relative `from` paths.
      'repo/src/index.ts': ["const { helper } = require('./helper.js')", "const { featureValue } = require('./feature')",
        'export const entry = helper() + featureValue'].join('\n'),
      'repo/src/helper.ts': ['export function helper() { return 1 }', 'export function unusedHelper() { return 2 }'].join('\n'),
      'repo/src/orphan.ts': 'export const lonely = 1',
      'repo/src/mounted.ts': 'export const mounted = 2',
      'repo/src/declared.ts': 'export const declared = 3',
      'repo/src/tested.ts': ['export const usedByTest = 4', 'export const neverUsed = 5'].join('\n'),
      'repo/src/feature/index.ts': 'export function featureValue() { return 6 }',
      // A test file's own exports are not judged dead, and a name it imports is used.
      'repo/src/sample.spec.ts': ["const { usedByTest } = require('./tested.js')", 'export const specHelper = usedByTest'].join('\n'),
      'repo/src/tests/inner.spec.ts': 'export const innerDead = 7',
      // A declaration file is never scanned, so its exports cannot be counted dead.
      'repo/src/types.d.ts': 'export const ghost = 8',
      // Outside the source root: the kernel component only walks its source root.
      'repo/tests/outside.spec.ts': 'export const outsideDead = 9',
    })
    const scan = await scanArchitecture({ sourceDir: 'repo/src' }, disk)
    // index, helper, orphan, mounted, declared, tested, feature/index, sample.spec, tests/inner.spec
    expect(scan!.files).toBe(9)
    expect(scan!.deadExports).toBe(4)
    expect(scan!.deadExportSamples.map(item => item.symbol).sort()).toEqual(['declared', 'lonely', 'neverUsed', 'unusedHelper'])
    for (const sample of scan!.deadExportSamples) expect(sample.file).toMatch(/^repo\/src\//)
    expect(scan!.orphanFiles).toBe(1)
    expect(scan!.orphanFileSamples).toEqual(['repo/src/orphan.ts'])
    expect(scan!.components).toEqual([expect.objectContaining({ name: 'kernel', repoClass: 'own_public', files: 9,
      deadExports: 4, orphanFiles: 1 })])
  })

  it('reports nothing for a single entry file: the entry is neither a dead export nor an orphan', async () => {
    const scan = await scanArchitecture({ sourceDir: 'v/src' }, virtualDisk({
      'v/package.json': json({ name: 'small', main: './src/index.ts' }),
      'v/src/index.ts': 'export const a = 1',
    }))
    expect(scan!.deadExports).toBe(0)
    expect(scan!.orphanFiles).toBe(0)
    expect(scan!.deadExportSamples).toEqual([])
    expect(scan!.orphanFileSamples).toEqual([])
  })

  it('walks the profile manifest into one component per mounted package, skipping platform packages and the pnpm store', async () => {
    const disk = virtualDisk({
      'repo/package.json': json({ name: '@local/kernel', main: './src/a.ts' }),
      'repo/src/a.ts': 'export const kernelValue = 1',
      'prof/package.json': json({ name: 'profile', dependencies: {
        '@deepseek-ai/platform': 'workspace:*',
        '@local/kernel': 'link:../../repo',
        '@local/linked': 'link:../../pieces/linked',
        'field-plugin': '1.0.0',
        'excluded-plugin': '1.0.0',
        'substring-skip': '1.0.0',
        'own-public-lib': '1.0.0',
        'store-linked': '1.0.0',
      }, dsh: { profile: { bundles: ['@local/bundle-b'] } } }),
      'prof/node_modules/@deepseek-ai/platform/package.json': json({ name: '@deepseek-ai/platform' }),
      'prof/node_modules/@deepseek-ai/platform/index.ts': 'export const platform = 1',
      // The deployment repository mounts itself: the kernel above is that code, so it is never counted a second time.
      'prof/node_modules/@local/kernel/package.json': json({ name: '@local/kernel' }),
      'prof/node_modules/@local/linked/package.json': json({ name: '@local/linked' }),
      'pieces/linked/package.json': json({ name: '@local/linked' }),
      'pieces/linked/index.ts': 'export const linked = 1',
      'prof/node_modules/field-plugin/package.json': json({ name: 'field-plugin' }),
      'prof/node_modules/field-plugin/lib/index.js': 'export function field() { return 1 }',
      'prof/node_modules/excluded-plugin/package.json': json({ name: 'excluded-plugin' }),
      'prof/node_modules/excluded-plugin/index.ts': 'export const excluded = 1',
      'prof/node_modules/substring-skip/package.json': json({ name: 'substring-skip' }),
      'prof/node_modules/substring-skip/index.ts': 'export const substring = 1',
      'prof/node_modules/own-public-lib/package.json': json({ name: 'own-public-lib', main: './lib/index.js' }),
      'prof/node_modules/own-public-lib/lib/index.js': 'export const own = 1',
      'prof/node_modules/@local/bundle-b/package.json': json({ name: '@local/bundle-b' }),
      'prof/node_modules/@local/bundle-b/index.ts': 'export const bundleB = 1',
      'pieces/bundle-b/package.json': json({ name: '@local/bundle-b' }),
      'pieces/bundle-b/index.ts': 'export const bundleB = 1',
      // A link into the pnpm virtual store is a store entry, not an evaluable component.
      'prof/node_modules/store-linked/package.json': json({ name: 'store-linked' }),
      'prof/node_modules/.pnpm/store-linked@1.0.0/node_modules/store-linked/package.json': json({ name: 'store-linked' }),
      'prof/node_modules/.pnpm/store-linked@1.0.0/node_modules/store-linked/index.ts': 'export const stored = 1',
      'extra/one/package.json': json({ name: 'extra-one' }),
      'extra/one/index.ts': 'export const extra = 1',
      'extra/two/package.json': json({ name: 'extra-two' }),
      'extra/two/index.ts': 'export const extraTwo = 1',
      // One shared catalog in the `components` shape; a malformed second file is ignored.
      'catalog.json': json({ components: { 'own-public-lib': { repoClass: 'own_public' }, 'field-plugin': { repoClass: 'upstream_pr_eligible' } } }),
      'broken-catalog.json': '{ not json',
    }, {
      links: {
        'prof/node_modules/@local/kernel': 'repo',
        'prof/node_modules/@local/linked': 'pieces/linked',
        'prof/node_modules/@local/bundle-b': 'pieces/bundle-b',
        'prof/node_modules/store-linked': 'prof/node_modules/.pnpm/store-linked@1.0.0/node_modules/store-linked',
      },
    })
    const scan = await scanArchitecture({ sourceDir: 'repo/src', pluginDir: 'prof', catalogPath: 'catalog.json',
      excludePatterns: ['excluded-*', 'string-sk', 'extra/two*'],
      // One root is the same real directory the profile already mounts: it is counted once.
      componentRoots: ['extra/one', 'extra/two', 'pieces/linked'] }, disk)
    expect(scan).toBeDefined()
    const classes = Object.fromEntries(scan!.components.map(component => [component.name, component.repoClass]))
    expect(classes).toEqual({
      '@local/kernel': 'own_public',
      '@local/linked': 'local_bundle',
      '@local/bundle-b': 'local_bundle',
      'field-plugin': 'upstream_pr_eligible',
      'own-public-lib': 'own_public',
      'extra-one': 'third_party_readonly',
    })
    expect(scan!.files).toBe(6)
    expect(scan!.components.map(component => component.files)).toEqual([1, 1, 1, 1, 1, 1])
    // A catalog that does not parse leaves every default in place and never fails the scan.
    const defaults = await scanArchitecture({ sourceDir: 'repo/src', pluginDir: 'prof', catalogPath: 'broken-catalog.json' }, disk)
    const defaultClasses = Object.fromEntries(defaults!.components.map(component => [component.name, component.repoClass]))
    expect(defaultClasses['field-plugin']).toBe('third_party_readonly')
    expect(defaultClasses['own-public-lib']).toBe('third_party_readonly')
    expect(defaultClasses['@local/linked']).toBe('local_bundle')
  })

  it('reads the registry-shaped catalog: aliases by localPath basename and key, explicit class first, pullRequest otherwise', async () => {
    const disk = virtualDisk({
      'prof/package.json': json({ name: 'profile', dependencies: { alpha: '1.0.0', beta: '1.0.0', gamma: '1.0.0' } }),
      'prof/node_modules/alpha/package.json': json({ name: 'alpha' }),
      'prof/node_modules/alpha/index.ts': 'export const alpha = 1',
      'prof/node_modules/beta/package.json': json({ name: 'beta' }),
      'prof/node_modules/beta/index.ts': 'export const beta = 1',
      'prof/node_modules/gamma/package.json': json({ name: 'gamma' }),
      'prof/node_modules/gamma/index.ts': 'export const gamma = 1',
      'registry.json': json({ plugins: {
        'registry-alpha': { localPath: 'some/place/alpha', pullRequest: true },
        'beta-key': { localPath: 'elsewhere/beta', pullRequest: false },
        gamma: { repoClass: 'third_party_readonly', pullRequest: true },
        'delta-key': { localPath: 'nowhere/delta' },
      } }),
    })
    const scan = await scanArchitecture({ pluginDir: 'prof', catalogPath: 'registry.json' }, disk)
    const classes = Object.fromEntries(scan!.components.map(component => [component.name, component.repoClass]))
    expect(classes).toEqual({ alpha: 'upstream_pr_eligible', beta: 'own_public', gamma: 'third_party_readonly' })
  })

  it('keeps only the heaviest components in the snapshot ranking and records the total count', async () => {
    const entries: Record<string, string> = {}
    const roots: string[] = []
    for (let index = 0; index < ARCH_COMPONENT_TOP + 1; index++) {
      const name = `comp-${String(index).padStart(2, '0')}`
      const root = `extra/${name}`
      roots.push(root)
      entries[`${root}/package.json`] = json({ name })
      entries[`${root}/index.ts`] = moduleOf(index + 1)
    }
    const disk = virtualDisk(entries)
    const snapshot = await refreshArchitecture(store, { componentRoots: roots, files: disk, now: at(NOW) })
    expect(snapshot!.componentsTotal).toBe(ARCH_COMPONENT_TOP + 1)
    expect(snapshot!.components!.length).toBe(ARCH_COMPONENT_TOP)
    expect(snapshot!.components!.map(component => component.name)[0]).toBe(`comp-${String(ARCH_COMPONENT_TOP).padStart(2, '0')}`)
    expect(snapshot!.components!.map(component => component.lines)).toEqual([...snapshot!.components!.map(component => component.lines)].sort((a, b) => b - a))
    expect(store.get(KV.maintenance.architecture)!.components!.length).toBe(ARCH_COMPONENT_TOP)
  })

  it('counts archived bundles the profile does not mount, and never touches the archive', async () => {
    const entries: Record<string, string> = {
      'prof/package.json': json({ name: 'profile', dependencies: { 'kept-bundle': '1.0.0' } }),
      'prof/node_modules/kept-bundle/package.json': json({ name: '@local/kept-bundle' }),
      'prof/node_modules/kept-bundle/index.ts': 'export const kept = 1',
      'archive/kept-bundle/package.json': json({ name: '@local/kept-bundle' }),
      'archive/stale-bundle/package.json': json({ name: '@local/stale-bundle' }),
      'archive/nameless/package.json': json({ version: '1.0.0' }),
      'archive/no-manifest/index.ts': 'export const bare = 1',
      'v/src/a.ts': 'export const a = 1',
    }
    const disk = virtualDisk(entries, { children: { archive: ['archive/kept-bundle', 'archive/stale-bundle', 'archive/nameless', 'archive/no-manifest'] } })
    const scan = await scanArchitecture({ pluginDir: 'prof', bundleArchiveDir: 'archive' }, disk)
    expect(scan!.unusedBundles).toBe(2)
    expect(scan!.unusedBundleSamples).toEqual(['nameless', '@local/stale-bundle'])
    // Read-only inventory: the unused packages are all still on the disk afterwards.
    expect(await disk.read('archive/stale-bundle/package.json')).toBe(entries['archive/stale-bundle/package.json'])
    // Without a profile manifest there is no mounted set to compare against: no count is invented.
    const orphaned = await scanArchitecture({ sourceDir: 'v/src', bundleArchiveDir: 'archive' }, disk)
    expect(orphaned!.unusedBundles).toBeUndefined()
  })

  it('shares one hard file budget across every component and marks the scan truncated', async () => {
    const entries: Record<string, string> = { 'v/src/only.ts': 'export const only = 1' }
    const roots: string[] = []
    for (let root = 0; root < 3; root++) {
      const name = `bulk-${root}`
      roots.push(name)
      entries[`${name}/package.json`] = json({ name })
      for (let file = 0; file < ARCH_SCAN_MAX_FILES - 1; file++) entries[`${name}/f${file}.ts`] = 'export const x = 1'
    }
    roots.push('tail')
    entries['tail/package.json'] = json({ name: 'tail' })
    for (let file = 0; file < 5; file++) entries[`tail/t${file}.ts`] = 'export const y = 1'
    const scan = await scanArchitecture({ sourceDir: 'v/src', componentRoots: roots }, virtualDisk(entries))
    expect(scan!.files).toBe(ARCH_SCAN_BUDGET_FILES)
    expect(scan!.truncated).toBe(true)
    expect(scan!.components.find(component => component.name === 'tail')!.files).toBe(ARCH_SCAN_BUDGET_FILES - 1 - 3 * (ARCH_SCAN_MAX_FILES - 1))
  })

  it('yields to the event loop between file batches while scanning', async () => {
    const entries: Record<string, string> = {}
    for (let index = 0; index < 25; index++) entries[`v/src/f${index}.ts`] = 'export const x = 1'
    const disk = virtualDisk(entries)
    const order: string[] = []
    const access: ArchFileAccess = { ...disk, read: async path => { order.push(path); return disk.read(path) } }
    const ticked = new Promise<void>(resolve => { setTimeout(() => { order.push('tick'); resolve() }, 0) })
    await scanArchitecture({ sourceDir: 'v/src' }, access)
    await ticked
    const tick = order.indexOf('tick')
    expect(tick).toBeGreaterThan(0)
    expect(tick).toBeLessThan(order.length - 1)
  })

  it('keeps third_party_readonly componentRoot samples out of actionable/global dead-export and orphan samples', async () => {
    const disk = virtualDisk({
      'extra/vendor/package.json': json({ name: 'vendor-lib', main: './index.ts' }),
      'extra/vendor/index.ts': 'export const entry = 1',
      'extra/vendor/orphan.ts': 'export const orphanVendor = 1',
      'repo/package.json': json({ name: 'own', main: './src/index.ts' }),
      'repo/src/index.ts': 'export const entry = 1',
      'repo/src/orphan.ts': 'export const deadOwn = 1',
    })
    const scan = await scanArchitecture({ sourceDir: 'repo/src', componentRoots: ['extra/vendor'] }, disk)
    expect(scan).toBeDefined()
    const classes = Object.fromEntries(scan!.components.map(component => [component.name, component.repoClass]))
    expect(classes['vendor-lib']).toBe('third_party_readonly')
    expect(classes['own']).toBe('own_public')
    // Global counts keep panorama (both components).
    expect(scan!.deadExports).toBe(2)
    expect(scan!.orphanFiles).toBe(2)
    // Actionable counts/samples only from modifiable components.
    expect(scan!.actionableDeadExports).toBe(1)
    expect(scan!.actionableOrphanFiles).toBe(1)
    expect(scan!.actionableDeadExportSamples).toEqual([{ file: 'repo/src/orphan.ts', symbol: 'deadOwn' }])
    expect(scan!.actionableOrphanFileSamples).toEqual(['repo/src/orphan.ts'])
    // Global samples are also modifiable-only (never point at third-party read-only).
    expect(scan!.deadExportSamples).toEqual([{ file: 'repo/src/orphan.ts', symbol: 'deadOwn' }])
    expect(scan!.orphanFileSamples).toEqual(['repo/src/orphan.ts'])
  })

  it('can reclassify a componentRoot via catalog and then include it in actionable samples', async () => {
    const disk = virtualDisk({
      'extra/vendor/package.json': json({ name: 'vendor-lib', main: './index.ts' }),
      'extra/vendor/index.ts': 'export const entry = 1',
      'extra/vendor/orphan.ts': 'export const orphanVendor = 1',
      'catalog.json': json({ components: { 'vendor-lib': { repoClass: 'local_bundle' } } }),
    })
    const scan = await scanArchitecture({ componentRoots: ['extra/vendor'], catalogPath: 'catalog.json' }, disk)
    expect(scan!.components[0]).toMatchObject({ name: 'vendor-lib', repoClass: 'local_bundle' })
    expect(scan!.actionableOrphanFiles).toBe(1)
    expect(scan!.actionableOrphanFileSamples).toEqual(['extra/vendor/orphan.ts'])
  })
})

describe('subtraction metrics and the delta against the previous snapshot', () => {
  it('records a shrinking and a growing netLineDelta, and omits it for a first or truncated scan', async () => {
    const first = await architectureMetrics(store, { sourceDir: 'v/src', files: tree({ 'v/src/a.ts': moduleOf(10) }), lagSamples: [], now: at(NOW) })
    expect(first['arch.netLineDelta']).toBeUndefined()
    store.set(KV.maintenance.architecture, storedSnapshot({ at: plusDays(-7).toISOString(), sourceLines: 40, sourceFiles: 1 }))
    const shrunk = await architectureMetrics(store, { sourceDir: 'v/src', files: tree({ 'v/src/a.ts': moduleOf(12) }), lagSamples: [], now: at(NOW) })
    expect(shrunk['arch.netLineDelta']).toBe(-28)
    expect(store.get<{ netLineDelta?: number }>(KV.maintenance.architecture)!.netLineDelta).toBe(-28)
    store.set(KV.maintenance.architecture, storedSnapshot({ at: plusDays(-14).toISOString(), sourceLines: 12, sourceFiles: 1 }))
    const grown = await architectureMetrics(store, { sourceDir: 'v/src', files: tree({ 'v/src/a.ts': moduleOf(20) }), lagSamples: [], now: at(NOW) })
    expect(grown['arch.netLineDelta']).toBe(8)
    // A truncated scan is a lower bound, never a delta.
    store.set(KV.maintenance.architecture, storedSnapshot({ at: plusDays(-21).toISOString(), sourceLines: 1, sourceFiles: 1 }))
    const truncated = await architectureMetrics(store, { sourceDir: 'v/src', files: tree(overBudgetTree()), lagSamples: [], now: at(NOW) })
    expect(truncated['arch.netLineDelta']).toBeUndefined()
    expect(store.get<{ netLineDelta?: number; truncated?: boolean }>(KV.maintenance.architecture)!.truncated).toBe(true)
  })

  it('keeps the scan complete and computes netLineDelta when oversized generated files are skipped', async () => {
    store.set(KV.maintenance.architecture, storedSnapshot({ at: plusDays(-7).toISOString(), sourceLines: 10, sourceFiles: 1 }))
    const files = tree({
      'v/src/huge.bundle.js': 'x'.repeat(ARCH_SCAN_MAX_FILE_BYTES + 1),
      'v/src/ok.ts': moduleOf(12),
    })
    const metrics = await architectureMetrics(store, { sourceDir: 'v/src', files, lagSamples: [], now: at(NOW) })
    expect(metrics['arch.netLineDelta']).toBe(2)
    const snap = store.get<{ truncated?: boolean; oversizedFiles?: number; oversizedFileSamples?: string[]; netLineDelta?: number }>(KV.maintenance.architecture)!
    expect(snap.truncated).toBeUndefined()
    expect(snap.oversizedFiles).toBe(1)
    expect(snap.oversizedFileSamples).toEqual(['v/src/huge.bundle.js'])
    expect(snap.netLineDelta).toBe(2)
  })

  it('writes the subtraction metrics only when they have a non-zero reading', async () => {
    const disk = virtualDisk({
      'repo/package.json': json({ name: 'kernel', main: './src/index.ts' }),
      'repo/src/index.ts': 'export const entry = 1',
      'repo/src/lonely.ts': 'export const lonely = 2',
    })
    const metrics = await architectureMetrics(store, { sourceDir: 'repo/src', files: disk, lagSamples: [], now: at(NOW) })
    expect(metrics['arch.deadExports']).toBe(1)
    expect(metrics['arch.orphanFiles']).toBe(1)
    expect(metrics['arch.unusedBundles']).toBeUndefined()
    // A clean component writes no zero-valued subtraction reading.
    store.set(KV.maintenance.architecture, storedSnapshot({ at: plusDays(-8).toISOString() }))
    const clean = await architectureMetrics(store, { sourceDir: 'v/src', lagSamples: [], now: at(NOW),
      files: virtualDisk({ 'v/package.json': json({ name: 'small', main: './src/index.ts' }), 'v/src/index.ts': 'export const a = 1' }) })
    expect(clean['arch.orphanFiles']).toBeUndefined()
    expect(clean['arch.deadExports']).toBeUndefined()
  })
})

describe('snapshot source fingerprint', () => {
  it('reuses the snapshot under the same configuration, rescans when it changes and treats an old snapshot as stale', async () => {
    const files = tree({ 'v/src/a.ts': moduleOf(10), 'extra/one/index.ts': moduleOf(20), 'extra/two/index.ts': moduleOf(30) })
    await architectureMetrics(store, { sourceDir: 'v/src', files, lagSamples: [], now: at(NOW) })
    const saved = store.get<{ at: string; sources?: string }>(KV.maintenance.architecture)!
    expect(saved.sources).toBeTypeOf('string')
    expect(saved.sources).toContain('v/src')
    // The same configuration inside the week: the snapshot is reused and nothing is read.
    files.reads.length = 0
    await architectureMetrics(store, { sourceDir: 'v/src', files, lagSamples: [], now: plusDays(1) })
    expect(files.reads).toEqual([])
    expect(store.get<{ at: string }>(KV.maintenance.architecture)!.at).toBe(saved.at)
    // A new component root changes the fingerprint: one scan and the new fingerprint is stored.
    await architectureMetrics(store, { sourceDir: 'v/src', componentRoots: ['extra/one'], files, lagSamples: [], now: plusDays(2) })
    const rooted = store.get<{ at: string; sources?: string }>(KV.maintenance.architecture)!
    expect(rooted.at).toBe(plusDays(2).toISOString())
    expect(rooted.sources).not.toBe(saved.sources)
    expect(files.reads).toContain('extra/one/index.ts')
    // A catalog path (or an exclusion or the archive directory) changes it too; list order does not.
    files.reads.length = 0
    await architectureMetrics(store, { sourceDir: 'v/src', componentRoots: ['extra/one'], catalogPath: 'catalog.json', files,
      lagSamples: [], now: plusDays(3) })
    const catalogued = store.get<{ at: string; sources?: string }>(KV.maintenance.architecture)!
    expect(catalogued.at).toBe(plusDays(3).toISOString())
    expect(catalogued.sources).toContain('catalog.json')
    files.reads.length = 0
    await architectureMetrics(store, { sourceDir: 'v/src', componentRoots: ['extra/one'], catalogPath: 'catalog.json',
      excludePatterns: ['x', 'y'], files, lagSamples: [], now: plusDays(3) })
    // The new exclusion list is a new configuration: one scan. The same list in another order is the same fingerprint.
    expect(files.reads.length).toBeGreaterThan(0)
    files.reads.length = 0
    await architectureMetrics(store, { sourceDir: 'v/src', componentRoots: ['extra/one'], catalogPath: 'catalog.json',
      excludePatterns: ['y', 'x'], files, lagSamples: [], now: plusDays(3) })
    expect(store.get<{ at: string }>(KV.maintenance.architecture)!.at).toBe(plusDays(3).toISOString())
    expect(files.reads).toEqual([])
    // A snapshot stored before the field existed carries no fingerprint: it rescans once and gains one.
    store.set(KV.maintenance.architecture, storedSnapshot({ at: NOW, maxModuleLines: 400 }))
    const legacy = tree({ 'v/src/a.ts': moduleOf(120) })
    const rescanned = await architectureMetrics(store, { sourceDir: 'v/src', files: legacy, lagSamples: [], now: at(NOW) })
    expect(rescanned['arch.maxModuleLines']).toBe(120)
    expect(store.get<{ sources?: string }>(KV.maintenance.architecture)!.sources).toBeTypeOf('string')
  })
})
