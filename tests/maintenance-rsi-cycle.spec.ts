/**
 * The dynamic RSI assessment cycle (卷宗 §4.1/§4.4): the sliding-window triggers (an anomaly spike across instances,
 * the active cadence, the idle floor and a manual merge), fingerprint merging with the cap and the dismissal cool-down,
 * the quiet `no_action` window, single-flight behaviour, the front-hall review verdicts, the bidirectional trace
 * between an assessment and its source sheets, and the tiered verification windows with their rollback proposal.
 *
 * They run on a real Store in a temporary directory with an injected clock, a collecting main-Session relay and a
 * collecting front-hall delivery.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { KV, type ArchitectureSnapshot } from '../src/kv.ts'
import { Rsi, riskOfPath, type RsiProposalInput, type RsiRecord } from '../src/maintenance/rsi.ts'
import { weekStamp } from '../src/maintenance/architecture.ts'
import { Maintenance } from '../src/maintenance/service.ts'
import { HOLD_ZOMBIE_RECURRENCE, INSPECTION_SLOW_MS, RSI_MAX_PATHS } from '../src/maintenance/thresholds.ts'
import type { MaintenanceBatchPath, MaintenanceOptimizationPath, MaintenanceProposalStatus, MaintenanceProposalView, MaintenanceRsiBatchView,
  MaintenanceSheetView } from '../src/app/views/maintenance.ts'
import type { ViewHost } from '../src/app/views/records.ts'
import type { Ticket, Trigger } from '../src/core/index.ts'
import { contractId, contractOf } from '../src/core/index.ts'

const NOW = '2026-12-19T12:00:00.000Z'
let directory: string
let store: Store
/**
 * The clock the Store's retention reads (`metricDays` / `sheetDays`). It starts on this spec's fixed calendar (`NOW`)
 * so sheets added before `rsiOf()` are trimmed relative to that calendar, not to the day the suite happens to run;
 * `rsiOf` then points it at the loop's injected clock for the rest of the scenario.
 */
let storeClock: () => number = () => Date.parse(NOW)
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'dsh-superagent-cycle-'))
  storeClock = () => Date.parse(NOW)
  store = new Store(join(directory, 'orchestrator.sqlite'), () => {}, () => storeClock())
})
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })

/** 高风险落点（权限与准入围栏，按影响面判高）：默认用它，让评审类用例仍走前厅；中低风险的直通另用 `autoPathOf`。 */
const pathOf = (fingerprint: string, severity: 'warn' | 'mismatch' = 'warn'): MaintenanceOptimizationPath =>
  ({ fingerprint, area: 'config', symptom: `${fingerprint} 症状`, evidence: `${fingerprint} 证据`, suggestedPath: 'src/policy.ts 的权限与准入围栏', severity })
/** 中低风险落点：常规模块内部调整，直接进调度层管道。 */
const autoPathOf = (fingerprint: string, severity: 'warn' | 'mismatch' = 'warn'): MaintenanceOptimizationPath =>
  ({ fingerprint, area: 'config', symptom: `${fingerprint} 症状`, evidence: `${fingerprint} 证据`, suggestedPath: 'src/app/views/maintenance.ts', severity })
const sheet = (seq: number, startedAt = NOW, optimizationPaths: MaintenanceOptimizationPath[] = [], durationMs = 100): MaintenanceSheetView => ({
  sheetId: `insp-20261219-${String(seq).padStart(4, '0')}`, seq, startedAt, finishedAt: startedAt, durationMs, trigger: 'scheduled', health: 'ok',
  status: 'completed', archivedAt: startedAt,
  stallCheck: { scanned: 0, holds: 0, stuck: 0, woken: [], repairs: [], unresolved: [] }, findings: [], optimizationPaths,
  rsiBatchId: null, errors: []
})
const ticket = (id: string, extra: Partial<Ticket> = {}): Ticket => ({ id, title: id, decisionId: 'd', channels: [], assignments: [], inputs: [],
  undelivered: [], createdAt: NOW, updatedAt: NOW, origin: { triggerId: 'e1', triggerIds: ['e1'] },
  mandate: { strength: 'explicit', policyVersion: 'v', basis: { via: 'listed' }, actor: { source: 'feishu', id: 'ou_a' }, scope: '' }, ...extra })
/**
 * A sheet as a stalled round stores it: the probe finding is also an optimization path, and the stall check
 * leaves the same fingerprint unresolved. `fingerprints` are the bare finding fingerprints (no `probe:` prefix).
 */
const stuckSheet = (seq: number, fingerprints: string[]): MaintenanceSheetView => ({
  ...sheet(seq, NOW, fingerprints.map(fingerprint => pathOf(`probe:${fingerprint}`, 'mismatch'))),
  stallCheck: { scanned: fingerprints.length, holds: 0, stuck: fingerprints.length, woken: [], repairs: [],
    unresolved: fingerprints.map(fingerprint => ({ fingerprint, probeId: 'session.stale-ticket', summary: `${fingerprint} 卡住` })) } })
const rsiOf = (clock: () => string, extra: { sheetBatchSize?: number; staleMs?: number; executorLive?: (ticketId: string) => boolean
  fileLines?: (path: string) => number | undefined; rescanArchitecture?: () => Promise<ArchitectureSnapshot | undefined> } = {}) => {
  // The Store's retention follows the loop's clock: sheets written at 12-10 stay while the scenario lives in December.
  storeClock = () => Date.parse(clock())
  const relayed: { id: string; text: string }[] = []
  const front: { id: string; text: string }[] = []
  const triggers: Trigger[] = []
  const rsi = new Rsi({ store, relay: (id, text) => relayed.push({ id, text }), front: (id, text) => { front.push({ id, text }); return 'session-front' },
    receive: trigger => { triggers.push(trigger) },
    now: () => new Date(clock()), ...extra })
  return { rsi, relayed, front, triggers }
}
const addSheets = (from: number, count: number, paths: MaintenanceOptimizationPath[] = [], startedAt = NOW): void => {
  for (let index = 0; index < count; index++) store.maintenance.sheets.add(sheet(from + index, startedAt, paths))
}
/** A landing ticket, ended at `at`: the one landing evidence `verify` accepts (a completed ticket linked to the proposal). */
const landed = (id: string, at: string, outcome: 'completed' | 'stopped' = 'completed'): void => {
  store.tickets.save(ticket(id, { ended: { at, by: 'orchestrator', outcome } }))
}
/** `date` shifted by whole days, in the UTC calendar the windows count in. */
const shift = (date: string, days: number): string => new Date(Date.parse(`${date}T00:00:00.000Z`) + days * 86_400_000).toISOString().slice(0, 10)
/**
 * Seeds one metric day row per calendar day `from`..`to` (inclusive), the way a running deployment accumulates them:
 * a day with no events still has a row (empty `metrics`), which is what tells "0 events" from "not collected".
 */
const seedRows = (from: string, to: string, metrics: (date: string) => Record<string, number> = () => ({})): void => {
  for (let date = from; date <= to; date = shift(date, 1)) store.maintenance.metrics.save({ date, metrics: metrics(date) })
}
/** The stored record as the loop keeps it, beyond the contract view `rsi.list()` returns. */
const storedOf = (id: string): RsiRecord => store.maintenance.proposals.get<RsiRecord>(id)!
/** The stored bytes of one proposal row, for idempotency assertions: a second pass writes nothing. */
const rawStored = (id: string): string => String(store.db.prepare('SELECT value FROM maintenance_proposal WHERE id = ?').get(id)?.value)

describe('dynamic assessment triggers (卷宗 §4.1)', () => {
  /** The persisted cadence anchor: a test decides which layer it exercises instead of inheriting one. */
  const anchor = (lastMergedAt: string | undefined, lastCompleted = 0): void => {
    store.set(KV.maintenance.rsiCycle, { ...lastMergedAt ? { lastMergedAt } : {}, lastBatchSeq: 0, pendingSheetIds: [], lastCompleted })
  }
  /** One inspection round carrying findings, as the Store keeps it (a class recurs across instances only by its ids). */
  const round = (at: string, findings: { fingerprint: string; severity?: 'ok' | 'warn' | 'mismatch' }[]): void => {
    store.maintenance.inspections.add({ at, health: 'mismatch', findings: findings.map(item => ({ probeId: 'session.stale-ticket',
      category: 'session' as const, severity: item.severity ?? 'mismatch', code: 'maintenance.probe.session.stale-ticket.mismatch',
      summary: item.fingerprint, evidence: `${item.fingerprint} 的一手证据`, fingerprint: item.fingerprint, checkedAt: at })) })
  }
  const endedNow = { at: NOW, by: 'executor' as const, outcome: 'completed' as const }

  it('no longer merges just because 24 sheets piled up; a manual trigger still merges and traces both ways', async () => {
    addSheets(1, 24, [pathOf('probe:x')])
    const { rsi, relayed, front } = rsiOf(() => NOW)
    expect(await rsi.cycle()).toBeUndefined()
    expect(store.maintenance.sheets.pending()).toHaveLength(24)
    const assessment = await rsi.cycle({ force: true })
    expect(assessment).toMatchObject({ status: 'pending_main_review', sheetIds: Array.from({ length: 24 }, (_, index) => `insp-20261219-${String(index + 1).padStart(4, '0')}`) })
    expect(assessment!.paths).toHaveLength(1)
    expect(assessment!.paths[0]).toMatchObject({ fingerprint: 'probe:x', occurrences: 24 })
    expect(assessment!.stats).toMatchObject({ sheets: 24, completed: 24, repairDispatched: 0 })
    expect(front).toHaveLength(1)
    // 评审包不再发长文：只发契约唤醒签，证据在契约台账里。
    expect(front[0]!.id).toBe(`contract:${contractId(`rsi-review:${assessment!.batchId}`)}`)
    expect(front[0]!.text).toContain(`RSI 高风险评估单 ${assessment!.batchId}`)
    expect(store.contracts.get(contractId(`rsi-review:${assessment!.batchId}`))).toMatchObject({ kind: 'rsi_review',
      assessmentId: assessment!.batchId, status: 'open',
      facts: expect.stringContaining(`覆盖已存档巡检单 ${assessment!.sheetIds.length} 张`) })
    expect(relayed).toHaveLength(0)
    expect(store.maintenance.proposals.list()).toHaveLength(0)
    // Bidirectional trace: the assessment names the sheets, every sheet names the assessment.
    for (const sheetId of assessment!.sheetIds) expect(store.maintenance.sheets.get(sheetId)!.rsiBatchId).toBe(assessment!.batchId)
    expect(store.maintenance.rsiBatches.latest()!.sheetIds).toEqual(assessment!.sheetIds)
    expect(store.get(KV.maintenance.rsiCycle)).toMatchObject({ lastBatchSeq: 1, pendingSheetIds: [] })
  })

  it('merges a waiting queue on the 12-hour idle floor, and scans once at 24 hours even with nothing waiting', async () => {
    let clock = NOW
    addSheets(1, 5)
    anchor('2026-12-19T01:00:00.000Z')
    const { rsi, front } = rsiOf(() => clock)
    expect(await rsi.cycle()).toBeUndefined()
    expect(store.get(KV.maintenance.rsiCycle)!.pendingSheetIds).toHaveLength(5)
    clock = '2026-12-19T13:00:00.000Z'
    const window = await rsi.cycle()
    expect(window).toMatchObject({ status: 'no_action', sheetIds: ['insp-20261219-0001', 'insp-20261219-0002', 'insp-20261219-0003',
      'insp-20261219-0004', 'insp-20261219-0005'] })
    // A quiet window sends nothing and closes every sheet.
    expect(front).toHaveLength(0)
    expect(store.maintenance.sheets.pending()).toHaveLength(0)
    // 24 hours after the last merge the rule scan runs even with no sheet waiting, and stays silent.
    clock = '2026-12-20T13:00:00.000Z'
    expect(await rsi.cycle()).toMatchObject({ status: 'no_action', sheetIds: [], paths: [] })
    expect(front).toHaveLength(0)
  })

  it('merges at once when one class recurs across three tickets in 24 hours, and debounces that class for 30 minutes', async () => {
    let clock = NOW
    round('2026-12-19T01:00:00.000Z', [{ fingerprint: 'session:stale-ticket:t1' }])
    round('2026-12-19T02:00:00.000Z', [{ fingerprint: 'session:stale-ticket:t2' }])
    round('2026-12-19T03:00:00.000Z', [{ fingerprint: 'session:stale-ticket:t3' }])
    const { rsi } = rsiOf(() => clock)
    const spike = await rsi.cycle()
    expect(spike).toMatchObject({ status: 'dispatched' })
    expect(spike!.paths.map(path => path.fingerprint)).toContain('probe:session:stale-ticket')
    expect(spike!.paths[0]!.symptom).toContain('3 个不同实例')
    // The debounce: the same class is not assessed again within 30 minutes, and is after it.
    clock = '2026-12-19T12:10:00.000Z'
    expect(await rsi.cycle()).toBeUndefined()
    clock = '2026-12-19T12:31:00.000Z'
    expect(await rsi.cycle()).not.toBeUndefined()
  })

  it('does not spike on two tickets of one class, or once its latest round is green again', async () => {
    round('2026-12-19T01:00:00.000Z', [{ fingerprint: 'session:stale-ticket:t1' }])
    round('2026-12-19T02:00:00.000Z', [{ fingerprint: 'session:stale-ticket:t2' }])
    const { rsi } = rsiOf(() => NOW)
    expect(await rsi.cycle()).toBeUndefined()
    round('2026-12-19T03:00:00.000Z', [{ fingerprint: 'session:stale-ticket:t3' }])
    round('2026-12-19T04:00:00.000Z', [{ fingerprint: 'session:stale-ticket:t1', severity: 'ok' }])
    // The newest round of the class is green: the spike is gone, however many instances were hit before.
    expect(await rsi.cycle()).toBeUndefined()
  })

  it('treats a rework rate over the last ten ended tickets as a spike of its own', async () => {
    for (let index = 0; index < 7; index++) store.tickets.save(ticket(`ok${index}`, { ended: endedNow }))
    for (let index = 0; index < 3; index++) store.tickets.save(ticket(`rw${index}`, { ended: endedNow, reopen: { count: 1, at: NOW, reason: 'rework' } }))
    const { rsi } = rsiOf(() => NOW)
    const spike = await rsi.cycle()
    expect(spike).toMatchObject({ status: 'dispatched' })
    expect(spike!.paths.map(path => path.fingerprint)).toContain('rework:rate')
  })

  it('scans every 8 completed tickets in an active period, at least 4 hours apart', async () => {
    let clock = NOW
    anchor('2026-12-19T07:00:00.000Z')
    for (let index = 0; index < 7; index++) store.tickets.save(ticket(`c${index}`, { ended: endedNow }))
    const { rsi } = rsiOf(() => clock)
    expect(await rsi.cycle()).toBeUndefined()
    store.tickets.save(ticket('c7', { ended: endedNow }))
    expect(await rsi.cycle()).not.toBeUndefined()
    for (let index = 8; index < 16; index++) store.tickets.save(ticket(`c${index}`, { ended: endedNow }))
    // Eight more completed, but the last assessment is minutes old: the 4-hour floor is not met.
    expect(await rsi.cycle()).toBeUndefined()
    clock = '2026-12-19T16:00:01.000Z'
    expect(await rsi.cycle()).not.toBeUndefined()
  })

  it('merges early on a manual trigger, not before', async () => {
    addSheets(1, 2, [pathOf('probe:m', 'mismatch')])
    const { rsi, front } = rsiOf(() => NOW)
    expect(await rsi.cycle()).toBeUndefined()
    const assessment = await rsi.cycle({ force: true })
    expect(assessment).toMatchObject({ status: 'pending_main_review' })
    expect(front).toHaveLength(1)
    // 同类指纹在待审期间被冷却：再触发不会堆第二张同类单，但合并照常进行、巡检单被消费并留下理由。
    addSheets(3, 2, [pathOf('probe:m', 'mismatch')])
    const cooled = await rsi.cycle({ force: true })
    expect(cooled).toMatchObject({ status: 'no_action' })
    expect(cooled!.droppedPaths!.find(item => item.fingerprint === 'probe:m')!.reason).toContain('同类待审')
  })

  it('joins a running merge instead of starting a second one', async () => {
    addSheets(1, 24, [pathOf('probe:x')])
    anchor('2026-12-19T00:00:00.000Z')
    const { rsi } = rsiOf(() => NOW)
    const [first, second] = await Promise.all([rsi.cycle(), rsi.cycle()])
    expect(first!.batchId).toBe(second!.batchId)
    expect(store.maintenance.rsiBatches.list()).toHaveLength(1)
    expect(store.maintenance.sheets.pending()).toHaveLength(0)
  })
})

