/**
 * Read-only architecture health of the running installation: how big its modules are, how much of them is the same
 * export written twice, how much of the code is dead weight (named exports nothing else reads, source files nothing
 * else imports, bundles the profile no longer mounts), whether the maintenance round and the event loop stall, how
 * many subscribed threads poll without anything new, and whether the source only ever grows.
 *
 * Every reading is deterministic and bounded: it walks a capped file list, reads at most a capped number of bytes,
 * yields between files, and never calls a model. It reads files only through the injectable `ArchFileAccess` seam
 * (the inspector's `FileAccess` style) and the Store's thread table, so a test runs it on a virtual tree while a real
 * round reads the deployment's own source, the components the installed profile mounts and any configured component
 * roots. Which component belongs to which repository class comes from a neutral catalog file or from how it is
 * mounted; nothing about one machine's paths or component list is written into this module.
 *
 * The file half is a weekly snapshot kept in KV: one full scan per week, and every day in between reads that snapshot
 * with its age. A metric with no source or no reading stays absent - a missing reading is never written as 0.
 */
import { readFileSync, statSync } from 'node:fs'
import { readFile, readdir, realpath as resolveRealpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import type { Thread } from '../core/index.ts'
import type { Store } from '../app/store.ts'
import { KV, type ArchitectureComponent, type ArchitectureRepoClass, type ArchitectureSnapshot } from '../kv.ts'
import type { FileAccess } from './inspector.ts'
import { eachYielding } from './scheduling.ts'
import { percentile } from './summary.ts'
import { ARCH_COMPONENT_TOP, ARCH_DUPLICATE_MIN_LINES, ARCH_IDLE_THREAD_WINDOW_MS, ARCH_LAG_SAMPLES, ARCH_LARGE_MODULE_LINES,
  ARCH_SAMPLE_LIMIT, ARCH_SCAN_BUDGET_BYTES, ARCH_SCAN_BUDGET_FILES, ARCH_SCAN_MAX_FILES, ARCH_SCAN_MAX_FILE_BYTES,
  ARCH_SCAN_MAX_TOTAL_BYTES, ARCH_SNAPSHOT_STALE_MS, ARCH_SNAPSHOT_TTL_MS } from './thresholds.ts'
import type { MetricName } from './telemetry.ts'

/**
 * The file seam the scan reads: text, listing, size, and the two optional lookups the component inventory needs - the
 * real path behind a link or junction, and the immediate child directories of the bundle archive. Tests inject a
 * virtual tree; the defaults read the machine.
 */
export type ArchFileAccess = Pick<FileAccess, 'read' | 'list' | 'size'> & {
  /** Resolve a path through links and junctions; absent treats the path as its own real path. */
  realpath?: (path: string) => Promise<string | undefined>
  /** Immediate child directories of a directory; absent means no directory inventory is available. */
  listDirs?: (path: string) => Promise<string[]>
}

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
    try { real = await resolveRealpath(path) } catch { continue }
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
  realpath: async path => {
    try { return await resolveRealpath(path) } catch { return undefined }
  },
  listDirs: async path => {
    try {
      return (await readdir(path, { withFileTypes: true }))
        .filter(entry => entry.isDirectory() || entry.isSymbolicLink())
        .map(entry => join(path, entry.name))
    } catch { return [] }
  },
}
/** The seam with each missing part defaulted to the real machine, exactly as the inspector resolves its own. */
const filesOf = (files?: Partial<ArchFileAccess>): ArchFileAccess => ({ read: files?.read ?? realFiles.read,
  list: files?.list ?? realFiles.list, size: files?.size ?? realFiles.size,
  realpath: files?.realpath ?? realFiles.realpath, listDirs: files?.listDirs ?? realFiles.listDirs })

