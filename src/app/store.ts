/** SQLite persistence for domain aggregates, key-value state, settings history, and the channel outbox. */
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { contractCanMove, key, threadKey, type ChannelRef, type ContractEnvelope, type ContractKind, type ContractResolution, type ContractStatus,
  type Decision, type OutboundMessage, type ReplyStatus, type Repositories, type Thread, type ThreadFact, type ThreadFacts, type Ticket,
  type Trigger, type TriggerDisposition } from '../core/index.ts'
import { KV, type Family, type Key } from '../kv.ts'
import { SEVERITY_RANK } from '../maintenance/summary.ts'
import { parseSettingsSnapshot, type Settings, type SettingsOrigin, type SettingsSave } from '../policy.ts'
import { OLDEST_SCHEMA, SCHEMA_VERSION, migrateTo11, tooOld } from './migration.ts'
import { Versions } from './versions.ts'
import { storeReads } from './store-read.ts'
import type { MaintenanceInspectionView, MaintenanceMetricDay, MaintenanceProposalView, MaintenanceRsiBatchView,
  MaintenanceSheetArchive, MaintenanceSheetView } from './views/maintenance.ts'

/**
 * How much maintenance history the Store keeps: the newest inspections, telemetry days, RSI proposals, inspection
 * sheets (14 days at one per 30 minutes) and RSI batches. The rows beyond these are deleted as new ones are written,
 * so the database does not grow without bound; trimmed sheets are first folded into their day's archive.
 */
export const MAINTENANCE_RETENTION = { inspections: 200, metricDays: 90, proposals: 200, sheets: 672, sheetDays: 14, rsiBatches: 50,
  sheetArchiveDays: 400 } as const

/** A Trigger's position on its thread timeline, ordered by timestamp and then `id` as tie-breaker. */
export interface TimelinePlace { at: string; id: string }
/** Why a message was dropped: its conversation can never receive it (`channelGone`), its Source no longer listens to it (`channelIgnored`), its GitHub text named internal workflow (`leakBlocked`, see outbound.ts), or the contract bus already delivered the same attention/followup to the front main session (`contractBusDuplicate`). */
export type DropReason = 'channelGone' | 'channelIgnored' | 'leakBlocked' | 'contractBusDuplicate'
/** Outbound message receipt tracked in the outbox from the moment it is queued (`pending`, `sent`, or `dropped`); delivery attempt counts live on its `reply` effect. */
export interface Receipt extends OutboundMessage { status: ReplyStatus; dropped?: { at: string; reason: DropReason } }
/** A dropped outbound message receipt, with the timestamp and reason it was dropped. */
export type Dropped = Receipt & { dropped: { at: string; reason: DropReason } }
/** Saved settings snapshot with the policy version and ticket notifications it produced (`internal` saves have no origin). */
export interface SettingsVersion {
  revision: number; savedAt: string; source: SettingsOrigin | 'internal'; block?: SettingsSave
  policyVersion: string; policyChanged: boolean; notified: string[]; settings: Settings
}
/**
 * Generated columns and partial indexes defining active working sets so passes scan only active rows.
 * Older databases missing a column get it added on open and populated by SQLite from stored JSON rows.
 */
const SETS: Record<string, Record<string, string>> = {
  ticket: {
    open: "INTEGER AS (CASE WHEN value -> '$.ended' IS NULL THEN 1 END)",
    // Only the latest assignment can be pending or running because the Engine closes one before adding the next.
    active: `INTEGER AS (CASE WHEN json_array_length(value, '$.undelivered') > 0
      OR value ->> '$.assignments[#-1].state' IN ('pending', 'running') THEN 1 END)`,
  },
  thread: {
    active: "INTEGER AS (CASE WHEN json_array_length(value, '$.pending') > 0 OR value -> '$.evaluating' IS NOT NULL THEN 1 END)",
    subscribed: "TEXT AS (CASE WHEN json_array_length(value, '$.subscriptions') > 0 THEN value ->> '$.ref.source' END)",
  },
  // Composite key (ticketId + thread) used to preserve per-conversation reply order.
  outbox: { dropped: "TEXT AS (value ->> '$.dropped.at')", pending: `TEXT AS (CASE WHEN value ->> '$.status' = 'pending'
    AND value ->> '$.ticketId' IS NOT NULL THEN (value ->> '$.ticketId') || ' ' || (value ->> '$.channel.thread') END)` },
}
export { SCHEMA_VERSION }
/**
 * Settings blocks and fields this version no longer has: the speaking rules moved into `prompts/voice.md`, so a snapshot
 * saved before that still carries `voice`; the workspace root is `executor.directory`, and a snapshot still carries the
 * `workspaces` block, whose `root` no write path ever set and so only ever held its schema default. `executor.maintenanceSession`
 * went away with the ops Session (2026-12-06: a maintenance ticket returns to the Session that opened it). `SettingsSchema`
 * is strict and rejects such blocks and fields, so the current settings are read without them; the stored revisions keep
 * them as they were saved, which is what the history shows.
 */