describe('assessment contents', () => {
  it('dedupes by fingerprint, orders by severity then frequency, and caps at five paths', async () => {
    const many = Array.from({ length: 8 }, (_, index) => pathOf(`c${index}`))
    for (let seq = 1; seq <= 24; seq++) {
      store.maintenance.sheets.add(sheet(seq, NOW, [pathOf('a'), ...seq <= 3 ? [pathOf('b', 'mismatch')] : [], ...many]))
    }
    const assessment = (await rsiOf(() => NOW).rsi.cycle({ force: true }))!
    expect(assessment.paths).toHaveLength(RSI_MAX_PATHS)
    // The only mismatch goes first, the rest are the most frequent, ties broken by fingerprint.
    expect(assessment.paths.map(path => path.fingerprint)).toEqual(['b', 'a', 'c0', 'c1', 'c2'])
    expect(assessment.paths.find(path => path.fingerprint === 'a')!.occurrences).toBe(24)
    expect(assessment.paths.find(path => path.fingerprint === 'b')!.occurrences).toBe(3)
  })

  it('judges reload resume and inspection duration once, each under one fingerprint', async () => {
    store.maintenance.metrics.save({ date: '2026-12-19', metrics: { 'reload.interrupted': 6, 'reload.recovered': 1 } })
    for (let seq = 1; seq <= 24; seq++) store.maintenance.sheets.add(sheet(seq, NOW, [], INSPECTION_SLOW_MS))
    const assessment = (await rsiOf(() => NOW).rsi.cycle({ force: true }))!
    const fingerprints = assessment.paths.map(path => path.fingerprint)
    expect(fingerprints.filter(item => item === 'inspection:duration')).toHaveLength(1)
    expect(fingerprints.filter(item => item === 'reload:resume')).toHaveLength(1)
    expect(assessment.paths.find(path => path.fingerprint === 'reload:resume')!.severity).toBe('mismatch')
  })

  it('counts one finding once when its probe path and its zombie judgement name the same fingerprint', async () => {
    store.tickets.save(ticket('t1', { updatedAt: '2026-12-17T12:00:00.000Z' }))
    for (let seq = 1; seq <= 24; seq++) store.maintenance.sheets.add(stuckSheet(seq, ['session:stale-ticket:t1']))
    const assessment = (await rsiOf(() => NOW).rsi.cycle({ force: true }))!
    const paths = assessment.paths.filter(path => path.fingerprint.includes('session:stale-ticket'))
    // One finding, one class path: not the probe copy and the zombie copy side by side, and no ticket id in the name.
    expect(paths).toHaveLength(1)
    expect(paths[0]).toMatchObject({ fingerprint: 'probe:session:stale-ticket', occurrences: 1 })
    expect(paths[0]!.sheets).toHaveLength(24)
    // Past the recurrence gate the zombie evidence is folded in, not listed as a second path.
    expect(paths[0]!.evidence).toContain('复发：')
    expect(assessment.paths.map(path => path.fingerprint)).not.toContain('stall:zombie:session:stale-ticket:t1')
  })

  it('does not let the probe copy lift a zombie over its recurrence gate', async () => {
    const named = ['t2a', 't2b', 't2c']
    for (let seq = 1; seq <= HOLD_ZOMBIE_RECURRENCE - 1; seq++) store.maintenance.sheets.add(stuckSheet(seq, named.map(id => `session:stale-ticket:${id}`)))
    const assessment = (await rsiOf(() => NOW).rsi.cycle({ force: true }))!
    const path = assessment.paths.find(item => item.fingerprint === 'probe:session:stale-ticket')!
    // Three instances qualify the class, but each zombie fingerprint has only two sheets: the gate is not reached by adding them up.
    expect(path.occurrences).toBe(named.length)
    expect(path.evidence).not.toContain('复发：')
  })

  it('drops a path whose ticket ended, went quiet or has a live executor, keeping the reason it was dropped', async () => {
    store.tickets.save(ticket('done', { updatedAt: '2026-12-17T12:00:00.000Z', ended: { at: '2026-12-18T00:00:00.000Z', by: 'orchestrator', outcome: 'completed' } }))
    store.tickets.save(ticket('fresh', { updatedAt: '2026-12-19T11:30:00.000Z' }))
    store.tickets.save(ticket('live', { updatedAt: '2026-12-17T12:00:00.000Z' }))
    store.tickets.save(ticket('quiet', { updatedAt: '2026-12-17T12:00:00.000Z' }))
    const named = ['done', 'fresh', 'live', 'quiet']
    for (let seq = 1; seq <= 24; seq++) store.maintenance.sheets.add(sheet(seq, NOW, named.map(name => pathOf(`probe:session:stale-ticket:${name}`, 'mismatch'))))
    const assessment = (await rsiOf(() => NOW, { executorLive: id => id === 'live' }).rsi.cycle({ force: true }))!
    // 只有 quiet 仍是活的实例；类级聚合后只留一条不含 id 的 path。
    expect(assessment.paths.map(path => path.fingerprint)).toEqual(['probe:session:stale-ticket'])
    expect(assessment.paths[0]!.occurrences).toBe(1)
    const dropped = assessment.droppedPaths ?? []
    expect(dropped.map(item => item.fingerprint).sort()).toEqual(['probe:session:stale-ticket:done',
      'probe:session:stale-ticket:fresh', 'probe:session:stale-ticket:live'])
    expect(dropped.find(item => item.fingerprint.endsWith(':done'))!.reason).toContain('已结束')
    expect(dropped.find(item => item.fingerprint.endsWith(':fresh'))!.reason).toContain('不再超静默')
    expect(dropped.find(item => item.fingerprint.endsWith(':live'))!.reason).toContain('活执行体')
  })

  it('drops a path whose ticket is legitimately held, blocked in review or waiting on a verdict', async () => {
    const silent = '2026-12-17T12:00:00.000Z'
    store.tickets.save(ticket('held', { updatedAt: silent,
      hold: { at: '2026-12-19T09:00:00.000Z', kind: 'waiting_tickets', reason: '等前置单 t9 结束', watchTickets: ['t9'] } }))
    store.tickets.save(ticket('blocked', { updatedAt: silent,
      reviewState: { state: 'blocked', at: '2026-12-19T10:00:00.000Z', summary: '三项待拍板' } }))
    store.tickets.save(ticket('verdict', { updatedAt: silent, assignments: [
      { id: 'a1', state: 'running', createdAt: silent, report: { state: 'blocked', summary: '缺凭据', at: '2026-12-19T11:00:00.000Z' } }] }))
    const named = ['held', 'blocked', 'verdict']
    for (let seq = 1; seq <= 24; seq++) {
      store.maintenance.sheets.add(sheet(seq, NOW, named.map(name => pathOf(`probe:session:stale-ticket:${name}`, 'mismatch'))))
    }
    const assessment = (await rsiOf(() => NOW).rsi.cycle({ force: true }))!
    // 合法挂起、review 报阻、最新报告等裁决都不是「会话续接断了」：三条都丢，且各自留下理由。
    expect(assessment.paths).toEqual([])
    const dropped = assessment.droppedPaths ?? []
    expect(dropped.map(item => item.fingerprint).sort()).toEqual(named.map(name => `probe:session:stale-ticket:${name}`).sort())
    const reasonOf = (name: string): string => dropped.find(item => item.fingerprint.endsWith(`:${name}`))!.reason
    expect(reasonOf('held')).toContain('已合法挂起')
    expect(reasonOf('held')).toContain('waiting_tickets')
    expect(reasonOf('held')).toContain('等前置单 t9 结束')
    expect(reasonOf('held')).toContain('2026-12-19T09:00:00.000Z')
    expect(reasonOf('blocked')).toContain('报阻')
    expect(reasonOf('blocked')).toContain('三项待拍板')
    expect(reasonOf('verdict')).toContain('等裁决')
    expect(reasonOf('verdict')).toContain('blocked')
    expect(reasonOf('verdict')).toContain('2026-12-19T11:00:00.000Z')
  })

  it('drops a path whose ticket waits for its close or for an answer, dead-hold paths included', async () => {
    const silent = '2026-12-17T12:00:00.000Z'
    const pendingClose = { at: '2026-12-19T10:00:00.000Z', by: 'review' as const, outcome: 'merged' as const,
      summary: '已交卷等关单', proposedAt: '2026-12-19T10:00:00.000Z' }
    store.tickets.save(ticket('closing', { updatedAt: silent, pendingClose }))
    store.tickets.save(ticket('asking', { updatedAt: silent,
      attention: { id: 'q1', question: '要合并 PR 还是关闭？', askedAt: '2026-12-19T08:00:00.000Z' } }))
    // 旧记录没有 askedAt：提问时间落到 lastAskedAt。
    store.tickets.save(ticket('asked-before', { updatedAt: silent,
      attention: { id: 'q2', question: '复核还在吗', lastAskedAt: '2026-12-19T09:30:00.000Z' } }))
    // hold 也在：待关单 / 等回答按 ticketStage 的优先级先判，dead-hold path 同样先被这两种合法等待丢掉。
    store.tickets.save(ticket('closing-held', { updatedAt: silent, pendingClose,
      hold: { at: '2026-12-19T09:00:00.000Z', kind: 'waiting_workers', reason: '等执行体' } }))
    store.tickets.save(ticket('asking-held', { updatedAt: silent,
      attention: { id: 'q3', question: '选 A 还是 B？', askedAt: '2026-12-19T07:00:00.000Z' },
      hold: { at: '2026-12-19T09:00:00.000Z', kind: 'waiting_workers', reason: '等执行体' } }))
    const named = ['probe:session:stale-ticket:closing', 'probe:session:stale-ticket:asking', 'probe:session:stale-ticket:asked-before',
      'probe:session:dead-hold:closing-held:long_hold', 'probe:session:dead-hold:asking-held:long_hold']
    for (let seq = 1; seq <= 24; seq++) store.maintenance.sheets.add(sheet(seq, NOW, named.map(fingerprint => pathOf(fingerprint, 'mismatch'))))
    const assessment = (await rsiOf(() => NOW).rsi.cycle({ force: true }))!
    expect(assessment.paths).toEqual([])
    const dropped = assessment.droppedPaths ?? []
    expect(dropped.map(item => item.fingerprint).sort()).toEqual([...named].sort())
    const reasonOf = (fingerprint: string): string => dropped.find(item => item.fingerprint === fingerprint)!.reason
    expect(reasonOf('probe:session:stale-ticket:closing')).toContain('待关单')
    expect(reasonOf('probe:session:stale-ticket:closing')).toContain('2026-12-19T10:00:00.000Z')
    expect(reasonOf('probe:session:stale-ticket:closing')).toContain('merged')
    expect(reasonOf('probe:session:stale-ticket:asking')).toContain('等人工回答')
    expect(reasonOf('probe:session:stale-ticket:asking')).toContain('要合并 PR 还是关闭？')
    expect(reasonOf('probe:session:stale-ticket:asking')).toContain('2026-12-19T08:00:00.000Z')
    expect(reasonOf('probe:session:stale-ticket:asked-before')).toContain('2026-12-19T09:30:00.000Z')
    expect(reasonOf('probe:session:dead-hold:closing-held:long_hold')).toContain('待关单')
    expect(reasonOf('probe:session:dead-hold:asking-held:long_hold')).toContain('等人工回答')
  })

  it('keeps a dead-hold path only while its code still matches the current hold, under every prefix', async () => {
    store.tickets.save(ticket('prereq-done', { ended: { at: '2026-12-18T00:00:00.000Z', by: 'executor', outcome: 'completed' } }))
    store.tickets.save(ticket('held', { updatedAt: '2026-12-17T12:00:00.000Z',
      hold: { at: '2026-12-19T09:00:00.000Z', kind: 'waiting_tickets', reason: '等前置单', watchTickets: ['prereq-done'] } }))
    const matching = ['probe:session:dead-hold:held:dead_hold_prereq', 'stall:zombie:session:dead-hold:held:dead_hold_prereq',
      'probe:recurring:session:dead-hold:held:dead_hold_prereq']
    for (let seq = 1; seq <= 24; seq++) {
      store.maintenance.sheets.add(sheet(seq, NOW,
        [pathOf('probe:session:stale-ticket:held', 'mismatch'), ...matching.map(fingerprint => pathOf(fingerprint, 'mismatch'))]))
    }
    const assessment = (await rsiOf(() => NOW).rsi.cycle({ force: true }))!
    // 当前 hold 的前置单已结束，判 dead_hold_prereq：三种前缀是同一个 finding，聚合成一条不含工单号的类级 path。
    expect(assessment.paths.map(path => path.fingerprint)).toEqual(['probe:session:dead-hold:dead_hold_prereq'])
    expect(assessment.droppedPaths?.map(item => item.fingerprint)).toEqual(['probe:session:stale-ticket:held'])
  })

  it('drops a dead-hold path whose hold was released, moved past, replaced by a legitimate wait, or judged under a new code', async () => {
    const silent = '2026-12-17T12:00:00.000Z'
    // hold 已被解除：工单上已经没有 hold。
    store.tickets.save(ticket('released', { updatedAt: silent }))
    // 更晚的报告已推进工单：hold 不再覆盖当前步骤。
    store.tickets.save(ticket('moved', { updatedAt: silent,
      hold: { at: '2026-12-18T00:00:00.000Z', kind: 'waiting_workers', reason: '旧 hold' },
      assignments: [{ id: 'a1', state: 'running', createdAt: '2026-12-18T00:00:00.000Z',
        report: { state: 'progress', summary: '继续跑', at: '2026-12-18T06:00:00.000Z' } }] }))
    // 被替换成合法 hold：等一张仍在办的前置工单，未到长挂起阈值。
    store.tickets.save(ticket('open-prereq'))
    store.tickets.save(ticket('external', { updatedAt: silent,
      hold: { at: '2026-12-19T11:00:00.000Z', kind: 'waiting_tickets', reason: '等上游窗口', watchTickets: ['open-prereq'] } }))
    // 同一工单的当前判定是 dead_hold_workers，旧 path 记的却是 long_hold_workers。
    store.tickets.save(ticket('changed', { updatedAt: silent,
      hold: { at: '2026-12-19T09:00:00.000Z', kind: 'waiting_workers', reason: '等执行体' } }))
    const named = ['probe:session:dead-hold:released:dead_hold_workers', 'probe:session:dead-hold:moved:dead_hold_workers',
      'probe:session:dead-hold:external:dead_hold_workers', 'probe:session:dead-hold:changed:long_hold_workers']
    for (let seq = 1; seq <= 24; seq++) store.maintenance.sheets.add(sheet(seq, NOW, named.map(fingerprint => pathOf(fingerprint, 'mismatch'))))
    const assessment = (await rsiOf(() => NOW).rsi.cycle({ force: true }))!
    expect(assessment.paths).toEqual([])
    const dropped = assessment.droppedPaths ?? []
    expect(dropped.map(item => item.fingerprint).sort()).toEqual([...named].sort())
    const reasonOf = (fingerprint: string): string => dropped.find(item => item.fingerprint === fingerprint)!.reason
    expect(reasonOf(named[0]!)).toContain('hold 已解除')
    expect(reasonOf(named[1]!)).toContain('已被更晚的报告/输入/授权推进')
    expect(reasonOf(named[1]!)).toContain('不再覆盖当前步骤')
    expect(reasonOf(named[2]!)).toContain('仍是合法等待')
    expect(reasonOf(named[2]!)).toContain('open-prereq')
    expect(reasonOf(named[3]!)).toContain('long_hold_workers')
    expect(reasonOf(named[3]!)).toContain('dead_hold_prereq')
  })

  it('resolves a watched ticket by the probe short-id rule, so an ended prerequisite is kept instead of read as a legitimate wait', async () => {
    // `hold.watchTickets` 原样存请求里的 id（tickets.ts:1322），旧 hold 的 reason 解析出来的是 8 位短号（stage.ts:157-162）；
    // 「一个 id 指向哪张工单」的判据是 ticketIdMatches（stage.ts:146），探针与 hold 释放路径都按它解析。
    store.tickets.save(ticket('cafe0001-worker-done', { ended: { at: '2026-12-18T00:00:00.000Z', by: 'executor', outcome: 'completed' } }))
    store.tickets.save(ticket('cafe0002-worker-open'))
    store.tickets.save(ticket('short-ended', { updatedAt: '2026-12-17T12:00:00.000Z',
      hold: { at: '2026-12-19T09:00:00.000Z', kind: 'waiting_tickets', reason: '等前置单', watchTickets: ['cafe0001'] } }))
    store.tickets.save(ticket('short-open', { updatedAt: '2026-12-17T12:00:00.000Z',
      hold: { at: '2026-12-19T09:00:00.000Z', kind: 'waiting_tickets', reason: '等前置单', watchTickets: ['cafe0002'] } }))
    const named = ['probe:session:dead-hold:short-ended:dead_hold_prereq', 'probe:session:dead-hold:short-open:dead_hold_prereq']
    for (let seq = 1; seq <= 24; seq++) store.maintenance.sheets.add(sheet(seq, NOW, named.map(fingerprint => pathOf(fingerprint, 'mismatch'))))
    const assessment = (await rsiOf(() => NOW).rsi.cycle({ force: true }))!
    // 短号指向的工单已结束：判 wake，实例保留并按类聚合；未结束的那张仍是合法等待，实例丢弃。
    expect(assessment.paths.map(path => path.fingerprint)).toEqual(['probe:session:dead-hold:dead_hold_prereq'])
    const dropped = assessment.droppedPaths ?? []
    expect(dropped.map(item => item.fingerprint)).toEqual(['probe:session:dead-hold:short-open:dead_hold_prereq'])
    expect(dropped[0]!.reason).toContain('仍是合法等待')
    expect(dropped[0]!.reason).toContain('cafe0002')
  })

  it('does not treat a hold the ticket already moved past as a legitimate hold', async () => {
    store.tickets.save(ticket('moved', { updatedAt: '2026-12-17T12:00:00.000Z',
      hold: { at: '2026-12-18T00:00:00.000Z', kind: 'waiting_workers', reason: '旧 hold' },
      assignments: [{ id: 'a1', state: 'running', createdAt: '2026-12-18T00:00:00.000Z',
        report: { state: 'progress', summary: '继续跑', at: '2026-12-18T06:00:00.000Z' } }] }))
    for (let seq = 1; seq <= 24; seq++) store.maintenance.sheets.add(sheet(seq, NOW, [pathOf('probe:session:stale-ticket:moved', 'mismatch')]))
    const assessment = (await rsiOf(() => NOW).rsi.cycle({ force: true }))!
    // 更晚的报告已推进工单，hold 不再覆盖当前步骤：不按合法挂起丢弃，死 hold 不被洗白（按类聚合，无工单号）。
    expect(assessment.paths.map(path => path.fingerprint)).toEqual(['probe:session:stale-ticket'])
    expect(assessment.droppedPaths ?? []).toEqual([])
  })


  it('filters a fingerprint dismissed within the 14-day cool-down', async () => {
    const { rsi } = rsiOf(() => NOW)
    rsi.add({ proposalId: 'p1', fingerprint: 'probe:noise', target: 'x', hypothesis: 'h', evidence: 'e', expectedDelta: 'd', risk: 'low', baselineMetrics: {} })
    rsi.dismiss('p1')
    addSheets(1, 24, [pathOf('probe:noise', 'mismatch'), pathOf('probe:signal', 'mismatch')])
    const assessment = (await rsi.cycle({ force: true }))!
    expect(assessment.paths.map(path => path.fingerprint)).toEqual(['probe:signal'])
  })

  it('closes a fully green window as no_action without a message, and keeps one pending assessment', async () => {
    addSheets(1, 24)
    const { rsi, front, relayed } = rsiOf(() => NOW)
    const quiet = (await rsi.cycle({ force: true }))!
    expect(quiet.status).toBe('no_action')
    expect(quiet.paths).toEqual([])
    expect(front).toHaveLength(0)
    expect(store.maintenance.proposals.list()).toHaveLength(0)
    expect(store.maintenance.sheets.pending()).toHaveLength(0)
    // A window with evidence waits for the front hall; a second window of the same class is cooled, not stacked.
    addSheets(25, 24, [pathOf('probe:y', 'mismatch')])
    const first = (await rsi.cycle({ force: true }))!
    expect(first.status).toBe('pending_main_review')
    addSheets(49, 24, [pathOf('probe:y', 'mismatch')])
    const cooled = await rsi.cycle({ force: true })
    expect(cooled).toMatchObject({ status: 'no_action' })
    expect(store.maintenance.rsiBatches.list()).toHaveLength(3)
    // The front hall's verdict hands the class to the scheduling layer; while that package is in flight the same
    // class is still held, so it is not re-proposed.
    rsi.review(first.batchId, { verdict: 'approved' })
    addSheets(73, 24, [pathOf('probe:y', 'mismatch')])
    const afterApproval = await rsi.cycle({ force: true })
    expect(afterApproval).toMatchObject({ status: 'no_action' })
    expect(afterApproval!.droppedPaths!.find(item => item.fingerprint === 'probe:y')!.reason).toContain('在办优化单')
  })
})

describe('front-hall review', () => {
  it('dispatches the approved package as a Trigger with its anchor, sources, baseline and constraints', async () => {
    addSheets(1, 24, [pathOf('probe:approved', 'mismatch')])
    const { rsi, triggers } = rsiOf(() => NOW)
    const assessment = (await rsi.cycle({ force: true }))!
    const reviewed = rsi.review(assessment.batchId, { verdict: 'approved', anchor: 'msg-42', constraints: '只改提示词，不动权限' })!
    expect(reviewed).toMatchObject({ status: 'dispatched', injectedTriggerId: `rsi-assessment:${assessment.batchId}:msg-42`,
      review: { verdict: 'approved', anchor: 'msg-42', constraints: '只改提示词，不动权限' } })
    expect(reviewed.proposalId).toBeDefined()
    expect(triggers).toHaveLength(1)
    const packageText = triggers[0]!.text
    expect(packageText).toContain('RSI 优化任务包')
    expect(packageText).toContain(assessment.batchId)
    expect(packageText).toContain('probe:approved')
    expect(packageText).toContain('主会话附加约束：只改提示词，不动权限')
    for (const sheetId of assessment.sheetIds) expect(packageText).toContain(sheetId)
    expect(triggers[0]!.meta).toMatchObject({ rsi_assessment_id: assessment.batchId, anchor: 'msg-42', constraints: '只改提示词，不动权限' })
    // The proposal is the ledger row the 7-day after-window verifies.
    expect(store.maintenance.proposals.get(reviewed.proposalId!)).toMatchObject({ status: 'sent', fingerprint: `rsi:assessment:${assessment.batchId}` })
    // A second verdict on the same assessment is refused: it is no longer pending.
    expect(rsi.review(assessment.batchId, { verdict: 'rejected' })).toBeUndefined()
  })

  it('dispatches only the passed paths on a partial verdict, marking the rest returned with a reason', async () => {
    addSheets(1, 24, [pathOf('probe:keep', 'mismatch'), pathOf('probe:return', 'mismatch')])
    const { rsi, triggers } = rsiOf(() => NOW)
    const assessment = (await rsi.cycle({ force: true }))!
    const reviewed = rsi.review(assessment.batchId, { verdict: 'partial', pathFingerprints: ['probe:keep'], reason: '先落这一条', constraints: '先只落 keep' })!
    expect(reviewed.review).toMatchObject({ verdict: 'partial', returned: [{ fingerprint: 'probe:return', reason: '先落这一条' }], constraints: '先只落 keep' })
    expect(triggers).toHaveLength(1)
    expect(triggers[0]!.text).toContain('probe:keep')
    expect(triggers[0]!.text).not.toContain('probe:return')
    expect(triggers[0]!.text).toContain('主会话附加约束：先只落 keep')
    expect(triggers[0]!.meta).toMatchObject({ constraints: '先只落 keep' })
  })

  it('keeps a revised assessment pending with the constraints, and rejects into a 14-day cool-down without dispatch', async () => {
    addSheets(1, 24, [pathOf('probe:reject', 'mismatch')])
    const { rsi, relayed } = rsiOf(() => NOW)
    const assessment = (await rsi.cycle({ force: true }))!
    expect(rsi.review(assessment.batchId, { verdict: 'revise', constraints: '证据要贴原文' })).toMatchObject({ status: 'pending_main_review',
      review: { verdict: 'revise', constraints: '证据要贴原文' } })
    const rejected = rsi.review(assessment.batchId, { verdict: 'rejected', anchor: 'msg-7' })!
    expect(rejected).toMatchObject({ status: 'rejected', review: { verdict: 'rejected', anchor: 'msg-7' } })
    expect(relayed).toHaveLength(0)
    expect(store.get(KV.maintenance.proposalCooldown('probe:reject'))).toMatchObject({ reason: 'rejected' })
    // The cooled fingerprint is not proposed again inside the window.
    addSheets(25, 24, [pathOf('probe:reject', 'mismatch')])
    expect((await rsi.cycle({ force: true }))!.paths.map(path => path.fingerprint)).not.toContain('probe:reject')
  })

  it('verifies the dispatched assessment against its baseline after the observation window', async () => {
    let clock = NOW
    store.maintenance.metrics.save({ date: '2026-12-18', metrics: { 'probes.mismatch': 10 } })
    addSheets(1, 24, [pathOf('probe:x', 'mismatch')])
    const { rsi } = rsiOf(() => clock)
    const assessment = (await rsi.cycle({ force: true }))!
    expect(assessment.baselineMetrics).toEqual({ 'probes.mismatch': 10 })
    const reviewed = rsi.review(assessment.batchId, { verdict: 'approved' })!
    // The fast window (48 hours) reads one post day (12-21) against its baseline day (12-19): give that day the same
    // reading the assessment saw, so the fall to 0 is a gain. Seeded after the assessment was formed, so its baseline
    // snapshot still reads the 30-day window it was judged on.
    seedRows('2026-12-13', '2026-12-17')
    store.maintenance.metrics.save({ date: '2026-12-19', metrics: { 'probes.mismatch': 10 } })
    // The one post day (12-21) needs its row too: an uncollected day is not a 0 reading.
    seedRows('2026-12-21', '2026-12-21')
    // The change landed: the proposal is linked to the completed ticket, which is when its window starts.
    landed('land-1', '2026-12-20T00:00:00.000Z')
    rsi.dispatch(reviewed.proposalId!, 'land-1')
    // Seven days after the landing the window closes: no new mismatch reading means the metric fell to 0.
    clock = '2026-12-27T12:00:00.000Z'
    await rsi.evaluate()
    expect(store.maintenance.rsiBatches.get(assessment.batchId)).toMatchObject({ status: 'verified_gain', postMetrics: { 'probes.mismatch': 0 } })
  })
})

describe('risk split and Trigger dispatch', () => {
  it('grades a path by what it would touch', () => {
    // 低：阈值/预算类非核心优化。
    expect(riskOfPath({ fingerprint: 'tax:pressure:orchestrator', symptom: '静态税接近上限', suggestedPath: 'src/limits.ts 与提示词分段' })).toBe('low')
    // 中：常规模块内部调整。
    expect(riskOfPath({ fingerprint: 'probe:panel', symptom: '面板列表行不一致', suggestedPath: 'src/app/views/maintenance.ts' })).toBe('medium')
    // 高：权限与安全边界。
    expect(riskOfPath({ fingerprint: 'probe:permissions', symptom: '权限边界不清', suggestedPath: 'src/policy.ts' })).toBe('high')
  })

  it('grades by impact surface, not by the file name a path lands on', () => {
    // 普通落点：src/core/tickets.ts 只是常规模块内部调整，不再自动高风险（卷宗 §4.4）。
    expect(riskOfPath({ fingerprint: 'probe:session:stale-ticket', symptom: '会话续接卡住',
      suggestedPath: 'src/core/tickets.ts 的 hold 与 src/executor/dsh.ts 的 resume' })).toBe('medium')
    // 影响面为高：核心人格/说话边界、留存/备份、对外发话/提 PR、模型路由。
    expect(riskOfPath({ fingerprint: 'probe:persona', symptom: '说话边界漂移', suggestedPath: 'prompts/orchestrator.md' })).toBe('high')
    expect(riskOfPath({ fingerprint: 'probe:retention', symptom: '历史数据留存与备份策略', suggestedPath: 'src/app/store.ts' })).toBe('high')
    expect(riskOfPath({ fingerprint: 'probe:outbound', symptom: '对外发话模板与提 PR 策略', suggestedPath: 'src/sources/github.ts' })).toBe('high')
    expect(riskOfPath({ fingerprint: 'probe:routing', symptom: '模型路由切换', suggestedPath: 'src/app/sessions.ts' })).toBe('high')
    // 内部状态机/探针、工具 schema、技能文本：中低，不进前厅。
    expect(riskOfPath({ fingerprint: 'probe:state', symptom: '状态机探针修补', suggestedPath: 'src/maintenance/rsi.ts' })).toBe('medium')
    expect(riskOfPath({ fingerprint: 'probe:schema', symptom: '工具 schema 参数描述', suggestedPath: 'src/app/tools/main.ts' })).toBe('medium')
    expect(riskOfPath({ fingerprint: 'probe:skill', symptom: '技能文本润色', suggestedPath: 'skills/swarm/SKILL.md' })).toBe('low')
    // 真正删技能仍按删除的影响面判高（走前厅批准）。
    expect(riskOfPath({ fingerprint: 'probe:skill', symptom: '删除冗余技能', suggestedPath: 'skills/swarm/SKILL.md' })).toBe('high')
  })

  it('dispatches low and medium paths straight into the pipeline, keeping only high ones for the front hall', async () => {
    addSheets(1, 24, [autoPathOf('probe:auto'), pathOf('probe:high')])
    const { rsi, front, triggers, relayed } = rsiOf(() => NOW)
    const high = (await rsi.cycle({ force: true }))!
    const batches = store.maintenance.rsiBatches.list()
    expect(batches).toHaveLength(2)
    const auto = batches.find(batch => batch.status === 'dispatched')!
    expect(auto.paths.map(path => [path.fingerprint, path.risk])).toEqual([['probe:auto', 'medium']])
    expect(auto.injectedTriggerId).toBe(`rsi-assessment:${auto.batchId}:auto:risk`)
    expect(triggers).toHaveLength(1)
    expect(triggers[0]).toMatchObject({ source: 'maintenance', human: false,
      meta: { rsi_assessment_id: auto.batchId, anchor: 'auto:risk', risk: 'medium' } })
    expect(triggers[0]!.threads).toEqual([{ source: 'maintenance', id: auto.batchId }])
    // 高风险单独截留，只有它送前厅；两拨互不阻塞。
    expect(high).toMatchObject({ status: 'pending_main_review' })
    expect(high.paths.map(path => [path.fingerprint, path.risk])).toEqual([['probe:high', 'high']])
    expect(front).toHaveLength(1)
    expect(front[0]!.text).toContain(high.batchId)
    expect(relayed).toHaveLength(0)
  })

  it('injects the approved package as a Trigger on the front-hall verdict instead of a text relay', async () => {
    addSheets(1, 24, [pathOf('probe:approved')])
    const { rsi, triggers, relayed } = rsiOf(() => NOW)
    const assessment = (await rsi.cycle({ force: true }))!
    expect(assessment).toMatchObject({ status: 'pending_main_review' })
    const reviewed = rsi.review(assessment.batchId, { verdict: 'approved', anchor: 'msg-42' })!
    expect(reviewed).toMatchObject({ status: 'dispatched', injectedTriggerId: `rsi-assessment:${assessment.batchId}:msg-42` })
    expect(triggers).toHaveLength(1)
    expect(triggers[0]!.text).toContain('probe:approved')
    expect(triggers[0]!.text).not.toContain('主会话附加约束：')
    expect(triggers[0]!.meta).toMatchObject({ rsi_assessment_id: assessment.batchId, anchor: 'msg-42' })
    expect(triggers[0]!.meta).not.toHaveProperty('constraints')
    expect(relayed).toEqual([])
  })

  it('re-handles a legacy text-dispatched window once: unresolved paths take the trigger, resolved ones settle', async () => {    const legacy = (batchId: string, proposalId: string): void => {
      store.maintenance.rsiBatches.save({ batchId, seq: 1, at: NOW, status: 'dispatched', sheetIds: [],
        paths: [{ ...autoPathOf(`probe:${batchId}`), occurrences: 2, sheets: [] }], baselineMetrics: {}, expectedDelta: 'x', proposalId })
      store.maintenance.proposals.save({ proposalId, fingerprint: `f:${batchId}`, target: 't', hypothesis: 'h', evidence: 'e',
        expectedDelta: 'd', risk: 'low', status: 'sent', baselineMetrics: {}, createdAt: NOW })
    }
    legacy('rsi-legacy-open', 'prop-open')
    legacy('rsi-legacy-done', 'prop-done')
    store.maintenance.proposals.save({ ...store.maintenance.proposals.get('prop-done')!, status: 'verified_gain' })
    const { rsi, triggers } = rsiOf(() => NOW)
    await rsi.cycle({ force: true })
    expect(triggers).toHaveLength(1)
    expect(triggers[0]!.meta).toMatchObject({ rsi_assessment_id: 'rsi-legacy-open' })
    expect(store.maintenance.rsiBatches.get('rsi-legacy-open')).toMatchObject({ legacyOutcome: 'injected' })
    expect(store.maintenance.rsiBatches.get('rsi-legacy-done')).toMatchObject({ legacyOutcome: 'settled' })
    // 再跑一次不重复灌 Trigger。
    await rsi.cycle({ force: true })
    expect(triggers).toHaveLength(1)
  })
})