/** What the scan may read besides files: where to scan, the thread snapshot and the round's timing. */
export interface ArchSources {
  /** File access; absent reads the real machine. */
  files?: Partial<ArchFileAccess>
  /** The running deployment's own source root to scan; absent skips that source. */
  sourceDir?: string
  /** The installed profile whose plugin packages are scanned; absent skips that source. */
  pluginDir?: string
  /**
   * Extra component roots: each root is one component, named by its package.json `name` or the directory basename.
   * A root whose real path is already counted (the profile mounts it too) is skipped, so one copy is never counted twice.
   */
  componentRoots?: readonly string[]
  /**
   * Components to skip. A pattern containing `*` is a whole-value wildcard (`*` matches any run of characters) and is
   * compared against the component's names; any other pattern is a case-sensitive substring of a component name or of
   * a component path (with `/` separators). Matched components are dropped from the scan and the archive inventory.
   */
  excludePatterns?: readonly string[]
  /**
   * Optional neutral component catalog (JSON). Two shapes are read: `{ "components": { "<name>": { "repoClass": ... } } }`
   * and a registry shape `{ "plugins": { "<key>": { "repoClass"?, "pullRequest"?, "localPath"? } } }`, where a component
   * is matched by its package name, its root basename or the registry key (for `localPath`, the basename). A missing or
   * malformed file is ignored and every component keeps its default class.
   */
  catalogPath?: string
  /**
   * Optional directory holding archived bundle packages (one subdirectory per package, each with a package.json).
   * When the profile has a package.json, subdirectories the profile does not mount are counted as unused bundles:
   * names and a count only, nothing is ever deleted.
   */
  bundleArchiveDir?: string
  /** Receives how long the architecture scan itself took, in ms: the archScan stage of the maintenance round. */
  onScanMs?: (ms: number) => void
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

/** Whether an unknown value is a non-array object. */
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
/** A non-empty trimmed string, or undefined. */
const textOf = (value: unknown): string | undefined => typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
/** Paths compare with `/` separators on every platform. */
const normPath = (path: string): string => path.replace(/\\/g, '/')
/** Two paths name the same file (case-insensitive on Windows). */
const samePath = (left: string, right: string): boolean => process.platform === 'win32'
  ? normPath(left).toLowerCase() === normPath(right).toLowerCase() : normPath(left) === normPath(right)
/** The last segment of a path written with either separator. */
const baseNameOf = (path: string): string => path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? ''
/** A package name without its scope (`@scope/name` and `name` both give `name`). */
const unscopedName = (name: string): string => name.slice(name.lastIndexOf('/') + 1)

/** The real path behind a link; the path itself when the access has no resolver, undefined when the link cannot be resolved. */
async function realOf(files: ArchFileAccess, path: string): Promise<string | undefined> {
  if (files.realpath === undefined) return path
  try { return await files.realpath(path) } catch { return undefined }
}

/** A parsed JSON object read through the seam; a missing or malformed file reads as undefined. */
async function readJson(files: ArchFileAccess, path: string): Promise<Record<string, unknown> | undefined> {
  let text: string | undefined
  try { text = await files.read(path) } catch { return undefined }
  if (text === undefined) return undefined
  try { const parsed: unknown = JSON.parse(text); return isRecord(parsed) ? parsed : undefined } catch { return undefined }
}

const REPO_CLASSES: readonly ArchitectureRepoClass[] = ['own_public', 'local_bundle', 'upstream_pr_eligible', 'third_party_readonly']
const isRepoClass = (value: unknown): value is ArchitectureRepoClass => typeof value === 'string' && (REPO_CLASSES as readonly string[]).includes(value)

/**
 * The alias -> repository class map of the optional catalog file. Two neutral shapes are accepted:
 * `{ components: { <name>: { repoClass } } }` and a registry shape `{ plugins: { <key>: { repoClass, pullRequest, localPath } } }`
 * where the component's alias is `basename(localPath)` (or the key when there is no localPath), an explicit `repoClass`
 * wins, and otherwise `pullRequest: true` means `upstream_pr_eligible` while `pullRequest: false` means `own_public`.
 * A missing or malformed file yields an empty map, so every component keeps its default class.
 */
async function readCatalog(path: string | undefined, files: ArchFileAccess): Promise<Map<string, ArchitectureRepoClass>> {
  const catalog = new Map<string, ArchitectureRepoClass>()
  if (path === undefined || path === '') return catalog
  const parsed = await readJson(files, path)
  if (!parsed) return catalog
  const add = (alias: unknown, repoClass: unknown): void => {
    const name = textOf(alias)
    if (name !== undefined && isRepoClass(repoClass) && !catalog.has(name)) catalog.set(name, repoClass)
  }
  if (isRecord(parsed.components)) for (const [name, entry] of Object.entries(parsed.components)) {
    if (isRecord(entry)) add(name, entry.repoClass)
  }
  if (isRecord(parsed.plugins)) for (const [key, entry] of Object.entries(parsed.plugins)) {
    if (!isRecord(entry)) continue
    const local = textOf(entry.localPath)
    const repoClass = isRepoClass(entry.repoClass) ? entry.repoClass
      : entry.pullRequest === true ? 'upstream_pr_eligible' : entry.pullRequest === false ? 'own_public' : undefined
    add(key, repoClass)
    if (local !== undefined) add(baseNameOf(local), repoClass)
  }
  return catalog
}

/**
 * Whether one configured pattern matches a value: a pattern containing `*` is a whole-value wildcard, anything else
 * is a case-sensitive substring. Paths are matched with `/` separators.
 */
function patternMatches(pattern: string, value: string): boolean {
  if (pattern === '') return false
  if (!pattern.includes('*')) return value.includes(pattern)
  const source = pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')
  return new RegExp(`^${source}$`).test(value)
}

/** Whether any exclude pattern names this component by alias or by (normalized) path. */
function excluded(patterns: readonly string[] | undefined, aliases: readonly string[], paths: readonly string[]): boolean {
  return (patterns ?? []).some(pattern => aliases.some(alias => patternMatches(pattern, alias))
    || paths.some(path => patternMatches(pattern, normPath(path))) || paths.some(path => patternMatches(pattern, baseNameOf(path))))
}

/** One component the scan will walk: its display name, its class, the directory walked and the root manifests live at. */
interface DiscoveredComponent {
  name: string
  repoClass: ArchitectureRepoClass
  /** The directory walked for source files. */
  root: string
  /** The package root package.json / configs and entry paths are relative to (the source root's parent for the kernel). */
  base: string
  /** The legacy whole-profile walk keeps the deployment repository out except for its source root. */
  own?: { source: string; deployment: string }
}

/** What component discovery found: the components to scan, the names the profile mounts and whether it has a manifest. */
interface Discovery {
  components: DiscoveredComponent[]
  /** Mounted names (dependencies and the ordered bundle list), each with its unscoped form, for the archive inventory. */
  mounted: Set<string>
  /** Whether `pluginDir` carried a package.json; without one the archive inventory has no mounted set to compare against. */
  profile: boolean
}

/** The names a profile manifest's `dsh.profile.bundles` mounts: plain strings, or objects carrying `name` / `package`. */
function bundleNamesOf(manifest: Record<string, unknown>): string[] {
  const dsh = isRecord(manifest.dsh) ? manifest.dsh : undefined
  const profile = dsh && isRecord(dsh.profile) ? dsh.profile : undefined
  const bundles = profile?.bundles
  if (!Array.isArray(bundles)) return []
  return bundles.flatMap(item => typeof item === 'string' ? [item]
    : isRecord(item) ? [item.name, item.package].filter((value): value is string => typeof value === 'string' && value !== '') : [])
}

/**
 * The components one scan covers.
 *
 * - `sourceDir` is the kernel component (default class `own_public`; the catalog may reclassify it).
 * - `pluginDir` with a package.json is the installed profile: every dependency and every `dsh.profile.bundles` entry
 *   that is an evaluable component becomes its own root - platform packages (`@deepseek-ai/*`), the pnpm virtual store
 *   (`.pnpm`), excluded names and the deployment repository itself (same deployment root as `sourceDir`, compared by
 *   real path) are skipped. A `link:` dependency or a junction is a local component (`local_bundle`); a real directory
 *   under `node_modules` is an installed npm package (`third_party_readonly`). Components dedupe by real path.
 *   A `pluginDir` without a package.json keeps the old behaviour: the whole directory is walked as one first-party root.
 * - `componentRoots` adds one component per root, named by its package.json `name` or the directory basename.
 */
async function discoverComponents(dirs: ArchScanDirs, files: ArchFileAccess): Promise<Discovery> {
  const catalog = await readCatalog(dirs.catalogPath, files)
  const components: DiscoveredComponent[] = []
  const seen = new Set<string>()
  const mounted = new Set<string>()
  let profile = false
  const classOf = (aliases: readonly string[], fallback: ArchitectureRepoClass): ArchitectureRepoClass => {
    for (const alias of aliases) { const found = catalog.get(alias); if (found !== undefined) return found }
    return fallback
  }
  const seed = (path: string): void => { seen.add(normPath(path)) }
  const know = (name: string): void => {
    mounted.add(name)
    const unscoped = unscopedName(name)
    if (unscoped) mounted.add(unscoped)
  }
  let deploymentReal: string | undefined
  if (dirs.sourceDir !== undefined) {
    const deployment = dirname(dirs.sourceDir)
    const manifest = await readJson(files, join(deployment, 'package.json'))
    const name = textOf(manifest?.name) ?? (baseNameOf(deployment) || baseNameOf(dirs.sourceDir) || dirs.sourceDir)
    deploymentReal = await realOf(files, deployment) ?? deployment
    seed(deploymentReal)
    seed(await realOf(files, dirs.sourceDir) ?? dirs.sourceDir)
    components.push({ name, repoClass: classOf([name, unscopedName(name), baseNameOf(deployment)], 'own_public'),
      root: dirs.sourceDir, base: deployment })
  }
  if (dirs.pluginDir !== undefined) {
    const manifest = await readJson(files, join(dirs.pluginDir, 'package.json'))
    if (manifest) {
      profile = true
      const dependencies = isRecord(manifest.dependencies) ? manifest.dependencies : {}
      const bundles = bundleNamesOf(manifest)
      const names = [...new Set([...Object.keys(dependencies), ...bundles])].sort()
      for (const name of Object.keys(dependencies)) know(name)
      for (const name of bundles) know(name)
      for (const name of names) {
        if (name.startsWith('@deepseek-ai/') || name.startsWith('.') || name.includes('.pnpm')) continue
        const linked = typeof dependencies[name] === 'string' && (dependencies[name] as string).startsWith('link:')
        const candidate = join(dirs.pluginDir, 'node_modules', name)
        const real = await realOf(files, candidate)
        if (real === undefined) continue
        // A link into the pnpm virtual store is a dependency of the store, not an evaluable component of the profile.
        if (normPath(real).includes('/.pnpm/')) continue
        const pkg = await readJson(files, join(candidate, 'package.json'))
        if (!pkg) continue
        const pkgName = textOf(pkg.name) ?? name
        if (pkgName.startsWith('@deepseek-ai/')) continue
        const aliases = [pkgName, unscopedName(pkgName), name, unscopedName(name), baseNameOf(real)]
        if (excluded(dirs.excludePatterns, aliases, [candidate, real])) continue
        if (deploymentReal !== undefined && (samePath(real, deploymentReal) || under(real, deploymentReal))) continue
        if (seen.has(normPath(real))) continue
        seed(real)
        // A junction or a `link:` dependency is the local bundle itself; a real directory is an installed npm package.
        const repoClass = classOf(aliases, linked || !samePath(candidate, real) ? 'local_bundle' : 'third_party_readonly')
        components.push({ name: pkgName, repoClass, root: real, base: real })
        know(pkgName)
      }
    } else {
      // An older profile without a manifest: walk the whole directory as one first-party root, as before.
      const name = baseNameOf(dirs.pluginDir) || dirs.pluginDir
      if (!excluded(dirs.excludePatterns, [name, unscopedName(name)], [dirs.pluginDir])) {
        components.push({ name, repoClass: classOf([name, unscopedName(name)], 'local_bundle'), root: dirs.pluginDir, base: dirs.pluginDir,
          ...dirs.sourceDir === undefined ? {} : { own: { source: dirs.sourceDir, deployment: dirname(dirs.sourceDir) } } })
      }
    }
  }
  for (const root of dirs.componentRoots ?? []) {
    const real = await realOf(files, root) ?? root
    const pkg = await readJson(files, join(root, 'package.json'))
    const name = textOf(pkg?.name) ?? (baseNameOf(root) || root)
    const aliases = [name, unscopedName(name), baseNameOf(real)]
    if (excluded(dirs.excludePatterns, aliases, [root, real])) continue
    if (seen.has(normPath(real))) continue
    seed(real)
    // A component root is a neutral observation root by default (read-only). The catalog may reclassify it as
    // own_public / local_bundle / upstream_pr_eligible when it is actually a modifiable component.
    components.push({ name, repoClass: classOf(aliases, 'third_party_readonly'), root: real, base: real })
  }
  return { components, mounted, profile }
}

/** The directories the scan may read: the two legacy roots plus the neutral multi-component configuration. */
export interface ArchScanDirs {
  sourceDir?: string
  pluginDir?: string
  componentRoots?: readonly string[]
  excludePatterns?: readonly string[]
  catalogPath?: string
  bundleArchiveDir?: string
}

/** What one bounded scan measured: module size, duplicate groups and the sample group that names real files. */
export interface ArchScan {
  /** Source files actually read (never more than `ARCH_SCAN_MAX_FILES` per component). */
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
  /** Every component the scan measured, heaviest first; the snapshot keeps `ARCH_COMPONENT_TOP` of them. */
  components: ArchitectureComponent[]
  /** Named exports no other source file of the same component mentions (all components, observation panorama). */
  deadExports: number
  /** Samples from modifiable components only (never pointing at third-party read-only components). */
  deadExportSamples: { file: string; symbol: string }[]
  /** Source files no entry, import or config of the component references (all components, observation panorama). */
  orphanFiles: number
  /** Samples from modifiable components only (never pointing at third-party read-only components). */
  orphanFileSamples: string[]
  /** Actionable (modifiable-component) subtraction readings used by RSI proposals. */
  actionableDeadExports: number
  actionableDeadExportSamples: { file: string; symbol: string }[]
  actionableOrphanFiles: number
  actionableOrphanFileSamples: string[]
  /** Archived bundles the installed profile does not mount (present only when the archive directory is configured). */
  unusedBundles?: number
  unusedBundleSamples?: string[]
  /** Files skipped because they exceed the per-file cap: not read and never the reason the scan is truncated. */
  oversizedFiles?: number
  oversizedFileSamples?: string[]
}

/** Whether `path` lies at or under `root`, compared by whole path segments (`a/bc` is not under `a/b`). */
function under(path: string, root: string): boolean {
  const rest = relative(root, path)
  return rest === '' || (rest !== '..' && !rest.startsWith(`..${sep}`) && !isAbsolute(rest))
}

/** The shared hard budget of one scan: all components together may read at most this many files and bytes. */
interface ScanBudget {
  files: number
  bytes: number
  /** A component was left with no budget at all: the scan as a whole was cut short. */
  starved: boolean
}

/**
 * Named exports of one source file: declarations (`export function|const|let|var|class|interface|type|enum name`)
 * and export lists (`export { a, b as c }`). `export default` and `export * from` are not named exports.
 */
const DECLARED_EXPORT = /(?:^|\n)\s*export\s+(?:declare\s+)?(?:async\s+)?(?:abstract\s+)?(?:function\*?|const(?:\s+enum)?|let|var|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/g
const LISTED_EXPORT = /\bexport\s+(?:type\s+)?\{([^}]*)\}/g
function namedExportsOf(text: string): string[] {
  const names: string[] = []
  const seen = new Set<string>()
  const add = (name: string): void => { if (name && name !== 'default' && !seen.has(name)) { seen.add(name); names.push(name) } }
  for (const match of text.matchAll(DECLARED_EXPORT)) add(match[1]!)
  for (const match of text.matchAll(LISTED_EXPORT)) {
    for (const part of match[1]!.split(',')) {
      const alias = part.trim().replace(/^type\s+/, '').split(/\s+as\s+/).pop()?.trim() ?? ''
      if (/^[A-Za-z_$][\w$]*$/.test(alias)) add(alias)
    }
  }
  return names
}

/** The identifier words of a text: a word-boundary occurrence of a symbol is a token equal to its name. */
const WORD = /[A-Za-z_$][A-Za-z0-9_$]*/g
const identifierTokens = (text: string): Set<string> => new Set(text.match(WORD) ?? [])

/** The module specifiers a source text mentions: static/dynamic imports, `from` clauses (re-exports included) and require calls. */
const SPECIFIER_PATTERNS = [/\bfrom\s*['"]([^'"]+)['"]/g, /\bimport\s*['"]([^'"]+)['"]/g,
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g, /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g]
function importSpecifiersOf(text: string): string[] {
  const found: string[] = []
  const seen = new Set<string>()
  for (const pattern of SPECIFIER_PATTERNS) for (const match of text.matchAll(pattern)) {
    const specifier = match[1]!
    if (seen.has(specifier)) continue
    seen.add(specifier)
    found.push(specifier)
  }
  return found
}

/** Path-like tokens in a text (`src/x.ts`, `./lib/index.js`); a glob (`*.ts`) is not a token and resolves to nothing. */
const PATH_TOKEN = /(?:\.{1,2}\/)?[A-Za-z0-9_@$-][A-Za-z0-9_@$./\\-]*\.[cm]?[jt]sx?/g
const pathTokensOf = (text: string): string[] => [...text.matchAll(PATH_TOKEN)].map(match => match[0])
  .filter(token => !token.includes('*') && !token.includes('://'))

/** Every string value of a JSON value, walked to a fixed depth. */
function stringsOf(value: unknown, depth = 0, out: string[] = []): string[] {
  if (depth > 8) return out
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) for (const item of value) stringsOf(item, depth + 1, out)
  else if (isRecord(value)) for (const item of Object.values(value)) stringsOf(item, depth + 1, out)
  return out
}

