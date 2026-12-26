/**
 * Read-only synchronization of the account's repositories into the GitHub Source's watch list: which repositories
 * qualify, the per-repository ledger, and the 20-repository cap with dead-repository replacement.
 * Nothing here writes to GitHub: the one command is the paginated `user/repos` read.
 */
import { z } from 'zod'
import { sameName } from '../infra/text.ts'
import { KV, type Key } from '../kv.ts'
import type { Tally } from '../infra/commands.ts'

/** The 20-repository cap of the settings list; the effective watch list never exceeds it. */
export const REPOSITORY_LIMIT = 20
/** Days without a push or any repository activity after which an unprotected repository counts as dead. */
export const IDLE_DAYS = 90
/** Consecutive failed reads after which a repository counts as persistently failing. */
export const FAILING_READS = 3
const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000

/** The account scan: every repository the account owns, collaborates on, or reaches through an organization. */
export const ACCOUNT_REPOSITORIES = 'user/repos?affiliation=owner,collaborator,organization_member&per_page=100&sort=updated'

/** One item of `user/repos`; only the fields the lifecycle rules read. */
export const AccountRepositorySchema = z.looseObject({
  full_name: z.string(),
  owner: z.looseObject({ login: z.string() }),
  fork: z.boolean().default(false),
  archived: z.boolean().default(false),
  private: z.boolean().default(false),
  pushed_at: z.string().nullish(),
  updated_at: z.string().nullish(),
  permissions: z.looseObject({ admin: z.boolean().optional(), maintain: z.boolean().optional(),
    push: z.boolean().optional(), pull: z.boolean().optional() }).nullish(),
})
export type AccountRepository = z.infer<typeof AccountRepositorySchema>

/** Explicit lists the configuration keeps: `pinned` is never evicted, `ignored` is never mounted by the scan. */
export interface RepositoryRules { pinned: readonly string[]; ignored: readonly string[] }
/** owner/name that cannot leave the repository namespace: no `.` or `..` segment. */
const REPOSITORY_NAME = /^(?!\.{1,2}\/)[A-Za-z0-9_.-]+\/(?!\.{1,2}$)[A-Za-z0-9_.-]+$/
/** Fields the GitHub Source's configuration adds for the repository lifecycle. */
export const RepositoryLifecycleSchema = {
  pinned: z.array(z.string().trim().regex(REPOSITORY_NAME, 'owner/name')).default([]),
  ignored: z.array(z.string().trim().regex(REPOSITORY_NAME, 'owner/name')).default([]),
  repositorySyncHours: z.number().int().min(1).max(24).default(6),
}
/** How a watched repository got there: the settings list, the account's own public project, or a co-maintained repository. */
export type RepositorySource = 'manual' | 'auto_owner' | 'auto_collab'

/** One repository's ledger entry; metadata is refreshed by each successful scan and kept by a failed one. */
export interface RepositoryRecord {
  name: string
  source: RepositorySource
  addedAt: string
  pinned: boolean
  lastPushedAt?: string
  lastActivityAt?: string
  lastTicketAt?: string
  archived: boolean
  accessible: boolean
  /**
   * GitHub reports the repository as private. Absent in records written before it was kept, and for a repository the scan
   * did not return: outbound rules read unknown as public (fail closed, see `publicChannel` in core).
   */
  private?: boolean
  /** Consecutive failed reads of this repository's streams; reset by a successful read. */
  failures: number
}

export type DeadRank = 1 | 2 | 3
/** Why a repository may be evicted: hard failure, 90 idle days, or persistent read failures. */
export interface DeadReason { rank: DeadRank; code: 'archived' | 'inaccessible' | 'idle' | 'failing'; at?: string }
/** The outcome of one scan: the effective list and what changed in it. */
export interface RepositoryPlan {
  watched: string[]
  mounted: string[]
  evicted: { name: string; source: RepositorySource; reason: DeadReason }[]
  deferred: string[]
}
/** The plan as the maintenance ledger keeps it, with when it was made. */
export interface RepositoryLedger extends RepositoryPlan { at: string }

/** Direct write or merge rights: the co-maintainer gate. */
export const writes = (item: AccountRepository): boolean =>
  item.permissions?.push === true || item.permissions?.maintain === true || item.permissions?.admin === true