describe('overdue review reminders', () => {
  const BATCH = 'rsi-20261219-1200-1'
  const pending = (at: string, extra: Partial<MaintenanceRsiBatchView> = {}): MaintenanceRsiBatchView => ({ batchId: BATCH, seq: 1, at,
    status: 'pending_main_review', sheetIds: [], paths: [], baselineMetrics: {}, expectedDelta: 'x', risk: 'high', ...extra })

  it('checks the reminder on every maintenance pass, with no new sheet and no round due', async () => {
    store.maintenance.rsiBatches.save(pending('2026-12-19T18:00:00.000Z'))
    const relayed: { id: string; text: string }[] = []
    const service = new Maintenance({ store, machine: { stateDir: directory }, settings: () => store.settings(),
      engine: { note: () => { throw new Error('no repair in this test') } },
      sessions: { relay: (id, text) => relayed.push({ id, text }), executorSessions: () => [], liveSessions: () => undefined },
      views: () => ({ store, sources: { kind: () => undefined }, links: () => () => ({ url: '', label: { zh: '', en: '' } }) }) as unknown as ViewHost,
      now: () => new Date('2026-12-20T06:00:00.000Z'), closing: () => false })
    // The 30-minute inspection anchor is not due here: the reminder runs before that check.
    await service.due()
    expect(relayed.map(item => item.id)).toEqual([`contract:${contractId(`rsi-review:${BATCH}`)}`])
    // 旧版本留下的待审单在首次提醒时补进契约台账，只发极简唤醒。
    expect(relayed[0]!.text).toContain('rsi_review')
  })

  it('reminds after 12 hours, again 24 hours later under a new request id, and stops once reviewed', () => {
    let clock = '2026-12-20T05:00:00.000Z'
    store.maintenance.rsiBatches.save(pending('2026-12-19T18:00:00.000Z'))
    const { rsi, front } = rsiOf(() => clock)
    // 11 小时：还没到首提醒阈值。
    rsi.remind()
    expect(front).toHaveLength(0)
    clock = '2026-12-20T06:00:00.000Z'
    rsi.remind()
    expect(front.map(item => item.id)).toEqual([`contract:${contractId(`rsi-review:${BATCH}`)}`])
    expect(store.contracts.get(contractId(`rsi-review:${BATCH}`))).toMatchObject({ kind: 'rsi_review', assessmentId: BATCH })
    expect(store.maintenance.rsiBatches.get(BATCH)).toMatchObject({ reviewAskCount: 1, reviewAskedAt: clock, reviewLastAskedAt: clock })
    // 首提醒后 24 小时才第二次，而且 request id 带尝试序号。
    clock = '2026-12-21T05:59:00.000Z'
    rsi.remind()
    expect(front).toHaveLength(1)
    clock = '2026-12-21T06:00:00.000Z'
    rsi.remind()
    expect(front.map(item => item.id)).toEqual([`contract:${contractId(`rsi-review:${BATCH}`)}`, `contract:${contractId(`rsi-review:${BATCH}`)}:remind:2`])
    expect(front[1]!.text).toContain('第 2 次提醒')
    expect(store.maintenance.rsiBatches.get(BATCH)).toMatchObject({ reviewAskCount: 2, reviewAskedAt: '2026-12-20T06:00:00.000Z' })
    // 已裁决就不再是 pending_main_review，提醒停止。
    rsi.review(BATCH, { verdict: 'rejected' })
    clock = '2026-12-22T06:00:00.000Z'
    rsi.remind()
    expect(front).toHaveLength(2)
  })

  it('counts the wait from legacyAt for a reconciled old batch and names the blocked sheets', () => {
    let clock = '2026-12-20T11:59:00.000Z'
    // at 是批次生成时间，legacyAt 才是它进入待审的时间：等待从后者算。
    store.maintenance.rsiBatches.save(pending('2026-12-19T18:00:00.000Z', { legacyAt: '2026-12-20T00:00:00.000Z' }))
    addSheets(1, 3)
    const { rsi, front } = rsiOf(() => clock)
    rsi.remind()
    expect(front).toHaveLength(0)
    clock = '2026-12-20T12:00:00.000Z'
    rsi.remind()
    expect(front).toHaveLength(1)
    front.length = 0
    clock = '2026-12-21T12:00:00.000Z'
    rsi.remind()
    expect(front).toHaveLength(1)
    expect(front[0]!.text).toContain('自 2026-12-20T00:00:00.000Z 起待你裁决')
    expect(front[0]!.text).toContain('3 张已存档巡检单待归档')
  })

  it('replays the same reminder request id when its delivery failed, recording the ask only after it went out', () => {
    store.maintenance.rsiBatches.save(pending('2026-12-19T18:00:00.000Z'))
    const clock = '2026-12-20T06:00:00.000Z'
    const delivered: { id: string; text: string }[] = []
    let fail = true
    const rsi = new Rsi({ store, now: () => new Date(clock), relay: () => {},
      front: (id, text) => { if (fail) throw new Error('front offline'); delivered.push({ id, text }) } })
    expect(() => rsi.remind()).toThrow('front offline')
    // 先投递再记数：投递失败时评估单上不留次数，下一轮用同一个 request id 重放。
    expect(store.maintenance.rsiBatches.get(BATCH)).not.toHaveProperty('reviewAskCount')
    fail = false
    rsi.remind()
    expect(delivered.map(item => item.id)).toEqual([`contract:${contractId(`rsi-review:${BATCH}`)}:remind:1`])
    expect(store.maintenance.rsiBatches.get(BATCH)).toMatchObject({ reviewAskCount: 1 })
  })

  /** A stored assessment path, as an older merge wrote it: a fingerprint with its hit count. */
  const batchPath = (fingerprint: string, occurrences = 9): MaintenanceBatchPath =>
    ({ ...pathOf(fingerprint, 'mismatch'), occurrences, sheets: ['insp-20261219-0001'] })

  it('keeps a pending assessment of the live shape while one path is live, deduping its two names and dropping the ended one', () => {
    store.tickets.save(ticket('ended', { ended: { at: '2026-12-18T00:00:00.000Z', by: 'orchestrator', outcome: 'completed' } }))
    store.tickets.save(ticket('stuck', { updatedAt: '2026-12-19T09:00:00.000Z' }))
    store.maintenance.rsiBatches.save(pending('2026-12-19T18:00:00.000Z', { paths: [
      batchPath('stall:zombie:session:stale-ticket:ended'), batchPath('probe:session:stale-ticket:stuck'),
      batchPath('stall:zombie:session:stale-ticket:stuck')] }))
    const { rsi } = rsiOf(() => '2026-12-20T06:00:00.000Z')
    rsi.reconcile()
    const kept = store.maintenance.rsiBatches.get(BATCH)!
    expect(kept.status).toBe('pending_main_review')
    // 同一 finding 的两种名字合成一条，occurrences 不相加；已结束工单的那条被过滤并留理由。
    expect(kept.paths.map(path => path.fingerprint)).toEqual(['probe:session:stale-ticket:stuck'])
    expect(kept.paths[0]!.occurrences).toBe(9)
    expect(kept.droppedPaths?.map(item => item.fingerprint)).toEqual(['probe:session:stale-ticket:ended'])
    expect(kept.droppedPaths?.[0]!.reason).toContain('已结束')
  })

  it('marks a pending assessment of the live shape obsolete when all its paths are stale', () => {
    store.tickets.save(ticket('ended', { ended: { at: '2026-12-18T00:00:00.000Z', by: 'orchestrator', outcome: 'completed' } }))
    store.tickets.save(ticket('also-ended', { ended: { at: '2026-12-19T00:00:00.000Z', by: 'orchestrator', outcome: 'completed' } }))
    store.maintenance.rsiBatches.save(pending('2026-12-19T18:00:00.000Z', { paths: [
      batchPath('stall:zombie:session:stale-ticket:ended'), batchPath('probe:session:stale-ticket:also-ended'),
      batchPath('stall:zombie:session:stale-ticket:also-ended')] }))
    const clock = '2026-12-20T06:00:00.000Z'
    const { rsi, front } = rsiOf(() => clock)
    expect(rsi.awaitingReview()?.batchId).toBe(BATCH)
    rsi.reconcile()
    // 自然过期：单一 obsolete 状态（obsoletedAt + obsoletedBy 锚点），不是人的裁决、也不是面板点击。
    expect(rsi.awaitingReview()).toBeUndefined()
    expect(store.maintenance.rsiBatches.get(BATCH)).toMatchObject({ status: 'obsolete', obsoletedAt: clock,
      obsoletedBy: `maintenance:obsolete:${clock}` })
    expect(store.maintenance.rsiBatches.get(BATCH)).not.toHaveProperty('review')
    // 自然过期不冒充驳回，也不进冷却。
    expect(store.get(KV.maintenance.proposalCooldown('stall:zombie:session:stale-ticket:ended'))).toBeUndefined()
    expect(store.get(KV.maintenance.proposalCooldown('probe:session:stale-ticket:also-ended'))).toBeUndefined()
    expect(store.get(KV.maintenance.proposalCooldown('stall:zombie:session:stale-ticket:also-ended'))).toBeUndefined()
    // 已退场不再提醒，但历史仍可查。
    rsi.remind()
    expect(front).toHaveLength(0)
    expect(store.maintenance.rsiBatches.get(BATCH)!.obsoletedAt).toBe(clock)
  })

  it('marks a pending assessment obsolete when its paths are only legitimately waiting', () => {
    store.tickets.save(ticket('held', { updatedAt: '2026-12-17T12:00:00.000Z',
      hold: { at: '2026-12-19T09:00:00.000Z', kind: 'waiting_tickets', reason: '等前置单', watchTickets: ['t9'] } }))
    store.maintenance.rsiBatches.save(pending('2026-12-19T18:00:00.000Z', { paths: [batchPath('probe:session:stale-ticket:held')] }))
    const clock = '2026-12-20T06:00:00.000Z'
    const { rsi } = rsiOf(() => clock)
    rsi.reconcile()
    // 合法挂起时 RSI 的问题已由别处接管：同样静默退场，不重开单、不冷却。
    expect(store.maintenance.rsiBatches.get(BATCH)).toMatchObject({ status: 'obsolete', obsoletedAt: clock,
      obsoletedBy: `maintenance:obsolete:${clock}` })
    expect(store.get(KV.maintenance.proposalCooldown('probe:session:stale-ticket:held'))).toBeUndefined()
  })

  it('merges without closing the pending assessment first (no single-active lock)', async () => {
    store.tickets.save(ticket('stuck', { updatedAt: '2026-12-19T09:00:00.000Z' }))
    store.maintenance.rsiBatches.save(pending('2026-12-19T18:00:00.000Z', { paths: [batchPath('probe:session:stale-ticket:stuck')] }))
    const clock = '2026-12-20T06:00:00.000Z'
    const { rsi } = rsiOf(() => clock)
    addSheets(1, 24, [autoPathOf('probe:x')])
    const merged = await rsi.cycle({ force: true })
    expect(merged).toBeDefined()
    expect(merged!.batchId).not.toBe(BATCH)
    // 旧待审单的路径仍活，仍在队列里：合并不是靠结掉它换来的。
    expect(store.maintenance.rsiBatches.get(BATCH)).toMatchObject({ status: 'pending_main_review' })
  })

  it('merges on the 12-hour clock while an external proposal waits for the front hall', async () => {
    const EXTERNAL = 'rsi-ext-20261219-1800-1'
    store.maintenance.rsiBatches.save(pending('2026-12-19T18:00:00.000Z', { batchId: EXTERNAL,
      paths: [batchPath('acme/tool#trace-viewer')],
      external: { atomId: 'acme/tool#trace-viewer', fingerprint: 'acme/tool#trace-viewer',
        plan: { steps: ['移植耗时聚合函数'], verify: 'pnpm vitest run tests/trace.spec.ts', backup: 'state/backup/x', rollback: 'git checkout -- x' } } }))
    addSheets(1, 24, [autoPathOf('probe:x')])
    const { rsi } = rsiOf(() => '2026-12-20T06:00:00.000Z')
    const merged = await rsi.cycle()
    // ① 外部 lane 的待审不再跳过 RSI 的 12 小时合并。
    expect(merged).toBeDefined()
    expect(merged!.batchId).not.toBe(EXTERNAL)
    // 外部那张仍在队列里，没有被这场合并结掉或挤掉。
    expect(store.maintenance.rsiBatches.get(EXTERNAL)).toMatchObject({ status: 'pending_main_review' })
  })

  it('marks a pending assessment obsolete when every path naturally recovered, and stops reminding', () => {
    store.maintenance.inspections.add({ at: '2026-12-20T05:30:00.000Z', health: 'ok',
      findings: [{ probeId: 'config.lib-ledger', category: 'config', severity: 'ok', code: 'maintenance.probe.config.lib-ledger.ok',
        summary: 'lib matches', evidence: 'index.js 与台账一致', fingerprint: 'config:lib-ledger', checkedAt: '2026-12-20T05:30:00.000Z' }] })
    store.maintenance.rsiBatches.save(pending('2026-12-19T18:00:00.000Z', { paths: [batchPath('probe:config:lib-ledger')] }))
    const clock = '2026-12-20T06:00:00.000Z'
    const { rsi, front } = rsiOf(() => clock)
    rsi.reconcile()
    // 自然复绿：单一 obsolete 状态（obsoletedAt + obsoletedBy 锚点）、不冷却、退出待审队列，历史仍可查。
    expect(store.maintenance.rsiBatches.get(BATCH)).toMatchObject({ status: 'obsolete', obsoletedAt: clock,
      obsoletedBy: `maintenance:obsolete:${clock}` })
    expect(store.maintenance.rsiBatches.get(BATCH)).not.toHaveProperty('review')
    expect(rsi.awaitingReview()).toBeUndefined()
    expect(store.get(KV.maintenance.proposalCooldown('probe:config:lib-ledger'))).toBeUndefined()
    rsi.remind()
    expect(front).toHaveLength(0)
  })

  it('keeps a pending assessment when its probe errored, instead of closing it as recovered', () => {
    store.maintenance.inspections.add({ at: '2026-12-20T05:30:00.000Z', health: 'warn',
      findings: [{ probeId: 'config.lib-ledger', category: 'config', severity: 'warn', code: 'maintenance.probe.config.lib-ledger.error',
        summary: '探针 config.lib-ledger 执行失败', evidence: 'config.lib-ledger 于 2026-12-20T05:30:00.000Z 抛错：Error: EACCES',
        fingerprint: 'probe-error:config.lib-ledger', checkedAt: '2026-12-20T05:30:00.000Z' }] })
    store.maintenance.rsiBatches.save(pending('2026-12-19T18:00:00.000Z', { paths: [batchPath('probe:config:lib-ledger')] }))
    const clock = '2026-12-20T06:00:00.000Z'
    const { rsi } = rsiOf(() => clock)
    rsi.reconcile()
    // 探针自己报错不是复绿：待审单保持，不静默退场，也不落 droppedPaths。
    expect(store.maintenance.rsiBatches.get(BATCH)).toMatchObject({ status: 'pending_main_review' })
    expect(store.maintenance.rsiBatches.get(BATCH)!.droppedPaths?.find(item => item.fingerprint === 'probe:config:lib-ledger')).toBeUndefined()
  })

  it('normalizes a record the old code obsoleted as rejected+obsoletedAt to the single obsolete state', () => {
    const clock = '2026-12-20T06:00:00.000Z'
    // 旧代码的写法：rejected + obsoletedAt + maintenance:obsolete 锚点。
    store.maintenance.rsiBatches.save(pending('2026-12-19T18:00:00.000Z', { status: 'rejected', obsoletedAt: clock,
      review: { verdict: 'rejected', at: clock, anchor: `maintenance:obsolete:${clock}` } }))
    // 人的驳回：没有 obsoletedAt，不能被归一。
    store.maintenance.rsiBatches.save(pending('2026-12-19T18:00:00.000Z', { batchId: 'rsi-human-rejected', status: 'rejected',
      review: { verdict: 'rejected', at: clock, anchor: 'main:17' } }))
    const { rsi } = rsiOf(() => '2026-12-20T07:00:00.000Z')
    rsi.reconcile()
    // 归一只留一种表示：obsolete + obsoletedAt + 锚点，旧的 review 冒充被去掉。
    expect(store.maintenance.rsiBatches.get(BATCH)).toMatchObject({ status: 'obsolete', obsoletedAt: clock,
      obsoletedBy: `maintenance:obsolete:${clock}` })
    expect(store.maintenance.rsiBatches.get(BATCH)).not.toHaveProperty('review')
    expect(store.maintenance.rsiBatches.get('rsi-human-rejected')).toMatchObject({ status: 'rejected', review: { anchor: 'main:17' } })
  })

  it('keeps a pending assessment pending while one path is still live', () => {
    store.maintenance.rsiBatches.save(pending('2026-12-19T18:00:00.000Z', { paths: [batchPath('probe:config:lib-ledger')] }))
    const clock = '2026-12-20T06:00:00.000Z'
    const { rsi, front } = rsiOf(() => clock)
    rsi.reconcile()
    expect(store.maintenance.rsiBatches.get(BATCH)).toMatchObject({ status: 'pending_main_review' })
    rsi.remind()
    expect(front.map(item => item.id)).toEqual([`contract:${contractId(`rsi-review:${BATCH}`)}`])
  })

  it('closes a stale pending assessment on the pass before reminding about it', async () => {
    store.tickets.save(ticket('done', { ended: { at: '2026-12-18T00:00:00.000Z', by: 'orchestrator', outcome: 'completed' } }))
    store.maintenance.rsiBatches.save(pending('2026-12-19T18:00:00.000Z', { paths: [batchPath('probe:session:stale-ticket:done')] }))
    const relayed: { id: string; text: string }[] = []
    const service = new Maintenance({ store, machine: { stateDir: directory }, settings: () => store.settings(),
      engine: { note: () => { throw new Error('no repair in this test') } },
      sessions: { relay: (id, text) => relayed.push({ id, text }), executorSessions: () => [], liveSessions: () => undefined },
      views: () => ({ store, sources: { kind: () => undefined }, links: () => () => ({ url: '', label: { zh: '', en: '' } }) }) as unknown as ViewHost,
      now: () => new Date('2026-12-20T06:00:00.000Z'), closing: () => false })
    await service.due()
    expect(relayed).toHaveLength(0)
    expect(store.maintenance.rsiBatches.get(BATCH)).toMatchObject({ status: 'obsolete', obsoletedAt: '2026-12-20T06:00:00.000Z',
      obsoletedBy: 'maintenance:obsolete:2026-12-20T06:00:00.000Z' })
  })
})

describe('class-only gate', () => {
  const silent = '2026-12-17T12:00:00.000Z'
  const classDrops = (assessment: MaintenanceRsiBatchView): string[] =>
    (assessment.droppedPaths ?? []).filter(item => item.reason.includes('类级门禁')).map(item => item.fingerprint)

  it('aggregates instance fingerprints by (area, cause class): three tickets become one class path, never an id', async () => {
    for (const id of ['a', 'b', 'c']) store.tickets.save(ticket(id, { updatedAt: silent }))
    for (let seq = 1; seq <= 24; seq++) {
      store.maintenance.sheets.add(sheet(seq, NOW, ['a', 'b', 'c'].map(id => pathOf(`probe:session:stale-ticket:${id}`, 'mismatch'))))
    }
    const assessment = (await rsiOf(() => NOW).rsi.cycle({ force: true }))!
    expect(assessment.paths.map(path => path.fingerprint)).toEqual(['probe:session:stale-ticket'])
    expect(assessment.paths[0]!.occurrences).toBe(3)
    expect(assessment.paths[0]!.evidence).toContain('3 个不同工单')
    for (const path of assessment.paths) expect(path.fingerprint).not.toMatch(/stale-ticket:/)
  })

  it('keeps a single-instance class out of the pool, recording the gate reason instead of an id-named path', async () => {
    store.tickets.save(ticket('a', { updatedAt: silent }))
    for (let seq = 1; seq <= 2; seq++) store.maintenance.sheets.add(sheet(seq, NOW, [pathOf('probe:session:stale-ticket:a', 'mismatch')]))
    const assessment = (await rsiOf(() => NOW).rsi.cycle({ force: true }))!
    expect(assessment.paths).toEqual([])
    expect(classDrops(assessment)).toEqual(['probe:session:stale-ticket'])
    expect(assessment.droppedPaths!.find(item => item.fingerprint === 'probe:session:stale-ticket')!.reason).toContain('1 个不同工单')
  })

  it('does not count an ended ticket toward its class', async () => {
    store.tickets.save(ticket('a', { updatedAt: silent }))
    store.tickets.save(ticket('b', { updatedAt: silent }))
    store.tickets.save(ticket('c', { updatedAt: silent, ended: { at: '2026-12-18T00:00:00.000Z', by: 'orchestrator', outcome: 'completed' } }))
    for (let seq = 1; seq <= 2; seq++) {
      store.maintenance.sheets.add(sheet(seq, NOW, ['a', 'b', 'c'].map(id => pathOf(`probe:session:stale-ticket:${id}`, 'mismatch'))))
    }
    const assessment = (await rsiOf(() => NOW).rsi.cycle({ force: true }))!
    expect(assessment.paths).toEqual([])
    // 已结束的那张仍按原有理由落 droppedPaths，只是不再计入类级实例数。
    expect(assessment.droppedPaths!.find(item => item.fingerprint === 'probe:session:stale-ticket:c')!.reason).toContain('已结束')
    expect(classDrops(assessment)).toEqual(['probe:session:stale-ticket'])
  })

  it('lets a class in on a continuous recent window even below three instances', async () => {
    store.tickets.save(ticket('a', { updatedAt: silent }))
    for (let seq = 1; seq <= 3; seq++) store.maintenance.sheets.add(sheet(seq, NOW, [pathOf('probe:session:stale-ticket:a', 'mismatch')]))
    const assessment = (await rsiOf(() => NOW).rsi.cycle({ force: true }))!
    expect(assessment.paths.map(path => path.fingerprint)).toEqual(['probe:session:stale-ticket'])
    expect(assessment.paths[0]!.evidence).toContain('连续近窗')
  })

  it('aggregates trigger-named signals by class as well', async () => {
    const triggers = ['11111111', '22222222', '33333333']
    for (let seq = 1; seq <= 2; seq++) {
      store.maintenance.sheets.add(sheet(seq, NOW, triggers.map(id => pathOf(`probe:channel:injected-block:${id}`, 'mismatch'))))
    }
    const assessment = (await rsiOf(() => NOW).rsi.cycle({ force: true }))!
    expect(assessment.paths.map(path => path.fingerprint)).toEqual(['probe:channel:injected-block'])
    expect(assessment.paths[0]!.occurrences).toBe(3)
    expect(assessment.paths[0]!.evidence).toContain('3 个不同触发')
  })
})

describe('live re-verify gate', () => {
  const silent = '2026-12-17T12:00:00.000Z'
  const threeStuck = (): void => { for (const id of ['a', 'b', 'c']) store.tickets.save(ticket(id, { updatedAt: silent })) }
  const stuckPaths = (): MaintenanceOptimizationPath[] => ['a', 'b', 'c'].map(id => pathOf(`probe:session:stale-ticket:${id}`, 'mismatch'))
  const droppedReason = (assessment: MaintenanceRsiBatchView, fingerprint: string): string =>
    assessment.droppedPaths!.find(item => item.fingerprint === fingerprint)!.reason

  it('drops a candidate whose metric already recovered in the recent sub-window', async () => {
    // 24 张旧巡检单都带着静态税 path，但今天的遥测说前缀已回落到压力线以下：已复绿，不再开单。
    store.maintenance.metrics.save({ date: '2026-12-19', metrics: { 'tax.orchestratorChars': 1_000, 'tax.orchestratorBytes': 1_000 } })
    addSheets(1, 24, [pathOf('tax:pressure:orchestrator')])
    const assessment = (await rsiOf(() => NOW).rsi.cycle({ force: true }))!
    expect(assessment.paths).toEqual([])
    expect(droppedReason(assessment, 'tax:pressure:orchestrator')).toContain('已复绿')
  })

  it('drops a probe candidate whose latest round no longer reports it', async () => {
    store.maintenance.inspections.add({ at: '2026-12-19T11:30:00.000Z', health: 'ok',
      findings: [{ probeId: 'config.lib-ledger', category: 'config', severity: 'ok', code: 'maintenance.probe.config.lib-ledger.ok',
        summary: 'lib matches', evidence: 'index.js 与台账一致', fingerprint: 'config:lib-ledger', checkedAt: '2026-12-19T11:30:00.000Z' }] })
    addSheets(1, 24, [pathOf('probe:config:lib-ledger', 'mismatch')])
    const assessment = (await rsiOf(() => NOW).rsi.cycle({ force: true }))!
    expect(assessment.paths).toEqual([])
    expect(droppedReason(assessment, 'probe:config:lib-ledger')).toContain('已复绿')
  })

  it('keeps a probe candidate when its probe errored in the latest round: an unreadable probe is not a green', async () => {
    store.maintenance.inspections.add({ at: '2026-12-19T11:30:00.000Z', health: 'warn',
      findings: [{ probeId: 'config.lib-ledger', category: 'config', severity: 'warn', code: 'maintenance.probe.config.lib-ledger.error',
        summary: '探针 config.lib-ledger 执行失败', evidence: 'config.lib-ledger 于 2026-12-19T11:30:00.000Z 抛错：Error: EACCES',
        fingerprint: 'probe-error:config.lib-ledger', checkedAt: '2026-12-19T11:30:00.000Z' }] })
    addSheets(1, 24, [pathOf('probe:config:lib-ledger', 'mismatch')])
    const assessment = (await rsiOf(() => NOW).rsi.cycle({ force: true }))!
    // 探针自己报错：既不能说仍红，也不能说已绿。没有新证据不是复绿，候选保持。
    expect(assessment.paths.map(path => path.fingerprint)).toContain('probe:config:lib-ledger')
    expect(assessment.droppedPaths?.find(item => item.fingerprint === 'probe:config:lib-ledger')).toBeUndefined()
  })

  it('keeps a probe candidate when its probe did not run in the latest round: a subset round is not a green', async () => {
    store.maintenance.inspections.add({ at: '2026-12-19T11:30:00.000Z', health: 'ok',
      findings: [{ probeId: 'config.settings-drift', category: 'config', severity: 'ok', code: 'maintenance.probe.config.settings-drift.ok',
        summary: '设置与文件一致', evidence: 'settings 与默认值一致', fingerprint: 'config.settings-drift:ok', checkedAt: '2026-12-19T11:30:00.000Z' }] })
    addSheets(1, 24, [pathOf('probe:config:lib-ledger', 'mismatch')])
    const assessment = (await rsiOf(() => NOW).rsi.cycle({ force: true }))!
    // 快轮子集 / 探针返回空：本轮根本没有这个探针的 finding，状态是未知，不是绿。
    expect(assessment.paths.map(path => path.fingerprint)).toContain('probe:config:lib-ledger')
    expect(assessment.droppedPaths?.find(item => item.fingerprint === 'probe:config:lib-ledger')).toBeUndefined()
  })

  it('keeps a probe candidate live when the latest round still reports its class', async () => {
    store.maintenance.inspections.add({ at: '2026-12-19T11:30:00.000Z', health: 'mismatch',
      findings: [{ probeId: 'config.lib-ledger', category: 'config', severity: 'mismatch', code: 'maintenance.probe.config.lib-ledger.mismatch',
        summary: 'lib 与台账不一致', evidence: 'lib/index.js 不在台账里', fingerprint: 'config:lib-ledger', checkedAt: '2026-12-19T11:30:00.000Z' }] })
    addSheets(1, 24, [pathOf('probe:config:lib-ledger', 'mismatch')])
    const assessment = (await rsiOf(() => NOW).rsi.cycle({ force: true }))!
    expect(assessment.paths.map(path => path.fingerprint)).toContain('probe:config:lib-ledger')
  })

  it('drops a probe candidate only when the probe really ran green, even though its ok fingerprint is not the class name', async () => {
    // healthy() 的指纹是 `<probeId>:ok`（点号），classKeyOf 不会把它归到 `probe:config:lib-ledger`：
    // 「跑过」必须按 probeId 认，不能只按类名认，否则真绿会被读成未知而永远不丢。
    store.maintenance.inspections.add({ at: '2026-12-19T11:30:00.000Z', health: 'ok',
      findings: [{ probeId: 'config.lib-ledger', category: 'config', severity: 'ok', code: 'maintenance.probe.config.lib-ledger.ok',
        summary: '未发现错配', evidence: 'index.js 与台账一致', fingerprint: 'config.lib-ledger:ok', checkedAt: '2026-12-19T11:30:00.000Z' }] })
    addSheets(1, 24, [pathOf('probe:config:lib-ledger', 'mismatch')])
    const assessment = (await rsiOf(() => NOW).rsi.cycle({ force: true }))!
    expect(assessment.paths).toEqual([])
    expect(droppedReason(assessment, 'probe:config:lib-ledger')).toContain('已复绿')
  })

  it('holds a candidate while a repair ticket of its class is in flight', async () => {
    threeStuck()
    store.tickets.save(ticket('repair-live', { maintenance: { problem: { code: 'maintenance.probe.session.stale-ticket.mismatch', detail: '卡死' },
      occurrences: 3, at: NOW } }))
    for (let seq = 1; seq <= 24; seq++) store.maintenance.sheets.add(sheet(seq, NOW, stuckPaths()))
    const assessment = (await rsiOf(() => NOW).rsi.cycle({ force: true }))!
    expect(assessment.paths).toEqual([])
    expect(droppedReason(assessment, 'probe:session:stale-ticket')).toContain('在办维修单')
  })

  it('holds a candidate right after a matching deployment, until the minimum observation samples', async () => {
    threeStuck()
    store.tickets.save(ticket('repair-done', { maintenance: { problem: { code: 'maintenance.probe.session.stale-ticket.mismatch', detail: '卡死' },
      occurrences: 3, at: '2026-12-19T05:00:00.000Z', closed: { at: '2026-12-19T06:00:00.000Z', recheck: 'ok' } },
      ended: { at: '2026-12-19T06:00:00.000Z', by: 'orchestrator', outcome: 'completed' } }))
    for (let seq = 1; seq <= 24; seq++) store.maintenance.sheets.add(sheet(seq, NOW, stuckPaths()))
    const assessment = (await rsiOf(() => NOW).rsi.cycle({ force: true }))!
    expect(assessment.paths).toEqual([])
    expect(droppedReason(assessment, 'probe:session:stale-ticket')).toContain('未跑满最小观测样本')
  })

  it('holds only the matching class, not another dimension', async () => {
    store.tickets.save(ticket('a', { updatedAt: silent }))
    store.tickets.save(ticket('repair-live', { maintenance: { problem: { code: 'maintenance.probe.session.stale-ticket.mismatch', detail: '卡死' },
      occurrences: 3, at: NOW } }))
    for (let seq = 1; seq <= 24; seq++) {
      store.maintenance.sheets.add(sheet(seq, NOW, [pathOf('probe:session:stale-ticket:a', 'mismatch'), pathOf('probe:config:lib-ledger', 'mismatch')]))
    }
    const assessment = (await rsiOf(() => NOW).rsi.cycle({ force: true }))!
    expect(assessment.paths.map(path => path.fingerprint)).toEqual(['probe:config:lib-ledger'])
  })
})