/** The entry paths a package manifest declares: `main`, `exports` (any nesting) and `bin`. */
function entryValuesOf(manifest: Record<string, unknown> | undefined): string[] {
  if (!manifest) return []
  const values: string[] = []
  const walk = (value: unknown, depth: number): void => {
    if (depth > 6) return
    if (typeof value === 'string') { if (value && !value.includes('*')) values.push(value); return }
    if (Array.isArray(value)) { for (const item of value) walk(item, depth + 1); return }
    if (isRecord(value)) for (const key of Object.keys(value).sort()) walk(value[key], depth + 1)
  }
  for (const key of ['main', 'exports', 'bin']) walk(manifest[key], 0)
  return values
}

/** Candidate files one module base may name: itself, the `.js` -> `.ts` source swap, an added extension, or its index. */
function moduleTargets(base: string, candidates: ReadonlyMap<string, string>): string[] {
  const targets: string[] = []
  const found = (path: string): void => {
    const target = candidates.get(normPath(path))
    if (target !== undefined && !targets.includes(target)) targets.push(target)
  }
  found(base)
  // TypeScript ESM writes `./x.js` for the source `./x.ts`: try the source extension too.
  const swapped = base.replace(/\.([cm]?js|jsx)$/, (_match, extension: string) => extension === 'jsx' ? '.tsx'
    : extension === 'js' ? '.ts' : extension === 'mjs' ? '.mts' : extension === 'cjs' ? '.cts' : `.${extension}`)
  if (swapped !== base) found(swapped)
  for (const extension of SOURCE_EXTENSIONS) found(`${base}${extension}`)
  for (const extension of SOURCE_EXTENSIONS) found(join(base, `index${extension}`))
  return targets
}