/**
 * How the account's own scan may mount `item`, or undefined when it may not.
 * `ignored` blocks auto-mounting only (a manually configured repository stays watched). Archived repositories never mount.
 * The account's own projects must be public non-forks; an external repository needs direct write or merge rights,
 * which GitHub grants only to collaborators or through organization membership, so that permission is the affiliation gate.
 * Forks (usually opened to send a pull request) and private repositories mount only by hand.
 */
export function autoSource(item: AccountRepository, login: string, rules: RepositoryRules): 'auto_owner' | 'auto_collab' | undefined {
  if (rules.ignored.some(name => sameName(name, item.full_name))) return undefined
  if (item.archived || item.fork || item.private) return undefined
  if (sameName(item.owner.login, login)) return 'auto_owner'
  return writes(item) ? 'auto_collab' : undefined
}

const time = (value: string | undefined): number => {
  const at = Date.parse(value ?? '')
  return Number.isFinite(at) ? at : -Infinity
}

/**
 * Why an unprotected repository may be evicted to make room, or undefined while it stays: a repository with an
 * open ticket is busy, a pinned one is never evicted, and a missing timestamp is never read as 90 days of silence.
 * Priority: hard failure (archived or inaccessible) before 90 idle days before persistent read failures.
 */
export function deadReason(record: RepositoryRecord, now: number, busy = false): DeadReason | undefined {
  if (record.pinned || busy) return undefined
  if (record.archived) return { rank: 1, code: 'archived' }
  if (!record.accessible) return { rank: 1, code: 'inaccessible' }
  const active = Math.max(time(record.lastPushedAt), time(record.lastActivityAt))
  if (Number.isFinite(active) && now - active > IDLE_DAYS * DAY_MS) return { rank: 2, code: 'idle', at: new Date(active).toISOString() }
  if (record.failures >= FAILING_READS) return { rank: 3, code: 'failing' }
  return undefined
}

export interface RepositoryPlanInput {
  configured: readonly string[]
  records: Readonly<Record<string, RepositoryRecord>>
  now: number
  busy?: (name: string) => boolean
  pinned?: readonly string[]
  ignored?: readonly string[]
}
const dedupe = (names: readonly string[]): string[] => names.filter((name, index) => names.findIndex(other => sameName(other, name)) === index)

/**
 * The effective watch list: every configured repository in its order, then qualifying repositories the scan mounted,
 * up to the cap. When the scan's repositories do not fit, dead unprotected repositories are evicted first by priority,
 * and the rest are deferred (reported, never evicted while active). Pinned and ticketed repositories are never evicted,
 * so an all-active or all-pinned list defers every new repository instead of dropping a live one.
 */
export function planRepositories(input: RepositoryPlanInput): RepositoryPlan {
  const busy = input.busy ?? (() => false)
  const pinned = (name: string) => input.pinned?.some(other => sameName(other, name)) ?? false
  const ignored = (name: string) => input.ignored?.some(other => sameName(other, name)) ?? false
  const base = dedupe(input.configured)
  const recordOf = (name: string): RepositoryRecord => {
    const found = Object.entries(input.records).find(([key]) => sameName(key, name))?.[1]
    return found ?? { name, source: 'manual', addedAt: '', pinned: false, archived: false, accessible: true, failures: 0 }
  }
  const auto = Object.values(input.records)
    .filter(record => record.source !== 'manual' && record.accessible && !record.archived && !ignored(record.name))
    .filter(record => !base.some(name => sameName(name, record.name)))
    .sort((a, b) => (b.lastActivityAt ?? '').localeCompare(a.lastActivityAt ?? '') || a.name.localeCompare(b.name))
  const slots = Math.max(0, REPOSITORY_LIMIT - base.length)
  const needed = Math.max(0, auto.length - slots)
  const evicted: RepositoryPlan['evicted'] = []
  if (needed) {
    const dead = base.flatMap(name => {
      const record = recordOf(name)
      const reason = deadReason({ ...record, pinned: record.pinned || pinned(name) }, input.now, busy(name))
      return reason ? [{ name, record, reason }] : []
    }).sort((a, b) => a.reason.rank - b.reason.rank
      || time(a.record.lastActivityAt ?? a.record.lastPushedAt) - time(b.record.lastActivityAt ?? b.record.lastPushedAt))
    for (const entry of dead.slice(0, needed)) evicted.push({ name: entry.name, source: entry.record.source, reason: entry.reason })
  }
  const room = slots + evicted.length
  const mounted = auto.slice(0, room).map(record => record.name)
  const deferred = auto.slice(room).map(record => record.name)
  const gone = new Set(evicted.map(entry => entry.name.toLowerCase()))
  return { watched: [...base.filter(name => !gone.has(name.toLowerCase())), ...mounted], mounted, evicted, deferred }
}