describe('queue without a single-active lock', () => {
  const pending = (batchId: string, paths: MaintenanceBatchPath[], extra: Partial<MaintenanceRsiBatchView> = {}): MaintenanceRsiBatchView =>
    ({ batchId, seq: 1, at: '2026-12-19T18:00:00.000Z', status: 'pending_main_review', sheetIds: [], paths,
      baselineMetrics: {}, expectedDelta: 'x', risk: 'high', ...extra })
  const batchPath = (fingerprint: string): MaintenanceBatchPath => ({ ...pathOf(fingerprint, 'mismatch'), occurrences: 9, sheets: ['insp-20261219-0001'] })
  const elsewhere = (fingerprint: string): MaintenanceOptimizationPath => ({ ...pathOf(fingerprint, 'mismatch'), suggestedPath: 'src/app/sessions.ts 的模型路由切换' })

  it('merges a different class while a high-risk assessment is pending', async () => {
    store.maintenance.rsiBatches.save(pending('rsi-old', [batchPath('probe:y')]))
    for (let seq = 1; seq <= 24; seq++) store.maintenance.sheets.add(sheet(seq, NOW, [elsewhere('probe:z')]))
    const assessment = (await rsiOf(() => NOW).rsi.cycle({ force: true }))!
    expect(assessment).toBeDefined()
    expect(assessment.status).toBe('pending_main_review')
    expect(assessment.paths.map(path => path.fingerprint)).toEqual(['probe:z'])
  })

  it('cools only the same class while a high-risk assessment is pending', async () => {
    store.maintenance.rsiBatches.save(pending('rsi-old', [batchPath('probe:y')]))
    for (let seq = 1; seq <= 24; seq++) store.maintenance.sheets.add(sheet(seq, NOW, [pathOf('probe:y', 'mismatch')]))
    const assessment = await rsiOf(() => NOW).rsi.cycle({ force: true })
    // 同类被冷却：不再产出第二张同类待审单，巡检单照常消费并留下理由。
    expect(assessment).toMatchObject({ status: 'no_action' })
    expect(assessment!.droppedPaths!.find(item => item.fingerprint === 'probe:y')!.reason).toContain('同类待审')
    expect(store.maintenance.sheets.pending()).toHaveLength(0)
    expect(store.maintenance.rsiBatches.list().filter(item => item.status === 'pending_main_review')).toHaveLength(1)
  })

  it('dispatches a medium path while a high-risk assessment is pending', async () => {
    store.maintenance.rsiBatches.save(pending('rsi-old', [batchPath('probe:y')]))
    for (let seq = 1; seq <= 24; seq++) store.maintenance.sheets.add(sheet(seq, NOW, [autoPathOf('probe:auto')]))
    const assessment = (await rsiOf(() => NOW).rsi.cycle({ force: true }))!
    expect(assessment.status).toBe('dispatched')
    expect(assessment.paths.map(path => path.fingerprint)).toEqual(['probe:auto'])
  })

  it('reminds every pending assessment, not only the first', () => {
    store.maintenance.rsiBatches.save(pending('rsi-one', [batchPath('probe:y')], { at: '2026-12-19T18:00:00.000Z' }))
    store.maintenance.rsiBatches.save(pending('rsi-two', [batchPath('probe:z')], { at: '2026-12-19T19:00:00.000Z' }))
    const { rsi, front } = rsiOf(() => '2026-12-20T08:00:00.000Z')
    rsi.remind()
    expect(front.map(item => item.id).sort()).toEqual([`contract:${contractId('rsi-review:rsi-one')}`, `contract:${contractId('rsi-review:rsi-two')}`].sort())
  })
})