/** Resolves the targets of a path token written relative to `root`. */
function tokenTargets(root: string, token: string, candidates: ReadonlyMap<string, string>): string[] {
  return moduleTargets(token.startsWith('/') ? token : join(root, token), candidates)
}

/** Resolves the targets of a source file's module specifier: only relative specifiers point inside the component. */
function specifierTargets(from: string, specifier: string, candidates: ReadonlyMap<string, string>): string[] {
  if (!specifier.startsWith('.')) return []
  return moduleTargets(join(dirname(from), specifier), candidates)
}

/**
 * Resolves a package entry value of `manifest` to scanned source files. A package that keeps `src` beside generated
 * output points `main` / `exports` at `lib` or `dist`; the same entry under `src` is tried too, because that is the
 * code the scan walks.
 */
function entryTargets(base: string, value: string, candidates: ReadonlyMap<string, string>): string[] {
  const cleaned = value.replace(/^\.\//, '')
  if (cleaned.includes('*')) return []
  const bases = [join(base, cleaned)]
  for (const output of ['lib/', 'dist/']) if (cleaned.startsWith(output)) bases.push(join(base, `src/${cleaned.slice(output.length)}`))
  const targets: string[] = []
  for (const candidate of bases) for (const target of moduleTargets(candidate, candidates)) if (!targets.includes(target)) targets.push(target)
  return targets
}

/**
 * Config files at a package root that name source files: a composition config (`cordis.patch.yml`) names mount
 * points, which are entries of the package; a project config (tsconfig, jsconfig) names files it covers, which are
 * references but not entries.
 */
const COMPOSITION_CONFIGS = ['cordis.patch.yml', 'cordis.patch.yaml']
const PROJECT_CONFIGS = ['tsconfig.json', 'tsconfig.build.json', 'jsconfig.json']
async function rootConfigs(base: string, files: ArchFileAccess): Promise<{ name: string; text: string }[]> {
  const configs: { name: string; text: string }[] = []
  for (const name of [...COMPOSITION_CONFIGS, ...PROJECT_CONFIGS]) {
    try {
      const text = await files.read(join(base, name))
      if (text !== undefined) configs.push({ name, text })
    } catch { /* An unreadable config names nothing: it is no reference, not a failed scan. */ }
  }
  return configs
}

/** A build configuration kept at a package root (`tsdown.config.ts`, `vitest.config.ts`): not shipped code. */
const CONFIG_SOURCE = /\.config\.[cm]?[jt]sx?$/
/** Tests are never shipped code: neither an exported symbol nor an orphan candidate is judged in them. */
function isTestFile(path: string): boolean {
  const normalized = `/${normPath(path)}`
  if (normalized.includes('/tests/') || normalized.includes('/__tests__/')) return true
  return /\.(?:spec|test)\.[cm]?[jt]sx?$/.test(normalized)
}

/** One component's scan reading. */
interface ComponentScan {
  name: string
  repoClass: ArchitectureRepoClass
  files: number
  lines: number
  maxModuleLines: number
  largestModule?: string
  largeModules: number
  duplicateGroups: number
  duplicateSample?: ArchScan['duplicateSample']
  unreadable: number
  truncated: boolean
  deadExports: number
  deadSamples: { file: string; symbol: string }[]
  orphanFiles: number
  orphanSamples: string[]
  oversizedFiles: number
  oversizedFileSamples: string[]
}

/**
 * One component's bounded scan: at most `ARCH_SCAN_MAX_FILES` source files, `ARCH_SCAN_MAX_FILE_BYTES` each and
 * `ARCH_SCAN_MAX_TOTAL_BYTES` overall, and never more than the scan's shared budget has left. The same pass reads
 * every file once and keeps only what the subtraction readings need (identifier words, named exports, specifiers),
 * then resolves the component's entries and references to count its dead exports and orphan source files. `own`
 * keeps the deployment repository out of the legacy profile walk except for its source root.
 */
async function scanComponent(component: DiscoveredComponent, files: ArchFileAccess, seen: Set<string>, budget: ScanBudget): Promise<ComponentScan | undefined> {
  const listed = [...new Set((await files.list(component.root)).filter(isSource))]
    .filter(path => component.own === undefined || !under(path, component.own.deployment) || under(path, component.own.source))
    .sort()
  const fileCap = Math.min(ARCH_SCAN_MAX_FILES, Math.max(0, budget.files))
  const byteCap = Math.min(ARCH_SCAN_MAX_TOTAL_BYTES, Math.max(0, budget.bytes))
  if (listed.length > 0 && (fileCap <= 0 || byteCap <= 0)) { budget.starved = true; return undefined }
  const bounded = listed.slice(0, fileCap)
  let truncated = listed.length > bounded.length
  let scanned = 0, lines = 0, bytes = 0, maxModuleLines = 0, largeModules = 0, unreadable = 0, oversizedFiles = 0
  let largestModule: string | undefined
  // name -> normalized body -> the files it appears in: a group spanning two files is a duplicated implementation.
  const groups = new Map<string, Map<string, Set<string>>>()
  const tokens = new Map<string, Set<string>>()
  const exported: { file: string; name: string }[] = []
  const specifiers: { file: string; specifier: string }[] = []
  const configTokens: { file: string; token: string }[] = []
  const oversizedFileSamples: string[] = []
  const atBase = (path: string): boolean => samePath(dirname(path), component.base)
  await eachYielding(bounded, 20, async path => {
    if (seen.has(path)) return
    if (bytes >= byteCap) { truncated = true; return }
    seen.add(path)
    let size: number
    try { size = await files.size(path) } catch { unreadable += 1; truncated = true; return }
    if (!size) return
    // An oversized generated/bundled file is skipped but never truncates the whole scan: it is not read, not counted
    // into lines/exports/duplicates, and the rest of the component (and other components) keeps scanning. Real budget
    // exhaustion below still truncates.
    if (size > ARCH_SCAN_MAX_FILE_BYTES) {
      oversizedFiles += 1
      if (oversizedFileSamples.length < ARCH_SAMPLE_LIMIT) oversizedFileSamples.push(path)
      return
    }
    if (bytes + size > byteCap) { truncated = true; return }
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
    tokens.set(path, identifierTokens(text))
    for (const name of namedExportsOf(text)) exported.push({ file: path, name })
    for (const specifier of importSpecifiersOf(text)) specifiers.push({ file: path, specifier })
    // A build configuration at the package root (tsdown.config.ts, ...) is not shipped code, but the source files it
    // names are referenced by the package.
    if (atBase(path) && CONFIG_SOURCE.test(baseNameOf(path))) for (const token of pathTokensOf(text)) configTokens.push({ file: path, token })
  })
  budget.files = Math.max(0, budget.files - scanned)
  budget.bytes = Math.max(0, budget.bytes - bytes)
  if (!scanned && !oversizedFiles) return undefined
  // Nothing readable was measured (every candidate was oversized or unreadable-before-read): totals would be a
  // meaningless zero, so treat the component as truncated for delta/health purposes while keeping oversized samples.
  if (!scanned && oversizedFiles > 0) truncated = true
  let duplicateGroups = 0
  let duplicateSample: ComponentScan['duplicateSample']
  for (const name of [...groups.keys()].sort()) {
    const bodies = groups.get(name)!
    for (const body of [...bodies.keys()].sort()) {
      const holders = [...bodies.get(body)!].sort()
      if (holders.length < 2) continue
      duplicateGroups += 1
      duplicateSample ??= { name, files: holders.slice(0, 3), lines: body.split('\n').length }
    }
  }
  // --- The subtraction readings: what nothing else in this component names, imports or mounts ---
  const ordered = [...tokens.keys()].sort()
  const candidates = new Map<string, string>()
  for (const file of ordered) candidates.set(normPath(file), file)
  const manifest = await readJson(files, join(component.base, 'package.json'))
  const configs = await rootConfigs(component.base, files)
  const configTexts = configs.map(config => config.text)
  const entries = new Set<string>()
  for (const value of entryValuesOf(manifest)) for (const target of entryTargets(component.base, value, candidates)) entries.add(target)
  // A mount point the composition config names is an entry too: it is what the package loads.
  for (const config of configs) if (COMPOSITION_CONFIGS.includes(config.name)) for (const token of pathTokensOf(config.text)) {
    for (const target of tokenTargets(component.base, token, candidates)) entries.add(target)
  }
  const referenced = new Set<string>()
  for (const value of manifest === undefined ? [] : stringsOf(manifest)) {
    for (const token of pathTokensOf(value)) for (const target of tokenTargets(component.base, token, candidates)) referenced.add(target)
  }
  for (const text of configTexts) for (const token of pathTokensOf(text)) {
    for (const target of tokenTargets(component.base, token, candidates)) referenced.add(target)
  }
  for (const { file, specifier } of specifiers) {
    for (const target of specifierTargets(file, specifier, candidates)) if (target !== file) referenced.add(target)
  }
  for (const { file, token } of configTokens) {
    for (const target of tokenTargets(component.base, token, candidates)) if (target !== file) referenced.add(target)
  }
  let orphanFiles = 0
  const orphanSamples: string[] = []
  await eachYielding(ordered, 50, file => {
    if (isTestFile(file) || (atBase(file) && CONFIG_SOURCE.test(baseNameOf(file)))) return
    if (entries.has(file) || referenced.has(file)) return
    orphanFiles += 1
    if (orphanSamples.length < ARCH_SAMPLE_LIMIT) orphanSamples.push(file)
  })
  let deadExports = 0
  const deadSamples: { file: string; symbol: string }[] = []
  const counted = new Set<string>()
  const words = ordered.map(file => [file, tokens.get(file)!] as const)
  await eachYielding(exported, 100, ({ file, name }) => {
    const key = `${file}\u0000${name}`
    if (counted.has(key)) return
    counted.add(key)
    if (isTestFile(file) || (atBase(file) && CONFIG_SOURCE.test(baseNameOf(file))) || entries.has(file)) return
    if (words.some(([other, held]) => other !== file && held.has(name))) return
    deadExports += 1
    if (deadSamples.length < ARCH_SAMPLE_LIMIT) deadSamples.push({ file, symbol: name })
  })
  return { name: component.name, repoClass: component.repoClass, files: scanned, lines, maxModuleLines,
    ...largestModule === undefined ? {} : { largestModule }, largeModules, duplicateGroups,
    ...duplicateSample === undefined ? {} : { duplicateSample }, unreadable, truncated, deadExports, deadSamples,
    orphanFiles, orphanSamples, oversizedFiles, oversizedFileSamples }
}

/**
 * The archived bundle packages the installed profile does not mount: every subdirectory of `directory` with a
 * package.json whose name (or directory name) is not in the mounted set. Names and a count only: nothing is deleted.
 */
async function unusedBundlesOf(directory: string, files: ArchFileAccess, mounted: ReadonlySet<string>): Promise<{ count: number; samples: string[] }> {
  let directories: string[] = []
  if (files.listDirs !== undefined) {
    try { directories = await files.listDirs(directory) } catch { directories = [] }
  }
  const unused: string[] = []
  for (const child of [...directories].sort()) {
    const manifest = await readJson(files, join(child, 'package.json'))
    if (!manifest) continue
    const name = textOf(manifest.name) ?? baseNameOf(child)
    const aliases = [name, unscopedName(name), baseNameOf(child)]
    if (aliases.some(alias => mounted.has(alias))) continue
    unused.push(name)
  }
  return { count: unused.length, samples: unused.slice(0, ARCH_SAMPLE_LIMIT) }
}

/**
 * One bounded scan of the given sources. Components share one hard budget of files and bytes on top of each root's
 * own caps, so a big set of components can never read without bound while a root that fills its own cap never
 * squeezes another to zero readings; a file reached through two roots (a plugin junction into the deployment) is read
 * once. Returns undefined when the sources hold no readable code at all, so no snapshot is written from nothing.
 */
export async function scanArchitecture(dirs: ArchScanDirs, files: ArchFileAccess = realFiles): Promise<ArchScan | undefined> {
  const discovery = await discoverComponents(dirs, files)
  if (!discovery.components.length) return undefined
  const budget: ScanBudget = { files: ARCH_SCAN_BUDGET_FILES, bytes: ARCH_SCAN_BUDGET_BYTES, starved: false }
  const seen = new Set<string>()
  const scans: ComponentScan[] = []
  for (const component of discovery.components) {
    const scan = await scanComponent(component, files, seen, budget)
    if (scan) scans.push(scan)
  }
  if (!scans.length) return undefined
  const largest = scans.reduce((best, scan) => scan.maxModuleLines > best.maxModuleLines ? scan : best)
  const sample = scans.find(scan => scan.duplicateSample !== undefined)?.duplicateSample
  const ranked = [...scans].sort((left, right) => right.lines - left.lines || left.name.localeCompare(right.name))
  const components: ArchitectureComponent[] = ranked.map(scan => ({ name: scan.name, repoClass: scan.repoClass, files: scan.files,
    lines: scan.lines, maxModuleLines: scan.maxModuleLines, deadExports: scan.deadExports, orphanFiles: scan.orphanFiles }))
  const deadExportSamples: ArchScan['deadExportSamples'] = []
  const orphanFileSamples: string[] = []
  const oversizedFileSamples: string[] = []
  const actionableDeadExportSamples: ArchScan['deadExportSamples'] = []
  const actionableOrphanFileSamples: string[] = []
  for (const scan of ranked) {
    const actionable = scan.repoClass !== 'third_party_readonly'
    // Global samples stay modifiable-only so an observation panorama never points at third-party read-only code.
    if (actionable) {
      for (const item of scan.deadSamples) if (deadExportSamples.length < ARCH_SAMPLE_LIMIT) deadExportSamples.push(item)
      for (const item of scan.orphanSamples) if (orphanFileSamples.length < ARCH_SAMPLE_LIMIT) orphanFileSamples.push(item)
      for (const item of scan.deadSamples) if (actionableDeadExportSamples.length < ARCH_SAMPLE_LIMIT) actionableDeadExportSamples.push(item)
      for (const item of scan.orphanSamples) if (actionableOrphanFileSamples.length < ARCH_SAMPLE_LIMIT) actionableOrphanFileSamples.push(item)
    }
    for (const item of scan.oversizedFileSamples) if (oversizedFileSamples.length < ARCH_SAMPLE_LIMIT) oversizedFileSamples.push(item)
  }
  const oversizedFiles = scans.reduce((sum, scan) => sum + scan.oversizedFiles, 0)
  const actionableScans = scans.filter(scan => scan.repoClass !== 'third_party_readonly')
  let unusedBundles: number | undefined
  let unusedBundleSamples: string[] | undefined
  if (dirs.bundleArchiveDir !== undefined && dirs.bundleArchiveDir !== '' && discovery.profile) {
    const inventory = await unusedBundlesOf(dirs.bundleArchiveDir, files, discovery.mounted)
    unusedBundles = inventory.count
    if (inventory.samples.length) unusedBundleSamples = inventory.samples
  }
  return {
    files: scans.reduce((sum, scan) => sum + scan.files, 0),
    lines: scans.reduce((sum, scan) => sum + scan.lines, 0),
    maxModuleLines: largest.maxModuleLines,
    ...largest.largestModule === undefined ? {} : { largestModule: largest.largestModule },
    largeModules: scans.reduce((sum, scan) => sum + scan.largeModules, 0),
    duplicateGroups: scans.reduce((sum, scan) => sum + scan.duplicateGroups, 0),
    unreadable: scans.reduce((sum, scan) => sum + scan.unreadable, 0),
    ...sample === undefined ? {} : { duplicateSample: sample },
    ...scans.some(scan => scan.truncated) || budget.starved ? { truncated: true } : {},
    components, deadExports: scans.reduce((sum, scan) => sum + scan.deadExports, 0), deadExportSamples,
    orphanFiles: scans.reduce((sum, scan) => sum + scan.orphanFiles, 0), orphanFileSamples,
    actionableDeadExports: actionableScans.reduce((sum, scan) => sum + scan.deadExports, 0), actionableDeadExportSamples,
    actionableOrphanFiles: actionableScans.reduce((sum, scan) => sum + scan.orphanFiles, 0), actionableOrphanFileSamples,
    ...unusedBundles === undefined ? {} : { unusedBundles },
    ...unusedBundleSamples === undefined ? {} : { unusedBundleSamples },
    ...oversizedFiles ? { oversizedFiles, ...oversizedFileSamples.length ? { oversizedFileSamples } : {} } : {},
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

/** Whether the sources name anything to scan at all: a source root, a profile, or at least one component root. */
const scannable = (sources: ArchSources): boolean => sources.sourceDir !== undefined || sources.pluginDir !== undefined
  || (sources.componentRoots?.length ?? 0) > 0

/**
 * The deterministic configuration fingerprint of one scan's sources: the roots, the exclusions, the catalog path and
 * the archive directory, empty values normalized and the lists deduplicated and sorted. No clock and no environment
 * enters it, so the same configuration always yields the same string and a changed configuration a different one.
 */
function sourcesFingerprint(sources: ArchSources): string {
  const list = (values: readonly string[] | undefined): string[] => [...new Set((values ?? []).filter(value => value !== ''))].sort()
  return JSON.stringify({ sourceDir: sources.sourceDir ?? '', pluginDir: sources.pluginDir ?? '',
    componentRoots: list(sources.componentRoots), excludePatterns: list(sources.excludePatterns),
    catalogPath: sources.catalogPath ?? '', bundleArchiveDir: sources.bundleArchiveDir ?? '' })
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
  if (scannable(sources)) {
    const age = snapshot ? ageOf(snapshot.at) : Number.NaN
    // 配置指纹：当前来源配置与快照写入时不同（旧快照没有该字段）即视为过期，同一配置在周内仍复用快照。
    const configured = sourcesFingerprint(sources)
    // 坏掉的 at（Date.parse 为 NaN）与过期快照一样重扫：NaN >= TTL 是 false，不能让它被永久复用。
    const stale = !snapshot || !Number.isFinite(age) || age >= ARCH_SNAPSHOT_TTL_MS || snapshot.sources !== configured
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
    // 减法与反熵增读数：0 不写（没有该死导出/孤儿/闲置包时与没有读数同形，规则按 0 读）；净行数差可以是负的，
    // 负值照写，0 不写。
    const subtraction: Record<string, number | undefined> = { 'arch.deadExports': snapshot.deadExports,
      'arch.orphanFiles': snapshot.orphanFiles, 'arch.unusedBundles': snapshot.unusedBundles, 'arch.netLineDelta': snapshot.netLineDelta }
    for (const [name, value] of Object.entries(subtraction)) if (value) metrics[name] = value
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
 * Undefined when the sources hold no readable code: the stored snapshot is then left alone, never replaced by
 * nothing. The growth streak keeps its rule: only a period that grew in lines without losing files advances it, a
 * truncated one is a lower bound and keeps the previous count, any other resets it. `netLineDelta` is written only
 * for a full scan that has a previous snapshot to compare against: a truncated scan is a lower bound, not a delta.
 */
async function scanAndStore(store: Pick<Store, 'get' | 'set'>, sources: ArchSources, now: Date): Promise<ArchitectureSnapshot | undefined> {
  let scan: ArchScan | undefined
  const started = performance.now()
  try {
    scan = await scanArchitecture({ sourceDir: sources.sourceDir, pluginDir: sources.pluginDir,
      ...sources.componentRoots === undefined ? {} : { componentRoots: sources.componentRoots },
      ...sources.excludePatterns === undefined ? {} : { excludePatterns: sources.excludePatterns },
      ...sources.catalogPath === undefined ? {} : { catalogPath: sources.catalogPath },
      ...sources.bundleArchiveDir === undefined ? {} : { bundleArchiveDir: sources.bundleArchiveDir } }, filesOf(sources.files))
  } catch { scan = undefined }
  if (scan && sources.onScanMs) {
    const elapsed = performance.now() - started
    try { sources.onScanMs(elapsed) } catch { /* A reporting callback never fails the scan. */ }
  }
  if (!scan) return undefined
  const previous = store.get<ArchitectureSnapshot>(KV.maintenance.architecture)
  const growthStreak = scan.truncated ? previous?.growthStreak ?? 0
    : previous && scan.lines > previous.sourceLines && scan.files >= previous.sourceFiles ? previous.growthStreak + 1 : 0
  const netLineDelta = previous && !scan.truncated ? scan.lines - previous.sourceLines : undefined
  const snapshot: ArchitectureSnapshot = { at: now.toISOString(), sources: sourcesFingerprint(sources),
    sourceFiles: scan.files, sourceLines: scan.lines, maxModuleLines: scan.maxModuleLines,
    ...scan.largestModule === undefined ? {} : { largestModule: scan.largestModule }, largeModules: scan.largeModules,
    duplicateGroups: scan.duplicateGroups, ...scan.duplicateSample === undefined ? {} : { duplicateSample: scan.duplicateSample },
    ...scan.unreadable ? { unreadableFiles: scan.unreadable } : {}, growthStreak,
    ...scan.truncated ? { truncated: true } : {},
    components: scan.components.slice(0, ARCH_COMPONENT_TOP), componentsTotal: scan.components.length,
    deadExports: scan.deadExports, ...scan.deadExportSamples.length ? { deadExportSamples: scan.deadExportSamples } : {},
    orphanFiles: scan.orphanFiles, ...scan.orphanFileSamples.length ? { orphanFileSamples: scan.orphanFileSamples } : {},
    actionableDeadExports: scan.actionableDeadExports,
    ...scan.actionableDeadExportSamples.length ? { actionableDeadExportSamples: scan.actionableDeadExportSamples } : {},
    actionableOrphanFiles: scan.actionableOrphanFiles,
    ...scan.actionableOrphanFileSamples.length ? { actionableOrphanFileSamples: scan.actionableOrphanFileSamples } : {},
    ...scan.unusedBundles === undefined ? {} : { unusedBundles: scan.unusedBundles },
    ...scan.unusedBundleSamples === undefined ? {} : { unusedBundleSamples: scan.unusedBundleSamples },
    ...scan.oversizedFiles ? { oversizedFiles: scan.oversizedFiles } : {},
    ...scan.oversizedFileSamples?.length ? { oversizedFileSamples: scan.oversizedFileSamples } : {},
    ...netLineDelta === undefined ? {} : { netLineDelta } }
  store.set(KV.maintenance.architecture, snapshot)
  return snapshot
}

/**
 * Forces one fresh architecture snapshot and stores it, ignoring the weekly TTL: the RSI live recheck calls it when a
 * weekly path names a module that is no longer over its line, so the snapshot is suspect, not merely old. Undefined
 * when there is nothing to scan or no readable source (the stored snapshot stays).
 */
export async function refreshArchitecture(store: Pick<Store, 'get' | 'set'>, sources: ArchSources = {}): Promise<ArchitectureSnapshot | undefined> {
  if (!scannable(sources)) return undefined
  return scanAndStore(store, sources, sources.now ?? new Date())
}