/** The command surface the scan needs; `Commands` implements it and tests pass a stub. */
export interface RepositoryReader {
  ownRepositories<T>(item: z.ZodType<T>, path?: string, tally?: Tally): Promise<T[]>
}
export interface RepositorySyncInput {
  commands: RepositoryReader
  state: { get<V>(key: Key<V>): V | undefined; set<V>(key: Key<V>, value: V | undefined): void }
  configured: readonly string[]
  login: string
  rules: RepositoryRules
  intervalHours: number
  busy?: (name: string) => boolean
  now?: Date
}
export interface RepositorySyncOutcome { at: string; read: number; plan: RepositoryPlan; error?: string }

/**
 * Scans the account's repositories (read-only, at most once per `intervalHours`) and merges them into the ledger.
 * A failed scan records its error and changes nothing else: no repository is unmounted or deleted from a failed read.
 */
export async function syncRepositories(input: RepositorySyncInput): Promise<RepositorySyncOutcome | undefined> {
  const now = input.now ?? new Date()
  const at = now.toISOString()
  const previous = input.state.get(KV.github.repositorySync)
  if (previous && now.getTime() - time(previous.at) < input.intervalHours * HOUR_MS) return undefined
  const stored = input.state.get(KV.github.repositories) ?? {}
  const busy = input.busy ?? (() => false)
  let items: AccountRepository[]
  try {
    items = await input.commands.ownRepositories(AccountRepositorySchema, ACCOUNT_REPOSITORIES)
  } catch (error) {
    input.state.set(KV.github.repositorySync, { at, error: String(error) })
    return { at, read: 0, plan: planRepositories({ configured: input.configured, records: stored, now: now.getTime(), busy,
      pinned: input.rules.pinned, ignored: input.rules.ignored }), error: String(error) }
  }
  const records: Record<string, RepositoryRecord> = { ...stored }
  const configured = new Set(input.configured.map(name => name.toLowerCase()))
  const seen = new Set<string>()
  for (const item of items) {
    const name = item.full_name
    const key = Object.keys(records).find(other => sameName(other, name))
    const existing = key ? records[key] : undefined
    const source: RepositorySource | undefined = configured.has(name.toLowerCase())
      ? 'manual'
      : input.rules.ignored.some(other => sameName(other, name)) ? undefined : autoSource(item, input.login, input.rules) ?? existing?.source
    if (!source) continue
    records[name] = {
      name,
      source,
      addedAt: existing?.addedAt ?? at,
      pinned: input.rules.pinned.some(other => sameName(other, name)),
      lastPushedAt: item.pushed_at ?? existing?.lastPushedAt,
      lastActivityAt: item.updated_at ?? existing?.lastActivityAt,
      lastTicketAt: busy(name) ? at : existing?.lastTicketAt,
      archived: item.archived,
      accessible: true,
      private: item.private,
      failures: existing?.failures ?? 0,
    }
    if (key && key !== name) delete records[key]
    seen.add(name.toLowerCase())
  }
  // A configured repository the scan never returned is deleted or no longer reachable: record it as inaccessible
  // (with the metadata it had) instead of assuming it is alive.
  for (const name of input.configured) {
    if (seen.has(name.toLowerCase()) || Object.keys(records).some(other => sameName(other, name))) continue
    records[name] = { name, source: 'manual', addedAt: at, pinned: input.rules.pinned.some(other => sameName(other, name)),
      archived: false, accessible: false, failures: 0 }
  }
  // A successful scan that no longer returns a repository means it was deleted or the account lost access: keep the
  // record with its history but mark it, so the plan stops watching it instead of reading a 404 forever.
  for (const [key, record] of Object.entries(records)) if (!seen.has(key.toLowerCase())) records[key] = { ...record, accessible: false }
  const plan = planRepositories({ configured: input.configured, records, now: now.getTime(), busy,
    pinned: input.rules.pinned, ignored: input.rules.ignored })
  // The ledger first and the scan marker last: a crash in between re-scans instead of losing the merge.
  input.state.set(KV.github.repositories, records)
  input.state.set(KV.github.repositoryPlan, { at, ...plan })
  input.state.set(KV.github.repositorySync, { at })
  return { at, read: items.length, plan }
}