describe('tiered verification windows (卷宗 §4.4)', () => {
  const proposalOf = (overrides: Partial<MaintenanceProposalView> = {}): Omit<MaintenanceProposalView, 'createdAt' | 'status'> => ({
    proposalId: 'p1', fingerprint: 'tax:pressure:worker', target: 'prompts/work.md', hypothesis: 'h', evidence: 'e',
    expectedDelta: 'd', risk: 'low', baselineMetrics: { 'tax.workerChars': 10_000 }, ...overrides })
  const statusOf = (rsi: Rsi, id: string): string => rsi.list().find(item => item.proposalId === id)!.status

  it('confirms a deterministic proposal at 24 hours once ten new samples arrived, and otherwise waits for 48', async () => {
    let clock = '2026-12-10T00:00:00.000Z'
    landed('land-1', '2026-12-10T06:00:00.000Z')
    const { rsi } = rsiOf(() => clock)
    rsi.add(proposalOf())
    rsi.dispatch('p1', 'land-1')
    clock = '2026-12-10T12:00:00.000Z'
    await rsi.verify()
    expect(statusOf(rsi, 'p1')).toBe('sent')
    // Two new rounds are two samples: 24 hours alone is not enough.
    for (let seq = 1; seq <= 2; seq++) store.maintenance.sheets.add(sheet(seq, '2026-12-10T06:00:00.000Z'))
    clock = '2026-12-11T01:00:00.000Z'
    await rsi.verify()
    expect(statusOf(rsi, 'p1')).toBe('sent')
    for (let seq = 3; seq <= 10; seq++) store.maintenance.sheets.add(sheet(seq, '2026-12-10T06:00:00.000Z'))
    // The baseline of the 24-hour window is the whole day before the landing day: a gauge needs one reading there.
    store.maintenance.metrics.save({ date: '2026-12-09', metrics: { 'tax.workerChars': 10_000 } })
    store.maintenance.metrics.save({ date: '2026-12-11', metrics: { 'tax.workerChars': 8_000 } })
    // Ten samples shrink the window to 24 hours (12-10T06:00 → 12-11T06:00), now past: the first full day after landing counts.
    clock = '2026-12-11T07:00:00.000Z'
    await rsi.verify()
    expect(statusOf(rsi, 'p1')).toBe('verified_gain')
  })

  it('falls back to 48 hours when the fast class never sees ten new samples', async () => {
    let clock = '2026-12-10T00:00:00.000Z'
    landed('land-1', '2026-12-10T00:00:00.000Z')
    // The 48-hour window ends at 12-12T00, so its only whole post day is 12-11; the baseline is the day before landing.
    store.maintenance.metrics.save({ date: '2026-12-09', metrics: { 'tax.workerChars': 10_000 } })
    store.maintenance.metrics.save({ date: '2026-12-11', metrics: { 'tax.workerChars': 8_000 } })
    const { rsi } = rsiOf(() => clock)
    rsi.add(proposalOf())
    rsi.dispatch('p1', 'land-1')
    clock = '2026-12-11T01:00:00.000Z'
    await rsi.verify()
    expect(statusOf(rsi, 'p1')).toBe('sent')
    clock = '2026-12-12T01:00:00.000Z'
    await rsi.verify()
    expect(statusOf(rsi, 'p1')).toBe('verified_gain')
  })

  it('judges a behavioural proposal at five days with readings, and an unclassified one at the seven-day default', async () => {
    let clock = '2026-12-10T00:00:00.000Z'
    landed('land-1', '2026-12-10T00:00:00.000Z')
    const { rsi } = rsiOf(() => clock)
    rsi.add(proposalOf({ proposalId: 'p1', fingerprint: 'stage:bottleneck', baselineMetrics: { 'stage.closeLagMin': 90 } }))
    rsi.dispatch('p1', 'land-1')
    rsi.add(proposalOf({ proposalId: 'p2', fingerprint: 'plain:default', baselineMetrics: { 'tickets.completed': 10 } }))
    rsi.dispatch('p2', 'land-1')
    // The seven-day default's post window is 12-11..12-16: every day needs its row, or the count is unreadable.
    seedRows('2026-12-11', '2026-12-15')
    store.maintenance.metrics.save({ date: '2026-12-13', metrics: { 'stage.closeLagMin': 30 } })
    // p1's baseline reads the gauge on its last day; p2's count baseline (12-04..12-09) has a row per day,
    // one of them carrying the count so its collection start is before the window.
    seedRows('2026-12-03', '2026-12-08', (date): Record<string, number> => date === '2026-12-05' ? { 'tickets.completed': 1 } : {})
    store.maintenance.metrics.save({ date: '2026-12-09', metrics: { 'stage.closeLagMin': 90 } })
    seedRows('2026-12-10', '2026-12-10')
    clock = '2026-12-16T01:00:00.000Z'
    await rsi.verify()
    expect(statusOf(rsi, 'p1')).toBe('verified_gain')
    expect(statusOf(rsi, 'p2')).toBe('sent')
    store.maintenance.metrics.save({ date: '2026-12-16', metrics: { 'tickets.completed': 20 } })
    clock = '2026-12-17T01:00:00.000Z'
    await rsi.verify()
    expect(statusOf(rsi, 'p2')).toBe('verified_gain')
  })

  it('alerts and opens one high-risk rollback proposal when a verified change regressed', async () => {
    let clock = '2026-12-10T00:00:00.000Z'
    landed('land-1', '2026-12-10T00:00:00.000Z')
    // The gauge's baseline reading (12-08..12-09) sits one day before the landing.
    store.maintenance.metrics.save({ date: '2026-12-09', metrics: { 'tax.workerChars': 10_000 } })
    store.maintenance.metrics.save({ date: '2026-12-11', metrics: { 'tax.workerChars': 12_000 } })
    const { rsi, relayed, front } = rsiOf(() => clock)
    rsi.add(proposalOf())
    rsi.dispatch('p1', 'land-1')
    clock = '2026-12-12T01:00:00.000Z'
    await rsi.verify()
    expect(statusOf(rsi, 'p1')).toBe('verified_regress')
    expect(relayed.some(item => item.id.startsWith('rsi-regress:p1'))).toBe(true)
    const rollback = rsi.list().find(item => item.fingerprint === 'rollback:tax:pressure:worker')!
    expect(rollback).toMatchObject({ risk: 'high', status: 'sent' })
    expect(rollback.evidence).toContain('tax.workerChars 10000 → 12000')
    expect(front.filter(item => item.id === `contract:${contractId('rsi-rollback:p1')}`)).toHaveLength(1)
    // One rollback per regression, not one per pass.
    await rsi.verify()
    expect(rsi.list().filter(item => item.fingerprint.startsWith('rollback:'))).toHaveLength(1)
    expect(front.filter(item => item.id === `contract:${contractId('rsi-rollback:p1')}`)).toHaveLength(1)
  })

  it('keeps waiting without landing evidence, and never draws a verdict or a rollback from an unlanded change', async () => {
    let clock = '2026-12-10T00:00:00.000Z'
    // The baseline window of the seven-day verification (12-09..12-14) is fully collected: one row per day, with
    // collection already running on 12-08. 12-14 is the one baseline day of the 48-hour fast window, and it carries the
    // only mismatch reading, so the post window (0) is a gain.
    seedRows('2026-12-08', '2026-12-14', (date): Record<string, number> => date === '2026-12-14' ? { 'probes.mismatch': 900 } : {})
    const { rsi, relayed } = rsiOf(() => clock)
    rsi.add(proposalOf({ fingerprint: 'probe:session:stale-ticket', baselineMetrics: { 'probes.mismatch': 100 } }))
    rsi.dispatch('p1')
    clock = '2026-12-30T00:00:00.000Z'
    await rsi.verify()
    expect(statusOf(rsi, 'p1')).toBe('sent')
    expect(rsi.list().filter(item => item.fingerprint.startsWith('rollback:'))).toHaveLength(0)
    expect(relayed.some(item => item.id.startsWith('rsi-regress:'))).toBe(false)
    // A ticket that ended without completing is not landing evidence either.
    landed('t-cancelled', '2026-12-15T00:00:00.000Z', 'stopped')
    rsi.dispatch('p1', 't-cancelled')
    await rsi.verify()
    expect(statusOf(rsi, 'p1')).toBe('sent')
    // A completed landing ticket opens the window, and then the verdict is drawn.
    landed('t-done', '2026-12-15T00:00:00.000Z')
    // The post day is 12-16: its row must exist for the count to be readable.
    seedRows('2026-12-16', '2026-12-16')
    rsi.dispatch('p1', 't-done')
    clock = '2026-12-23T00:00:00.000Z'
    await rsi.verify()
    expect(statusOf(rsi, 'p1')).toBe('verified_gain')
  })

  it('excludes the landing day from a count window, so that day\'s old account cannot read as a regression', async () => {
    let clock = '2026-12-10T12:00:00.000Z'
    // Collection was already running before the baseline window (12-08..12-09), so its two days are both readable.
    seedRows('2026-12-07', '2026-12-08')
    store.maintenance.metrics.save({ date: '2026-12-09', metrics: { 'probes.mismatch': 273 } })
    // The landing day mixes the old account (273) with the change's first effect (28): its row reads 301.
    store.maintenance.metrics.save({ date: '2026-12-10', metrics: { 'probes.mismatch': 301 } })
    // Then the reading falls by nine tenths and reaches zero: the change worked.
    store.maintenance.metrics.save({ date: '2026-12-11', metrics: { 'probes.mismatch': 30 } })
    store.maintenance.metrics.save({ date: '2026-12-12', metrics: { 'probes.mismatch': 0 } })
    landed('land-1', '2026-12-10T12:00:00.000Z')
    const { rsi, relayed } = rsiOf(() => clock)
    rsi.add(proposalOf({ fingerprint: 'probe:session:stale-ticket', baselineMetrics: { 'probes.mismatch': 273 } }))
    rsi.dispatch('p1', 'land-1')
    clock = '2026-12-12T13:00:00.000Z'
    await rsi.verify()
    expect(rsi.list().find(item => item.proposalId === 'p1')).toMatchObject({ status: 'verified_gain', postMetrics: { 'probes.mismatch': 30 } })
    expect(rsi.list().filter(item => item.fingerprint.startsWith('rollback:'))).toHaveLength(0)
    expect(relayed.some(item => item.id.startsWith('rsi-regress:'))).toBe(false)
  })

  it('recomputes the baseline over an equal-length window of the same projection', async () => {
    let clock = '2026-12-10T12:00:00.000Z'
    // Both baseline days (12-08..12-09) must be rows and collection must predate them: a missing row is not a 0.
    // 12-08 had no mismatch events, which is a measured 0, so the equal-length baseline still sums to 273.
    seedRows('2026-12-07', '2026-12-08')
    store.maintenance.metrics.save({ date: '2026-12-09', metrics: { 'probes.mismatch': 273 } })
    store.maintenance.metrics.save({ date: '2026-12-11', metrics: { 'probes.mismatch': 30 } })
    // The post window is 12-11..12-12: 12-12 needs its row, or the count is unreadable.
    seedRows('2026-12-12', '2026-12-12')
    landed('land-1', '2026-12-10T12:00:00.000Z')
    const { rsi } = rsiOf(() => clock)
    // The stored baseline is one day's reading; the equal-length pre-window sums to 273, so the same post is an improvement.
    rsi.add(proposalOf({ proposalId: 'p2', fingerprint: 'probe:other', baselineMetrics: { 'probes.mismatch': 30 } }))
    rsi.dispatch('p2', 'land-1')
    clock = '2026-12-12T13:00:00.000Z'
    await rsi.verify()
    expect(statusOf(rsi, 'p2')).toBe('verified_gain')
  })

  it('closes as inconclusive when the baseline window has a missing day, never reading the gap as a regression', async () => {
    let clock = '2026-12-10T00:00:00.000Z'
    // Collection started on 12-03, which carries the metric: the missing days below are a gap, not a late start.
    seedRows('2026-12-03', '2026-12-03', () => ({ 'errors.total': 5 }))
    seedRows('2026-12-11', '2026-12-12', () => ({ 'errors.total': 50 }))
    landed('land-1', '2026-12-10T00:00:00.000Z')
    const { rsi, relayed } = rsiOf(() => clock)
    rsi.add(proposalOf({ fingerprint: 'plain:unclassified', baselineMetrics: { 'errors.total': 10 } }))
    rsi.dispatch('p1', 'land-1')
    clock = '2026-12-17T01:00:00.000Z'
    await rsi.verify()
    expect(statusOf(rsi, 'p1')).toBe('verified_inconclusive')
    expect(rsi.list().filter(item => item.fingerprint.startsWith('rollback:'))).toHaveLength(0)
    expect(relayed.some(item => item.id.startsWith('rsi-regress:'))).toBe(false)
    const stored = storedOf('p1')
    // The seven-day window starts after the landing day, so six whole days fit on each side.
    expect(stored.incomparable).toMatchObject({ metrics: ['errors.total'], baseline: { start: '2026-12-04', end: '2026-12-09', days: 6 },
      post: { start: '2026-12-11', end: '2026-12-16', days: 6 } })
    expect(stored.incomparable!.reason).toContain('2026-12-04')
    // The settled record keeps the same marker; a second verify rewrites nothing.
    const rows = { record: stored, raw: rawStored('p1') }
    await rsi.verify()
    expect(storedOf('p1').incomparable).toEqual(rows.record.incomparable)
    expect(rawStored('p1')).toBe(rows.raw)
  })

  it('closes as inconclusive when the baseline window includes the collection start, because that day is only half collected', async () => {
    let clock = '2026-12-10T00:00:00.000Z'
    // The first day ever recorded is 12-04, inside the baseline window 12-04..12-09: its row looks full but is half a day.
    seedRows('2026-12-04', '2026-12-09', () => ({ 'errors.total': 10 }))
    store.maintenance.metrics.save({ date: '2026-12-11', metrics: { 'errors.total': 500 } })
    landed('land-1', '2026-12-10T00:00:00.000Z')
    const { rsi, relayed } = rsiOf(() => clock)
    rsi.add(proposalOf({ fingerprint: 'plain:unclassified', baselineMetrics: { 'errors.total': 10 } }))
    rsi.dispatch('p1', 'land-1')
    clock = '2026-12-17T01:00:00.000Z'
    await rsi.verify()
    expect(statusOf(rsi, 'p1')).toBe('verified_inconclusive')
    expect(rsi.list().filter(item => item.fingerprint.startsWith('rollback:'))).toHaveLength(0)
    expect(relayed.some(item => item.id.startsWith('rsi-regress:'))).toBe(false)
    expect(storedOf('p1').incomparable!.reason).toContain('采集起点 2026-12-04')
  })

  it('closes as inconclusive when a gauge has no reading in the baseline window instead of reading it as 0', async () => {
    let clock = '2026-12-10T00:00:00.000Z'
    // A day row exists in the baseline window, but it carries no reading of this gauge: a level is unknown, not 0.
    seedRows('2026-12-09', '2026-12-09', () => ({ 'tickets.completed': 1 }))
    store.maintenance.metrics.save({ date: '2026-12-11', metrics: { 'tax.workerChars': 5_000 } })
    landed('land-1', '2026-12-10T00:00:00.000Z')
    const { rsi, relayed } = rsiOf(() => clock)
    rsi.add(proposalOf({ baselineMetrics: { 'tax.workerChars': 10_000 } }))
    rsi.dispatch('p1', 'land-1')
    clock = '2026-12-12T01:00:00.000Z'
    await rsi.verify()
    expect(statusOf(rsi, 'p1')).toBe('verified_inconclusive')
    expect(relayed.some(item => item.id.startsWith('rsi-regress:'))).toBe(false)
    expect(storedOf('p1').incomparable).toMatchObject({ metrics: ['tax.workerChars'] })
    expect(storedOf('p1').incomparable!.reason).toContain('无读数')
  })

  it('draws the verdict from the comparable metrics only, and names the skipped one in the marker and the alert', async () => {
    let clock = '2026-12-10T00:00:00.000Z'
    seedRows('2026-12-03', '2026-12-09', (date): Record<string, number> => date === '2026-12-03' ? {} : { 'errors.total': 10 })
    // The gauge has no baseline reading, so it is skipped; the count is complete and regresses.
    store.maintenance.metrics.save({ date: '2026-12-11', metrics: { 'errors.total': 100, 'followup.pool': 5 } })
    // The count's post days (12-12..12-16) still need their rows; the gauge has no post reading by design.
    seedRows('2026-12-12', '2026-12-16')
    landed('land-1', '2026-12-10T00:00:00.000Z')
    const { rsi, relayed } = rsiOf(() => clock)
    rsi.add(proposalOf({ fingerprint: 'plain:unclassified', baselineMetrics: { 'errors.total': 10, 'followup.pool': 20 } }))
    rsi.dispatch('p1', 'land-1')
    clock = '2026-12-17T01:00:00.000Z'
    await rsi.verify()
    expect(statusOf(rsi, 'p1')).toBe('verified_regress')
    expect(storedOf('p1')).toMatchObject({ postMetrics: { 'errors.total': 100 },
      incomparable: { metrics: ['followup.pool'], reason: 'followup.pool：基线窗无读数' } })
    const alert = relayed.find(item => item.id.startsWith('rsi-regress:p1'))!.text
    expect(alert).toContain('errors.total 60 → 100')
    expect(alert).toContain('不可比、未参与判定：followup.pool：基线窗无读数')
    const rollback = rsi.list().find(item => item.fingerprint.startsWith('rollback:'))!
    expect(rollback.evidence).toContain('不可比、未参与判定：followup.pool：基线窗无读数')
  })

  it('closes as inconclusive when a count metric first appears after the baseline window, instead of falling back to the proposal baseline', async () => {
    let clock = '2026-12-10T00:00:00.000Z'
    // Every baseline day (12-04..12-09) has a row, but tickets.completed first appears on 12-11: the deployment was
    // not collecting it during the baseline, so the proposal's stored 777 is not a baseline either.
    seedRows('2026-12-03', '2026-12-09')
    store.maintenance.metrics.save({ date: '2026-12-11', metrics: { 'tickets.completed': 100 } })
    landed('land-1', '2026-12-10T00:00:00.000Z')
    const { rsi, relayed } = rsiOf(() => clock)
    rsi.add(proposalOf({ fingerprint: 'plain:unclassified', baselineMetrics: { 'tickets.completed': 777 } }))
    rsi.dispatch('p1', 'land-1')
    clock = '2026-12-17T01:00:00.000Z'
    await rsi.verify()
    expect(statusOf(rsi, 'p1')).toBe('verified_inconclusive')
    expect(rsi.list().filter(item => item.fingerprint.startsWith('rollback:'))).toHaveLength(0)
    expect(relayed.some(item => item.id.startsWith('rsi-regress:'))).toBe(false)
    expect(storedOf('p1').incomparable!.reason).toContain('采集尚未覆盖基线')
  })

  it('reads a count metric recorded before the window but absent inside it as a measured 0, not the proposal baseline', async () => {
    let clock = '2026-12-10T00:00:00.000Z'
    // tickets.completed was recorded on 12-03 (before the baseline window) and not again until 12-11: inside
    // 12-04..12-09 that is 0 events, a measured 0 - not the proposal's stored 777.
    seedRows('2026-12-03', '2026-12-09', (date): Record<string, number> => date === '2026-12-03' ? { 'tickets.completed': 5 } : {})
    store.maintenance.metrics.save({ date: '2026-12-11', metrics: { 'tickets.completed': 100 } })
    // The post window is 12-11..12-16: the days after 12-11 need their rows, or the count is unreadable.
    seedRows('2026-12-12', '2026-12-16')
    landed('land-1', '2026-12-10T00:00:00.000Z')
    const { rsi, relayed } = rsiOf(() => clock)
    rsi.add(proposalOf({ fingerprint: 'plain:unclassified', baselineMetrics: { 'tickets.completed': 777 } }))
    rsi.dispatch('p1', 'land-1')
    clock = '2026-12-17T01:00:00.000Z'
    await rsi.verify()
    expect(statusOf(rsi, 'p1')).toBe('verified_gain')
    expect(storedOf('p1')).toMatchObject({ postMetrics: { 'tickets.completed': 100 } })
    expect(relayed.some(item => item.id.startsWith('rsi-regress:'))).toBe(false)
  })

  it('closes as inconclusive when the baseline was partly removed by metric retention, instead of summing the missing days as 0', async () => {
    // Retention (`src/app/store.ts:359-363`) deletes metric days older than 90 days from the real clock on every save
    // and `list()` returns the survivors. Move that clock so the cutoff falls inside the baseline window, then seed
    // only what retention would keep: the store the loop reads is the retained one, not a mocked one.
    vi.useFakeTimers()
    // This scenario trims against a moved wall clock: follow the fake timer until `rsiOf` takes over.
    storeClock = () => Date.now()
    try {
      vi.setSystemTime(new Date('2027-03-01T00:00:00.000Z'))
      // The cutoff is 2026-12-01: a row older than it is deleted by the very next save, which this proves first.
      store.maintenance.metrics.save({ date: '2026-11-30', metrics: { 'errors.total': 999 } })
      expect(store.maintenance.metrics.list().map(item => item.date)).not.toContain('2026-11-30')
      // The landing is 12-04: its baseline (11-28..12-03) straddles the cutoff (11-28..11-30 gone), its post (12-05..12-10) is kept.
      seedRows('2026-12-01', '2026-12-03', () => ({ 'errors.total': 10 }))
      seedRows('2026-12-05', '2026-12-10', () => ({ 'errors.total': 100 }))
    } finally { vi.useRealTimers() }
    landed('land-1', '2026-12-04T00:00:00.000Z')
    const { rsi, relayed } = rsiOf(() => '2026-12-11T01:00:00.000Z')
    rsi.add(proposalOf({ fingerprint: 'plain:unclassified', baselineMetrics: { 'errors.total': 10 } }))
    rsi.dispatch('p1', 'land-1')
    await rsi.verify()
    // The surviving baseline days sum to 30 and the post window to 600: read as one continuous baseline that is a
    // regression, but the window is truncated, so the case closes as inconclusive instead.
    expect(statusOf(rsi, 'p1')).toBe('verified_inconclusive')
    expect(rsi.list().filter(item => item.fingerprint.startsWith('rollback:'))).toHaveLength(0)
    expect(relayed.some(item => item.id.startsWith('rsi-regress:'))).toBe(false)
    expect(storedOf('p1').incomparable).toMatchObject({ metrics: ['errors.total'],
      baseline: { start: '2026-11-28', end: '2026-12-03', days: 6 }, post: { start: '2026-12-05', end: '2026-12-10', days: 6 } })
    expect(storedOf('p1').incomparable!.reason).toContain('2026-11-28')
  })

  it('closes as inconclusive when the post window has a missing day, so a half-read post cannot pass as an improvement', async () => {
    let clock = '2026-12-10T00:00:00.000Z'
    // The baseline (12-04..12-09) is fully collected at 10 errors a day; only 12-11 of the post window was
    // collected, at 1 error. Summing the uncollected days as 0 would call 60 → 1 an improvement.
    seedRows('2026-12-03', '2026-12-09', () => ({ 'errors.total': 10 }))
    store.maintenance.metrics.save({ date: '2026-12-11', metrics: { 'errors.total': 1 } })
    landed('land-1', '2026-12-10T00:00:00.000Z')
    const { rsi } = rsiOf(() => clock)
    rsi.add(proposalOf({ fingerprint: 'plain:unclassified', baselineMetrics: { 'errors.total': 10 } }))
    rsi.dispatch('p1', 'land-1')
    clock = '2026-12-17T01:00:00.000Z'
    await rsi.verify()
    expect(statusOf(rsi, 'p1')).toBe('verified_inconclusive')
    expect(storedOf('p1').incomparable).toMatchObject({ metrics: ['errors.total'] })
    expect(storedOf('p1').incomparable!.reason).toContain('后验窗缺指标日行')
  })

  it('closes as inconclusive instead of opening a rollback from a post window with a missing day', async () => {
    let clock = '2026-12-10T00:00:00.000Z'
    // Higher-is-better: the baseline is 60 completions, the post window only has one collected day (1). The
    // missing days read as 0 would turn that into a regression with an alert and a rollback proposal.
    seedRows('2026-12-03', '2026-12-09', () => ({ 'tickets.completed': 10 }))
    store.maintenance.metrics.save({ date: '2026-12-11', metrics: { 'tickets.completed': 1 } })
    landed('land-1', '2026-12-10T00:00:00.000Z')
    const { rsi, relayed } = rsiOf(() => clock)
    rsi.add(proposalOf({ fingerprint: 'plain:unclassified', baselineMetrics: { 'tickets.completed': 10 } }))
    rsi.dispatch('p1', 'land-1')
    clock = '2026-12-17T01:00:00.000Z'
    await rsi.verify()
    expect(statusOf(rsi, 'p1')).toBe('verified_inconclusive')
    expect(rsi.list().filter(item => item.fingerprint.startsWith('rollback:'))).toHaveLength(0)
    expect(relayed.some(item => item.id.startsWith('rsi-regress:'))).toBe(false)
    expect(storedOf('p1').incomparable!.reason).toContain('后验窗缺指标日行')
  })

  it('closes as inconclusive when a gauge has no reading in the post window instead of reading it as 0', async () => {
    let clock = '2026-12-10T00:00:00.000Z'
    // The baseline day carries the gauge; the post day is a row without it. A lower-is-better gauge at 0 would
    // look like a huge improvement, though nothing was measured after the change.
    store.maintenance.metrics.save({ date: '2026-12-09', metrics: { 'tax.workerChars': 10_000 } })
    store.maintenance.metrics.save({ date: '2026-12-11', metrics: { 'tickets.completed': 1 } })
    landed('land-1', '2026-12-10T00:00:00.000Z')
    const { rsi } = rsiOf(() => clock)
    rsi.add(proposalOf())
    rsi.dispatch('p1', 'land-1')
    clock = '2026-12-12T01:00:00.000Z'
    await rsi.verify()
    expect(statusOf(rsi, 'p1')).toBe('verified_inconclusive')
    expect(storedOf('p1').incomparable).toMatchObject({ metrics: ['tax.workerChars'], reason: 'tax.workerChars：后验窗无读数' })
  })

  it('closes as inconclusive and names the post window when it includes the collection start, so the half day is not summed as a full one', async () => {
    let clock = '2026-12-10T00:00:00.000Z'
    // Collection began on 12-11, the first post-window day: that row is half a day. The baseline before the
    // landing has no rows at all, so both sides have something to say and both are named.
    seedRows('2026-12-11', '2026-12-16', () => ({ 'errors.total': 1 }))
    landed('land-1', '2026-12-10T00:00:00.000Z')
    const { rsi } = rsiOf(() => clock)
    rsi.add(proposalOf({ fingerprint: 'plain:unclassified', baselineMetrics: { 'errors.total': 10 } }))
    rsi.dispatch('p1', 'land-1')
    clock = '2026-12-17T01:00:00.000Z'
    await rsi.verify()
    expect(statusOf(rsi, 'p1')).toBe('verified_inconclusive')
    expect(storedOf('p1').incomparable!.reason).toContain('后验窗含采集起点 2026-12-11')
  })

  it('draws the verdict from the comparable metrics only when a post-window gauge has no reading, and names it', async () => {
    let clock = '2026-12-10T00:00:00.000Z'
    // The count is complete on both sides and regresses (60 → 100). The gauge has a baseline reading but none
    // in the post window, so it is left out instead of being read as 0 (which would look like an improvement).
    seedRows('2026-12-03', '2026-12-09', (date): Record<string, number> =>
      ({ 'errors.total': 10, ...date === '2026-12-09' ? { 'tax.workerChars': 10_000 } : {} }))
    seedRows('2026-12-11', '2026-12-16', (date): Record<string, number> => date === '2026-12-11' ? { 'errors.total': 100 } : {})
    landed('land-1', '2026-12-10T00:00:00.000Z')
    const { rsi, relayed } = rsiOf(() => clock)
    rsi.add(proposalOf({ fingerprint: 'plain:unclassified', baselineMetrics: { 'errors.total': 10, 'tax.workerChars': 10_000 } }))
    rsi.dispatch('p1', 'land-1')
    clock = '2026-12-17T01:00:00.000Z'
    await rsi.verify()
    expect(statusOf(rsi, 'p1')).toBe('verified_regress')
    expect(storedOf('p1')).toMatchObject({ postMetrics: { 'errors.total': 100 },
      incomparable: { metrics: ['tax.workerChars'], reason: 'tax.workerChars：后验窗无读数' } })
    const alert = relayed.find(item => item.id.startsWith('rsi-regress:p1'))!.text
    expect(alert).toContain('不可比、未参与判定：tax.workerChars：后验窗无读数')
    const rollback = rsi.list().find(item => item.fingerprint.startsWith('rollback:'))!
    expect(rollback.evidence).toContain('不可比、未参与判定：tax.workerChars：后验窗无读数')
  })

  it('closes a window with every metric incomparable as verified_inconclusive and opens nothing', async () => {
    let clock = '2026-12-10T00:00:00.000Z'
    // The gauge has a baseline reading but no post one, and the count's post window has uncollected days:
    // nothing was measured after the change, so neither an improvement nor a regression can be claimed.
    seedRows('2026-12-03', '2026-12-09', (date): Record<string, number> =>
      ({ 'errors.total': 10, ...date === '2026-12-09' ? { 'tax.workerChars': 10_000 } : {} }))
    // The post day (12-11) has no row at all: the count is unreadable and the gauge has no reading.
    landed('land-1', '2026-12-10T00:00:00.000Z')
    const { rsi, relayed } = rsiOf(() => clock)
    rsi.add(proposalOf({ fingerprint: 'plain:unclassified', baselineMetrics: { 'errors.total': 10, 'tax.workerChars': 10_000 } }))
    rsi.dispatch('p1', 'land-1')
    clock = '2026-12-17T01:00:00.000Z'
    await rsi.verify()
    expect(statusOf(rsi, 'p1')).toBe('verified_inconclusive')
    const closed = storedOf('p1')
    expect(closed).toMatchObject({ appliedAt: '2026-12-10T00:00:00.000Z', windowEnd: '2026-12-12T00:00:00.000Z', verifiedAt: clock })
    expect(closed.postMetrics).toBeUndefined()
    expect(rsi.list().filter(item => item.fingerprint.startsWith('rollback:'))).toHaveLength(0)
    expect(relayed.some(item => item.id.startsWith('rsi-regress:'))).toBe(false)
    expect(closed.incomparable).toMatchObject({ metrics: ['errors.total', 'tax.workerChars'] })
    expect(closed.incomparable!.reason).toContain('errors.total：后验窗缺指标日行')
    expect(closed.incomparable!.reason).toContain('tax.workerChars：后验窗无读数')
    // A settled record draws no second verdict.
    expect(await rsi.verify()).toEqual([])
  })

  it('keeps the same post-window marker without stacking a new one on a settled record', async () => {
    let clock = '2026-12-10T00:00:00.000Z'
    seedRows('2026-12-03', '2026-12-09', () => ({ 'errors.total': 10 }))
    store.maintenance.metrics.save({ date: '2026-12-11', metrics: { 'errors.total': 1 } })
    landed('land-1', '2026-12-10T00:00:00.000Z')
    const { rsi } = rsiOf(() => clock)
    rsi.add(proposalOf({ fingerprint: 'plain:unclassified', baselineMetrics: { 'errors.total': 10 } }))
    rsi.dispatch('p1', 'land-1')
    clock = '2026-12-17T01:00:00.000Z'
    await rsi.verify()
    const first = storedOf('p1').incomparable
    expect(first).toMatchObject({ metrics: ['errors.total'] })
    expect(first!.reason).toContain('后验窗缺指标日行')
    await rsi.verify()
    expect(storedOf('p1').incomparable).toEqual(first)
    expect(storedOf('p1').status).toBe('verified_inconclusive')
  })

  it('still marks a regression when the baseline window is complete', async () => {
    let clock = '2026-12-10T00:00:00.000Z'
    // 12-03 is only the collection start, outside the baseline window; 12-04..12-09 are full days of 10 each.
    seedRows('2026-12-03', '2026-12-09', (date): Record<string, number> => date === '2026-12-03' ? {} : { 'errors.total': 10 })
    store.maintenance.metrics.save({ date: '2026-12-11', metrics: { 'errors.total': 100 } })
    // The post window (12-11..12-16) is collected as well: only 12-11 carries the count.
    seedRows('2026-12-12', '2026-12-16')
    landed('land-1', '2026-12-10T00:00:00.000Z')
    const { rsi, relayed } = rsiOf(() => clock)
    rsi.add(proposalOf({ fingerprint: 'plain:unclassified', baselineMetrics: { 'errors.total': 10 } }))
    rsi.dispatch('p1', 'land-1')
    clock = '2026-12-17T01:00:00.000Z'
    await rsi.verify()
    expect(statusOf(rsi, 'p1')).toBe('verified_regress')
    expect(storedOf('p1').incomparable).toBeUndefined()
    expect(relayed.some(item => item.id.startsWith('rsi-regress:p1'))).toBe(true)
    expect(rsi.list().filter(item => item.fingerprint.startsWith('rollback:'))).toHaveLength(1)
  })

  it('still marks a gain when the baseline window is complete', async () => {
    let clock = '2026-12-10T00:00:00.000Z'
    seedRows('2026-12-03', '2026-12-09', (date): Record<string, number> => date === '2026-12-03' ? {} : { 'errors.total': 10 })
    store.maintenance.metrics.save({ date: '2026-12-11', metrics: { 'errors.total': 1 } })
    // The post window (12-11..12-16) is collected as well: only 12-11 carries the count.
    seedRows('2026-12-12', '2026-12-16')
    landed('land-1', '2026-12-10T00:00:00.000Z')
    const { rsi, relayed } = rsiOf(() => clock)
    rsi.add(proposalOf({ fingerprint: 'plain:unclassified', baselineMetrics: { 'errors.total': 10 } }))
    rsi.dispatch('p1', 'land-1')
    clock = '2026-12-17T01:00:00.000Z'
    await rsi.verify()
    expect(statusOf(rsi, 'p1')).toBe('verified_gain')
    expect(storedOf('p1').incomparable).toBeUndefined()
    expect(relayed.some(item => item.id.startsWith('rsi-regress:'))).toBe(false)
  })

  it('prints the baseline it actually compared, and both day headers, in the alert and the rollback evidence', async () => {
    let clock = '2026-12-10T00:00:00.000Z'
    seedRows('2026-12-03', '2026-12-09', (date): Record<string, number> => date === '2026-12-03' ? {} : { 'errors.total': 10 })
    store.maintenance.metrics.save({ date: '2026-12-11', metrics: { 'errors.total': 100 } })
    landed('land-1', '2026-12-10T00:00:00.000Z')
    const { rsi, relayed } = rsiOf(() => clock)
    // The stored baseline is stale: the verdict must print the window's own 60, never this 999.
    // The post window (12-11..12-16) needs its row on every day; only 12-11 carries the count.
    seedRows('2026-12-12', '2026-12-16')
    rsi.add(proposalOf({ fingerprint: 'plain:unclassified', baselineMetrics: { 'errors.total': 999 } }))
    rsi.dispatch('p1', 'land-1')
    clock = '2026-12-17T01:00:00.000Z'
    await rsi.verify()
    const alert = relayed.find(item => item.id.startsWith('rsi-regress:p1'))!.text
    expect(alert).toContain('errors.total 60 → 100')
    expect(alert).toContain('基线窗 2026-12-04 → 2026-12-09（6 个整日）')
    expect(alert).toContain('后验窗 2026-12-11 → 2026-12-16（6 个整日）')
    expect(alert).not.toContain('999')
    const rollback = rsi.list().find(item => item.fingerprint.startsWith('rollback:'))!
    expect(rollback.evidence).toContain('errors.total 60 → 100')
    expect(rollback.evidence).toContain('基线窗 2026-12-04 → 2026-12-09（6 个整日）')
    expect(rollback.evidence).toContain('后验窗 2026-12-11 → 2026-12-16（6 个整日）')
    expect(rollback.evidence).not.toContain('999')
  })

  it('waits for a reading in the post window, not on the landing day, before using the long window', async () => {
    let clock = '2026-12-10T12:00:00.000Z'
    landed('land-1', '2026-12-10T12:00:00.000Z')
    const { rsi } = rsiOf(() => clock)
    rsi.add(proposalOf({ fingerprint: 'stage:bottleneck', baselineMetrics: { 'stage.closeLagMin': 90 } }))
    rsi.dispatch('p1', 'land-1')
    // Only the landing day has a reading: it is not a post-window reading, so the long window keeps its 7-day default.
    store.maintenance.metrics.save({ date: '2026-12-10', metrics: { 'stage.closeLagMin': 90 } })
    // The day before the landing day is inside the baseline window and carries the gauge's earlier level.
    store.maintenance.metrics.save({ date: '2026-12-09', metrics: { 'stage.closeLagMin': 90 } })
    clock = '2026-12-16T13:00:00.000Z'
    await rsi.verify()
    expect(statusOf(rsi, 'p1')).toBe('sent')
    // The first full day after landing carries one, so the five-day long window applies and the verdict is drawn.
    store.maintenance.metrics.save({ date: '2026-12-11', metrics: { 'stage.closeLagMin': 30 } })
    await rsi.verify()
    expect(statusOf(rsi, 'p1')).toBe('verified_gain')
  })

  it('reads the first whole day instead of waiting forever when a fast window closes on a day boundary', async () => {
    let clock = '2026-12-10T00:00:00.000Z'
    landed('land-1', '2026-12-10T00:00:00.000Z')
    const { rsi } = rsiOf(() => clock)
    rsi.add(proposalOf())
    rsi.dispatch('p1', 'land-1')
    for (let seq = 1; seq <= 10; seq++) store.maintenance.sheets.add(sheet(seq, '2026-12-10T06:00:00.000Z'))
    // The one post day is 12-11 and its baseline is 12-09: a gauge needs a reading on each side to be comparable.
    store.maintenance.metrics.save({ date: '2026-12-09', metrics: { 'tax.workerChars': 10_000 } })
    store.maintenance.metrics.save({ date: '2026-12-11', metrics: { 'tax.workerChars': 8_000 } })
    // Ten samples make the window 24 hours, which ends exactly at the next day boundary: no whole day fits in it.
    clock = '2026-12-11T01:00:00.000Z'
    await rsi.verify()
    expect(statusOf(rsi, 'p1')).toBe('sent')
    // The window moves to the first readable whole day and is persisted, so the next pass draws the verdict.
    expect(store.maintenance.proposals.get('p1')).toMatchObject({ windowEnd: '2026-12-12T00:00:00.000Z' })
    clock = '2026-12-12T01:00:00.000Z'
    await rsi.verify()
    expect(statusOf(rsi, 'p1')).toBe('verified_gain')
  })

  it('recomputes a legacy seven-day windowEnd for a fast proposal instead of waiting it out', async () => {
    let clock = '2026-12-10T00:00:00.000Z'
    landed('land-1', '2026-12-10T00:00:00.000Z')
    const { rsi } = rsiOf(() => clock)
    rsi.add(proposalOf())
    rsi.dispatch('p1', 'land-1')
    // 旧逻辑留下的记录：落地时刻已在，windowEnd 却是 7 天兜底值；fast 类的窗口最长 48 小时（另有守门 1 天）。
    const legacy = store.maintenance.proposals.get<RsiRecord>('p1')!
    legacy.appliedAt = '2026-12-10T00:00:00.000Z'
    legacy.windowEnd = '2026-12-17T00:00:00.000Z'
    store.maintenance.proposals.save(legacy)
    // The 48-hour window's baseline is 12-09: a gauge needs a reading there to be comparable.
    store.maintenance.metrics.save({ date: '2026-12-09', metrics: { 'tax.workerChars': 10_000 } })
    store.maintenance.metrics.save({ date: '2026-12-11', metrics: { 'tax.workerChars': 8_000 } })
    clock = '2026-12-12T01:00:00.000Z'
    await rsi.verify()
    // 原 windowEnd 还差 5 天，但 48 小时分级窗已过：按分级判定，不再被旧窗口拖住。
    expect(statusOf(rsi, 'p1')).toBe('verified_gain')
    expect(store.maintenance.proposals.get('p1')).toMatchObject({ windowEnd: '2026-12-12T00:00:00.000Z' })
  })

  it('keeps the day-boundary guard\'s persisted windowEnd instead of recomputing it away', async () => {
    let clock = '2026-12-10T00:00:00.000Z'
    landed('land-1', '2026-12-10T00:00:00.000Z')
    // The one post day is 12-11 and its baseline is 12-09: a gauge needs a reading on each side to be comparable.
    store.maintenance.metrics.save({ date: '2026-12-09', metrics: { 'tax.workerChars': 10_000 } })
    store.maintenance.metrics.save({ date: '2026-12-11', metrics: { 'tax.workerChars': 8_000 } })
    const { rsi } = rsiOf(() => clock)
    rsi.add(proposalOf())
    rsi.dispatch('p1', 'land-1')
    for (let seq = 1; seq <= 10; seq++) store.maintenance.sheets.add(sheet(seq, '2026-12-10T06:00:00.000Z'))
    clock = '2026-12-11T01:00:00.000Z'
    await rsi.verify()
    // 24 小时窗正好落在整日边界：守门顺延一天并持久化。
    expect(store.maintenance.proposals.get('p1')).toMatchObject({ windowEnd: '2026-12-12T00:00:00.000Z' })
    // 下一轮仍在守门窗内：这个超过 24 小时基窗的持久值不得被按基窗重算清掉。
    clock = '2026-12-11T12:00:00.000Z'
    await rsi.verify()
    expect(store.maintenance.proposals.get('p1')).toMatchObject({ windowEnd: '2026-12-12T00:00:00.000Z', status: 'sent' })
    clock = '2026-12-12T01:00:00.000Z'
    await rsi.verify()
    expect(statusOf(rsi, 'p1')).toBe('verified_gain')
  })

  it('never verifies a rollback proposal, so a worsening reading cannot nest rollback:rollback:', async () => {
    let clock = '2026-12-10T00:00:00.000Z'
    landed('land-1', '2026-12-10T00:00:00.000Z')
    // The gauge's baseline reading (12-08..12-09) sits one day before the landing, so the first verdict is a regression.
    store.maintenance.metrics.save({ date: '2026-12-09', metrics: { 'tax.workerChars': 10_000 } })
    store.maintenance.metrics.save({ date: '2026-12-11', metrics: { 'tax.workerChars': 12_000 } })
    const { rsi, front } = rsiOf(() => clock)
    rsi.add(proposalOf())
    rsi.dispatch('p1', 'land-1')
    clock = '2026-12-12T01:00:00.000Z'
    await rsi.verify()
    expect(statusOf(rsi, 'p1')).toBe('verified_regress')
    expect(statusOf(rsi, 'rollback:p1')).toBe('sent')
    // The rollback's own window would close on readings that got worse again.
    store.maintenance.metrics.save({ date: '2026-12-14', metrics: { 'tax.workerChars': 30_000 } })
    clock = '2026-12-15T01:00:00.000Z'
    await rsi.verify()
    expect(rsi.list().filter(item => item.fingerprint.startsWith('rollback:'))).toHaveLength(1)
    expect(rsi.list().some(item => item.fingerprint.startsWith('rollback:rollback:'))).toBe(false)
    expect(statusOf(rsi, 'rollback:p1')).toBe('sent')
    expect(front.filter(item => item.id === `contract:${contractId('rsi-rollback:rollback:p1')}`)).toHaveLength(0)
  })

  it('dismissing a proposal also settles its rollback proposal, so verify stops watching it', async () => {
    let clock = '2026-12-10T00:00:00.000Z'
    const { rsi } = rsiOf(() => clock)
    rsi.add(proposalOf())
    rsi.dispatch('p1')
    rsi.add({ ...proposalOf({ proposalId: 'rollback:p1', fingerprint: 'rollback:tax:pressure:worker', baselineMetrics: { 'tax.workerChars': 12_000 } }), status: 'sent' })
    rsi.dismiss('p1')
    expect(statusOf(rsi, 'p1')).toBe('dismissed')
    expect(statusOf(rsi, 'rollback:p1')).toBe('dismissed')
    // The settled rollback draws no verdict later.
    store.maintenance.metrics.save({ date: '2026-12-20', metrics: { 'tax.workerChars': 99_000 } })
    clock = '2026-12-25T00:00:00.000Z'
    await rsi.verify()
    expect(statusOf(rsi, 'rollback:p1')).toBe('dismissed')
  })

  it('rejecting an assessment settles the proposals and rollback proposals of its paths', async () => {
    const clock = NOW
    const { rsi } = rsiOf(() => clock)
    addSheets(1, 24, [pathOf('probe:reject', 'mismatch')])
    const assessment = (await rsi.cycle({ force: true }))!
    expect(assessment.status).toBe('pending_main_review')
    // A proposal of that path and its rollback are still in flight when the front hall rejects the assessment.
    rsi.add(proposalOf({ proposalId: 'p-reject', fingerprint: 'probe:reject', baselineMetrics: { 'probes.mismatch': 5 } }))
    rsi.dispatch('p-reject')
    rsi.add({ ...proposalOf({ proposalId: 'rollback:p-reject', fingerprint: 'rollback:probe:reject', baselineMetrics: { 'probes.mismatch': 9 } }), status: 'sent' })
    rsi.review(assessment.batchId, { verdict: 'rejected', anchor: 'msg-9' })
    expect(statusOf(rsi, 'p-reject')).toBe('dismissed')
    expect(statusOf(rsi, 'rollback:p-reject')).toBe('dismissed')
  })
})

