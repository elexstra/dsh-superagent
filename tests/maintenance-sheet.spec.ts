/**
 * The inspection sheet flow: the persisted 15-minute anchor (a reload neither resets it nor loses an overdue round),
 * one sheet per round with its stall check and optimization paths, error isolation (a throwing probe or bridge never
 * loses the sheet or stops the RSI cycle behind it), the 14-day/672-sheet retention with its daily archive, and the
 * fast channel's bounded projection - the one record of a round that stores no sheet, no metric row and moves no anchor.
 *
 * They run on a real Store in a temporary directory with an injected clock, so no test depends on the wall clock.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Store, MAINTENANCE_RETENTION } from '../src/app/store.ts'
import { KV } from '../src/kv.ts'
import { LIMITS } from '../src/limits.ts'
import { SettingsSchema } from '../src/policy.ts'
import { Maintenance, optimizationPathsOf, stallCheckOf, type MaintenanceHost } from '../src/maintenance/service.ts'
import type { Probe } from '../src/maintenance/inspector.ts'
import type { RepairOutcome } from '../src/maintenance/repair-bridge.ts'
import { FOLLOWUP_BACKLOG, REWORK_RATE, TAX_PRESSURE } from '../src/maintenance/thresholds.ts'
import type { MaintenanceOptimizationPath, MaintenanceProbeFinding, MaintenanceSheetView } from '../src/app/views/maintenance.ts'
import type { ViewHost } from '../src/app/views/records.ts'
import type { Ticket } from '../src/core/index.ts'

const NOW = '2026-12-19T12:00:00.000Z'
let directory: string
let store: Store
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'dsh-superagent-sheet-')); store = new Store(join(directory, 'orchestrator.sqlite')) })
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })

const ticket = (id: string, extra: Partial<Ticket> = {}): Ticket => ({ id, title: id, decisionId: 'd', channels: [], assignments: [], inputs: [],
  undelivered: [], createdAt: NOW, updatedAt: NOW, origin: { triggerId: 'e1', triggerIds: ['e1'] },
  mandate: { strength: 'explicit', policyVersion: 'v', basis: { via: 'listed' }, actor: { source: 'feishu', id: 'ou_a' }, scope: '' }, ...extra })
const finding = (fingerprint: string, severity: 'warn' | 'mismatch' = 'mismatch', probeId = 'config.lib-ledger'): MaintenanceProbeFinding =>
  ({ probeId, category: 'config', severity, code: `maintenance.probe.${probeId}.mismatch`, summary: `${fingerprint} 有问题`,
    evidence: `${fingerprint} 一手证据`, fingerprint, checkedAt: NOW })
const sheet = (seq: number, overrides: Partial<MaintenanceSheetView> = {}): MaintenanceSheetView => ({
  sheetId: `insp-20261219-${String(seq).padStart(4, '0')}`, seq, startedAt: NOW, finishedAt: NOW, durationMs: 100, trigger: 'scheduled', health: 'ok',
  stallCheck: { scanned: 0, holds: 0, stuck: 0, woken: [], repairs: [], unresolved: [] }, findings: [], optimizationPaths: [],
  rsiBatchId: null, errors: [], ...overrides })
const viewHost = (): ViewHost => ({ store, sources: { kind: () => undefined },
  links: () => () => ({ url: '', label: { zh: '', en: '' } }) }) as unknown as ViewHost
const serviceOf = (clock: () => string, overrides: Partial<MaintenanceHost> = {}): Maintenance => new Maintenance({
  store, machine: { stateDir: directory }, settings: () => store.settings(),
  engine: { note: () => { throw new Error('no repair in this test') } },
  sessions: { relay: () => {}, executorSessions: () => [], liveSessions: () => undefined }, views: viewHost, now: () => new Date(clock()), closing: () => false, ...overrides })

describe('inspection anchor', () => {
  it('persists the 15-minute anchor across instances and runs one catch-up round when it is overdue', async () => {
    let clock = NOW
    const first = serviceOf(() => clock)
    await first.due()
    // A fresh database starts the first interval now instead of inspecting at once.
    expect(store.maintenance.sheets.list()).toHaveLength(0)
    expect(store.get(KV.maintenance.schedule)).toEqual({ lastRunAt: NOW, nextRunAt: '2026-12-19T12:15:00.000Z' })
    // A manual round is a scheduled one for the next interval.
    await first.inspect({ autoRepair: false })
    expect(store.maintenance.sheets.list()).toHaveLength(1)
    expect(store.get(KV.maintenance.schedule)).toEqual({ lastRunAt: NOW, nextRunAt: '2026-12-19T12:15:00.000Z' })
    // A new instance reads the anchor back: a quarter of an interval later nothing runs.
    clock = '2026-12-19T12:07:00.000Z'
    const second = serviceOf(() => clock)
    await second.due()
    expect(store.maintenance.sheets.list()).toHaveLength(1)
    // Overdue (a host restart past the next time): exactly one catch-up round, then the next interval.
    clock = '2026-12-19T13:10:00.000Z'
    const third = serviceOf(() => clock)
    await third.due()
    expect(store.maintenance.sheets.list()).toHaveLength(2)
    expect(store.get(KV.maintenance.schedule)).toEqual({ lastRunAt: clock, nextRunAt: '2026-12-19T13:25:00.000Z' })
    // Another pass at the same moment runs nothing.
    await third.due()
    expect(store.maintenance.sheets.list()).toHaveLength(2)
  })

  it('takes the newest of the stored anchor and the latest round, so a lost write does not reset the countdown', async () => {
    store.maintenance.inspections.add({ at: '2026-12-19T11:00:00.000Z', health: 'ok', findings: [] })
    store.set(KV.maintenance.schedule, { lastRunAt: '2026-12-19T10:00:00.000Z', nextRunAt: '2026-12-19T10:30:00.000Z' })
    const service = serviceOf(() => NOW)
    expect(service.cycleView().lastRunAt).toBe('2026-12-19T11:00:00.000Z')
    // The stored next time is behind the latest round: one interval after the round, not one after the stale write.
    expect(service.cycleView().nextRunAt).toBe('2026-12-19T11:15:00.000Z')
  })
})

describe('inspection sheet', () => {
  it('stores one sheet per round with its stall check, optimization paths and a unique id', async () => {
    store.saveSettings(SettingsSchema.parse({}))
    store.tickets.save(ticket('held', { hold: { at: NOW, reason: '等前置单', kind: 'waiting_tickets', watchTickets: ['stuck'] } }))
    store.tickets.save(ticket('stuck', { updatedAt: '2026-12-17T12:00:00.000Z' }))
    const service = serviceOf(() => NOW)
    const round = await service.inspect({ autoRepair: false })
    const sheets = store.maintenance.sheets.list()
    expect(sheets).toHaveLength(1)
    const [stored] = sheets
    expect(stored).toMatchObject({ seq: 1, trigger: 'manual', health: 'mismatch' })
    expect(stored!.sheetId).toMatch(/^insp-\d{8}-\d{4}$/)
    expect(round.sheetId).toBe(stored!.sheetId)
    expect(stored!.stallCheck.scanned).toBe(2)
    expect(stored!.stallCheck.holds).toBe(1)
    expect(stored!.stallCheck.stuck).toBe(1)
    expect(stored!.stallCheck.unresolved.map(item => item.fingerprint)).toEqual(['session:stale-ticket:stuck'])
    expect(stored!.optimizationPaths.map(path => path.fingerprint)).toContain('probe:session:stale-ticket:stuck')
    // A second round in the same minute gets a distinct id and the next sequence.
    await service.inspect({ autoRepair: false })
    const next = store.maintenance.sheets.latest()!
    expect(next.seq).toBe(2)
    expect(next.sheetId).toBe(`${stored!.sheetId}-2`)
    // The page view carries the flow and the cycle header.
    const view = service.view()
    expect(view.sheets).toHaveLength(2)
    expect(view.cycle).toMatchObject({ pending: 2, batchSize: 24 })
  })

  it('hands the round the host live Session set and each ticket’s executor Sessions', async () => {
    const asked: string[] = []
    store.tickets.save(ticket('held', { hold: { at: '2026-12-19T11:15:00.000Z', reason: '等执行体' },
      updatedAt: '2026-12-19T11:15:00.000Z', assignments: [{ id: 'a1', state: 'pending', createdAt: NOW }] }))
    const service = serviceOf(() => NOW, { sessions: { relay: () => {}, liveSessions: () => new Set(),
      executorSessions: id => { asked.push(id); return [`worker-${id}`] } } })
    await service.inspect({ autoRepair: false })
    const finding = store.maintenance.sheets.latest()!.findings
      .find(item => item.probeId === 'session.dead-hold' && item.severity === 'mismatch')
    // A hold with no prerequisite is dead under the 2026-12-27 rule; the probe still records the live-session evidence.
    expect(finding).toMatchObject({ code: expect.stringContaining('dead_hold_prereq') })
    expect(finding!.evidence).toContain('判据 活会话集合')
    expect(asked).toContain('held')
  })

  it('drops a stale path from the merge when the host reports the ticket’s executor Session live', async () => {
    store.saveSettings(SettingsSchema.parse({}))
    store.tickets.save(ticket('working', { updatedAt: '2026-12-19T09:00:00.000Z' }))
    const path: MaintenanceOptimizationPath = { fingerprint: 'probe:session:stale-ticket:working', area: 'session', symptom: '在办工单超静默',
      evidence: 'ticket working 静默 3h', suggestedPath: 'src/core/tickets.ts', severity: 'mismatch' }
    for (let seq = 1; seq <= 23; seq++) store.maintenance.sheets.add(sheet(seq, { optimizationPaths: [path] }))
    // 24 张巡检单不再触发合并（卷宗 §4.1）：把节拍锚点放到 13 小时前，由低谷保底触发这一轮。
    store.set(KV.maintenance.rsiCycle, { lastMergedAt: '2026-12-18T23:00:00.000Z', lastBatchSeq: 0, pendingSheetIds: [], lastCompleted: 0 })
    const service = serviceOf(() => NOW, { sessions: { relay: () => {}, liveSessions: () => new Set(['worker-working']),
      executorSessions: id => [`worker-${id}`] } })
    // The next round triggers the merge: the path names a ticket whose executor is live, so it is not evidence.
    await service.inspect({ autoRepair: false })
    const batch = store.maintenance.rsiBatches.latest()!
    expect(batch.paths.map(item => item.fingerprint)).not.toContain('probe:session:stale-ticket:working')
    expect(batch.droppedPaths?.find(item => item.fingerprint === 'probe:session:stale-ticket:working')?.reason).toContain('活执行体')
  })

  it('keeps the sheet when a probe throws, recording the degraded finding', async () => {
    const service = serviceOf(() => NOW, { profileDir: directory,
      files: { read: async () => { throw new Error('disk gone') }, list: async () => { throw new Error('disk gone') } } })
    const round = await service.inspect({ autoRepair: false })
    const stored = store.maintenance.sheets.latest()!
    expect(stored.seq).toBe(1)
    expect(round.sheetId).toBe(stored.sheetId)
    // The inspector isolates a throwing probe into a warn finding; the sheet is stored all the same.
    expect(stored.findings.some(item => item.evidence.includes('disk gone') && item.severity === 'warn')).toBe(true)
    // The degraded probe is also listed in the sheet's errors, where a round-level failure would go.
    expect(stored.errors.join('\n')).toContain('disk gone')
    expect(stored.health).toBe('warn')
  })

  it('keeps the sheet and records the error when the repair bridge throws', async () => {
    store.tickets.save(ticket('leftover', { ended: { at: '2026-12-18T00:00:00.000Z', by: 'executor', outcome: 'completed' },
      assignments: [{ id: 'a1', state: 'running', createdAt: NOW }] }))
    // The repair request relay is the bridge's one outward action: when it fails the round records the bridge error.
    const service = serviceOf(() => NOW, { sessions: { relay: (requestId: string) => {
      if (requestId.startsWith('repair-request:')) throw new Error('relay down')
    }, executorSessions: () => [], liveSessions: () => undefined } })
    await service.inspect({ autoRepair: true })
    const stored = store.maintenance.sheets.latest()!
    expect(stored.errors.join('\n')).toContain('桥接失败')
    expect(stored.findings.some(item => item.probeId === 'session.leftover-archive' && item.severity === 'mismatch')).toBe(true)
  })

  it('still runs the 24-to-1 RSI cycle when the round had a bridge error', async () => {
    for (let seq = 1; seq <= 23; seq++) store.maintenance.sheets.add(sheet(seq, { optimizationPaths: [{ fingerprint: 'probe:x', area: 'config',
      symptom: 'x', evidence: 'e', suggestedPath: 'src/x.ts', severity: 'warn' }] }))
    store.tickets.save(ticket('leftover', { ended: { at: '2026-12-18T00:00:00.000Z', by: 'executor', outcome: 'completed' },
      assignments: [{ id: 'a1', state: 'running', createdAt: NOW }] }))
    // 24 张巡检单不再触发合并（卷宗 §4.1）：把节拍锚点放到 13 小时前，由低谷保底触发这一轮。
    store.set(KV.maintenance.rsiCycle, { lastMergedAt: '2026-12-18T23:00:00.000Z', lastBatchSeq: 0, pendingSheetIds: [], lastCompleted: 0 })
    const service = serviceOf(() => NOW, { sessions: { relay: (requestId: string) => {
      if (requestId.startsWith('repair-request:')) throw new Error('relay down')
    }, executorSessions: () => [], liveSessions: () => undefined } })
    await service.inspect({ autoRepair: true })
    // The round was stored with the bridge error, and the cycle behind it still merged the batch.
    expect(store.maintenance.sheets.latest()!.errors.join('\n')).toContain('桥接失败')
    // 风险拆流后可能是「直通单 + 待审单」两张，但这一窗口的 24 张源巡检单必须都被覆盖。
    expect(store.maintenance.rsiBatches.list().length).toBeGreaterThan(0)
    expect(store.maintenance.rsiBatches.latest()!.sheetIds).toHaveLength(24)
  })
})

describe('sheet terminal state', () => {
  it('completes and archives a fully green round', async () => {
    store.saveSettings(SettingsSchema.parse({}))
    const service = serviceOf(() => NOW)
    await service.inspect({ autoRepair: true })
    const stored = store.maintenance.sheets.latest()!
    expect(stored).toMatchObject({ status: 'completed', health: 'ok', archivedAt: NOW })
    // Nothing went to the repair layer, so the sheet links no maintenance ticket.
    expect(stored.repairTicketIds).toBeUndefined()
    // Archiving is a field of the stored round, not a second write: the anchor advanced as before.
    expect(store.get(KV.maintenance.schedule)).toEqual({ lastRunAt: NOW, nextRunAt: '2026-12-19T12:15:00.000Z' })
  })

  it('marks a round repair_dispatched when an anomaly needs the repair layer, archiving it and linking the ticket', async () => {
    // The orchestrator owns the repair ticket; the round only meets it in the ticket table.
    const code = 'maintenance.probe.session.leftover-archive.mismatch'
    store.tickets.save(ticket('repair-1', { maintenance: { problem: { code, detail: 'x' }, occurrences: 3, at: NOW } }))
    const service = serviceOf(() => NOW)
    store.tickets.save(ticket('leftover', { ended: { at: '2026-12-18T00:00:00.000Z', by: 'executor', outcome: 'completed' },
      assignments: [{ id: 'a1', state: 'running', createdAt: NOW }] }))
    await service.inspect({ autoRepair: true })
    const stored = store.maintenance.sheets.latest()!
    expect(stored).toMatchObject({ status: 'repair_dispatched', health: 'mismatch', archivedAt: NOW, repairTicketIds: ['repair-1'] })
    // The archived round keeps the anomaly evidence that justified the repair.
    expect(stored.findings.some(item => item.probeId === 'session.leftover-archive' && item.severity === 'mismatch')).toBe(true)
    // No request was relayed for it: a live ticket of the class already owns the problem.
    expect(stored.repairRequestIds).toBeUndefined()
  })

  it('relays a standardized repair request to the orchestrator instead of opening a ticket itself', async () => {
    const relayed: string[] = []
    const service = serviceOf(() => NOW, { sessions: { relay: (requestId: string, text: string) => { relayed.push(`${requestId}\n${text}`) },
      executorSessions: () => [], liveSessions: () => undefined } })
    store.tickets.save(ticket('leftover', { ended: { at: '2026-12-18T00:00:00.000Z', by: 'executor', outcome: 'completed' },
      assignments: [{ id: 'a1', state: 'running', createdAt: NOW }] }))
    await service.inspect({ autoRepair: true })
    const stored = store.maintenance.sheets.latest()!
    // The bridge opened nothing: the only ticket in the table is the anomalous one.
    expect(store.tickets.list().map(item => item.id)).toEqual(['leftover'])
    expect(relayed).toHaveLength(1)
    expect(relayed[0]).toContain('【维修单请求】maintenance.probe.session.leftover-archive.mismatch')
    expect(relayed[0]).toContain(`来源巡检单：${stored.sheetId}`)
    expect(relayed[0]).toContain('orchestrator_maintenance')
    expect(stored.repairRequestIds).toEqual([`repair-request:maintenance.probe.session.leftover-archive.mismatch:${NOW}`])
  })

  it('archives an errored round as repair_dispatched, keeping the anchor', async () => {
    const service = serviceOf(() => NOW, { profileDir: directory,
      files: { read: async () => { throw new Error('disk gone') }, list: async () => { throw new Error('disk gone') } } })
    await service.inspect({ autoRepair: false })
    const stored = store.maintenance.sheets.latest()!
    expect(stored.status).toBe('repair_dispatched')
    expect(stored.archivedAt).toBe(NOW)
  })
})

describe('sheet retention', () => {
  it('keeps the newest 672 sheets and folds the trimmed ones into their day archive', () => {
    for (let seq = 1; seq <= MAINTENANCE_RETENTION.sheets; seq++) store.maintenance.sheets.add(sheet(seq))
    expect(store.maintenance.sheets.list(10_000)).toHaveLength(MAINTENANCE_RETENTION.sheets)
    // Three more push the oldest three out; their day keeps only the compressed summary.
    for (let seq = MAINTENANCE_RETENTION.sheets + 1; seq <= MAINTENANCE_RETENTION.sheets + 3; seq++) store.maintenance.sheets.add(sheet(seq))
    expect(store.maintenance.sheets.list(10_000)).toHaveLength(MAINTENANCE_RETENTION.sheets)
    expect(store.maintenance.sheets.get('insp-20261219-0001')).toBeUndefined()
    const archive = store.maintenance.sheets.archives().find(item => item.day === NOW.slice(0, 10))!
    expect(archive).toMatchObject({ sheets: 3, merged: 0, health: 'ok' })
    expect(archive.sheetIds).toEqual(['insp-20261219-0001', 'insp-20261219-0002', 'insp-20261219-0003'])
    // A sheet older than the 14-day window is archived even when it is the newest by sequence.
    const old = new Date(Date.now() - 20 * 86_400_000).toISOString()
    store.maintenance.sheets.add(sheet(MAINTENANCE_RETENTION.sheets + 4, { startedAt: old }))
    // It is trimmed at once (older than the window), so the table never exceeds the cap.
    expect(store.maintenance.sheets.list(10_000).length).toBeLessThanOrEqual(MAINTENANCE_RETENTION.sheets)
    expect(store.maintenance.sheets.get(`insp-20261219-${String(MAINTENANCE_RETENTION.sheets + 4).padStart(4, '0')}`)).toBeUndefined()
    expect(store.maintenance.sheets.archives().find(item => item.day === old.slice(0, 10))).toMatchObject({ sheets: 1 })
  })
})

describe('fast channel projection', () => {
  const probeOf = (run: Probe['run'], id = 'session.dead-hold'): Probe => ({ id, category: 'session', run })

  it('projects a fast round into its bounded KV record, still writing no sheet, metric row or anchor', async () => {
    store.saveSettings(SettingsSchema.parse({}))
    // config.lib-ledger is a high-certainty probe: one mismatch is enough for a repair request.
    const service = serviceOf(() => NOW, { fastDebounceMs: 1,
      probes: [probeOf(() => [finding('fast:seen')], 'config.lib-ledger')] })
    const anchor = store.get(KV.maintenance.schedule)
    service.onEvent('ticket-ended')
    service.onEvent('process-error')
    await vi.waitFor(() => expect(service.view().fastRounds).toHaveLength(1))
    const [round] = service.view().fastRounds!
    // The reasons of the burst, the problems seen and what the repair layer did: the round's whole record.
    expect(round).toMatchObject({ at: NOW, reasons: ['ticket-ended', 'process-error'],
      findings: [{ code: 'maintenance.probe.config.lib-ledger.mismatch', fingerprint: 'fast:seen', severity: 'mismatch' }],
      repair: { requested: 1, woken: 0, closed: 0, recheck: 0 } })
    // The projection does not turn a fast round into a slow one.
    expect(store.maintenance.sheets.list()).toEqual([])
    expect(store.maintenance.inspections.list()).toEqual([])
    expect(store.get(KV.maintenance.schedule)).toEqual(anchor)
    await service.stop()
  })

  it('does not feed its own projection write back into the fast channel', async () => {
    let calls = 0
    const service = serviceOf(() => NOW, { fastDebounceMs: 1, probes: [probeOf(() => { calls++; return undefined })] })
    service.onEvent('ticket-ended')
    await vi.waitFor(() => expect(service.view().fastRounds).toHaveLength(1))
    // A write that re-entered `onEvent` would schedule a second debounced round inside this window.
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(service.view().fastRounds).toHaveLength(1)
    expect(calls).toBe(1)
    await service.stop()
  })

  it('keeps the newest 20 rounds and only 7 days, trimming on write and on read', async () => {
    let clock = Date.parse(NOW)
    const service = serviceOf(() => new Date(clock).toISOString(), { fastDebounceMs: 1, probes: [probeOf(() => undefined)] })
    for (let index = 0; index < 21; index++) {
      clock = Date.parse(NOW) + index * 60_000
      service.onEvent(`event-${index}`)
      await vi.waitFor(() => expect(service.view().fastRounds?.at(-1)?.reasons).toEqual([`event-${index}`]))
    }
    // The 21st round pushed the first out: a fixed-size ring, newest last.
    expect(service.view().fastRounds).toHaveLength(20)
    expect(service.view().fastRounds![0]!.reasons).toEqual(['event-1'])
    // Eight days later the stored rounds are dropped on read, without waiting for the next round to rewrite them.
    clock = Date.parse(NOW) + 8 * 86_400_000
    expect(service.view().fastRounds).toEqual([])
    // The next round rewrites the record trimmed as well: the expired rounds are gone for good.
    service.onEvent('after-a-week')
    await vi.waitFor(() => expect(service.view().fastRounds?.at(-1)?.reasons).toEqual(['after-a-week']))
    expect(service.view().fastRounds).toHaveLength(1)
    await service.stop()
  })

  it('bounds the findings one round lists, counting the rest', async () => {
    const healthy: MaintenanceProbeFinding = { ...finding('fast:ok', 'warn', 'session.dead-hold'), severity: 'ok' }
    const many = [healthy, ...Array.from({ length: 14 }, (_, index) => finding(`fast:${index}`, 'warn', 'session.dead-hold'))]
    const service = serviceOf(() => NOW, { fastDebounceMs: 1, probes: [probeOf(() => many)] })
    service.onEvent('ticket-ended')
    await vi.waitFor(() => expect(service.view().fastRounds).toHaveLength(1))
    const [round] = service.view().fastRounds!
    // Healthy findings are not problems; the listed ones are capped and the remainder is counted, not silently lost.
    expect(round!.findings).toHaveLength(10)
    expect(round!.findingsMore).toBe(4)
    await service.stop()
  })
})

describe('optimization paths', () => {
  it('collects probe findings, review returns, rework, tax pressure and tail backlog, leaving duration and reload to the cycle', () => {
    const tailed = ticket('tailed', { ended: { at: NOW, by: 'executor', outcome: 'completed' }, verification: { state: 'passed', at: NOW },
      followups: Array.from({ length: FOLLOWUP_BACKLOG }, (_, index) => `tail ${index}`) })
    const paths = optimizationPathsOf({ findings: [finding('config:lib-ledger', 'warn')], tickets: [tailed], now: Date.parse(NOW),
      days: [{ date: '2026-12-19', metrics: { 'reviews.returned': 4, 'reviews.passed': 6, 'tickets.completed': 10, 'tickets.rework': 4,
        'tax.orchestratorChars': Math.ceil(LIMITS.staticPrefix.orchestrator.chars * TAX_PRESSURE), 'tax.orchestratorBytes': 0,
        'reload.interrupted': 9, 'reload.recovered': 0 } }] })
    const fingerprints = paths.map(path => path.fingerprint)
    expect(fingerprints).toEqual(expect.arrayContaining(['probe:config:lib-ledger', 'telemetry:review-returns', 'telemetry:rework',
      'tax:pressure:orchestrator', 'followup:backlog']))
    // The sheet keeps the raw observations (durationMs, reload counters); the 24-to-1 cycle owns these judgements.
    expect(fingerprints).not.toContain('inspection:duration')
    expect(fingerprints).not.toContain('reload:resume')
    expect(paths.find(path => path.fingerprint === 'telemetry:rework')!.evidence).toContain(`阈值 ${(REWORK_RATE * 100).toFixed(1)}%`)
    expect(paths.find(path => path.fingerprint === 'tax:pressure:orchestrator')!.severity).toBe('warn')
  })

  it('summary of a stall check: a wake of the ticket resolves its fingerprint, an untouched one stays', () => {
    const findings = [finding('session:stale-ticket:a1', 'mismatch', 'session.stale-ticket'), finding('session:dead-hold:a2', 'mismatch', 'session.dead-hold')]
    const repair: RepairOutcome = { linked: [], appended: [], cooled: [], greened: [], woken: ['a1'], escalated: [], requested: [], closed: [], recheck: [] }
    const check = stallCheckOf([ticket('a1'), ticket('a2', { hold: { at: NOW, reason: 'waiting' } })], findings, repair)
    expect(check).toMatchObject({ scanned: 2, holds: 1, stuck: 2, woken: ['a1'] })
    expect(check.unresolved.map(item => item.fingerprint)).toEqual(['session:dead-hold:a2'])
  })
})