const RETIRED_BLOCKS: readonly string[] = ['voice', 'workspaces']
const RETIRED_FIELDS: Readonly<Record<string, readonly string[]>> = { executor: ['maintenanceSession'] }
/** Reads settings as this version's schema sees them: without the blocks and fields it no longer has. */
export const withoutRetired = (settings: unknown): unknown => {
  if (settings === null || typeof settings !== 'object' || Array.isArray(settings)) return settings
  const kept = Object.fromEntries(Object.entries(settings).filter(([block]) => !RETIRED_BLOCKS.includes(block)))
  const executor = kept.executor
  if (executor === null || typeof executor !== 'object' || Array.isArray(executor)) return kept
  const retired = RETIRED_FIELDS.executor ?? []
  return { ...kept, executor: Object.fromEntries(Object.entries(executor).filter(([field]) => !retired.includes(field))) }
}
/**
 * SQLite backing store implementing domain `Repositories`, view read queries, versioned settings, outbox receipts, and key-value state.
 * The Runtime opens it after locking the state directory and automatically migrates supported older schemas on startup.
 * The Engine mutates domain aggregates inside `atomic` transactions while Sources, views, and the Outbox read state or update their own records.
 */
export class Store implements Repositories {
  readonly db: DatabaseSync
  /**
   * Opens or creates the SQLite database at `path`, migrating a schema 10 database to this version's schema in a single
   * transaction; a schema 11 database opens directly, its new tables created idempotently.
   * @param report - Receives errors thrown by `afterCommit` callbacks without failing the committed transaction.
   * @param now - Milliseconds since the epoch for retention cutoffs (`metricDays`, `sheetDays`); defaults to the real
   * clock in a two-argument construction. Tests that drive the maintenance history on a fixed calendar pass the same
   * clock they inject into the loop, so retention trims relative to the dates under test instead of today.
   * @throws When the database schema is older than `OLDEST_SCHEMA` (10), newer than `SCHEMA_VERSION` (12), or when migration fails; in every case the database file is left unchanged and the SQLite handle is closed so a later attempt in the same process can open it.
   */
  constructor(path: string, private readonly report: (error: unknown) => void = () => {}, private readonly now: () => number = Date.now) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(path)
    this.read = storeReads(this.db)
    try {
      chmodSync(path, 0o600)
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
      const version = this.get(KV.store.schema)
      if (version !== undefined && version > SCHEMA_VERSION) throw new Error(`Unsupported orchestrator database version ${version}`)
      if (version !== undefined && version < OLDEST_SCHEMA) throw new Error(tooOld(version))
      const migrating = version !== undefined && version < SCHEMA_VERSION
      try {
        this.atomic(() => {
          this.db.exec(`
            CREATE TABLE IF NOT EXISTS trigger (id TEXT PRIMARY KEY, value TEXT NOT NULL, at TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS disposition (id TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS thread (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS ticket (id TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS decision (id TEXT PRIMARY KEY, thread TEXT NOT NULL, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS contract_envelope (id TEXT PRIMARY KEY, dedupe_key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL,
              status TEXT NOT NULL, created TEXT NOT NULL, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS trigger_thread (thread TEXT NOT NULL, id TEXT NOT NULL, at TEXT NOT NULL, human INTEGER NOT NULL,
              PRIMARY KEY (thread, id));
            CREATE TABLE IF NOT EXISTS effect (kind TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, seq INTEGER NOT NULL,
              generation INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, error TEXT NOT NULL DEFAULT '', due INTEGER NOT NULL,
              since TEXT NOT NULL, PRIMARY KEY (kind, key));
            CREATE TABLE IF NOT EXISTS maintenance_inspection (at TEXT PRIMARY KEY, health TEXT NOT NULL, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS maintenance_metric (day TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS maintenance_proposal (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, status TEXT NOT NULL,
              created TEXT NOT NULL, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS maintenance_sheet (id TEXT PRIMARY KEY, seq INTEGER NOT NULL, started TEXT NOT NULL,
              rsi TEXT, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS maintenance_sheet_archive (day TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS maintenance_rsi_batch (id TEXT PRIMARY KEY, seq INTEGER NOT NULL, at TEXT NOT NULL, value TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS trigger_at ON trigger(at);
            CREATE INDEX IF NOT EXISTS trigger_thread_at ON trigger_thread(thread, at);
            CREATE INDEX IF NOT EXISTS decision_thread ON decision(thread);
            CREATE INDEX IF NOT EXISTS contract_envelope_status ON contract_envelope(status);
            CREATE INDEX IF NOT EXISTS contract_envelope_created ON contract_envelope(created);
            -- 闸门问的是这张工单的这类契约在不在（contracts.bySource）：按 kind 列 + JSON 里的 sourceTicketId 建表达式索引，
            -- 精确查询不走全表，也不靠列表窗口（2026-12-24 工单 3ad2c09d 退回项 1）。
            CREATE INDEX IF NOT EXISTS contract_envelope_kind_source ON contract_envelope(kind, (value ->> '$.sourceTicketId'));
            CREATE INDEX IF NOT EXISTS effect_due ON effect(kind, due, seq);
            CREATE INDEX IF NOT EXISTS maintenance_proposal_created ON maintenance_proposal(created);
            CREATE INDEX IF NOT EXISTS maintenance_sheet_seq ON maintenance_sheet(seq);
            CREATE INDEX IF NOT EXISTS maintenance_sheet_started ON maintenance_sheet(started);
            CREATE INDEX IF NOT EXISTS maintenance_sheet_rsi ON maintenance_sheet(rsi);
            CREATE INDEX IF NOT EXISTS maintenance_rsi_batch_at ON maintenance_rsi_batch(at);
          `)
          this.addColumns()
          // Schema 11 opens directly: only a schema 10 database still has the legacy shapes migrateTo11 rewrites.
          // The tables and columns this version adds are created idempotently above, so 11 → 12 is that same step.
          if (version === 10) migrateTo11(this)
          if (version !== SCHEMA_VERSION) this.set(KV.store.schema, SCHEMA_VERSION)
        })
      } catch (error) {
        if (!migrating) throw error
        const reason = error instanceof Error ? error.message : String(error)
        throw new Error(`The orchestrator database is unchanged at schema ${version}: its migration to schema ${SCHEMA_VERSION} failed: ${reason}`, { cause: error })
      }
    } catch (error) {
      this.db.close()
      throw error
    }
  }
  /** Reconciles generated working-set columns and indexes when opening databases created by earlier versions. */
  private addColumns(): void {
    const columns = (table: string) => new Set(this.db.prepare('SELECT name FROM pragma_table_xinfo(?)').all(table).map(row => String(row.name)))
    for (const [table, definitions] of Object.entries(SETS)) {
      // Drop generated columns whose definition changed or that were removed, along with their index, before adding current ones.
      const sql = String(this.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)?.sql ?? '')
      const generated = this.db.prepare('SELECT name FROM pragma_table_xinfo(?) WHERE hidden IN (2, 3)').all(table).map(row => String(row.name))
      for (const name of generated) {
        if (definitions[name] && sql.includes(`${name} ${definitions[name]}`)) continue
        this.db.exec(`DROP INDEX IF EXISTS ${table}_${name}; ALTER TABLE ${table} DROP COLUMN ${name}`)
      }
      const existing = columns(table)
      for (const [name, definition] of Object.entries(definitions)) {
        if (!existing.has(name)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`)
        this.db.exec(`CREATE INDEX IF NOT EXISTS ${table}_${name} ON ${table}(${name}) WHERE ${name} IS NOT NULL`)
      }
    }
    if (!columns('effect').has('generation')) this.db.exec('ALTER TABLE effect ADD COLUMN generation INTEGER NOT NULL DEFAULT 0')
  }
  /** Closes the underlying SQLite database connection. */
  close(): void { this.db.close() }
  /** Parses JSON `value` columns returned by `sql`. */
  private values<T>(sql: string, ...parameters: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...parameters).map(row => JSON.parse(String(row.value)) as T)
  }
  /** Re-indexes which threads a Trigger belongs to, replacing any rows from an earlier save of the same Trigger. */
  private indexThreads(trigger: Trigger): void {
    this.db.prepare('DELETE FROM trigger_thread WHERE id=?').run(trigger.id)
    const insert = this.db.prepare('INSERT OR IGNORE INTO trigger_thread VALUES (?,?,?,?)')
    for (const ref of trigger.threads) insert.run(threadKey(ref), trigger.id, trigger.at, trigger.human ? 1 : 0)
  }
  private depth = 0
  /** Callbacks queued to run once the outermost transaction commits, indexed by savepoint level; rolling back a level discards its callbacks. */
  private readonly committed: (() => void)[][] = []
  /**
   * Executes `operation` in a savepoint transaction (nested inside the current transaction if any); a failure rolls back its changes.
   * Post-commit callbacks run only after the outermost transaction commits, and callback errors are reported without failing the committed transaction.
   */
  atomic<T>(operation: () => T): T {
    const level = this.depth++
    const name = `orchestrator_atomic_${level}`
    this.committed[level] = []
    this.db.exec(`SAVEPOINT ${name}`)
    let value: T
    try { value = operation(); this.db.exec(`RELEASE ${name}`) }
    catch (error) { this.db.exec(`ROLLBACK TO ${name}`); this.db.exec(`RELEASE ${name}`); throw error }
    finally { this.depth-- }
    const actions = this.committed.splice(level)[0]!
    if (level) this.committed[level - 1]!.push(...actions)
    else for (const action of actions) { try { action() } catch (error) { this.report(error) } }
    return value
  }
  /**
   * Schedules `action` to run once the outermost transaction commits, or immediately if outside a transaction;
   * callbacks queued inside a transaction that rolls back are discarded and never run.
   * Use `afterCommit` for immediate in-memory follow-ups to a committed write (such as refreshing health or cancelling an in-memory turn) that cannot wait for the effect queue and need not survive a restart; use `Effects` for durable side effects that must survive a crash.
   */
  afterCommit(action: () => void): void {
    if (this.depth) this.committed[this.depth - 1]!.push(action)
    else action()
  }
  /** Reads a typed KV record by its key in `KV`. */
  get<V>(name: Key<V>): V | undefined {
    const row = this.db.prepare('SELECT value FROM kv WHERE key=?').get(name)
    return row === undefined ? undefined : JSON.parse(String(row.value)) as V
  }
  /** Writes a typed KV record under `name`. */
  set<V>(name: Key<V>, value: V): void {
    this.db.prepare('INSERT INTO kv VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(name, JSON.stringify(value))
  }
  /** Deletes the KV record at `name`. */
  delete(name: string): void { this.db.prepare('DELETE FROM kv WHERE key=?').run(name) }
  /** Returns all KV keys belonging to `family` or starting with `prefix`. */
  keys<V>(family: Family<V, never>): Key<V>[]
  keys(prefix: string): string[]
  keys(family: string | { prefix: string }): string[] {
    const prefix = typeof family === 'string' ? family : family.prefix
    const pattern = `${prefix.replace(/[\\%_]/g, match => `\\${match}`)}%`
    return this.db.prepare("SELECT key FROM kv WHERE key LIKE ? ESCAPE '\\'").all(pattern).map(row => String(row.key))
  }

  /** Versioned settings snapshots; the current settings are the snapshot of the latest revision. */
  private readonly settingsVersions = new Versions<SettingsVersion>(this, KV.settings.revision, KV.settings.version)
  /**
   * Current validated settings, read without the blocks this version no longer has (`RETIRED_BLOCKS`) and with the
   * fields another version wrote kept (`parseSettingsSnapshot`): a reload must not fail on a shared snapshot.
   */
  settings(): Settings { return parseSettingsSnapshot(withoutRetired(this.settingsVersions.current()?.settings ?? {})) }
  /** Revision of one settings block; each configuration page saves against its own block for optimistic concurrency. */
  blockRevision(block: SettingsSave): number { return this.get(KV.settings.block(block)) ?? 0 }
  /** Saves settings as the next revision (making it current) and increments `record.block`'s revision counter when present. */
  saveSettings(value: unknown, record: Omit<SettingsVersion, 'revision' | 'savedAt' | 'settings'> = { source: 'internal', policyVersion: '', policyChanged: false, notified: [] }): Settings {
    const settings = parseSettingsSnapshot(value)
    return this.atomic(() => {
      this.settingsVersions.save(revision => ({ ...record, revision, savedAt: new Date().toISOString(), settings }))
      if (record.block) this.set(KV.settings.block(record.block), this.blockRevision(record.block) + 1)
      return settings
    })
  }
  /** Saved settings revisions, newest first; revisions predating settings history are absent. */
  settingsHistory(limit = 20): SettingsVersion[] { return this.settingsVersions.list(limit) }

  readonly triggers = {
    get: (id: string): Trigger | undefined => { const row = this.db.prepare('SELECT value FROM trigger WHERE id=?').get(id); return row ? JSON.parse(String(row.value)) as Trigger : undefined },
    save: (trigger: Trigger): void => this.atomic(() => {
      this.db.prepare('INSERT INTO trigger VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value, at=excluded.at').run(trigger.id, JSON.stringify(trigger), trigger.at)
      this.indexThreads(trigger)
    }),
    disposition: (id: string): TriggerDisposition | undefined => { const row = this.db.prepare('SELECT value FROM disposition WHERE id=?').get(id); return row ? JSON.parse(String(row.value)) as TriggerDisposition : undefined },
    saveDisposition: (id: string, value: TriggerDisposition): void => { this.db.prepare('INSERT INTO disposition VALUES (?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').run(id, JSON.stringify(value)) },
  }
  readonly threads = {
    get: (keyValue: string): Thread | undefined => { const row = this.db.prepare('SELECT value FROM thread WHERE key=?').get(keyValue); return row ? JSON.parse(String(row.value)) as Thread : undefined },
    save: (thread: Thread): void => { this.db.prepare('INSERT INTO thread VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(thread.key, JSON.stringify(thread)) },
    list: (): Thread[] => this.db.prepare('SELECT value FROM thread ORDER BY rowid').all().map(row => JSON.parse(String(row.value)) as Thread),
    active: (): Thread[] => this.values('SELECT value FROM thread WHERE active = 1 ORDER BY rowid'),
    /** Updates human-facing thread metadata (`label`, `url`, and `facts`, where `null` removes a fact by ID); no-op if the thread does not exist. */
    describe: (keyValue: string, patch: { label?: string; url?: string; facts?: Record<string, ThreadFact | null> }): void => {
      const thread = this.threads.get(keyValue)
      if (!thread) return
      const facts: ThreadFacts = { ...(thread.meta.facts as ThreadFacts | undefined) }
      for (const [id, fact] of Object.entries(patch.facts ?? {})) { if (fact) facts[id] = fact; else delete facts[id] }
      const meta = { ...thread.meta, ...(patch.label === undefined ? {} : { label: patch.label }), ...(patch.url === undefined ? {} : { url: patch.url }), facts }
      if (JSON.stringify(meta) !== JSON.stringify(thread.meta)) this.threads.save({ ...thread, meta })
    },
    /** Atomically sets or removes (`undefined`) source-specific metadata keys on a thread after re-reading it; no-op if the thread does not exist. */
    patchMeta: (keyValue: string, patch: Record<string, unknown>): void => this.atomic(() => {
      const thread = this.threads.get(keyValue)
      if (!thread) return
      const meta = { ...thread.meta }
      for (const [name, value] of Object.entries(patch)) { if (value === undefined) delete meta[name]; else meta[name] = value }
      if (JSON.stringify(meta) !== JSON.stringify(thread.meta)) this.threads.save({ ...thread, meta })
    }),
  }
  readonly tickets = {
    get: (id: string): Ticket | undefined => { const row = this.db.prepare('SELECT value FROM ticket WHERE id=?').get(id); return row ? JSON.parse(String(row.value)) as Ticket : undefined },
    save: (ticket: Ticket): void => { this.db.prepare('INSERT INTO ticket VALUES (?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').run(ticket.id, JSON.stringify(ticket)) },
    /** Newest first. */
    list: (): Ticket[] => this.values('SELECT value FROM ticket ORDER BY rowid DESC'),
    /** Newest first. */
    open: (): Ticket[] => this.values('SELECT value FROM ticket WHERE open = 1 ORDER BY rowid DESC'),
    /** Newest first. */
    active: (): Ticket[] => this.values('SELECT value FROM ticket WHERE active = 1 ORDER BY rowid DESC'),
  }
  readonly decisions = {
    get: (id: string): Decision | undefined => { const row = this.db.prepare('SELECT value FROM decision WHERE id=?').get(id); return row ? JSON.parse(String(row.value)) as Decision : undefined },
    save: (decision: Decision): void => { this.db.prepare('INSERT INTO decision VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value, thread=excluded.thread').run(decision.id, decision.threadKey, JSON.stringify(decision)) },
    byThread: (threadKeyValue: string): Decision[] => this.db.prepare('SELECT value FROM decision WHERE thread=? ORDER BY rowid').all(threadKeyValue).map(row => JSON.parse(String(row.value)) as Decision),
  }
  /**
   * 后台与前厅之间的结构化契约件（架构卷宗 §2.1）：一件事一行，`dedupe_key` 唯一。表与其余表一起幂等创建，
   * 不升 `SCHEMA_VERSION`：没有旧数据要改写，旧库打开时补建空表即可（口径见 `src/app/migration.ts` 的头注释）。
   * 写入方是 orchestrator 的 `dragon_report`；前厅的裁决工具在阶段二接入，读写的仍是这一份。
   */
  readonly contracts = {
    /**
     * 保存一件契约，同一 `dedupeKey` 只留一行：已存在时原样返回旧的那件（不覆盖 summary/facts，也不改状态）。
     * `created` 说明这次是否真的新写入，调用方据此只唤醒一次前厅。
     */
    save: (contract: ContractEnvelope): { contract: ContractEnvelope; created: boolean } => this.atomic(() => {
      const created = Number(this.db.prepare(`INSERT OR IGNORE INTO contract_envelope (id, dedupe_key, kind, status, created, value)
        VALUES (?, ?, ?, ?, ?, ?)`).run(contract.id, contract.dedupeKey, contract.kind, contract.status, contract.createdAt,
        JSON.stringify(contract)).changes) > 0
      return { contract: this.contracts.byDedupe(contract.dedupeKey)!, created }
    }),
    get: (id: string): ContractEnvelope | undefined => {
      const row = this.db.prepare('SELECT value FROM contract_envelope WHERE id = ?').get(id)
      return row ? JSON.parse(String(row.value)) as ContractEnvelope : undefined
    },
    byDedupe: (dedupeKey: string): ContractEnvelope | undefined => {
      const row = this.db.prepare('SELECT value FROM contract_envelope WHERE dedupe_key = ?').get(dedupeKey)
      return row ? JSON.parse(String(row.value)) as ContractEnvelope : undefined
    },
    /**
     * 某张工单的一类契约（`kind` + `sourceTicketId` 两个键精确取），**不带条数上限**，最新的在前。
     *
     * 硬闸与巡检问的是「这件契约在不在」，不是「最近的 500 件里有没有」：契约表没有保留期、也从不删除，
     * `list({ limit })` 的窗口一旦被更多新契约挤满，最旧的那件就从窗口里掉出去，闸门对它静默失效——那正是
     * 2026-12-24 工单 3ad2c09d 退回项 1 指出的失效模式。查询走 `contract_envelope_kind_source` 表达式索引。
     */
    bySource: (ticketId: string, kind: ContractKind): ContractEnvelope[] =>
      this.values('SELECT value FROM contract_envelope WHERE kind = ? AND value ->> \'$.sourceTicketId\' = ? ORDER BY created DESC, rowid DESC',
        kind, ticketId),
    /** Every not-yet-terminal contract (open or awaiting_owner), newest first; the auto-consume scan has no limit. */
    pending: (): ContractEnvelope[] =>
      this.values("SELECT value FROM contract_envelope WHERE status IN ('open', 'awaiting_owner') ORDER BY created DESC, rowid DESC"),
    /** 最新的在前；`status` 收窄到一种状态，`limit` 默认 50。 */
    list: (options: { status?: ContractStatus; limit?: number } = {}): ContractEnvelope[] => options.status
      ? this.values('SELECT value FROM contract_envelope WHERE status = ? ORDER BY created DESC, rowid DESC LIMIT ?', options.status, options.limit ?? 50)
      : this.values('SELECT value FROM contract_envelope ORDER BY created DESC, rowid DESC LIMIT ?', options.limit ?? 50),
    /**
     * 迁移一件契约的状态并/或记下前厅的裁决：`answered` 时补 `answeredAt`。
     * @returns 更新后的契约，未知 id 返回 undefined。
     * @throws 状态不能从当前值迁到目标值时（判据见 `contractCanMove`）。
     */
    update: (id: string, patch: { status?: ContractStatus; resolution?: ContractResolution }): ContractEnvelope | undefined => this.atomic(() => {
      const current = this.contracts.get(id)
      if (!current) return undefined
      const status = patch.status ?? current.status
      if (!contractCanMove(current.status, status)) throw new Error(`contract ${id}: ${current.status} cannot become ${status}`)
      const next: ContractEnvelope = { ...current, status, ...patch.resolution ? { resolution: patch.resolution } : {},
        ...status === 'answered' && current.status !== 'answered' ? { answeredAt: new Date().toISOString() } : {} }
      this.db.prepare('UPDATE contract_envelope SET status = ?, value = ? WHERE id = ?').run(status, JSON.stringify(next), id)
      return next
    }),
  }
  /** Read-only queries for management views, orchestrator tools, and source polling (see `storeReads`). */
  readonly read: ReturnType<typeof storeReads>

  /** Delivery status of a queued message; receipts are retained permanently so message IDs are idempotent. */
  replyStatus(id: string): ReplyStatus | undefined { return this.receipts.get(id)?.status }
  /** Outbox message receipts for channel delivery; only `Outbox` writes to `receipts`. */
  readonly receipts = {
    get: (id: string): Receipt | undefined => this.values<Receipt>('SELECT value FROM outbox WHERE id = ?', id)[0],
    /** Pending message receipts, oldest first. */
    waiting: (): Receipt[] => this.values("SELECT value FROM outbox WHERE value ->> '$.status' = 'pending' ORDER BY rowid"),
    /**
     * 最近 `limit` 条 receipt，**任何状态**（pending / sent / dropped），最新的在前。
     *
     * 巡检要判的是「契约已存在，却仍向前厅投递过纯文本」——真正的双发发生在 `sent` 之后，只看 `waiting()` 只能看见
     * 还没发出去的那一半。receipt 永久保留、没有保留期，所以读已结的那批必须自带一个上限；这条 SQL 只在 `Store` 里写一次。
     */
    recent: (limit: number): Receipt[] => this.values<Receipt>('SELECT value FROM outbox ORDER BY rowid DESC LIMIT ?', limit),
    /** True if an earlier message for the same ticket and conversation is still pending with fewer than `failures` consecutive failed `reply` effect attempts. */
    behind: (id: string, failures: number): boolean => !!this.db.prepare(`SELECT 1 FROM outbox earlier
      JOIN outbox message ON message.id = ? LEFT JOIN effect ON effect.kind = 'reply' AND effect.key = earlier.id
      WHERE earlier.pending = message.pending AND earlier.rowid < message.rowid AND IFNULL(effect.attempts, 0) < ? LIMIT 1`).get(id, failures),
    /**
     * Records a new pending message receipt; an already-recorded message ID keeps its original receipt.
     * @returns Whether the message ID was newly recorded.
     */
    add: (message: OutboundMessage): boolean => {
      const receipt: Receipt = { ...message, status: 'pending' }
      return Number(this.db.prepare('INSERT OR IGNORE INTO outbox (id, value) VALUES (?, ?)').run(message.id, JSON.stringify(receipt)).changes) > 0
    },
    /**
     * Marks a pending receipt as sent or dropped (with drop reason and timestamp), recreating the receipt if the message
     * was withdrawn while being sent so its ID cannot be queued again.
     */
    settle: (message: OutboundMessage, outcome: 'sent' | DropReason): void => {
      // 成功投递时把 dropped 一并清掉：一条曾落 dropped 的 receipt 重新投递成功后，
      // 面板仍按 dropped 列显示「放弃发送」，人会以为消息没送到（2026-11-15 实测）。
      const settled = outcome === 'sent' ? { status: 'sent', dropped: null } : { status: 'dropped', dropped: { at: new Date().toISOString(), reason: outcome } }
      const { id, channel, text, kind, ticketId } = message
      const updated = this.db.prepare("UPDATE outbox SET value = json_patch(value, ?) WHERE id = ? AND value ->> '$.status' = 'pending'")
        .run(JSON.stringify(settled), id)
      if (!Number(updated.changes)) this.db.prepare('INSERT OR IGNORE INTO outbox (id, value) VALUES (?, ?)')
        .run(id, JSON.stringify({ id, channel, text, kind, ...ticketId ? { ticketId } : {}, ...settled }))
    },
    /**
     * Withdraws a pending message that has not yet been sent.
     * @returns Whether a pending message with `id` was waiting and removed.
     */
    withdraw: (id: string): boolean =>
      Number(this.db.prepare("DELETE FROM outbox WHERE id = ? AND value ->> '$.status' = 'pending'").run(id).changes) > 0,
  }
  /**
   * Maintenance history: the latest inspections, one telemetry row per day and the RSI proposals, each trimmed to
   * `MAINTENANCE_RETENTION` as rows are written. The maintenance service is their only writer; the management routes read them.
   */
  readonly maintenance = {
    inspections: {
      /** Saves one inspection by its time (a repeated time replaces it) and drops the oldest beyond the retention. */
      add: (record: MaintenanceInspectionView & { at: string }): void => {
        this.db.prepare('INSERT OR REPLACE INTO maintenance_inspection VALUES (?, ?, ?)').run(record.at, record.health, JSON.stringify(record))
        this.trimRows('maintenance_inspection', 'at', MAINTENANCE_RETENTION.inspections)
      },
      latest: (): MaintenanceInspectionView | undefined => {
        const row = this.db.prepare('SELECT value FROM maintenance_inspection ORDER BY at DESC LIMIT 1').get()
        return row ? JSON.parse(String(row.value)) as MaintenanceInspectionView : undefined
      },
      list: (limit: number = MAINTENANCE_RETENTION.inspections): MaintenanceInspectionView[] =>
        this.db.prepare('SELECT value FROM maintenance_inspection ORDER BY at DESC LIMIT ?').all(limit).map(row => JSON.parse(String(row.value)) as MaintenanceInspectionView),
    },
    metrics: {
      /** Upserts one day's metrics and deletes days older than the retention. */
      save: (day: MaintenanceMetricDay): void => {
        this.db.prepare('INSERT INTO maintenance_metric VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET value=excluded.value').run(day.date, JSON.stringify(day))
        const cutoff = new Date(this.now() - MAINTENANCE_RETENTION.metricDays * 86_400_000).toISOString().slice(0, 10)
        this.db.prepare('DELETE FROM maintenance_metric WHERE day < ?').run(cutoff)
      },
      /** Oldest first, which is the order the rolling windows sum them in. */
      list: (): MaintenanceMetricDay[] => this.db.prepare('SELECT value FROM maintenance_metric ORDER BY day').all().map(row => JSON.parse(String(row.value)) as MaintenanceMetricDay),
    },
    proposals: {
      get: <T extends MaintenanceProposalView = MaintenanceProposalView>(id: string): T | undefined => {
        const row = this.db.prepare('SELECT value FROM maintenance_proposal WHERE id = ?').get(id)
        return row ? JSON.parse(String(row.value)) as T : undefined
      },
      /** Saves one proposal and drops the oldest beyond the retention. */
      save: (proposal: MaintenanceProposalView): void => {
        this.db.prepare(`INSERT INTO maintenance_proposal VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
          fingerprint=excluded.fingerprint, status=excluded.status, created=excluded.created, value=excluded.value`)
          .run(proposal.proposalId, proposal.fingerprint, proposal.status, proposal.createdAt, JSON.stringify(proposal))
        this.trimRows('maintenance_proposal', 'created', MAINTENANCE_RETENTION.proposals)
      },
      /** Newest first. */
      list: (limit: number = MAINTENANCE_RETENTION.proposals): MaintenanceProposalView[] =>
        this.db.prepare('SELECT value FROM maintenance_proposal ORDER BY created DESC LIMIT ?').all(limit).map(row => JSON.parse(String(row.value)) as MaintenanceProposalView),
    },
    /**
     * The inspection sheet flow: one row per 30-minute round, kept for 14 days (at most 672), with the trimmed days
     * folded into `maintenance_sheet_archive` so the detail shrinks while the daily history stays readable.
     */
    sheets: {
      add: (record: MaintenanceSheetView): void => {
        this.db.prepare('INSERT OR REPLACE INTO maintenance_sheet VALUES (?, ?, ?, ?, ?)')
          .run(record.sheetId, record.seq, record.startedAt, record.rsiBatchId ?? null, JSON.stringify(record))
        this.archiveSheets()
      },
      get: (sheetId: string): MaintenanceSheetView | undefined => {
        const row = this.db.prepare('SELECT value FROM maintenance_sheet WHERE id = ?').get(sheetId)
        return row ? JSON.parse(String(row.value)) as MaintenanceSheetView : undefined
      },
      /** Rewrites one stored sheet in place, such as when a later round writes a repair ticket's closure back onto it. */
      save: (record: MaintenanceSheetView): void => {
        this.db.prepare('UPDATE maintenance_sheet SET value = ? WHERE id = ?').run(JSON.stringify(record), record.sheetId)
      },
      latest: (): MaintenanceSheetView | undefined => {
        const row = this.db.prepare('SELECT value FROM maintenance_sheet ORDER BY seq DESC LIMIT 1').get()
        return row ? JSON.parse(String(row.value)) as MaintenanceSheetView : undefined
      },
      /** Newest first. */
      list: (limit: number = MAINTENANCE_RETENTION.sheets): MaintenanceSheetView[] =>
        this.db.prepare('SELECT value FROM maintenance_sheet ORDER BY seq DESC LIMIT ?').all(limit).map(row => JSON.parse(String(row.value)) as MaintenanceSheetView),
      /** Not yet merged into an RSI batch, oldest first: the queue the 24-to-1 cycle drains. */
      pending: (): MaintenanceSheetView[] => this.values('SELECT value FROM maintenance_sheet WHERE rsi IS NULL ORDER BY seq'),
      /** Marks sheets merged into one batch, in the row and in the stored record (the bidirectional trace). */
      markMerged: (sheetIds: readonly string[], batchId: string): void => this.atomic(() => {
        const update = this.db.prepare("UPDATE maintenance_sheet SET rsi = ?, value = json_set(value, '$.rsiBatchId', ?) WHERE id = ?")
        for (const sheetId of sheetIds) update.run(batchId, batchId, sheetId)
      }),
      /** Trimmed days, newest first: counts and the sheet ids the day held. */
      archives: (limit: number = MAINTENANCE_RETENTION.sheetArchiveDays): MaintenanceSheetArchive[] =>
        this.db.prepare('SELECT value FROM maintenance_sheet_archive ORDER BY day DESC LIMIT ?').all(limit).map(row => JSON.parse(String(row.value)) as MaintenanceSheetArchive),
    },
    /** The 12-hour RSI batches: each binds its source sheets, ranked paths and the aggregate proposal it dispatched. */
    rsiBatches: {
      save: (batch: MaintenanceRsiBatchView): void => {
        this.db.prepare('INSERT INTO maintenance_rsi_batch VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET value=excluded.value')
          .run(batch.batchId, batch.seq, batch.at, JSON.stringify(batch))
        this.trimRows('maintenance_rsi_batch', 'at', MAINTENANCE_RETENTION.rsiBatches)
      },
      get: (batchId: string): MaintenanceRsiBatchView | undefined => {
        const row = this.db.prepare('SELECT value FROM maintenance_rsi_batch WHERE id = ?').get(batchId)
        return row ? JSON.parse(String(row.value)) as MaintenanceRsiBatchView : undefined
      },
      latest: (): MaintenanceRsiBatchView | undefined => {
        const row = this.db.prepare('SELECT value FROM maintenance_rsi_batch ORDER BY seq DESC LIMIT 1').get()
        return row ? JSON.parse(String(row.value)) as MaintenanceRsiBatchView : undefined
      },
      /** Newest first. */
      list: (limit: number = MAINTENANCE_RETENTION.rsiBatches): MaintenanceRsiBatchView[] =>
        this.db.prepare('SELECT value FROM maintenance_rsi_batch ORDER BY seq DESC LIMIT ?').all(limit).map(row => JSON.parse(String(row.value)) as MaintenanceRsiBatchView),
    },
  }
  /** Deletes the rows of an internal history table beyond the newest `keep`, ordered by `column`; both names are literals from this file. */
  private trimRows(table: 'maintenance_inspection' | 'maintenance_proposal' | 'maintenance_rsi_batch', column: 'at' | 'created', keep: number): void {
    this.db.prepare(`DELETE FROM ${table} WHERE ${column} NOT IN (SELECT ${column} FROM ${table} ORDER BY ${column} DESC LIMIT ?)`).run(keep)
  }
  /**
   * Folds every sheet outside the retention (older than 14 days, or beyond the newest 672) into its day's archive row
   * before deleting it. Idempotent: a day already archived accumulates the counts of the rows trimmed later.
   */
  private archiveSheets(): void {
    const cutoff = new Date(this.now() - MAINTENANCE_RETENTION.sheetDays * 86_400_000).toISOString()
    const beyond = `started < ? OR id NOT IN (SELECT id FROM maintenance_sheet ORDER BY seq DESC LIMIT ?)`
    const doomed = this.db.prepare(`SELECT value FROM maintenance_sheet WHERE ${beyond}`).all(cutoff, MAINTENANCE_RETENTION.sheets) as { value: string }[]
    if (!doomed.length) return
    this.atomic(() => {
      const byDay = new Map<string, MaintenanceSheetArchive>()
      for (const row of doomed) {
        const sheet = JSON.parse(row.value) as MaintenanceSheetView
        const day = sheet.startedAt.slice(0, 10)
        const archive = byDay.get(day) ?? { day, sheets: 0, merged: 0, paths: 0, errors: 0, health: 'ok', sheetIds: [] }
        archive.sheets += 1
        if (sheet.rsiBatchId) archive.merged += 1
        archive.paths += sheet.optimizationPaths.length
        archive.errors += sheet.errors.length
        if (SEVERITY_RANK[sheet.health] > SEVERITY_RANK[archive.health]) archive.health = sheet.health
        archive.sheetIds.push(sheet.sheetId)
        byDay.set(day, archive)
      }
      for (const archive of byDay.values()) {
        const row = this.db.prepare('SELECT value FROM maintenance_sheet_archive WHERE day = ?').get(archive.day)
        if (row) {
          const existing = JSON.parse(String(row.value)) as MaintenanceSheetArchive
          archive.sheets += existing.sheets
          archive.merged += existing.merged
          archive.paths += existing.paths
          archive.errors += existing.errors
          archive.sheetIds.unshift(...existing.sheetIds)
          if (SEVERITY_RANK[existing.health] > SEVERITY_RANK[archive.health]) archive.health = existing.health
        }
        this.db.prepare('INSERT INTO maintenance_sheet_archive VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET value=excluded.value')
          .run(archive.day, JSON.stringify(archive))
      }
      this.db.prepare(`DELETE FROM maintenance_sheet WHERE ${beyond}`).run(cutoff, MAINTENANCE_RETENTION.sheets)
      this.db.prepare('DELETE FROM maintenance_sheet_archive WHERE day NOT IN (SELECT day FROM maintenance_sheet_archive ORDER BY day DESC LIMIT ?)')
        .run(MAINTENANCE_RETENTION.sheetArchiveDays)
    })
  }
}
export { key, threadKey }
export type { ChannelRef }