describe('a dismissed proposal and its batch', () => {
  const BATCH = 'rsi-20261222-1258-8'
  const PROPOSAL = `rsi-assessment:${BATCH}@2026-12-22T04:58:07.318Z`
  const clock = '2026-12-23T14:00:00.000Z'
  const postMetrics = { 'tools.failedCalls': 118, 'tools.paramInvalid': 7, 'tools.guardBlocked': 0 }
  const batchOf = (overrides: Partial<MaintenanceRsiBatchView> = {}): MaintenanceRsiBatchView => ({ batchId: BATCH, seq: 8,
    at: '2026-12-22T04:58:06.213Z', status: 'dispatched', sheetIds: [], paths: [], baselineMetrics: { 'tools.failedCalls': 25 },
    expectedDelta: 'tools.failedCalls 下降', risk: 'medium', proposalId: PROPOSAL, ...overrides })
  const proposalOf = (proposalId: string, status: MaintenanceProposalStatus, extra: Partial<RsiRecord> = {}): void => {
    store.maintenance.proposals.save({ proposalId, fingerprint: `rsi:assessment:${proposalId}`, target: '工具 schema 与守卫规则',
      hypothesis: 'h', evidence: 'e', expectedDelta: 'd', risk: 'low', baselineMetrics: { 'tools.failedCalls': 25 },
      createdAt: '2026-12-22T04:58:07.318Z', status, ...extra })
  }
  const storedBatch = (batchId = BATCH): MaintenanceRsiBatchView => store.maintenance.rsiBatches.get(batchId)!

  it('mirrors a dismissal onto a dispatched batch that has no verdict yet', () => {
    store.maintenance.rsiBatches.save(batchOf())
    proposalOf(PROPOSAL, 'dismissed')
    const { rsi } = rsiOf(() => clock)
    rsi.reconcile()
    expect(storedBatch()).toMatchObject({ status: 'dismissed', dismissedAt: clock })
    // 已结案的评估单不再是在案的那张。
    expect(rsi.activeAssessment()).toBeUndefined()
  })

  it('corrects a batch already written verified_regress when its proposal was dismissed later (the live shape)', () => {
    // live 的 rsi-20261222-1258-8：后验窗先写了 verified_regress，之后提案才被结案为 dismissed。
    store.maintenance.rsiBatches.save(batchOf({ status: 'verified_regress', verifiedAt: '2026-12-23T09:53:36.795Z',
      postMetrics, ticketId: '09a1a6eaccaf2b78367646007541c15e' }))
    proposalOf(PROPOSAL, 'dismissed', { postMetrics, verifiedAt: '2026-12-23T09:53:36.650Z', ticketId: '09a1a6eaccaf2b78367646007541c15e' })
    const { rsi } = rsiOf(() => clock)
    rsi.reconcile()
    // 同一提案不能同时留「验效退化」与「已结案」两个相反结论：batch 跟随后来的结案，证据字段原样保留。
    expect(storedBatch()).toMatchObject({ status: 'dismissed', dismissedAt: clock, verifiedAt: '2026-12-23T09:53:36.795Z',
      postMetrics, ticketId: '09a1a6eaccaf2b78367646007541c15e' })
  })

  it('leaves the batch alone while its proposal still carries a verdict', () => {
    store.maintenance.rsiBatches.save(batchOf({ status: 'verified_regress', verifiedAt: '2026-12-23T09:53:36.795Z', postMetrics }))
    proposalOf(PROPOSAL, 'verified_regress', { postMetrics })
    rsiOf(() => clock).rsi.reconcile()
    // 提案仍是 verified_regress：batch 行为不变，不写 dismissedAt。
    expect(storedBatch()).toMatchObject({ status: 'verified_regress', verifiedAt: '2026-12-23T09:53:36.795Z', postMetrics })
    expect(storedBatch()).not.toHaveProperty('dismissedAt')
    // dispatched + 提案已验证：旧的镜像仍然照常。
    store.maintenance.rsiBatches.save(batchOf({ batchId: 'rsi-mirror', proposalId: 'p-mirror' }))
    proposalOf('p-mirror', 'verified_gain')
    rsiOf(() => clock).rsi.reconcile()
    expect(store.maintenance.rsiBatches.get('rsi-mirror')).toMatchObject({ status: 'verified_gain', verifiedAt: clock })
  })

  it('never rewrites a verified_gain batch into dismissed', () => {
    store.maintenance.rsiBatches.save(batchOf({ batchId: 'rsi-gain', status: 'verified_gain', proposalId: 'p-gain',
      verifiedAt: '2026-12-23T09:00:00.000Z', postMetrics: { 'tools.failedCalls': 3 } }))
    proposalOf('p-gain', 'dismissed')
    rsiOf(() => clock).rsi.reconcile()
    // 已测得的改善不被结案撤销：gain 是读数，dismiss 只是对案子的处置。
    expect(store.maintenance.rsiBatches.get('rsi-gain')).toMatchObject({ status: 'verified_gain', verifiedAt: '2026-12-23T09:00:00.000Z',
      postMetrics: { 'tools.failedCalls': 3 } })
    expect(store.maintenance.rsiBatches.get('rsi-gain')).not.toHaveProperty('dismissedAt')
  })

  it('is idempotent: a second reconcile keeps the first dismissal time and every other field', () => {
    store.maintenance.rsiBatches.save(batchOf({ status: 'verified_regress', verifiedAt: '2026-12-23T09:53:36.795Z', postMetrics }))
    store.maintenance.rsiBatches.save(batchOf({ batchId: 'rsi-unrelated', seq: 9, proposalId: 'p-unrelated' }))
    proposalOf(PROPOSAL, 'dismissed', { postMetrics })
    proposalOf('p-unrelated', 'sent')
    let now = clock
    const { rsi } = rsiOf(() => now)
    rsi.reconcile()
    const first = storedBatch()
    expect(first).toMatchObject({ status: 'dismissed', dismissedAt: clock })
    now = '2026-12-24T14:00:00.000Z'
    rsi.reconcile()
    // 全字段相等：第二次不重写时间戳，也不动别的评估单。
    expect(storedBatch()).toEqual(first)
    expect(store.maintenance.rsiBatches.get('rsi-unrelated')).toMatchObject({ status: 'dispatched' })
  })

})

/**
 * 一个案子只有一条结论：人的终态裁决、退化结论的撤回、以及提案的自动判定如何投影到评估单。
 * 全部在真 Store + 注入时钟上跑；KV 与行都以原始存储字节比较，证明重复调用不再写。
 */
describe('a closed case and its conclusions', () => {
  const CLOCK = '2026-12-23T14:00:00.000Z'
  const batchOf = (overrides: Partial<MaintenanceRsiBatchView> = {}): MaintenanceRsiBatchView => ({ batchId: 'rsi-case-1', seq: 1,
    at: '2026-12-20T00:00:00.000Z', status: 'verified_regress', sheetIds: [], paths: [], baselineMetrics: { 'tax.workerChars': 10_000 },
    expectedDelta: 'tax.workerChars 下降', risk: 'medium', proposalId: 'p-rule', ...overrides })
  /** One stored proposal: a rollback when its id says so, otherwise a rule-class parent. */
  const put = (proposalId: string, status: MaintenanceProposalStatus, extra: Partial<RsiRecord> = {}): void => {
    store.maintenance.proposals.save({ proposalId, fingerprint: proposalId.startsWith('rollback:') ? 'rollback:tax:pressure:worker' : `fp-${proposalId}`,
      target: 'prompts/work.md', hypothesis: 'h', evidence: 'e', expectedDelta: 'd', risk: 'low', baselineMetrics: { 'tax.workerChars': 10_000 },
      createdAt: '2026-12-20T00:00:00.000Z', status, ...extra })
  }
  const storedCooldown = (fingerprint: string) => store.get<{ at: string; until: string; reason: string }>(KV.maintenance.proposalCooldown(fingerprint))
  /** The stored bytes of one row, exactly as SQLite keeps them: the idempotency assertions compare these, not objects. */
  const rawRow = (table: 'maintenance_proposal' | 'maintenance_rsi_batch', id: string): string =>
    String(store.db.prepare(`SELECT value FROM ${table} WHERE id = ?`).get(id)?.value)
  const rawCooldown = (fingerprint: string): string | undefined =>
    (store.db.prepare('SELECT value FROM kv WHERE key = ?').get(KV.maintenance.proposalCooldown(fingerprint)) as { value?: string } | undefined)?.value

  it('withdraws a regression when its rollback is dismissed: evidence kept, no class cool-down, assessment no longer asserts it', () => {
    put('p-rule', 'verified_regress', { postMetrics: { 'tax.workerChars': 12_000 }, verifiedAt: '2026-12-23T09:00:00.000Z',
      windowEnd: '2026-12-23T00:00:00.000Z' })
    put('rollback:p-rule', 'sent', { rollbackOf: 'p-rule' })
    store.maintenance.rsiBatches.save(batchOf({ verifiedAt: '2026-12-23T09:00:00.000Z', postMetrics: { 'tax.workerChars': 12_000 } }))
    const { rsi } = rsiOf(() => CLOCK)
    rsi.dismiss('rollback:p-rule')
    // 父提案：结论撤回是加标记，不是改状态；全部历史字段原样。
    expect(storedOf('p-rule')).toMatchObject({ status: 'verified_regress', postMetrics: { 'tax.workerChars': 12_000 },
      verifiedAt: '2026-12-23T09:00:00.000Z', windowEnd: '2026-12-23T00:00:00.000Z',
      withdrawn: { at: CLOCK, rollbackId: 'rollback:p-rule', reason: '回退提案 rollback:p-rule 已结案，退化结论撤回' } })
    // 撤回不是「别再提这一类」：父指纹（规则类）一行冷却都不写。
    expect(storedCooldown('fp-p-rule')).toBeUndefined()
    // 回退单自己的 14 天冷却按现状保留。
    expect(storedCooldown('rollback:tax:pressure:worker')).toMatchObject({ at: CLOCK, until: '2027-01-06T14:00:00.000Z', reason: 'dismissed' })
    // 评估单投影同一事实，读数保留。
    expect(store.maintenance.rsiBatches.get('rsi-case-1')).toMatchObject({ status: 'withdrawn', withdrawnAt: CLOCK,
      withdrawnBy: 'rollback:p-rule', withdrawnReason: '回退提案 rollback:p-rule 已结案，退化结论撤回',
      verifiedAt: '2026-12-23T09:00:00.000Z', postMetrics: { 'tax.workerChars': 12_000 } })
  })

  it('rewrites nothing on a repeated dismissal, even after the rollback cool-down expired', () => {
    put('p-rule', 'verified_regress', { postMetrics: { 'tax.workerChars': 12_000 } })
    put('rollback:p-rule', 'sent', { rollbackOf: 'p-rule' })
    let clock = CLOCK
    const { rsi } = rsiOf(() => clock)
    rsi.dismiss('rollback:p-rule')
    const before = { parent: rawRow('maintenance_proposal', 'p-rule'), rollback: rawRow('maintenance_proposal', 'rollback:p-rule'),
      cooling: rawCooldown('rollback:tax:pressure:worker') }
    // 冷却早过期之后再来一次：旧实现会重写回退行并把冷却再延 14 天。
    clock = '2027-02-01T00:00:00.000Z'
    rsi.dismiss('rollback:p-rule')
    expect({ parent: rawRow('maintenance_proposal', 'p-rule'), rollback: rawRow('maintenance_proposal', 'rollback:p-rule'),
      cooling: rawCooldown('rollback:tax:pressure:worker') }).toEqual(before)
  })

  it('leaves a dismissed parent alone when its rollback is closed', () => {
    put('p-rule', 'dismissed')
    put('rollback:p-rule', 'sent', { rollbackOf: 'p-rule' })
    const { rsi } = rsiOf(() => CLOCK)
    rsi.dismiss('rollback:p-rule')
    expect(storedOf('p-rule').withdrawn).toBeUndefined()
    expect(storedCooldown('fp-p-rule')).toBeUndefined()
    expect(storedOf('rollback:p-rule').status).toBe('dismissed')
  })

  it('aligns an already dismissed rollback to the parent\'s settlement, and never shortens a later cool-down', () => {
    let clock = '2026-12-01T00:00:00.000Z'
    put('p-rule', 'sent')
    put('rollback:p-rule', 'sent', { rollbackOf: 'p-rule' })
    const { rsi } = rsiOf(() => clock)
    rsi.dismiss('rollback:p-rule')
    expect(storedCooldown('rollback:tax:pressure:worker')!.until).toBe('2026-12-15T00:00:00.000Z')
    // 父提案五天后结案：回退单的抑制期对齐到同一案子的终点，而不是停在更早的 12-15。
    clock = '2026-12-10T00:00:00.000Z'
    rsi.dismiss('p-rule')
    expect(storedCooldown('rollback:tax:pressure:worker')).toMatchObject({ at: '2026-12-01T00:00:00.000Z', until: '2026-12-24T00:00:00.000Z' })
    // 再调用一次（更晚的时钟）不累加：horizon 锚在父提案固定的结案时刻。
    clock = '2026-12-20T00:00:00.000Z'
    rsi.dismiss('p-rule')
    expect(storedCooldown('rollback:tax:pressure:worker')!.until).toBe('2026-12-24T00:00:00.000Z')
    // 已有的更晚冷却不被缩短。
    store.set(KV.maintenance.proposalCooldown('rollback:tax:pressure:worker'),
      { at: '2026-12-05T00:00:00.000Z', until: '2027-01-30T00:00:00.000Z', reason: 'dismissed' })
    put('p-second', 'sent')
    put('rollback:p-second', 'sent', { rollbackOf: 'p-second', fingerprint: 'rollback:tax:pressure:worker' })
    rsi.dismiss('rollback:p-second')
    rsi.dismiss('p-second')
    expect(storedCooldown('rollback:tax:pressure:worker')!.until).toBe('2027-01-30T00:00:00.000Z')
  })

  it('keeps a person\'s rejected verdict and archives the proposal\'s automatic one (the 0702-1 shape)', () => {
    store.maintenance.rsiBatches.save(batchOf({ status: 'rejected',
      review: { verdict: 'rejected', at: '2026-12-21T03:07:59.133Z', anchor: 'panel:2026-12-21T03:07:59.133Z' } }))
    put('p-rule', 'verified_regress', { postMetrics: { 'tax.workerChars': 12_000 }, verifiedAt: '2026-12-23T00:02:17.891Z',
      windowEnd: '2026-12-20T23:02:54.019Z' })
    const { rsi } = rsiOf(() => CLOCK)
    rsi.reconcile()
    // 人的终态裁决不动；自动判定被归档成历史，不留在状态位上。
    expect(store.maintenance.rsiBatches.get('rsi-case-1')).toMatchObject({ status: 'rejected',
      review: { verdict: 'rejected', at: '2026-12-21T03:07:59.133Z' } })
    expect(storedOf('p-rule')).toMatchObject({ status: 'dismissed', postMetrics: { 'tax.workerChars': 12_000 },
      verifiedAt: '2026-12-23T00:02:17.891Z', windowEnd: '2026-12-20T23:02:54.019Z',
      overruled: { status: 'verified_regress', by: 'rejected', batchId: 'rsi-case-1', at: '2026-12-21T03:07:59.133Z' } })
    // 两遍幂等：第二遍一行都不写。
    const rows = { batch: rawRow('maintenance_rsi_batch', 'rsi-case-1'), proposal: rawRow('maintenance_proposal', 'p-rule') }
    rsi.reconcile()
    expect({ batch: rawRow('maintenance_rsi_batch', 'rsi-case-1'), proposal: rawRow('maintenance_proposal', 'p-rule') }).toEqual(rows)
  })

  it('archives a measured gain under a dismissed verdict the same way', () => {
    store.maintenance.rsiBatches.save(batchOf({ status: 'dismissed', dismissedAt: '2026-12-22T00:00:00.000Z' }))
    put('p-rule', 'verified_gain', { postMetrics: { 'tax.workerChars': 8_000 } })
    rsiOf(() => CLOCK).rsi.reconcile()
    expect(storedOf('p-rule')).toMatchObject({ status: 'dismissed', postMetrics: { 'tax.workerChars': 8_000 },
      overruled: { status: 'verified_gain', by: 'dismissed', at: '2026-12-22T00:00:00.000Z' } })
  })

  it('mirrors a dismissal onto a pending assessment a legacy re-route left behind, so it cannot stay pending forever', () => {
    // 一张旧 dispatched 单：没有 legacyAt / injectedTriggerId / ticketId，path 是高风险的，提案还在 sent。
    store.maintenance.rsiBatches.save(batchOf({ status: 'dispatched',
      paths: [{ ...pathOf('probe:x', 'mismatch'), occurrences: 1, sheets: [] }] }))
    put('p-rule', 'sent')
    const triggers: Trigger[] = []
    const rsi = new Rsi({ store, relay: () => {}, receive: trigger => { triggers.push(trigger) }, now: () => new Date(CLOCK) })
    rsi.reconcile()
    // legacy 把它改成了待审（高风险只进前厅，不注入 Trigger）……
    expect(store.maintenance.rsiBatches.get('rsi-case-1')).toMatchObject({ status: 'pending_main_review', legacyOutcome: 'to-review' })
    expect(triggers).toHaveLength(0)
    // ……之后提案被结案：下一次 reconcile 必须够得着这行，而不是让它永远待审。
    rsi.dismiss('p-rule')
    rsi.reconcile()
    expect(store.maintenance.rsiBatches.get('rsi-case-1')).toMatchObject({ status: 'dismissed' })
  })

  it('leaves a quiet or automatically expired assessment alone', () => {
    store.maintenance.rsiBatches.save(batchOf({ batchId: 'rsi-quiet', status: 'no_action', proposalId: undefined }))
    store.maintenance.rsiBatches.save(batchOf({ batchId: 'rsi-old', status: 'obsolete',
      obsoletedAt: '2026-12-22T00:00:00.000Z', obsoletedBy: 'maintenance:obsolete:2026-12-22T00:00:00.000Z' }))
    put('p-rule', 'verified_regress')
    rsiOf(() => CLOCK).rsi.reconcile()
    expect(store.maintenance.rsiBatches.get('rsi-quiet')).toMatchObject({ status: 'no_action' })
    expect(store.maintenance.rsiBatches.get('rsi-old')).toMatchObject({ status: 'obsolete', obsoletedAt: '2026-12-22T00:00:00.000Z' })
    // 关联提案仍是 verified_regress：没有人的终态裁决，就不动它。
    expect(storedOf('p-rule').status).toBe('verified_regress')
  })
})

/**
 * 观察窗是提案「仍占着这个指纹」的唯一判据：关联工单结束不能提前放行（事故形态：被误关 completed 的评估单
 * 不到 4 小时就按同一份周快照重发），arch 周快照路径只在换了快照或窗口到期后才重新提案。
 */
describe('observation window holds a proposal after its ticket ended', () => {
  const DAY_MS = 86_400_000
  const at = (offset: number): string => new Date(Date.parse(NOW) + offset).toISOString()
  const snapshotAt = NOW
  const week = weekStamp(new Date(snapshotAt))
  const archPrint = (kind = 'large-modules'): string => `arch:optimize:${week}:${kind}`
  const snapshot = (at: string = snapshotAt): ArchitectureSnapshot => ({ at, sourceFiles: 100, sourceLines: 50_000,
    maxModuleLines: 1900, largestModule: 'src/maintenance/rsi.ts', largeModules: 3, duplicateGroups: 0, growthStreak: 0 })
  const archProposal = (overrides: Partial<RsiProposalInput> = {}): RsiProposalInput => ({ proposalId: 'p-arch', fingerprint: archPrint(),
    target: 'src/maintenance/rsi.ts', hypothesis: '巨石模块该拆', evidence: `架构快照 ${snapshotAt}`, expectedDelta: '拆到 ≤1000 行',
    risk: 'medium', baselineMetrics: { 'arch.largeModules': 3, 'arch.maxModuleLines': 1900 }, snapshotAt, ...overrides })
  const landedAt = at(-2 * 3_600_000)
  /** 一张已发出、关联工单已结束的 arch 提案：`window` 省略时只有 appliedAt（旧记录的形态）。 */
  const openArchCase = (window?: string): void => {
    store.set(KV.maintenance.architecture, snapshot())
    landed('t-land', landedAt)
    const { rsi } = rsiOf(() => NOW)
    rsi.add(archProposal())
    rsi.dispatch('p-arch', 't-land')
    const record: RsiRecord = storedOf('p-arch')
    const opened: RsiRecord = { ...record, appliedAt: landedAt, ...window === undefined ? {} : { windowEnd: window } }
    store.maintenance.proposals.save(opened)
  }

  it('does not emit a second assessment from the same snapshot while the window of an ended ticket is open', async () => {
    openArchCase(at(5 * DAY_MS))
    const { rsi, front } = rsiOf(() => NOW)
    // add：同一指纹返回旧记录，不新增提案。
    expect(rsi.add(archProposal({ proposalId: 'p-dup' }))).toMatchObject({ proposalId: 'p-arch' })
    expect(rsi.list()).toHaveLength(1)
    addSheets(1, 1)
    const window = (await rsi.cycle({ force: true }))!
    expect(window).toMatchObject({ status: 'no_action', paths: [] })
    expect(window.droppedPaths!.find(item => item.fingerprint === archPrint())!.reason).toContain('在办优化单')
    // 没有第二张评估单，也没有前厅消息。
    expect(store.maintenance.rsiBatches.list()).toHaveLength(1)
    expect(front).toHaveLength(0)
  })

  it('derives the window from the landing time when an old record has no windowEnd', () => {
    openArchCase()
    const { rsi } = rsiOf(() => NOW)
    expect(rsi.add(archProposal({ proposalId: 'p-dup' }))).toMatchObject({ proposalId: 'p-arch' })
  })

  it('releases the fingerprint once the derived window is over', () => {
    openArchCase()
    const old: RsiRecord = { ...storedOf('p-arch'), appliedAt: at(-9 * DAY_MS) }
    store.maintenance.proposals.save(old)
    const { rsi } = rsiOf(() => NOW)
    expect(rsi.add(archProposal({ proposalId: 'p-new' }))).toMatchObject({ proposalId: 'p-new' })
  })

  it('lets the next assessment through once the stored window ended', async () => {
    openArchCase(at(-1))
    const { rsi } = rsiOf(() => NOW)
    expect(rsi.add(archProposal({ proposalId: 'p-new' }))).toMatchObject({ proposalId: 'p-new' })
    addSheets(1, 1)
    const window = (await rsi.cycle({ force: true }))!
    expect(window.status).toBe('dispatched')
    expect(window.paths.map(path => path.fingerprint)).toContain(archPrint())
  })

  it('lets a newer snapshot through inside the same ISO week', async () => {
    openArchCase(at(5 * DAY_MS))
    const newer = at(8 * 3_600_000)
    // 同一 ISO 周：只有结构化 snapshotAt 能区分这两份快照。
    expect(weekStamp(new Date(newer))).toBe(week)
    store.set(KV.maintenance.architecture, snapshot(newer))
    const { rsi } = rsiOf(() => NOW)
    expect(rsi.add(archProposal({ proposalId: 'p-new', snapshotAt: newer }))).toMatchObject({ proposalId: 'p-new' })
    addSheets(1, 1)
    const window = (await rsi.cycle({ force: true }))!
    expect(window.status).toBe('dispatched')
  })

  it('blocks an old record without snapshotAt by the ISO week stamp in its fingerprint', () => {
    openArchCase(at(5 * DAY_MS))
    const { snapshotAt: _snapshot, ...legacy } = storedOf('p-arch')
    store.maintenance.proposals.save(legacy)
    const { rsi } = rsiOf(() => NOW)
    expect(rsi.add(archProposal({ proposalId: 'p-dup', snapshotAt: at(8 * 3_600_000) }))).toMatchObject({ proposalId: 'p-arch' })
  })

  it('holds a plain fingerprint the same way while its window is open', async () => {
    landed('t-land', landedAt)
    const { rsi } = rsiOf(() => NOW)
    rsi.add({ proposalId: 'p-plain', fingerprint: 'probe:plain', target: 'src/policy.ts 的权限与准入围栏', hypothesis: 'h',
      evidence: 'e', expectedDelta: 'd', risk: 'high', baselineMetrics: {} })
    rsi.dispatch('p-plain', 't-land')
    const inWindow: RsiRecord = { ...storedOf('p-plain'), appliedAt: landedAt, windowEnd: at(5 * DAY_MS) }
    store.maintenance.proposals.save(inWindow)
    addSheets(1, 1, [pathOf('probe:plain', 'mismatch')])
    const window = (await rsi.cycle({ force: true }))!
    expect(window).toMatchObject({ status: 'no_action' })
    expect(window.droppedPaths!.find(item => item.fingerprint === 'probe:plain')!.reason).toContain('在办优化单')
  })
})

/**
 * 提案冷却键按 sameSnapshot 的口径带快照：同一 arch 指纹的不同周快照不共用一把键，旧记录（无 snapshotAt）
 * 照旧按指纹里的 ISO 周戳回退。非 arch 指纹仍是原来那把裸键。
 */
describe('proposal cool-down is scoped to the arch snapshot', () => {
  const DAY_MS = 86_400_000
  const at = (offset: number): string => new Date(Date.parse(NOW) + offset).toISOString()
  const week = weekStamp(new Date(NOW))
  const S1 = NOW
  const S2 = at(3_600_000)
  const until = at(14 * DAY_MS)
  const archPrint = (kind = 'cool-key'): string => `arch:optimize:${week}:${kind}`
  const archInput = (overrides: Partial<RsiProposalInput> = {}): RsiProposalInput => ({ proposalId: 'p-cool', fingerprint: archPrint(),
    target: 'src/maintenance/rsi.ts', hypothesis: '冷却键应带快照', evidence: `快照 ${S1}`, expectedDelta: '不重复立项',
    risk: 'medium', baselineMetrics: {}, snapshotAt: S1, ...overrides })

  it('writes the cool-down under the snapshot key and still blocks that same snapshot', () => {
    const { rsi } = rsiOf(() => NOW)
    rsi.add(archInput())
    rsi.dismiss('p-cool')
    expect(store.get(KV.maintenance.proposalCooldown(archPrint(), S1))).toMatchObject({ reason: 'dismissed', snapshotAt: S1 })
    expect(store.get(KV.maintenance.proposalCooldown(archPrint()))).toBeUndefined()
    expect(rsi.add(archInput({ proposalId: 'p-same' }))).toBeUndefined()
  })

  it('lets a newer snapshot through inside the same ISO week when the record carries snapshotAt', () => {
    const { rsi } = rsiOf(() => NOW)
    rsi.add(archInput())
    rsi.dismiss('p-cool')
    expect(weekStamp(new Date(S2))).toBe(week)
    expect(rsi.add(archInput({ proposalId: 'p-new', snapshotAt: S2 }))).toMatchObject({ proposalId: 'p-new' })
  })

  it('keeps an old cool-down without snapshotAt blocking by the ISO week stamp', () => {
    store.set(KV.maintenance.proposalCooldown(archPrint()), { at: NOW, until, reason: 'rejected' })
    const { rsi } = rsiOf(() => NOW)
    expect(rsi.add(archInput({ proposalId: 'p-legacy', snapshotAt: S2 }))).toBeUndefined()
  })

  it('releases a fingerprint of another ISO week', () => {
    store.set(KV.maintenance.proposalCooldown(archPrint()), { at: NOW, until, reason: 'rejected' })
    const nextWeek = weekStamp(new Date(Date.parse(NOW) + 14 * DAY_MS))
    expect(nextWeek).not.toBe(week)
    const { rsi } = rsiOf(() => NOW)
    expect(rsi.add(archInput({ proposalId: 'p-next', fingerprint: `arch:optimize:${nextWeek}:cool-key`, snapshotAt: S2 })))
      .toMatchObject({ proposalId: 'p-next' })
  })

  it('keeps a non-arch fingerprint on its one bare key', () => {
    store.set(KV.maintenance.proposalCooldown('probe:plain'), { at: NOW, until, reason: 'rejected' })
    const { rsi } = rsiOf(() => NOW)
    expect(rsi.add({ proposalId: 'p-plain', fingerprint: 'probe:plain', target: 'src/maintenance/rsi.ts', hypothesis: 'h',
      evidence: 'e', expectedDelta: 'd', risk: 'medium', baselineMetrics: {}, snapshotAt: S2 })).toBeUndefined()
    rsi.add({ proposalId: 'p-plain-2', fingerprint: 'probe:other', target: 'src/maintenance/rsi.ts', hypothesis: 'h',
      evidence: 'e', expectedDelta: 'd', risk: 'medium', baselineMetrics: {}, snapshotAt: S1 })
    rsi.dismiss('p-plain-2')
    expect(store.get(KV.maintenance.proposalCooldown('probe:other'))).toMatchObject({ reason: 'dismissed' })
    expect(store.keys(KV.maintenance.proposalCooldown.prefix).filter(key => key.startsWith(`${KV.maintenance.proposalCooldown.prefix}probe:other@`)))
      .toHaveLength(0)
  })

  it('merge ranking still filters an arch path cooled down for its own snapshot', async () => {
    store.set(KV.maintenance.proposalCooldown(archPrint(), S1), { at: NOW, until, reason: 'rejected', snapshotAt: S1 })
    addSheets(1, 1, [{ ...pathOf(archPrint(), 'mismatch'), snapshotAt: S1 } as MaintenanceOptimizationPath])
    const { rsi } = rsiOf(() => NOW)
    const window = (await rsi.cycle({ force: true }))!
    expect(window.paths.map(path => path.fingerprint)).not.toContain(archPrint())
  })

  it('merge ranking lets an arch path of a newer snapshot through an older snapshot cool-down', async () => {
    store.set(KV.maintenance.proposalCooldown(archPrint(), S1), { at: NOW, until, reason: 'rejected', snapshotAt: S1 })
    addSheets(1, 1, [{ ...pathOf(archPrint(), 'mismatch'), snapshotAt: S2 } as MaintenanceOptimizationPath])
    const { rsi } = rsiOf(() => NOW)
    const window = (await rsi.cycle({ force: true }))!
    expect(window.paths.map(path => path.fingerprint)).toContain(archPrint())
  })

  it('a rejected review scopes the cool-down to the path snapshot', async () => {
    addSheets(1, 1, [{ ...pathOf(archPrint(), 'mismatch'), snapshotAt: S2 } as MaintenanceOptimizationPath])
    const { rsi } = rsiOf(() => NOW)
    const assessment = (await rsi.cycle({ force: true }))!
    expect(assessment.status).toBe('pending_main_review')
    rsi.review(assessment.batchId, { verdict: 'rejected' })
    expect(store.get(KV.maintenance.proposalCooldown(archPrint(), S2))).toMatchObject({ reason: 'rejected', snapshotAt: S2 })
    expect(store.get(KV.maintenance.proposalCooldown(archPrint()))).toBeUndefined()
  })
})

/**
 * 第七维的两道新门（工单 6ea441b9）：
 * - 落单前按磁盘实时行数复核周快照：点名的模块已不存在或已拆到线下时，重扫一次最新快照写回 KV，再以新快照重判
 *   （仍越线就改指新快照的最大模块，复绿就判 obsolete；一轮只扫一次）。
 * - 同一份未刷新快照下同目标不得换 kind 马甲连刷：该目标刚被驳回，或已有同目标的变更落地，large-modules 与
 *   module-lines 是同一個问题，换个名字不算新证据。
 * 全部在虚拟文件树上跑（注入同步行数读数与重扫桩），不读真机。
 */
describe('arch live recheck and kind-swap guard', () => {
  const OLD = 'C:/deploy/src/old-monolith.ts'
  const NEXT = 'C:/deploy/src/next-monolith.ts'
  const week = weekStamp(new Date(NOW))
  const archPrint = (kind: string): string => `arch:optimize:${week}:${kind}`
  const hot = (overrides: Partial<ArchitectureSnapshot> = {}): ArchitectureSnapshot => ({ at: NOW, sourceFiles: 10, sourceLines: 10_000,
    maxModuleLines: 2773, largestModule: OLD, largeModules: 16, duplicateGroups: 0, growthStreak: 0, ...overrides })
  const green = (at: string): ArchitectureSnapshot => ({ at, sourceFiles: 10, sourceLines: 1_000, maxModuleLines: 400,
    largestModule: 'src/maintenance/rsi.ts', largeModules: 0, duplicateGroups: 0, growthStreak: 0 })
  /** 当前磁盘：旧巨石已拆到 783 行，另一处 1600 行。 */
  const disk = new Map([[OLD, 783], [NEXT, 1600]])
  const fileLines = (path: string): number | undefined => disk.get(path)
  /** 第七维仍判 live（不自己判复绿），但架构规则不产 path：只让一条非快照读数越线。 */
  const keepDimensionLive = (): void => { store.maintenance.metrics.save({ date: '2026-12-19', metrics: { 'arch.maintenanceRoundMs': 200_000 } }) }
  const archPath = (kind: string, snapshotAt = NOW): MaintenanceOptimizationPath =>
    ({ ...pathOf(archPrint(kind), 'mismatch'), snapshotAt } as MaintenanceOptimizationPath)
  /** 事故同形的落点：Windows 绝对路径、反斜杠、目录名带空格。 */
  const ABS = 'D:\\Demo Workspace\\bundles\\dsh-worldbook\\index.js'
  const absPath = (kind: string, snapshotAt = NOW): MaintenanceOptimizationPath =>
    ({ ...pathOf(archPrint(kind), 'mismatch'), suggestedPath: ABS, snapshotAt } as MaintenanceOptimizationPath)
  /** 一张待审评估单：持有一条指向 `suggestedPath` 的 arch path，快照时间为 `snapshotAt`。 */
  const pendingArch = (kind: string, suggestedPath = OLD, snapshotAt = NOW): MaintenanceRsiBatchView =>
    ({ batchId: 'rsi-held', seq: 1, at: '2026-12-19T18:00:00.000Z', status: 'pending_main_review', sheetIds: [],
      paths: [{ ...pathOf(archPrint(kind), 'mismatch'), suggestedPath, snapshotAt, occurrences: 2, sheets: [] }],
      baselineMetrics: {}, expectedDelta: 'x', risk: 'high' })

  it('rechecks the named module on disk, re-scans the stale snapshot once and re-points the path', async () => {
    store.set(KV.maintenance.architecture, hot())
    const rescans: ArchitectureSnapshot[] = []
    const fresh = hot({ at: '2026-12-19T11:59:00.000Z', maxModuleLines: 1600, largestModule: NEXT, largeModules: 3 })
    const rescanArchitecture = async (): Promise<ArchitectureSnapshot | undefined> => {
      store.set(KV.maintenance.architecture, fresh)
      rescans.push(fresh)
      return fresh
    }
    addSheets(1, 1, [{ ...pathOf(archPrint('module-lines'), 'warn'), suggestedPath: OLD, snapshotAt: NOW } as MaintenanceOptimizationPath])
    const { rsi } = rsiOf(() => NOW, { fileLines, rescanArchitecture })
    const assessment = (await rsi.cycle({ force: true }))!
    // 一轮只重扫一次：两条越线路径（module-lines / large-modules）共用同一次重扫。
    expect(rescans).toHaveLength(1)
    expect(store.get<ArchitectureSnapshot>(KV.maintenance.architecture)!.at).toBe(fresh.at)
    // 不再拿已拆完的旧文件发单：路径改指新快照的最大模块。
    expect(assessment.paths.map(path => path.suggestedPath)).not.toContain(OLD)
    expect(assessment.paths.find(path => path.fingerprint === archPrint('module-lines'))!.suggestedPath).toBe(NEXT)
  })

  it('judges the path obsolete when the re-scan comes back green', async () => {
    store.set(KV.maintenance.architecture, hot())
    const fresh = hot({ at: '2026-12-19T11:59:00.000Z', maxModuleLines: 800, largestModule: NEXT, largeModules: 1 })
    addSheets(1, 1, [{ ...pathOf(archPrint('module-lines'), 'warn'), suggestedPath: OLD, snapshotAt: NOW } as MaintenanceOptimizationPath])
    const { rsi } = rsiOf(() => NOW, { fileLines, rescanArchitecture: async () => { store.set(KV.maintenance.architecture, fresh); return fresh } })
    const assessment = (await rsi.cycle({ force: true }))!
    expect(assessment.status).toBe('no_action')
    expect(assessment.droppedPaths!.find(item => item.fingerprint === archPrint('module-lines'))!.reason).toContain('复绿')
  })

  it('settles each kind by its own reading after a mixed re-scan', async () => {
    store.set(KV.maintenance.architecture, hot())
    // 重扫后 large-modules 已降到线下（1 < 2），maxModuleLines 仍越线（1600 ≥ 1500）。
    const fresh = hot({ at: '2026-12-19T11:59:00.000Z', maxModuleLines: 1600, largestModule: NEXT, largeModules: 1 })
    addSheets(1, 1, [{ ...pathOf(archPrint('large-modules'), 'mismatch'), suggestedPath: OLD, snapshotAt: NOW } as MaintenanceOptimizationPath])
    const { rsi } = rsiOf(() => NOW, { fileLines, rescanArchitecture: async () => { store.set(KV.maintenance.architecture, fresh); return fresh } })
    const assessment = (await rsi.cycle({ force: true }))!
    // large-modules 按自己的读数收口，不被「任一条 arch 线越线」的维度状态拖成永久挂起。
    expect(assessment.droppedPaths!.find(item => item.fingerprint === archPrint('large-modules'))!.reason).toContain('复绿')
    // module-lines 仍越线：改指新快照的最大模块并保留。
    expect(assessment.paths.find(path => path.fingerprint === archPrint('module-lines'))!.suggestedPath).toBe(NEXT)
  })

  it('never proposes a module path whose file is already under its line when no re-scan is possible', async () => {
    store.set(KV.maintenance.architecture, hot())
    addSheets(1, 1, [{ ...pathOf(archPrint('module-lines'), 'warn'), suggestedPath: OLD, snapshotAt: NOW } as MaintenanceOptimizationPath])
    const assessment = (await rsiOf(() => NOW, { fileLines }).rsi.cycle({ force: true }))!
    expect(assessment.paths).toEqual([])
    expect(assessment.droppedPaths!.find(item => item.fingerprint === archPrint('module-lines'))!.reason).toContain('待重扫')
  })

  it('holds the other kind of one target after a rejection under the same snapshot, and lets a new snapshot through', async () => {
    store.set(KV.maintenance.architecture, green(NOW))
    keepDimensionLive()
    addSheets(1, 1, [archPath('large-modules')])
    const first = (await rsiOf(() => NOW).rsi.cycle({ force: true }))!
    expect(first.paths.map(path => path.fingerprint)).toContain(archPrint('large-modules'))
    expect(rsiOf(() => NOW).rsi.review(first.batchId, { verdict: 'rejected' })).toMatchObject({ status: 'rejected' })
    addSheets(2, 1, [archPath('module-lines')])
    const blocked = (await rsiOf(() => NOW).rsi.cycle({ force: true }))!
    expect(blocked.paths.map(path => path.fingerprint)).not.toContain(archPrint('module-lines'))
    expect(blocked.droppedPaths!.find(item => item.fingerprint === archPrint('module-lines'))!.reason).toContain('同目标已被驳回')
    // 新快照：同一目标、同一 ISO 周，比较的是结构化 snapshotAt 而不是指纹字符串，所以放行。
    const newer = '2026-12-19T13:00:00.000Z'
    expect(weekStamp(new Date(newer))).toBe(week)
    store.set(KV.maintenance.architecture, green(newer))
    addSheets(3, 1, [archPath('module-lines', newer)])
    const released = (await rsiOf(() => NOW).rsi.cycle({ force: true }))!
    expect(released.paths.map(path => path.fingerprint)).toContain(archPrint('module-lines'))
  })

  it('matches a Windows absolute landing: a rejection of one kind holds the other under the same snapshot', async () => {
    store.set(KV.maintenance.architecture, green(NOW))
    keepDimensionLive()
    addSheets(1, 1, [absPath('large-modules')])
    const first = (await rsiOf(() => NOW).rsi.cycle({ force: true }))!
    expect(first.paths.map(path => path.suggestedPath)).toContain(ABS)
    expect(rsiOf(() => NOW).rsi.review(first.batchId, { verdict: 'rejected' })).toMatchObject({ status: 'rejected' })
    addSheets(2, 1, [absPath('module-lines')])
    const blocked = (await rsiOf(() => NOW).rsi.cycle({ force: true }))!
    expect(blocked.paths.map(path => path.fingerprint)).not.toContain(archPrint('module-lines'))
    expect(blocked.droppedPaths!.find(item => item.fingerprint === archPrint('module-lines'))!.reason).toContain('同目标已被驳回')
    const newer = '2026-12-19T13:00:00.000Z'
    store.set(KV.maintenance.architecture, green(newer))
    addSheets(3, 1, [absPath('module-lines', newer)])
    const released = (await rsiOf(() => NOW).rsi.cycle({ force: true }))!
    expect(released.paths.map(path => path.fingerprint)).toContain(archPrint('module-lines'))
  })

  it('holds the other kind once a same-target change landed under the same snapshot', async () => {
    store.set(KV.maintenance.architecture, green(NOW))
    keepDimensionLive()
    landed('t-land', '2026-12-18T12:00:00.000Z')
    const { rsi } = rsiOf(() => NOW)
    rsi.add({ proposalId: 'p-landed', fingerprint: archPrint('large-modules'), target: ABS, hypothesis: '巨石该拆',
      evidence: 'e', expectedDelta: 'd', risk: 'medium', baselineMetrics: {}, snapshotAt: NOW })
    rsi.dispatch('p-landed', 't-land')
    // 观察窗已过：`holding` 不再占着它，旧避让判据放行，只有同快照 / 同目标 / 已落地的信号能拦住。
    const landedRecord: RsiRecord = { ...storedOf('p-landed'), appliedAt: '2026-12-18T12:00:00.000Z', windowEnd: '2026-12-19T00:00:00.000Z' }
    store.maintenance.proposals.save(landedRecord)
    addSheets(1, 1, [absPath('module-lines')])
    const blocked = (await rsiOf(() => NOW).rsi.cycle({ force: true }))!
    expect(blocked.paths.map(path => path.fingerprint)).not.toContain(archPrint('module-lines'))
    expect(blocked.droppedPaths!.find(item => item.fingerprint === archPrint('module-lines'))!.reason).toContain('已落地')
    const newer = '2026-12-19T13:00:00.000Z'
    store.set(KV.maintenance.architecture, green(newer))
    addSheets(2, 1, [absPath('module-lines', newer)])
    const released = (await rsiOf(() => NOW).rsi.cycle({ force: true }))!
    expect(released.paths.map(path => path.fingerprint)).toContain(archPrint('module-lines'))
  })

  it('settles a pending assessment in the same pass once the re-scan refreshes the snapshot', async () => {
    store.set(KV.maintenance.architecture, hot())
    store.maintenance.rsiBatches.save(pendingArch('module-lines'))
    // 本轮合并里有一条可疑 path 触发重扫，新快照已复绿：待审单不该再挂到下一趟。
    const fresh = hot({ at: '2026-12-19T11:59:00.000Z', maxModuleLines: 800, largestModule: NEXT, largeModules: 1 })
    addSheets(1, 1, [{ ...pathOf(archPrint('large-modules'), 'warn'), suggestedPath: OLD, snapshotAt: NOW } as MaintenanceOptimizationPath])
    const { rsi } = rsiOf(() => NOW, { fileLines, rescanArchitecture: async () => { store.set(KV.maintenance.architecture, fresh); return fresh } })
    await rsi.cycle({ force: true })
    // 同一趟结束时就已落定：obsolete 用的是同一判据（新快照复绿），不是另开一套收口。
    expect(store.maintenance.rsiBatches.get('rsi-held')).toMatchObject({ status: 'obsolete', obsoletedAt: NOW,
      obsoletedBy: `maintenance:obsolete:${NOW}` })
    expect(store.maintenance.rsiBatches.get('rsi-held')!.droppedPaths!.find(item => item.fingerprint === archPrint('module-lines'))!.reason)
      .toContain('复绿')
  })

  it('keeps a pending assessment held when nothing can refresh the snapshot', async () => {
    store.set(KV.maintenance.architecture, hot())
    const batch = pendingArch('module-lines')
    store.maintenance.rsiBatches.save(batch)
    addSheets(1, 1, [{ ...pathOf(archPrint('large-modules'), 'warn'), suggestedPath: OLD, snapshotAt: NOW } as MaintenanceOptimizationPath])
    // 没有重扫缝：快照无法刷新，保守挂起照旧，待审单与 path 原样。
    const { rsi } = rsiOf(() => NOW, { fileLines })
    await rsi.cycle({ force: true })
    const kept = store.maintenance.rsiBatches.get('rsi-held')!
    expect(kept).toMatchObject({ status: 'pending_main_review' })
    expect(kept).not.toHaveProperty('obsoletedAt')
    expect(kept.paths).toEqual(batch.paths)
    expect(store.get<ArchitectureSnapshot>(KV.maintenance.architecture)!.at).toBe(NOW)
  })

  it('keeps the path when the re-scan is still over its line instead of settling it as obsolete', async () => {
    store.set(KV.maintenance.architecture, hot())
    store.maintenance.rsiBatches.save(pendingArch('module-lines'))
    // 重扫后 module-lines 仍越线（1600 ≥ 1500）：path 保留，待审单不判过期。
    const fresh = hot({ at: '2026-12-19T11:59:00.000Z', maxModuleLines: 1600, largestModule: NEXT, largeModules: 3 })
    addSheets(1, 1, [{ ...pathOf(archPrint('large-modules'), 'warn'), suggestedPath: OLD, snapshotAt: NOW } as MaintenanceOptimizationPath])
    const { rsi } = rsiOf(() => NOW, { fileLines, rescanArchitecture: async () => { store.set(KV.maintenance.architecture, fresh); return fresh } })
    await rsi.cycle({ force: true })
    const kept = store.maintenance.rsiBatches.get('rsi-held')!
    expect(kept).toMatchObject({ status: 'pending_main_review' })
    expect(kept).not.toHaveProperty('obsoletedAt')
    expect(kept.paths.map(path => path.fingerprint)).toEqual([archPrint('module-lines')])
  })
})

describe('reconcileDispatched, post-landing avoidance, and green-probe spike guard', () => {
  const probeRound = (at: string, findings: { fingerprint: string; severity?: 'ok' | 'warn' | 'mismatch'; code?: string }[]) => {
    store.maintenance.inspections.add({
      at,
      health: findings.some(item => (item.severity ?? 'mismatch') === 'mismatch') ? 'mismatch' : 'ok',
      findings: findings.map(item => ({
        probeId: 'session.stale-ticket',
        category: 'session' as const,
        severity: item.severity ?? 'mismatch',
        code: item.code ?? `maintenance.probe.session.stale-ticket.${item.severity ?? 'mismatch'}`,
        summary: item.fingerprint,
        evidence: `${item.fingerprint} 证据`,
        fingerprint: item.fingerprint,
        checkedAt: at,
      })),
    })
  }

  it('settles an ignored RSI assessment trigger without cooldown so it stops deadlocking future batches', async () => {
    const batchId = 'rsi-20261219-1000-1'
    const triggerId = `rsi-assessment:${batchId}:auto:risk`
    const proposal: RsiRecord = {
      proposalId: `rsi-assessment:${batchId}@2026-12-19T02:00:00.000Z`,
      fingerprint: `rsi:assessment:${batchId}`,
      target: 'src/app/sessions.ts 的 reviewPrompt、prompts/work.md',
      hypothesis: 'test',
      evidence: 'e',
      expectedDelta: 'd',
      risk: 'medium',
      status: 'sent',
      baselineMetrics: {},
      createdAt: '2026-12-19T02:00:00.000Z',
      sentAt: '2026-12-19T02:00:00.000Z',
    }
    store.maintenance.proposals.save(proposal)
    store.decisions.save({
      id: 'dec-ignore-1', evalId: 'eval-1', threadKey: `maintenance:${batchId}`, triggerIds: [triggerId],
      policyVersion: 'v1', at: '2026-12-19T02:05:00.000Z', kind: 'ignore', reason: [], strength: 'explicit',
    })
    store.triggers.saveDisposition(triggerId, { decisionId: 'dec-ignore-1', fanout: [], at: '2026-12-19T02:05:00.000Z' })

    const { rsi } = rsiOf(() => NOW)
    const settled = rsi.reconcileDispatched()
    expect(settled).toEqual([proposal.proposalId])
    expect(storedOf(proposal.proposalId)).toMatchObject({ status: 'dismissed', settledReason: 'eval_ignored' })
    // Must not cool down the dimension when Eval merely ignored a duplicate/already-covered trigger.
    expect(store.get(KV.maintenance.proposalCooldown(proposal.fingerprint))).toBeUndefined()

    // Subsequent cycle targeting src/app/sessions.ts must NOT be deadlocked by the settled proposal.
    addSheets(1, 2, [{ ...autoPathOf('stage:bottleneck', 'mismatch'), suggestedPath: 'src/app/sessions.ts' }])
    const next = (await rsi.cycle({ force: true }))!
    expect(next.paths.map(path => path.fingerprint)).toContain('stage:bottleneck')
  })

  it('binds ticketId when an RSI assessment trigger fanned out to an existing ticket', () => {
    const batchId = 'rsi-20261219-1000-2'
    const triggerId = `rsi-assessment:${batchId}:auto:risk`
    store.tickets.save(ticket('t-fanout', { ended: { at: '2026-12-19T06:00:00.000Z', by: 'orchestrator', outcome: 'completed' } }))
    const proposal: RsiRecord = {
      proposalId: `rsi-assessment:${batchId}@2026-12-19T02:00:00.000Z`,
      fingerprint: `rsi:assessment:${batchId}`,
      target: 'src/executor/dsh.ts',
      hypothesis: 'test',
      evidence: 'e',
      expectedDelta: 'd',
      risk: 'medium',
      status: 'sent',
      baselineMetrics: {},
      createdAt: '2026-12-19T02:00:00.000Z',
      sentAt: '2026-12-19T02:00:00.000Z',
    }
    store.maintenance.proposals.save(proposal)
    store.maintenance.rsiBatches.save({
      batchId, seq: 2, at: '2026-12-19T02:00:00.000Z', status: 'dispatched', sheetIds: [], paths: [],
      baselineMetrics: {}, expectedDelta: 'd', risk: 'medium', proposalId: proposal.proposalId, injectedTriggerId: triggerId,
    })
    store.triggers.saveDisposition(triggerId, { fanout: ['t-fanout'], at: '2026-12-19T02:01:00.000Z' })

    const { rsi } = rsiOf(() => NOW)
    expect(rsi.reconcileDispatched()).toEqual([proposal.proposalId])
    expect(storedOf(proposal.proposalId).ticketId).toBe('t-fanout')
    expect(store.maintenance.rsiBatches.get(batchId)?.ticketId).toBe('t-fanout')
  })

  it('does not block an unrelated dimension sharing a core file during another landed proposal observation window', async () => {
    landed('t-reload', '2026-12-19T06:00:00.000Z')
    const landedReload: RsiRecord = {
      proposalId: 'rsi-assessment:rsi-reload@2026-12-19T05:00:00.000Z',
      fingerprint: 'rsi:assessment:rsi-reload',
      pathFingerprints: ['reload:resume'],
      target: 'src/executor/dsh.ts',
      hypothesis: 'reload',
      evidence: 'e',
      expectedDelta: 'd',
      risk: 'medium',
      status: 'sent',
      ticketId: 't-reload',
      baselineMetrics: { 'reload.interrupted': 5 },
      createdAt: '2026-12-19T05:00:00.000Z',
      sentAt: '2026-12-19T05:00:00.000Z',
    }
    store.maintenance.proposals.save(landedReload)
    addSheets(1, 2, [
      { ...autoPathOf('reload:resume', 'mismatch'), suggestedPath: 'src/executor/dsh.ts' },
      { ...autoPathOf('models:stability', 'mismatch'), suggestedPath: 'src/executor/dsh.ts' },
    ])
    const { rsi } = rsiOf(() => NOW)
    const next = (await rsi.cycle({ force: true }))!
    // Same fingerprint stays held during its observation window, while unrelated models:stability proceeds.
    expect(next.paths.map(path => path.fingerprint)).toEqual(['models:stability'])
    expect(next.droppedPaths?.find(item => item.fingerprint === 'reload:resume')?.reason).toContain('已有在办优化单')
  })

  it('stops spike triggering when the newest round emits a real instance-less ok finding for that probe', async () => {
    probeRound('2026-12-19T08:00:00.000Z', [{ fingerprint: 'session:stale-ticket:t1' }])
    probeRound('2026-12-19T09:00:00.000Z', [{ fingerprint: 'session:stale-ticket:t2' }])
    probeRound('2026-12-19T10:00:00.000Z', [{ fingerprint: 'session:stale-ticket:t3' }])
    // Real inspector green shape: no ticket id suffix in fingerprint.
    probeRound('2026-12-19T11:30:00.000Z', [{ fingerprint: 'session:stale-ticket', severity: 'ok' }])
    const { rsi } = rsiOf(() => NOW)
    expect(await rsi.cycle()).toBeUndefined()
  })

  it('closes a flat proposal once and draws no repeated verdict on later passes', async () => {
    landed('t-flat', '2026-12-01T00:00:00.000Z')
    seedRows('2026-11-24', '2026-11-30', () => ({ 'tax.orchestratorChars': 26_100 }))
    seedRows('2026-12-02', '2026-12-07', () => ({ 'tax.orchestratorChars': 26_050 }))
    const { rsi } = rsiOf(() => NOW)
    rsi.add({
      proposalId: 'p-flat', fingerprint: 'tax:pressure:orchestrator', target: 'prompts/orchestrator.md',
      hypothesis: 'trim', evidence: 'e', expectedDelta: 'd', risk: 'low',
      baselineMetrics: { 'tax.orchestratorChars': 26_100 },
    })
    rsi.dispatch('p-flat', 't-flat')
    const first = await rsi.verify()
    expect(first.map(item => item.proposalId)).toEqual(['p-flat'])
    expect(storedOf('p-flat').status).toBe('verified_flat')
    const second = await rsi.verify()
    expect(second).toEqual([])
  })
})

/**
 * 提案与评估单的终态收口：持平和全不可比都结案，回退契约被驳回/批准后的联动，
 * 关联工单以非 completed 结束时自动收口，以及僵尸 draft 的确定性清理与生成端的覆盖去重。
 */
describe('settling proposals and assessments', () => {
  const proposalOf = (proposalId: string, overrides: Partial<RsiRecord> = {}): RsiRecord => ({ proposalId, fingerprint: `fp-${proposalId}`,
    target: 'prompts/work.md', hypothesis: 'h', evidence: 'e', expectedDelta: 'd', risk: 'low',
    baselineMetrics: { 'tax.workerChars': 10_000 }, createdAt: '2026-12-10T00:00:00.000Z', status: 'draft', ...overrides })
  const put = (proposalId: string, status: MaintenanceProposalStatus, overrides: Partial<RsiRecord> = {}): void => {
    store.maintenance.proposals.save(proposalOf(proposalId, { status, ...overrides }))
  }
  const batchOf = (batchId: string, proposalId: string, overrides: Partial<MaintenanceRsiBatchView> = {}): void => {
    store.maintenance.rsiBatches.save({ batchId, seq: 1, at: '2026-12-10T00:00:00.000Z', status: 'dispatched', sheetIds: [],
      paths: [], baselineMetrics: {}, expectedDelta: 'd', risk: 'low', proposalId, ...overrides })
  }
  /** One answered `rsi-rollback:<parentId>` contract, as the front hall leaves it. */
  const answerRollback = (parentId: string, verdict: 'reject' | 'approve', ticketId?: string): void => {
    const saved = store.contracts.save(contractOf({ dedupeKey: `rsi-rollback:${parentId}`, kind: 'rsi_review',
      summary: '回退提案', facts: '依据' }, '2026-12-30T00:00:00.000Z')).contract
    store.contracts.update(saved.id, { status: 'answered', resolution: { verdict, instruction: '决定',
      ...ticketId ? { resultTicketId: ticketId } : {} } })
  }
  const rawRow = (table: 'maintenance_proposal' | 'maintenance_rsi_batch', id: string): string =>
    String(store.db.prepare(`SELECT value FROM ${table} WHERE id = ?`).get(id)?.value)

  it('closes a flat observation window as verified_flat and mirrors it onto the assessment', async () => {
    let clock = '2026-12-10T00:00:00.000Z'
    landed('land-flat', '2026-12-10T00:00:00.000Z')
    // A gauge inside the tolerance: the reading did not move, so the change neither improved nor regressed.
    store.maintenance.metrics.save({ date: '2026-12-08', metrics: {} })
    store.maintenance.metrics.save({ date: '2026-12-09', metrics: { 'tax.workerChars': 10_000 } })
    store.maintenance.metrics.save({ date: '2026-12-11', metrics: { 'tax.workerChars': 10_000 } })
    const { rsi, relayed } = rsiOf(() => clock)
    rsi.add(proposalOf('p-flat', { baselineMetrics: { 'tax.workerChars': 10_000 } }))
    rsi.dispatch('p-flat', 'land-flat')
    batchOf('rsi-flat', 'p-flat')
    batchOf('rsi-flat-approved', 'p-flat', { status: 'approved' })
    clock = '2026-12-12T01:00:00.000Z'
    const changed = await rsi.verify()
    expect(changed.map(item => item.proposalId)).toEqual(['p-flat'])
    expect(storedOf('p-flat')).toMatchObject({ status: 'verified_flat', appliedAt: '2026-12-10T00:00:00.000Z',
      windowEnd: '2026-12-12T00:00:00.000Z', verifiedAt: clock, postMetrics: { 'tax.workerChars': 10_000 } })
    expect(storedOf('p-flat').incomparable).toBeUndefined()
    expect(relayed.some(item => item.id.startsWith('rsi-regress:'))).toBe(false)
    // A settled reading draws no second verdict and rewrites nothing.
    expect(await rsi.verify()).toEqual([])
    rsi.reconcile()
    expect(store.maintenance.rsiBatches.get('rsi-flat')).toMatchObject({ status: 'verified_flat',
      postMetrics: { 'tax.workerChars': 10_000 }, verifiedAt: clock, ticketId: 'land-flat' })
    expect(store.maintenance.rsiBatches.get('rsi-flat-approved')).toMatchObject({ status: 'verified_flat', verifiedAt: clock })
  })

  it('closes an all-incomparable reading as verified_inconclusive and mirrors it onto the assessment', async () => {
    let clock = '2026-12-10T00:00:00.000Z'
    landed('land-ic', '2026-12-10T00:00:00.000Z')
    // The gauge was never recorded in the baseline window: no metric is comparable at all.
    store.maintenance.metrics.save({ date: '2026-12-09', metrics: {} })
    store.maintenance.metrics.save({ date: '2026-12-11', metrics: { 'tax.workerChars': 10_000 } })
    const { rsi, relayed } = rsiOf(() => clock)
    rsi.add(proposalOf('p-ic', { baselineMetrics: { 'tax.workerChars': 10_000 } }))
    rsi.dispatch('p-ic', 'land-ic')
    batchOf('rsi-ic', 'p-ic')
    clock = '2026-12-12T01:00:00.000Z'
    await rsi.verify()
    expect(storedOf('p-ic')).toMatchObject({ status: 'verified_inconclusive', appliedAt: '2026-12-10T00:00:00.000Z',
      windowEnd: '2026-12-12T00:00:00.000Z', verifiedAt: clock, incomparable: { metrics: ['tax.workerChars'] } })
    expect(storedOf('p-ic').postMetrics).toBeUndefined()
    expect(relayed.some(item => item.id.startsWith('rsi-regress:'))).toBe(false)
    expect(await rsi.verify()).toEqual([])
    rsi.reconcile()
    expect(store.maintenance.rsiBatches.get('rsi-ic')).toMatchObject({ status: 'verified_inconclusive', verifiedAt: clock })
    expect(store.maintenance.rsiBatches.get('rsi-ic')!).not.toHaveProperty('postMetrics')
  })

  it('self-heals a rollback proposal whose contract was answered reject, withdrawing the parent conclusion', () => {
    const clock = '2026-12-31T14:00:00.000Z'
    put('p-regress', 'verified_regress', { postMetrics: { 'tax.workerChars': 12_000 }, verifiedAt: '2026-12-30T00:00:00.000Z' })
    put('rollback:p-regress', 'sent', { rollbackOf: 'p-regress', fingerprint: 'rollback:fp-p-regress' })
    batchOf('rsi-parent', 'p-regress', { status: 'verified_regress' })
    answerRollback('p-regress', 'reject')
    const { rsi } = rsiOf(() => clock)
    rsi.reconcile()
    expect(storedOf('rollback:p-regress')).toMatchObject({ status: 'dismissed', settledReason: 'contract_rejected', dismissedAt: clock })
    expect(storedOf('p-regress')).toMatchObject({ status: 'verified_regress',
      withdrawn: { at: clock, rollbackId: 'rollback:p-regress' } })
    expect(store.maintenance.rsiBatches.get('rsi-parent')).toMatchObject({ status: 'withdrawn', withdrawnAt: clock })
    // The rollback itself cools down; the withdrawn parent class does not.
    expect(store.get(KV.maintenance.proposalCooldown('rollback:fp-p-regress'))).toMatchObject({ reason: 'dismissed' })
    expect(store.get(KV.maintenance.proposalCooldown('fp-p-regress'))).toBeUndefined()
    const before = { parent: rawRow('maintenance_proposal', 'p-regress'),
      rollback: rawRow('maintenance_proposal', 'rollback:p-regress'), batch: rawRow('maintenance_rsi_batch', 'rsi-parent') }
    rsi.reconcile()
    expect({ parent: rawRow('maintenance_proposal', 'p-regress'), rollback: rawRow('maintenance_proposal', 'rollback:p-regress'),
      batch: rawRow('maintenance_rsi_batch', 'rsi-parent') }).toEqual(before)
  })

  it('binds an approved rollback ticket without relaying again, then closes the rollback once its ticket completed', () => {
    let clock = '2026-12-31T14:00:00.000Z'
    put('p-regress', 'verified_regress', { postMetrics: { 'tax.workerChars': 12_000 }, verifiedAt: '2026-12-30T00:00:00.000Z' })
    put('rollback:p-regress', 'sent', { rollbackOf: 'p-regress', fingerprint: 'rollback:fp-p-regress' })
    batchOf('rsi-parent', 'p-regress', { status: 'verified_regress' })
    answerRollback('p-regress', 'approve', 't-rollback')
    const { rsi, relayed } = rsiOf(() => clock)
    rsi.reconcile()
    expect(storedOf('rollback:p-regress')).toMatchObject({ status: 'sent', ticketId: 't-rollback' })
    expect(storedOf('rollback:p-regress').sentAt).toBeUndefined()
    expect(relayed).toHaveLength(0)
    // The revert landed: its ticket completed, so the rollback is settled and the parent conclusion withdrawn.
    landed('t-rollback', '2026-12-30T12:00:00.000Z')
    clock = '2026-12-31T15:00:00.000Z'
    rsi.reconcile()
    expect(storedOf('rollback:p-regress')).toMatchObject({ status: 'verified_gain', settledReason: 'rollback_completed',
      appliedAt: '2026-12-30T12:00:00.000Z', verifiedAt: clock, ticketId: 't-rollback' })
    expect(storedOf('p-regress')).toMatchObject({ withdrawn: { at: clock, rollbackId: 'rollback:p-regress' } })
    expect(store.maintenance.rsiBatches.get('rsi-parent')).toMatchObject({ status: 'withdrawn', withdrawnAt: clock })
    const rows = { rollback: rawRow('maintenance_proposal', 'rollback:p-regress'), parent: rawRow('maintenance_proposal', 'p-regress') }
    rsi.reconcile()
    expect({ rollback: rawRow('maintenance_proposal', 'rollback:p-regress'),
      parent: rawRow('maintenance_proposal', 'p-regress') }).toEqual(rows)
  })

  it('dismisses a rollback proposal without a cool-down when its ticket ended without completing', () => {
    const clock = '2026-12-31T14:00:00.000Z'
    put('p-regress', 'verified_regress', { verifiedAt: '2026-12-30T00:00:00.000Z' })
    put('rollback:p-regress', 'sent', { rollbackOf: 'p-regress', fingerprint: 'rollback:fp-p-regress', ticketId: 't-rb-drop' })
    batchOf('rsi-parent', 'p-regress', { status: 'verified_regress' })
    store.tickets.save(ticket('t-rb-drop', { ended: { at: '2026-12-30T00:00:00.000Z', by: 'human', outcome: 'dropped' } }))
    const { rsi } = rsiOf(() => clock)
    rsi.reconcile()
    expect(storedOf('rollback:p-regress')).toMatchObject({ status: 'dismissed', settledReason: 'ticket_dropped', dismissedAt: clock })
    expect(store.get(KV.maintenance.proposalCooldown('rollback:fp-p-regress'))).toBeUndefined()
    expect(storedOf('p-regress')).toMatchObject({ withdrawn: { rollbackId: 'rollback:p-regress' } })
    expect(store.maintenance.rsiBatches.get('rsi-parent')).toMatchObject({ status: 'withdrawn' })
  })

  it('closes a sent proposal when its ticket ended without completing, without a cool-down, and closes its assessment', () => {
    const clock = '2026-12-23T14:00:00.000Z'
    put('p-drop', 'sent', { fingerprint: 'fp-drop', ticketId: 't-drop' })
    put('p-stopped', 'accepted', { fingerprint: 'fp-stopped', ticketId: 't-stopped' })
    batchOf('rsi-drop', 'p-drop')
    store.tickets.save(ticket('t-drop', { ended: { at: '2026-12-22T00:00:00.000Z', by: 'orchestrator', outcome: 'dropped' } }))
    store.tickets.save(ticket('t-stopped', { ended: { at: '2026-12-22T01:00:00.000Z', by: 'human', outcome: 'stopped' } }))
    const { rsi } = rsiOf(() => clock)
    rsi.reconcile()
    expect(storedOf('p-drop')).toMatchObject({ status: 'dismissed', dismissedAt: clock, settledReason: 'ticket_dropped' })
    expect(storedOf('p-stopped')).toMatchObject({ status: 'dismissed', dismissedAt: clock, settledReason: 'ticket_stopped' })
    expect(store.get(KV.maintenance.proposalCooldown('fp-drop'))).toBeUndefined()
    expect(store.get(KV.maintenance.proposalCooldown('fp-stopped'))).toBeUndefined()
    expect(store.maintenance.rsiBatches.get('rsi-drop')).toMatchObject({ status: 'dismissed', dismissedAt: clock })
  })

  it('settles stale drafts by fixed priority and keeps a live, uncovered, young one', () => {
    const clock = '2026-12-19T12:00:00.000Z'
    // An instance-named stall draft whose ticket already ended: obsolete by the shared live gate.
    store.tickets.save(ticket('t-old', { ended: { at: '2026-12-18T00:00:00.000Z', by: 'orchestrator', outcome: 'dropped' } }))
    put('d-stale', 'draft', { fingerprint: 'probe:recurring:session:stale-ticket:t-old', createdAt: '2026-12-18T00:00:00.000Z' })
    // A weekly arch draft left in an older ISO week: the current snapshot no longer covers it.
    store.set(KV.maintenance.architecture, { at: '2026-12-10T00:00:00.000Z', sourceFiles: 1, sourceLines: 1, maxModuleLines: 1,
      largeModules: 0, duplicateGroups: 0, growthStreak: 0 })
    put('d-week', 'draft', { fingerprint: `arch:optimize:${weekStamp(new Date('2026-12-01T00:00:00.000Z'))}:module-lines`,
      target: 'src/x.ts', createdAt: '2026-12-02T00:00:00.000Z' })
    // Covered by a live assessment proposal: the aggregated assessment owns this fingerprint now.
    put('d-covered', 'draft', { fingerprint: 'tools:friction', createdAt: '2026-12-18T00:00:00.000Z',
      baselineMetrics: { 'tools.failedCalls': 20 } })
    put('a-cover', 'sent', { fingerprint: 'rsi:assessment:rsi-cover', pathFingerprints: ['tools:friction'] })
    // Old enough to expire, never dispatched.
    put('d-old', 'draft', { fingerprint: 'rework:roots', createdAt: '2026-11-20T00:00:00.000Z',
      baselineMetrics: { 'rework.returned': 2 } })
    // Old and covered: the covering reason wins by priority.
    put('d-old-covered', 'draft', { fingerprint: 'stage:bottleneck', createdAt: '2026-11-20T00:00:00.000Z' })
    put('a-cover-2', 'sent', { fingerprint: 'rsi:assessment:rsi-cover-2', pathFingerprints: ['stage:bottleneck'] })
    // Live, uncovered and young: kept.
    put('d-keep', 'draft', { fingerprint: 'models:stability', createdAt: '2026-12-18T00:00:00.000Z',
      baselineMetrics: { 'models.failedReports': 20 } })
    const { rsi } = rsiOf(() => clock)
    rsi.reconcile()
    expect(storedOf('d-stale')).toMatchObject({ status: 'dismissed', settledReason: 'stale_draft' })
    expect(storedOf('d-week')).toMatchObject({ status: 'dismissed', settledReason: 'stale_draft' })
    expect(storedOf('d-covered')).toMatchObject({ status: 'dismissed', settledReason: 'superseded_by_assessment' })
    expect(storedOf('d-old')).toMatchObject({ status: 'dismissed', settledReason: 'draft_expired' })
    expect(storedOf('d-old-covered')).toMatchObject({ status: 'dismissed', settledReason: 'superseded_by_assessment' })
    expect(storedOf('d-keep').status).toBe('draft')
    // No cool-down for any draft closure: a real recurrence must still be proposed.
    for (const fingerprint of ['probe:recurring:session:stale-ticket:t-old', 'tools:friction', 'rework:roots', 'stage:bottleneck'])
      expect(store.get(KV.maintenance.proposalCooldown(fingerprint))).toBeUndefined()
    const rows = ['d-stale', 'd-week', 'd-covered', 'd-old', 'd-old-covered', 'd-keep']
      .map(id => rawRow('maintenance_proposal', id))
    rsi.reconcile()
    expect(['d-stale', 'd-week', 'd-covered', 'd-old', 'd-old-covered', 'd-keep'].map(id => rawRow('maintenance_proposal', id))).toEqual(rows)
  })

  it('stops generating a rule draft whose fingerprint an active assessment already covers', async () => {
    const clock = '2026-12-19T12:00:00.000Z'
    store.maintenance.metrics.save({ date: '2026-12-19', metrics: { 'reviews.returned': 5, 'reviews.passed': 5 } })
    store.maintenance.rsiBatches.save({ batchId: 'rsi-live', seq: 1, at: clock, status: 'pending_main_review', sheetIds: [],
      paths: [{ ...pathOf('review:returns', 'warn'), occurrences: 1, sheets: [] }], baselineMetrics: { 'reviews.returned': 5 },
      expectedDelta: 'd', risk: 'high' })
    const { rsi } = rsiOf(() => clock)
    const drafts = () => rsi.list().filter(item => item.fingerprint === 'review:returns')
    await rsi.evaluate()
    expect(drafts()).toHaveLength(0)
    // Once the assessment is no longer active, the rule may propose the problem again.
    store.maintenance.rsiBatches.save({ ...store.maintenance.rsiBatches.get('rsi-live')!, status: 'rejected' })
    await rsi.evaluate()
    expect(drafts().map(item => item.status)).toEqual(['draft'])
  })

  it('settles elapsed windows on an off-cadence due() pass without generating or recording a cadence tick', async () => {
    let clock = '2026-12-10T00:00:00.000Z'
    landed('land-flat', '2026-12-10T00:00:00.000Z')
    landed('land-ic', '2026-12-10T00:00:00.000Z')
    // 12-08 keeps the collection start out of the baseline window; 12-09 / 12-11 carry the flat gauge both sides.
    store.maintenance.metrics.save({ date: '2026-12-08', metrics: {} })
    store.maintenance.metrics.save({ date: '2026-12-09', metrics: { 'tax.workerChars': 10_000 } })
    store.maintenance.metrics.save({ date: '2026-12-11', metrics: { 'tax.workerChars': 10_000, 'tools.failedCalls': 3 } })
    // A rule that would fire on this telemetry: generate() must not run on this pass.
    store.maintenance.metrics.save({ date: '2026-12-12', metrics: { 'reviews.returned': 5, 'reviews.passed': 5 } })
    const { rsi } = rsiOf(() => clock)
    rsi.add(proposalOf('p-flat', { baselineMetrics: { 'tax.workerChars': 10_000 } }))
    rsi.dispatch('p-flat', 'land-flat')
    batchOf('rsi-flat', 'p-flat')
    // tools.failedCalls has no baseline reading at all (first seen after the baseline window): nothing is comparable.
    rsi.add(proposalOf('p-ic', { baselineMetrics: { 'tools.failedCalls': 5 } }))
    rsi.dispatch('p-ic', 'land-ic')
    batchOf('rsi-ic', 'p-ic')
    clock = '2026-12-12T01:00:00.000Z'
    // Same local day as the last evaluation and no new completed-ticket batch: neither daily nor batched.
    const evaluation = { at: clock, completed: 2 }
    store.set(KV.maintenance.evaluation, evaluation)
    expect(await rsi.due()).toBeUndefined()
    expect(storedOf('p-flat')).toMatchObject({ status: 'verified_flat', appliedAt: '2026-12-10T00:00:00.000Z',
      windowEnd: '2026-12-12T00:00:00.000Z', verifiedAt: clock, postMetrics: { 'tax.workerChars': 10_000 } })
    expect(storedOf('p-ic')).toMatchObject({ status: 'verified_inconclusive', verifiedAt: clock,
      incomparable: { metrics: ['tools.failedCalls'] } })
    expect(storedOf('p-ic').postMetrics).toBeUndefined()
    expect(store.maintenance.rsiBatches.get('rsi-flat')).toMatchObject({ status: 'verified_flat', ticketId: 'land-flat',
      postMetrics: { 'tax.workerChars': 10_000 }, verifiedAt: clock })
    expect(store.maintenance.rsiBatches.get('rsi-ic')).toMatchObject({ status: 'verified_inconclusive', verifiedAt: clock })
    expect(store.maintenance.rsiBatches.get('rsi-ic')!).not.toHaveProperty('postMetrics')
    // No rule generation, no cadence write, no rollback.
    expect(rsi.list().filter(item => item.fingerprint === 'review:returns')).toEqual([])
    expect(store.get(KV.maintenance.evaluation)).toEqual(evaluation)
    expect(rsi.list().filter(item => item.fingerprint.startsWith('rollback:'))).toEqual([])
    // A second off-cadence pass draws no new verdict and writes nothing.
    const rows = ['p-flat', 'p-ic'].map(id => rawRow('maintenance_proposal', id))
      .concat(['rsi-flat', 'rsi-ic'].map(id => rawRow('maintenance_rsi_batch', id)))
    expect(await rsi.due()).toBeUndefined()
    expect(['p-flat', 'p-ic'].map(id => rawRow('maintenance_proposal', id))
      .concat(['rsi-flat', 'rsi-ic'].map(id => rawRow('maintenance_rsi_batch', id)))).toEqual(rows)
  })
})
