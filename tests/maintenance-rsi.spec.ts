/**
 * The telemetry roll-up and the RSI loop's own tests: the day's metrics counted from seeded Store rows and stored
 * idempotently, the diagnostic dimensions with their event-stream cursor, the metric table's window/direction
 * semantics, every rule firing only when its evidence clears the floor (the dimension rules included),
 * fingerprint de-duplication with the dismissal cool-down, idempotent dispatch, and the after-the-fact verdicts
 * (gain, regression with its alert, and the observation window).
 *
 * They run on a real Store in a temporary directory with an injected clock and a fake tax measurement, so no test
 * depends on the wall clock or on a running host.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { KV } from '../src/kv.ts'
import { LIMITS } from '../src/limits.ts'
import { Store } from '../src/app/store.ts'
import type { PrefixMeasure, PrefixRole } from '../src/app/tax.ts'
import type { MaintenanceMetricDay, MaintenanceProposalView } from '../src/app/views/maintenance.ts'
import { dimensionViews, telemetryView } from '../src/app/views/maintenance.ts'
import { METRICS, dailyMetrics, eventMetrics, maintenanceEventOf, metricDirection, metricKind, recordMetrics, recomputeMetricDays, ticketDayMetrics, type MaintenanceEvent, type MetricSpec } from '../src/maintenance/telemetry.ts'
import { Maintenance, type MaintenanceHost } from '../src/maintenance/service.ts'
import type { ViewHost } from '../src/app/views/records.ts'
import { Rsi, RSI_BATCH_SIZE, RSI_RULES, moveOf, type RsiContext } from '../src/maintenance/rsi.ts'
import { CONTEXT_ASSIGNMENTS_MEDIAN, CONTEXT_COMPACTIONS, FOLLOWUP_BACKLOG, RSI_MIN_SAMPLES, STAGE_CLOSE_LAG_MIN, STAGE_WORK_P90_MIN,
  SWARM_NUDGE_HOTSPOT, SWARM_OUTPUT_RATIO, TAX_PRESSURE } from '../src/maintenance/thresholds.ts'
import { initialSchedulerState } from '../src/swarm/scheduler.ts'
import type { SwarmEvent } from '../src/swarm/board.ts'
import type { Decision, Ticket, Trigger } from '../src/core/index.ts'

const NOW = '2026-12-19T12:00:00.000Z'
const DAY = '2026-12-19T00:00:00.000Z'
let directory: string
let store: Store
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'dsh-superagent-rsi-')); store = new Store(join(directory, 'orchestrator.sqlite')) })
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })

const ticket = (id: string, extra: Partial<Ticket> = {}): Ticket => ({ id, title: id, decisionId: 'd', channels: [], assignments: [], inputs: [],
  undelivered: [], createdAt: NOW, updatedAt: NOW, origin: { triggerId: 'e1', triggerIds: ['e1'] },
  mandate: { strength: 'explicit', policyVersion: 'v', basis: { via: 'listed' }, actor: { source: 'feishu', id: 'ou_a' }, scope: '' }, ...extra })
const trigger = (id: string, at: string): Trigger => ({ id, source: 'feishu', threads: [{ source: 'feishu', id: 'oc_1:om_1' }],
  actor: { source: 'feishu', id: 'ou_a' }, human: true, at, text: 'hello', meta: {} })
const decision = (id: string, triggerId: string, kind: Decision['kind'], at: string): Decision => ({ id, evalId: `eval-${id}`, threadKey: 'feishu:oc_1:om_1',
  triggerIds: [triggerId], policyVersion: 'v', at, kind, reason: [], strength: 'explicit' })
const ended = (at: string, outcome: NonNullable<Ticket['ended']>['outcome'] = 'completed'): NonNullable<Ticket['ended']> =>
  ({ at, by: 'executor', outcome })
/** A tax measurement with one size per role, in the shape `staticPrefix` returns. */
const measure = (sizes: Record<PrefixRole, [number, number]>): Record<PrefixRole, PrefixMeasure> =>
  Object.fromEntries((Object.keys(sizes) as PrefixRole[]).map(role => [role, { chars: sizes[role][0], bytes: sizes[role][1],
    prompts: { chars: sizes[role][0], bytes: sizes[role][1] }, skills: { chars: 0, bytes: 0 }, tools: { chars: 0, bytes: 0 } }])) as Record<PrefixRole, PrefixMeasure>
const day = (date: string, metrics: Record<string, number>): MaintenanceMetricDay => ({ date, metrics })
/**
 * Seeds one day row per calendar day `from`..`to` (inclusive), the way a running deployment accumulates them: a quiet
 * day still has a row (empty `metrics`), which is what tells "0 events" from "not collected". Both windows need
 * their days to be complete; a window that also contains the first row is not comparable.
 */
const rowsOf = (from: string, to: string, metrics: (date: string) => Record<string, number> = () => ({})): void => {
  for (let at = Date.parse(`${from}T00:00:00.000Z`); at <= Date.parse(`${to}T00:00:00.000Z`); at += 86_400_000) {
    const date = new Date(at).toISOString().slice(0, 10)
    store.maintenance.metrics.save(day(date, metrics(date)))
  }
}
/** A context for one rule, with everything it does not need empty. */
const context = (overrides: Partial<RsiContext> = {}): RsiContext => ({ now: new Date(NOW), days: [], inspections: [], tickets: [], outbox: [], ...overrides })
const runRule = (id: string, ctx: RsiContext) => RSI_RULES.find(rule => rule.id === id)!.run(ctx)
const proposal = (overrides: Partial<MaintenanceProposalView> = {}): Omit<MaintenanceProposalView, 'createdAt' | 'status'> => ({
  proposalId: 'p1', fingerprint: 'fp-1', target: 'src/app/passes.ts', hypothesis: 'the pass runs too often', evidence: 'triggers 10 → 30',
  expectedDelta: 'triggers per pass down', risk: 'low', baselineMetrics: { triggers: 10 }, ...overrides })
const rsiOf = (clock: () => string, batchSize?: number) => {
  const relayed: string[] = []
  const rsi = new Rsi({ store, relay: (id, text) => relayed.push(`${id}\n${text}`), now: () => new Date(clock()),
    ...batchSize === undefined ? {} : { batchSize } })
  return { rsi, relayed }
}
const finding = (fingerprint: string, severity: 'ok' | 'warn' | 'mismatch' = 'mismatch') => ({ probeId: 'config.lib-ledger', category: 'config' as const,
  severity, code: 'maintenance.probe.config.lib-ledger.mismatch', summary: 'lib differs', evidence: 'index.js: 台账 A → 现在 B',
  fingerprint, checkedAt: NOW })

describe('telemetry roll-up', () => {
  it('counts every metric of the table from the Store and replaces the day instead of double counting it', async () => {
    store.triggers.save(trigger('t1', '2026-12-19T10:00:00.000Z'))
    store.triggers.save(trigger('t2', '2026-12-19T11:00:00.000Z'))
    store.triggers.save(trigger('t-old', '2026-12-18T10:00:00.000Z'))
    store.decisions.save(decision('d1', 't1', 'accept', '2026-12-19T10:05:00.000Z'))
    store.decisions.save(decision('d2', 't2', 'ignore', '2026-12-19T11:05:00.000Z'))
    store.decisions.save(decision('d3', 't2', 'unavailable', '2026-12-19T11:06:00.000Z'))
    store.decisions.save(decision('d4', 't-old', 'ignore', '2026-12-18T10:05:00.000Z'))
    // One completed ticket reworked once (two Assignments, the second interrupted by a reload), one merged ticket
    // from yesterday that ended today, one open ticket resumed after a reload, one closed maintenance ticket.
    store.tickets.save(ticket('done', { createdAt: '2026-12-19T09:00:00.000Z', ended: ended('2026-12-19T10:00:00.000Z'),
      assignments: [{ id: 'a1', state: 'ended', createdAt: '2026-12-19T09:00:00.000Z', report: { state: 'ready', summary: 'ok', at: '2026-12-19T09:30:00.000Z' } },
        { id: 'a2', state: 'ended', createdAt: '2026-12-19T09:31:00.000Z', endedAt: '2026-12-19T09:45:00.000Z', endedReason: 'pluginReloaded',
          report: { state: 'failed', summary: 'no', at: '2026-12-19T09:44:00.000Z' } }] }))
    store.tickets.save(ticket('merged', { createdAt: '2026-12-18T09:00:00.000Z', ended: ended('2026-12-19T11:00:00.000Z', 'merged') }))
    store.tickets.save(ticket('open', { createdAt: '2026-12-19T08:00:00.000Z',
      assignments: [{ id: 'y1', state: 'ended', createdAt: '2026-12-19T08:00:00.000Z', endedAt: '2026-12-19T09:50:00.000Z', endedReason: 'pluginReloaded' },
        { id: 'y2', state: 'ended', createdAt: '2026-12-19T09:51:00.000Z', endedAt: '2026-12-19T10:05:00.000Z', endedReason: 'decided' }] }))
    store.tickets.save(ticket('repair', { createdAt: '2026-12-19T07:00:00.000Z', ended: ended('2026-12-19T11:30:00.000Z'),
      maintenance: { problem: { code: 'missing_tool', detail: 'x' }, occurrences: 3, at: '2026-12-19T07:00:00.000Z',
        closed: { at: '2026-12-19T11:30:00.000Z', recheck: 'ok' } } }))
    store.tickets.save(ticket('tail', { createdAt: '2026-12-18T07:00:00.000Z', ended: ended('2026-12-18T08:00:00.000Z'),
      verification: { state: 'passed', at: '2026-12-18T08:00:00.000Z' }, followups: ['tail item'] }))
    store.tickets.save(ticket('aggregate', { createdAt: '2026-12-19T06:00:00.000Z', origin: { triggerId: 'e1', triggerIds: ['e1'], aggregate: { tag: '测试' } } }))
    store.maintenance.inspections.add({ at: '2026-12-19T10:30:00.000Z', health: 'mismatch', findings: [finding('config:lib-ledger'), finding('config:ok', 'ok')] })
    store.set(KV.processErrors.occurrences('missing_tool'), { count: 2, firstAt: NOW, lastAt: '2026-12-19T09:00:00.000Z' })
    store.db.prepare("INSERT INTO effect (kind, key, value, seq, attempts, error, due, since) VALUES ('reply', 'm1', '{}', 1, 2, 'boom', 0, ?)").run(NOW)
    const tax = () => measure({ orchestrator: [28_000, 35_000], worker: [14_000, 19_000], review: [3_700, 6_200] })
    // A review turn the host aborted: the one event-only key of the reload family.
    const events: MaintenanceEvent[] = [{ seq: 1, at: NOW, kind: 'model-turn', role: 'review', aborted: true }]
    const expected = {
      'tickets.opened': 4, 'tickets.completed': 2, 'tickets.open': 2, 'tickets.durationMedianMin': 270, 'tickets.durationP90Min': 1560,
      'tickets.rework': 1, 'reviews.returned': 1, 'reviews.passed': 1, 'triggers.received': 2, 'triggers.accepted': 1, 'triggers.ignored': 1,
      'triggers.unavailable': 1, 'reload.interrupted': 2, 'reload.events': 2, 'reload.recovered': 2, 'reload.advanced': 1, 'reload.reviewTurns': 1,
      'maintenance.opened': 1, 'maintenance.closed': 1,
      'probes.mismatch': 1, 'tax.orchestratorChars': 28_000, 'tax.orchestratorBytes': 35_000, 'tax.workerChars': 14_000,
      'tax.workerBytes': 19_000, 'tax.reviewChars': 3_700, 'tax.reviewBytes': 6_200, 'followup.pool': 1, 'followup.aggregated': 1,
      'outbox.failed': 1, 'errors.total': 3,
    }
    // The seeded day covers every key of the table that is not one of the dimensions': those are seeded and
    // asserted by their own tests below. A new base metric without its count here fails this.
    const dimensioned = (name: string): boolean => (METRICS as Record<string, MetricSpec>)[name]!.dimension !== undefined
    expect(Object.keys(expected).sort()).toEqual(Object.keys(METRICS).filter(name => !dimensioned(name)).sort())
    expect((await dailyMetrics(store, new Date(NOW), { tax, events })).metrics).toMatchObject(expected)
    const first = await recordMetrics(store, new Date(NOW), { tax, events })
    const second = await recordMetrics(store, new Date(NOW), { tax, events })
    expect(second).toEqual(first)
    // The day before had no row (the metrics did not run then) but the ticket table still knows it: the recompute
    // fills it from the ticket half, and the event half of 12-19 is exactly what was folded in.
    const rows = store.maintenance.metrics.list()
    expect(rows.map(row => row.date)).toEqual(['2026-12-18', '2026-12-19'])
    expect(rows.find(row => row.date === '2026-12-19')).toEqual(first)
    expect(rows[0]!.metrics).toMatchObject({ 'tickets.opened': 2, 'tickets.completed': 1 })
  })

  it('projects a window by kind: sums counts, keeps a gauge at its latest day, and reads each direction from the table', () => {
    const days = [day('2026-12-10', { 'tickets.completed': 2, 'tax.workerChars': 9_000 }), day('2026-12-18', { 'tickets.completed': 3, 'tax.workerChars': 8_000 })]
    const view = telemetryView(days, Date.parse(NOW))
    // Seven days back from NOW starts on 12-12: the older day is outside it.
    expect(view.window7).toEqual({ 'tickets.completed': 3, 'tax.workerChars': 8_000 })
    // A gauge is a level, so the 30-day window keeps its latest day instead of adding the days up; a count still adds up.
    expect(view.window30).toEqual({ 'tickets.completed': 5, 'tax.workerChars': 8_000 })
    // A day without the gauge does not reset it to 0, and a future day is outside the window.
    const edges = telemetryView([day('2026-12-10', { 'tax.workerChars': 9_000 }), day('2026-12-18', { 'tickets.completed': 1 }),
      day('2026-12-25', { 'tax.workerChars': 1, 'tickets.completed': 9 })], Date.parse(NOW))
    expect(edges.window30).toEqual({ 'tickets.completed': 1, 'tax.workerChars': 9_000 })
    expect(metricDirection('tax.workerChars')).toBe('lower')
    expect(metricDirection('followup.pool')).toBe('lower')
    expect(metricDirection('tickets.completed')).toBe('higher')
    expect(metricKind('tax.workerChars')).toBe('gauge')
    expect(metricKind('tickets.completed')).toBe('count')
    expect(moveOf('tax.workerChars', 10_000, 8_800)).toBe('improved')
    expect(moveOf('tax.workerChars', 10_000, 12_000)).toBe('regressed')
    expect(moveOf('tax.workerChars', 10_000, 9_500)).toBe('flat')
    expect(moveOf('tickets.completed', 10, 12)).toBe('improved')
    expect(moveOf('tickets.completed', 10, 8)).toBe('regressed')
    // A zero baseline has no share to take: any reading is a change, in the metric's own direction.
    expect(moveOf('tickets.completed', 0, 5)).toBe('improved')
    expect(moveOf('tax.workerChars', 0, 5)).toBe('regressed')
    expect(moveOf('tickets.completed', 0, 0)).toBe('flat')
  })

  it('recomputes the stored rows of the recent window from the ticket table, keeping the event half', () => {
    // A row written by the code of its day: the Assignment that ended after it was written is missing, while the
    // event half (folded by the cursor) exists only in the stored row and must survive the correction.
    store.maintenance.metrics.save(day('2026-12-18', { 'tickets.completed': 0, 'reload.interrupted': 0, 'context.compactions': 4 }))
    store.tickets.save(ticket('late', { createdAt: '2026-12-18T08:00:00.000Z', ended: ended('2026-12-18T12:00:00.000Z'),
      assignments: [{ id: 'l1', state: 'ended', createdAt: '2026-12-18T08:05:00.000Z', startedAt: '2026-12-18T08:10:00.000Z', endedAt: '2026-12-18T09:40:00.000Z',
        endedReason: 'pluginReloaded', report: { state: 'blocked', summary: 'x', at: '2026-12-18T09:40:00.000Z' } }] }))
    expect(recomputeMetricDays(store, new Date(NOW))).toEqual(['2026-12-18'])
    const rows = (): Record<string, Record<string, number>> => Object.fromEntries(store.maintenance.metrics.list().map(row => [row.date, row.metrics]))
    expect(rows()['2026-12-18']).toMatchObject({ 'tickets.completed': 1, 'reload.interrupted': 1, 'reload.events': 1, 'reload.recovered': 1,
      'rework.returned': 1, 'stage.workMin': 90, 'context.assignmentsMedian': 1, 'context.compactions': 4 })
    // The event-stream keys have no per-day source in the Store: they stay absent, never a filled 0.
    for (const name of ['context.trimmedOutputs', 'skills.invoked', 'tools.failedCalls']) expect(rows()['2026-12-18']![name], name).toBeUndefined()
    // Idempotent: a second run finds the row already matching the ticket table and writes nothing.
    expect(recomputeMetricDays(store, new Date(NOW))).toEqual([])
    // A row the ticket table no longer supports loses that key; its event half is still kept.
    store.maintenance.metrics.save(day('2026-12-17', { 'reviews.returned': 9, 'context.compactions': 2 }))
    expect(recomputeMetricDays(store, new Date(NOW))).toEqual(['2026-12-17'])
    expect(rows()['2026-12-17']).toEqual({ 'context.compactions': 2 })
  })

  it('recomputes a day row when it is recorded again, so a late Assignment still lands in it', async () => {
    store.tickets.save(ticket('late', { createdAt: '2026-12-19T08:00:00.000Z',
      assignments: [{ id: 'x1', state: 'ended', createdAt: '2026-12-19T08:00:00.000Z', endedAt: '2026-12-19T09:00:00.000Z', endedReason: 'pluginReloaded' }] }))
    await recordMetrics(store, new Date('2026-12-19T10:00:00.000Z'))
    expect(store.maintenance.metrics.list().find(row => row.date === '2026-12-19')!.metrics['reload.interrupted']).toBe(1)
    // The same day's row written a second time (the next day): the second Assignment ended after the first write.
    store.tickets.save(ticket('late', { createdAt: '2026-12-19T08:00:00.000Z', assignments: [
      { id: 'x1', state: 'ended', createdAt: '2026-12-19T08:00:00.000Z', endedAt: '2026-12-19T09:00:00.000Z', endedReason: 'pluginReloaded' },
      { id: 'x2', state: 'ended', createdAt: '2026-12-19T09:01:00.000Z', endedAt: '2026-12-19T11:00:00.000Z', endedReason: 'pluginReloaded' }] }))
    await recordMetrics(store, new Date('2026-12-20T00:10:00.000Z'))
    const after = store.maintenance.metrics.list().find(row => row.date === '2026-12-19')!
    expect(after.metrics['reload.interrupted']).toBe(2)
    expect(after.metrics['reload.events']).toBe(2)
  })

  it('does not rewrite a row whose recomputed values already match', async () => {
    store.tickets.save(ticket('stable', { createdAt: '2026-12-19T08:00:00.000Z', ended: ended('2026-12-19T09:00:00.000Z') }))
    await recordMetrics(store, new Date('2026-12-19T10:00:00.000Z'))
    const save = vi.spyOn(store.maintenance.metrics, 'save')
    await recordMetrics(store, new Date('2026-12-20T00:10:00.000Z'))
    expect(save.mock.calls.filter(([row]) => row.date === '2026-12-19')).toEqual([])
  })
})

describe('reload metrics', () => {
  const cut = (id: string, at: string, reason: 'pluginReloaded' | 'hostRestarted' = 'pluginReloaded'): NonNullable<Ticket['assignments']>[number] =>
    ({ id, state: 'ended', createdAt: new Date(Date.parse(at) - 60_000).toISOString(), endedAt: at, endedReason: reason })

  it('counts reload events by endedAt second: Assignments cut together are one event, another second or day is another', () => {
    store.tickets.save(ticket('t', { assignments: [
      cut('a', '2026-12-19T09:00:00.100Z'), cut('b', '2026-12-19T09:00:00.900Z', 'hostRestarted'), cut('c', '2026-12-19T09:00:00.500Z')] }))
    store.tickets.save(ticket('u', { assignments: [cut('d', '2026-12-19T09:00:01.000Z'), cut('e', '2026-12-18T23:59:59.900Z')] }))
    const tickets = store.tickets.list()
    // Three Assignments cut in the same second are one reload; the next second is a second one.
    expect(ticketDayMetrics(tickets, '2026-12-19T00:00:00.000Z', '2026-12-20T00:00:00.000Z')).toMatchObject({ 'reload.interrupted': 4, 'reload.events': 2 })
    // A day row clusters only its own day: the 12-18 interruption is that row's event, never merged into 12-19's.
    expect(ticketDayMetrics(tickets, '2026-12-18T00:00:00.000Z', '2026-12-19T00:00:00.000Z')).toMatchObject({ 'reload.interrupted': 1, 'reload.events': 1 })
  })

  it('tells a resumed Assignment that advanced from one that only resumed', async () => {
    // Only resumed: a later Assignment exists but has neither a report nor an end of its own.
    store.tickets.save(ticket('resumed', { assignments: [cut('r1', '2026-12-19T08:30:00.000Z'),
      { id: 'r2', state: 'running', createdAt: '2026-12-19T08:31:00.000Z' }] }))
    // Resumed and advanced: the later Assignment wrote a report after the interruption.
    store.tickets.save(ticket('advanced', { assignments: [cut('n1', '2026-12-19T09:30:00.000Z'),
      { id: 'n2', state: 'ended', createdAt: '2026-12-19T09:31:00.000Z', endedAt: '2026-12-19T10:00:00.000Z', endedReason: 'decided',
        report: { state: 'ready', summary: 'ok', at: '2026-12-19T09:59:00.000Z' } }] }))
    // Cut again: the later Assignment ended by another reload, so nothing advanced.
    store.tickets.save(ticket('cut-again', { assignments: [cut('c1', '2026-12-19T10:30:00.000Z'), cut('c2', '2026-12-19T11:00:00.000Z')] }))
    const metrics = (await dailyMetrics(store, new Date(NOW))).metrics
    expect(metrics['reload.interrupted']).toBe(4)
    expect(metrics['reload.recovered']).toBe(3) // all but c2, which was cut again with nothing after it
    expect(metrics['reload.advanced']).toBe(1) // only n2 moved the work on
  })
})

describe('dimension telemetry (卷宗 §4.3)', () => {
  const swarmEvent = (id: string, clock: number, time: string, body: object): SwarmEvent =>
    ({ id, at: [clock, 'host'], time, by: 'host', ...body }) as unknown as SwarmEvent

  it('tags every dimension metric with its dimension, and gives each dimension at least two', () => {
    const specs = Object.entries(METRICS as Record<string, MetricSpec>).filter(([, spec]) => spec.dimension !== undefined)
    for (const dimension of [1, 2, 3, 4, 5, 6] as const)
      expect(specs.filter(([, spec]) => spec.dimension === dimension).length, `dimension ${dimension}`).toBeGreaterThanOrEqual(2)
    // The old table keeps its keys and directions; the new ones declare a kind like every metric.
    expect((METRICS as Record<string, MetricSpec>)['tax.orchestratorChars']!.direction).toBe('lower')
    expect(specs.every(([, spec]) => spec.kind === 'count' || spec.kind === 'gauge')).toBe(true)
  })

  it('dimension 1+2: derives the stage durations and the rework roots from the tickets it already reads', async () => {
    store.tickets.save(ticket('a', { createdAt: '2026-12-19T09:00:00.000Z', ended: ended('2026-12-19T11:00:00.000Z'),
      pendingClose: { at: '2026-12-19T10:30:00.000Z', by: 'review', outcome: 'completed', summary: 'ok', proposedAt: '2026-12-19T10:30:00.000Z' },
      assignments: [
        { id: 'a1', state: 'ended', createdAt: '2026-12-19T09:05:00.000Z', startedAt: '2026-12-19T09:10:00.000Z', endedAt: '2026-12-19T09:40:00.000Z',
          report: { state: 'ready', summary: 'ok', at: '2026-12-19T09:40:00.000Z' } },
        { id: 'a2', state: 'ended', createdAt: '2026-12-19T09:41:00.000Z', startedAt: '2026-12-19T09:45:00.000Z', endedAt: '2026-12-19T10:10:00.000Z',
          report: { state: 'blocked', summary: 'no', at: '2026-12-19T10:10:00.000Z', by: 'review' } }] }))
    store.tickets.save(ticket('b', { createdAt: '2026-12-19T10:00:00.000Z', reopen: { count: 1, at: '2026-12-19T10:30:00.000Z', reason: 'rework' },
      assignments: [{ id: 'b1', state: 'ended', createdAt: '2026-12-19T10:05:00.000Z', startedAt: '2026-12-19T10:10:00.000Z', endedAt: '2026-12-19T10:20:00.000Z',
        report: { state: 'ready', summary: 'ok', at: '2026-12-19T10:20:00.000Z', changedFiles: false } }] }))
    // The two other reopen shapes: an old Decision's reopen input, and review sending the report back (reviewState).
    store.tickets.save(ticket('c', { inputs: [{ id: 'c1', kind: 'reopen', decisionId: 'd', at: '2026-12-19T11:00:00.000Z' }] }))
    store.tickets.save(ticket('d', { reviewState: { state: 'reworking', at: '2026-12-19T11:30:00.000Z' } }))
    // A person's message woke an ended ticket, and a ticket whose reopen is recorded twice (the field and an input).
    store.tickets.save(ticket('e', { inputs: [{ id: 'e1', kind: 'resumed', triggerId: 't', at: '2026-12-19T11:45:00.000Z' }] }))
    store.tickets.save(ticket('f', { reopen: { count: 1, at: '2026-12-19T11:50:00.000Z', reason: 'leftover' },
      inputs: [{ id: 'f1', kind: 'reopen', decisionId: 'd', at: '2026-12-19T11:50:00.000Z' }] }))
    expect((await dailyMetrics(store, new Date(NOW))).metrics).toMatchObject({
      'stage.acceptToStartMin': 10, // (09:00→09:10 and 10:00→10:10), median
      'stage.workMin': 25, // 30, 25 and 10 minutes of work, median
      'stage.workP90Min': 30,
      'stage.closeLagMin': 30, // pendingClose 10:30 → ended 11:00
      'rework.returned': 1, // a2 blocked
      'rework.reopened': 5, // b reopened, c by a Decision input, d by review's reworking state, e woken, f counted once
      'rework.unverifiedReady': 1, // a1 ready without a verification oracle (b1 said it changed no file)
      'rework.reviewAuthored': 1, // a2's failure came from review itself
      'context.assignmentsMedian': 2, // the one ended ticket had two Assignments
    })
  })

  it('dimension 2: the reopen count is a lower bound - each source keeps only what it still stores', async () => {
    // The controlled reopen keeps the latest time and the total count: the earlier reopen has no time left to count.
    store.tickets.save(ticket('twice', { reopen: { count: 2, at: '2026-12-19T10:00:00.000Z', reason: 'recurrence' } }))
    // review's reworking state was overwritten by a later completed one: only the completed state is stored now.
    store.tickets.save(ticket('reviewed', { reviewState: { state: 'completed', at: '2026-12-19T11:00:00.000Z' } }))
    expect((await dailyMetrics(store, new Date(NOW))).metrics['rework.reopened']).toBe(1)
  })

  it('dimension 3: reads swarm board KV; swarm.reclaims is per-day delta (cursor baseline, no historical backlog)', async () => {
    store.set(KV.swarm.events('t1'), [
      swarmEvent('e1', 1, '2026-12-19T09:00:00.000Z', { kind: 'seat', seatId: 's1', model: 'm', role: 'builder', workspace: { kind: 'subdir', path: 'x' }, tools: [], state: 'busy' }),
      swarmEvent('e2', 2, '2026-12-19T09:01:00.000Z', { kind: 'seat', seatId: 's2', model: 'm', role: 'verifier', workspace: { kind: 'subdir', path: 'x' }, tools: [], state: 'busy' }),
      swarmEvent('e3', 3, '2026-12-19T09:02:00.000Z', { kind: 'add', taskId: 'k1', title: 'a', details: '', needs: [], writePaths: ['src/a.ts'] }),
      swarmEvent('e4', 4, '2026-12-19T09:03:00.000Z', { kind: 'add', taskId: 'k2', title: 'b', details: '', needs: [], writePaths: ['src/a.ts/b.ts'] }),
      swarmEvent('e5', 5, '2026-12-19T09:04:00.000Z', { kind: 'task', taskId: 'k1', on: 'e3', state: 'done', who: 's1' }),
    ])
    store.set(KV.swarm.scheduler('t1'), { ...initialSchedulerState(), nudges: { k1: { rev: 'e5', at: 1 } }, retries: { k2: 2 } })
    // First observation: baseline only, historical cumulative not counted as today's delta.
    expect((await dailyMetrics(store, new Date(NOW))).metrics).toMatchObject({
      'swarm.nudges': 1,
      'swarm.reclaims': 0,
      'swarm.writeConflicts': 1, // src/a.ts overlaps src/a.ts/b.ts by path segment
      'swarm.outputRatio': 0.5, // one done task over two seats
    })
    // Same day, retries grew: delta = 5 - 2 = 3.
    store.set(KV.swarm.scheduler('t1'), { ...initialSchedulerState(), nudges: { k1: { rev: 'e5', at: 1 } }, retries: { k2: 5 } })
    expect((await dailyMetrics(store, new Date(NOW))).metrics['swarm.reclaims']).toBe(3)
    // New day: baseline carries forward from last seen totals (5), current is 7 => delta 2.
    store.set(KV.swarm.scheduler('t1'), { ...initialSchedulerState(), nudges: {}, retries: { k2: 7 } })
    expect((await dailyMetrics(store, new Date(Date.parse(NOW) + 86_400_000))).metrics['swarm.reclaims']).toBe(2)
    // Counter reset (smaller than baseline): defend to 0 and rebase.
    store.set(KV.swarm.scheduler('t1'), { ...initialSchedulerState(), nudges: {}, retries: { k2: 1 } })
    expect((await dailyMetrics(store, new Date(Date.parse(NOW) + 86_400_000))).metrics['swarm.reclaims']).toBe(0)
  })

  it('dimension 3: all-worktree seats make write-domain overlap non-blocking, so writeConflicts is not counted; mixed/subdir still counted', async () => {
    // All seats are isolated worktrees: overlapping writePaths is definition overlap but not a runtime block.
    store.set(KV.swarm.events('wt'), [
      swarmEvent('w1', 1, '2026-12-19T09:00:00.000Z', { kind: 'seat', seatId: 's1', model: 'm', role: 'builder', workspace: { kind: 'worktree', path: '/wt/a', branch: 'a' }, tools: [], state: 'busy' }),
      swarmEvent('w2', 2, '2026-12-19T09:01:00.000Z', { kind: 'seat', seatId: 's2', model: 'm', role: 'builder', workspace: { kind: 'worktree', path: '/wt/b', branch: 'b' }, tools: [], state: 'busy' }),
      swarmEvent('w3', 3, '2026-12-19T09:02:00.000Z', { kind: 'add', taskId: 'k1', title: 'a', details: '', needs: [], writePaths: ['src/a.ts'] }),
      swarmEvent('w4', 4, '2026-12-19T09:03:00.000Z', { kind: 'add', taskId: 'k2', title: 'b', details: '', needs: [], writePaths: ['src/a.ts/b.ts'] }),
    ])
    // Mixed seats (worktree + subdir): shared/subdir still mutex, so overlap remains a real blocking conflict.
    store.set(KV.swarm.events('mix'), [
      swarmEvent('m1', 1, '2026-12-19T09:00:00.000Z', { kind: 'seat', seatId: 's1', model: 'm', role: 'builder', workspace: { kind: 'worktree', path: '/wt/a', branch: 'a' }, tools: [], state: 'busy' }),
      swarmEvent('m2', 2, '2026-12-19T09:01:00.000Z', { kind: 'seat', seatId: 's2', model: 'm', role: 'builder', workspace: { kind: 'subdir', path: 'sub' }, tools: [], state: 'busy' }),
      swarmEvent('m3', 3, '2026-12-19T09:02:00.000Z', { kind: 'add', taskId: 'k1', title: 'a', details: '', needs: [], writePaths: ['src/a.ts'] }),
      swarmEvent('m4', 4, '2026-12-19T09:03:00.000Z', { kind: 'add', taskId: 'k2', title: 'b', details: '', needs: [], writePaths: ['src/a.ts/b.ts'] }),
    ])
    const metrics = (await dailyMetrics(store, new Date(NOW))).metrics
    // Only the mixed board contributes 1 conflict; the all-worktree board contributes 0.
    expect(metrics['swarm.writeConflicts']).toBe(1)
  })

  it('dimension 4+5+6: classifies tool friction and context health from report codes and the read-only event stream', async () => {
    store.tickets.save(ticket('f', { assignments: [{ id: 'f1', state: 'ended', createdAt: NOW,
      report: { state: 'failed', summary: 'x', at: NOW, code: 'INVALID_ARGUMENTS' } }] }))
    const events: MaintenanceEvent[] = [
      { seq: 1, at: NOW, kind: 'tool-result', tool: 'orchestrator_maintenance', failure: 'GUARD_DENIED' },
      { seq: 2, at: NOW, kind: 'tool-result', failure: 'SEARCH_UNAVAILABLE' },
      { seq: 3, at: NOW, kind: 'tool-result', failure: 'TIMEOUT' },
      { seq: 4, at: NOW, kind: 'model-turn', role: 'review', model: 'm', failure: 'MALFORMED_RESPONSE' },
      { seq: 5, at: NOW, kind: 'model-turn', failure: '429' },
      { seq: 6, at: NOW, kind: 'compaction' },
      { seq: 7, at: NOW, kind: 'skill-call', skill: 'dsh-superagent-swarm' },
      { seq: 8, at: NOW, kind: 'tool-result', trimmed: true },
      { seq: 9, at: NOW, kind: 'tool-result', tool: 'orchestrator_report', failure: 'INVALID_ARGUMENTS' },
    ]
    expect((await dailyMetrics(store, new Date(NOW), { events })).metrics).toMatchObject({
      'tools.failedCalls': 4, // the four failed tool results of the stream
      'tools.paramInvalid': 1, 'tools.guardBlocked': 1, 'tools.searchDegraded': 1, 'tools.timeouts': 1,
      'models.malformed': 1, 'models.rateLimited': 1,
      'context.compactions': 1, 'context.trimmedOutputs': 1, 'skills.invoked': 1,
    })
    // No event stream: the event-only keys are absent, never a fake zero.
    const stored = (await dailyMetrics(store, new Date(NOW))).metrics
    for (const name of ['context.compactions', 'context.trimmedOutputs', 'skills.invoked', 'tools.guardBlocked'])
      expect(stored[name], name).toBeUndefined()
  })

  it('a dimension with no reading yields no path, and the same rule proposes once its metrics arrive', () => {
    // The panel side of the fact: a dimension whose every key is absent has 0 readings, not a fake 0 value.
    expect(dimensionViews({}, {})[1]!.readings).toBe(0)
    expect(dimensionViews({}, {})[4]!.readings).toBe(0)
    // The rule side: only the denominator is measured, so the missing rework keys read as 0 and the rate is 0.
    expect(runRule('rework.roots', context({ days: [day('2026-12-19', { 'reviews.passed': 20 })] }))).toEqual([])
    expect(runRule('context.economy', context())).toEqual([])
    // With one real reading over the line the same rule does propose: the missing data is what held it back.
    expect(runRule('rework.roots', context({ days: [day('2026-12-19', { 'reviews.passed': 20, 'rework.returned': 10 })] }))).toHaveLength(1)
    expect(runRule('context.economy', context({ days: [day('2026-12-19', { 'context.compactions': CONTEXT_COMPACTIONS })] }))).toHaveLength(1)
  })

  it('folds the event stream once: the KV cursor keeps a rerun from counting the same events twice', async () => {
    const events: MaintenanceEvent[] = [{ seq: 1, at: NOW, kind: 'compaction' }, { seq: 2, at: NOW, kind: 'skill-call', skill: 's' }]
    const first = await recordMetrics(store, new Date(NOW), { events })
    expect(first.metrics['context.compactions']).toBe(1)
    expect(first.metrics['skills.invoked']).toBe(1)
    // The same events again: the cursor is past them, so the row does not double.
    expect(await recordMetrics(store, new Date(NOW), { events })).toEqual(first)
    // One new event: only that one is folded in.
    const third = await recordMetrics(store, new Date(NOW), { events: [...events, { seq: 3, at: NOW, kind: 'compaction' }] })
    expect(third.metrics['context.compactions']).toBe(2)
    expect(third.metrics['skills.invoked']).toBe(1)
    expect(store.get(KV.maintenance.metricCursor)).toMatchObject({ seq: 3 })
  })
})

describe('event-stream wiring through the maintenance service', () => {
  const viewHost = (): ViewHost => ({ store, sources: { kind: () => undefined },
    links: () => () => ({ url: '', label: { zh: '', en: '' } }) }) as unknown as ViewHost
  /** A maintenance host with no probes, so the round is only the telemetry write and the sheet behind it. */
  const hostOf = (events?: () => readonly MaintenanceEvent[]): MaintenanceHost => ({
    store, machine: { stateDir: directory }, settings: () => store.settings(), engine: { note: () => { throw new Error('no repair in this test') } },
    sessions: { relay: () => {}, executorSessions: () => [], liveSessions: () => undefined }, views: viewHost,
    now: () => new Date(NOW), closing: () => false, probes: [], ...events ? { events } : {} })

  it('folds the host event stream once into the day metrics, and adds only new events later', async () => {
    let events: MaintenanceEvent[] = [{ seq: 1, at: NOW, kind: 'compaction' }, { seq: 2, at: NOW, kind: 'tool-result', failure: 'TIMEOUT' }]
    await new Maintenance(hostOf(() => events)).inspect({ autoRepair: false })
    let metrics = store.maintenance.metrics.list()[0]!.metrics
    expect(metrics).toMatchObject({ 'context.compactions': 1, 'tools.failedCalls': 1, 'tools.timeouts': 1 })
    // The same events again: the KV cursor is past them, so nothing doubles.
    await new Maintenance(hostOf(() => events)).inspect({ autoRepair: false })
    metrics = store.maintenance.metrics.list()[0]!.metrics
    expect(metrics['context.compactions']).toBe(1)
    expect(metrics['tools.failedCalls']).toBe(1)
    // One new event: exactly one more.
    events = [...events, { seq: 3, at: NOW, kind: 'compaction' }]
    await new Maintenance(hostOf(() => events)).inspect({ autoRepair: false })
    metrics = store.maintenance.metrics.list()[0]!.metrics
    expect(metrics['context.compactions']).toBe(2)
    expect(metrics['tools.failedCalls']).toBe(1)
  })

  it('writes no event metric at all when the host has no event stream', async () => {
    await new Maintenance(hostOf()).inspect({ autoRepair: false })
    const metrics = store.maintenance.metrics.list()[0]!.metrics
    // Absent, not zero: a missing stream must not read as a measured zero.
    expect(metrics['context.compactions']).toBeUndefined()
    expect(metrics['tools.failedCalls']).toBeUndefined()
  })
})

describe('session event normalization', () => {
  it('turns a session log line into the maintenance event its metrics fold: tool results keep their call name and error, failed turns their code', () => {
    const calls = new Map<string, string>()
    const at = Date.parse(NOW)
    // A tool call only records the name its result will need.
    expect(maintenanceEventOf({ type: 'tool/call', time: at, data: { callId: 'c1', name: 'orchestrator_read' } }, calls)).toBeUndefined()
    expect(calls.get('c1')).toBe('orchestrator_read')
    // Its result: the tool name comes from the call, the error text from the message.
    expect(maintenanceEventOf({ type: 'tool/result', time: at, data: { message: { source: { callId: 'c1' }, isError: true,
      content: [{ type: 'text', text: 'INVALID_ARGS: resource is required' }] } } }, calls))
      .toEqual({ at: NOW, kind: 'tool-result', tool: 'orchestrator_read', failure: 'INVALID_ARGS: resource is required' })
    // A successful result carries no failure, and a result whose call was never seen still counts as a tool result.
    expect(maintenanceEventOf({ type: 'tool/result', time: at, data: { message: { source: { callId: 'c2' } } } }, calls)).toEqual({ at: NOW, kind: 'tool-result' })
    // A failed result whose message text is empty: the structured error the host keeps outside the content is used.
    expect(maintenanceEventOf({ type: 'tool/result', time: at, data: { message: { source: { callId: 'c3' }, isError: true, content: [] },
      error: { name: 'ToolError', code: 'INVALID_ARGUMENTS', reason: 'resource is required' } } }, calls))
      .toEqual({ at: NOW, kind: 'tool-result', failure: 'INVALID_ARGUMENTS ToolError resource is required' })
    // An MCP-named tool result is captured like any other tool result (coverage boundary is session-scan, not name matching).
    expect(maintenanceEventOf({ type: 'tool/call', time: at, data: { callId: 'mcp1', name: 'mcp__github__search_code' } }, calls)).toBeUndefined()
    expect(maintenanceEventOf({ type: 'tool/result', time: at, data: { message: { source: { callId: 'mcp1' } } } }, calls))
      .toEqual({ at: NOW, kind: 'tool-result', tool: 'mcp__github__search_code' })
    // A finished compaction is one context compaction; its start/summary parts are not counted as more.
    expect(maintenanceEventOf({ type: 'compaction/end', time: at, data: {} }, calls)).toEqual({ at: NOW, kind: 'compaction' })
    expect(maintenanceEventOf({ type: 'compaction/start', time: at, data: {} }, calls)).toBeUndefined()
    // An end carrying `error` is an unsuccessful attempt: it compacted nothing, so it is not a compaction.
    expect(maintenanceEventOf({ type: 'compaction/end', time: at, data: { error: 'summarizer failed' } }, calls)).toBeUndefined()
    // A tool result the host cut: `meta.truncated` is a boolean, the dropped length is not in the log.
    expect(maintenanceEventOf({ type: 'tool/result', time: at, data: { message: { source: { callId: 'c4' } }, meta: { truncated: true } } }, calls))
      .toEqual({ at: NOW, kind: 'tool-result', trimmed: true })
    expect(maintenanceEventOf({ type: 'tool/result', time: at, data: { message: { source: { callId: 'c4b' } }, meta: { truncated: false } } }, calls))
      .toEqual({ at: NOW, kind: 'tool-result' })
    // A result of the host's `skill` tool is a skill call; the name comes from the <skill_content> wrapper.
    expect(maintenanceEventOf({ type: 'tool/call', time: at, data: { callId: 'c5', name: 'skill' } }, calls)).toBeUndefined()
    expect(maintenanceEventOf({ type: 'tool/result', time: at, data: { message: { source: { callId: 'c5' },
      content: [{ type: 'text', text: '<skill_content name="dsh-superagent-swarm">body</skill_content>' }] } } }, calls))
      .toEqual({ at: NOW, kind: 'tool-result', tool: 'skill', skill: 'dsh-superagent-swarm' })
    // A user-explicit skill invocation: the host injects the skill body as instructions-form context.
    expect(maintenanceEventOf({ type: 'user/message', time: at, data: { source: { kind: 'skill-invocation', name: 'dsh-superagent-swarm', form: 'instructions' } } }, calls))
      .toEqual({ at: NOW, kind: 'skill-call', skill: 'dsh-superagent-swarm' })
    // The skill catalog is a list, not an invocation.
    expect(maintenanceEventOf({ type: 'user/message', time: at, data: { source: { kind: 'skill-catalog' } } }, calls)).toBeUndefined()
    // A failed model turn keeps the persisted LlmFailure (code, status, message).
    expect(maintenanceEventOf({ type: 'turn/end', time: at, data: { reason: { error: { code: 'MALFORMED_RESPONSE', message: 'bad json' } } } }, calls))
      .toEqual({ at: NOW, kind: 'model-turn', failure: 'MALFORMED_RESPONSE bad json' })
    expect(maintenanceEventOf({ type: 'turn/end', time: at, data: { reason: { error: { code: 'ETIMEDOUT', status: 429 } } } }, calls))
      .toEqual({ at: NOW, kind: 'model-turn', failure: 'ETIMEDOUT 429' })
    // Anything else is not a maintenance event, and neither is a turn that ended well.
    expect(maintenanceEventOf({ type: 'user/message', time: at, data: {} }, calls)).toBeUndefined()
    expect(maintenanceEventOf({ type: 'turn/end', time: at, data: { reason: { type: 'completed' } } }, calls)).toBeUndefined()
  })

  it('counts an aborted review turn once, and a finished turn not at all', () => {
    const calls = new Map<string, string>()
    const at = Date.parse(NOW)
    const aborted = maintenanceEventOf({ type: 'turn/end', time: at, data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'parent' } } } }, calls, 'review')
    expect(aborted).toEqual({ at: NOW, kind: 'model-turn', role: 'review', aborted: true })
    expect(eventMetrics([{ ...aborted!, seq: 1 }])).toEqual({ 'reload.reviewTurns': 1 })
    // A turn that finished is no event, and an aborted turn of another role is not a review turn.
    expect(maintenanceEventOf({ type: 'turn/end', time: at, data: { turn: 1, reason: { kind: 'completed' } } }, calls, 'review')).toBeUndefined()
    expect(eventMetrics([{ seq: 2, at: NOW, kind: 'model-turn', role: 'worker', aborted: true }])).toEqual({})
    // Without the reading Session's role the line cannot be attributed: no role, no review count.
    expect(maintenanceEventOf({ type: 'turn/end', time: at, data: { turn: 1, reason: { kind: 'aborted' } } }, calls))
      .toEqual({ at: NOW, kind: 'model-turn', aborted: true })
  })

  it('feeds the normalized events into the same metric mapping', () => {
    const calls = new Map<string, string>()
    const at = Date.parse(NOW)
    const lines = [
      { type: 'tool/call', time: at, data: { callId: 'c1', name: 'orchestrator_read' } },
      { type: 'tool/result', time: at, data: { message: { source: { callId: 'c1' }, isError: true, content: [{ type: 'text', text: 'INVALID_ARGS: resource is required' }] } } },
      { type: 'turn/end', time: at, data: { reason: { error: { code: 'MALFORMED_RESPONSE', message: 'bad json' } } } },
    ]
    const normalized = lines.map(line => maintenanceEventOf(line, calls)).filter(item => item !== undefined)
    expect(eventMetrics(normalized.map((event, index) => ({ ...event, seq: index + 1 })))).toMatchObject({
      'tools.failedCalls': 1, 'tools.paramInvalid': 1, 'models.malformed': 1 })
  })
})

describe('RSI rules', () => {
  it('tax.pressure: proposes for a role at or above the shared pressure share of its prefix limit, and not below it', () => {
    const limit = LIMITS.staticPrefix.orchestrator
    const atPressure = Math.ceil(limit.chars * TAX_PRESSURE)
    const days = [day('2026-12-19', { 'tax.orchestratorChars': atPressure, 'tax.orchestratorBytes': 30_000,
      'tax.workerChars': 1_000, 'tax.workerBytes': 1_000, 'tax.reviewChars': 3_600, 'tax.reviewBytes': 6_000 })]
    const proposals = runRule('tax.pressure', context({ days }))
    expect(proposals.map(item => item.fingerprint)).toEqual(['tax:pressure:orchestrator', 'tax:pressure:review'])
    expect(proposals[0]!.baselineMetrics).toEqual({ 'tax.orchestratorChars': atPressure, 'tax.orchestratorBytes': 30_000 })
    expect(proposals[0]!.expectedDelta).toContain('tax.orchestratorChars 下降')
    expect(proposals[0]!.evidence).toContain('2026-12-19')
    // One character below the share is not pressure.
    const justBelow = [day('2026-12-19', { 'tax.orchestratorChars': atPressure - 1, 'tax.orchestratorBytes': 0 })]
    expect(runRule('tax.pressure', context({ days: justBelow }))).toEqual([])
    const calm = [day('2026-12-19', { 'tax.orchestratorChars': 14_500, 'tax.orchestratorBytes': 19_000, 'tax.workerChars': 7_500,
      'tax.workerBytes': 10_250, 'tax.reviewChars': 1_975, 'tax.reviewBytes': 3_350 })]
    expect(runRule('tax.pressure', context({ days: calm }))).toEqual([])
    // No tax measurement recorded yet: nothing to judge.
    expect(runRule('tax.pressure', context())).toEqual([])
  })

  it('review.returns: needs both the return-rate threshold and a real denominator', () => {
    const high = runRule('review.returns', context({ days: [day('2026-12-19', { 'reviews.returned': 5, 'reviews.passed': 5 })] }))
    expect(high).toHaveLength(1)
    expect(high[0]!.fingerprint).toBe('review:returns')
    expect(high[0]!.baselineMetrics).toEqual({ 'reviews.returned': 5, 'reviews.passed': 5 })
    expect(runRule('review.returns', context({ days: [day('2026-12-19', { 'reviews.returned': 2, 'reviews.passed': 8 })] }))).toEqual([])
    // Every one returned, but only three reviews: below the denominator floor it is noise.
    expect(runRule('review.returns', context({ days: [day('2026-12-19', { 'reviews.returned': 3, 'reviews.passed': 0 })] }))).toEqual([])
  })

  it('probe.recurring: proposes after the same mismatch fingerprint in three rounds, not two, and ignores ok findings', () => {
    const inspections = (severities: ('ok' | 'warn' | 'mismatch')[]) => severities.map((severity, index) =>
      ({ at: `2026-12-19T0${index}:30:00.000Z`, health: severity, findings: [finding('config:lib-ledger', severity)] }))
    const recurring = runRule('probe.recurring', context({ inspections: inspections(['mismatch', 'mismatch', 'mismatch']) }))
    expect(recurring).toHaveLength(1)
    expect(recurring[0]!.fingerprint).toBe('probe:recurring:config:lib-ledger')
    expect(recurring[0]!.evidence).toContain('出现 3 次')
    expect(runRule('probe.recurring', context({ inspections: inspections(['mismatch', 'mismatch']) }))).toEqual([])
    expect(runRule('probe.recurring', context({ inspections: inspections(['mismatch', 'warn', 'ok']) }))).toEqual([])
  })

  it('probe.recurring: drops a fingerprint whose latest round is green, however often it failed before', () => {
    // Newest first, as the Store keeps them: the latest round is ok, three older rounds were mismatch.
    const round = (at: string, severity: 'ok' | 'warn' | 'mismatch') => ({ at, health: severity, findings: [finding('config:lib-ledger', severity)] })
    const inspections = [round('2026-12-19T12:00:00.000Z', 'ok'), round('2026-12-19T11:30:00.000Z', 'mismatch'),
      round('2026-12-19T11:00:00.000Z', 'mismatch'), round('2026-12-19T10:30:00.000Z', 'mismatch')]
    expect(runRule('probe.recurring', context({ inspections }))).toEqual([])
    // The same history with the latest round still mismatch is a recurrence.
    expect(runRule('probe.recurring', context({ inspections: [round('2026-12-19T12:00:00.000Z', 'mismatch'),
      round('2026-12-19T11:30:00.000Z', 'mismatch'), round('2026-12-19T11:00:00.000Z', 'mismatch')] }))).toHaveLength(1)
  })

  it('probe.recurring: ignores a recurrence older than the sliding window', () => {
    const inspections = ['2026-12-10T01:00:00.000Z', '2026-12-10T00:30:00.000Z', '2026-12-10T00:00:00.000Z']
      .map(at => ({ at, health: 'mismatch' as const, findings: [finding('config:lib-ledger', 'mismatch')] }))
    expect(runRule('probe.recurring', context({ inspections }))).toEqual([])
  })

  it('probe.recurring: keeps instance-named fingerprints out, they are aggregated by class elsewhere', () => {
    const inspections = ['2026-12-19T01:00:00.000Z', '2026-12-19T00:30:00.000Z', '2026-12-19T00:00:00.000Z']
      .map(at => ({ at, health: 'mismatch' as const, findings: [finding('session:stale-ticket:t1', 'mismatch')] }))
    expect(runRule('probe.recurring', context({ inspections }))).toEqual([])
  })

  it('followup.backlog: proposes from the shared backlog threshold and not one below it', () => {
    const pooled = (amount: number) => [ticket('pool', { ended: ended(NOW), verification: { state: 'passed', at: NOW },
      followups: Array.from({ length: amount }, (_, index) => `tail ${index}`) })]
    const backlog = runRule('followup.backlog', context({ tickets: pooled(FOLLOWUP_BACKLOG), days: [day('2026-12-19', { 'followup.aggregated': 1 })] }))
    expect(backlog).toHaveLength(1)
    expect(backlog[0]!.baselineMetrics).toEqual({ 'followup.pool': FOLLOWUP_BACKLOG, 'followup.aggregated': 1 })
    expect(runRule('followup.backlog', context({ tickets: pooled(FOLLOWUP_BACKLOG - 1) }))).toEqual([])
  })

  it('eval.unavailable: proposes from a fifth of the received Triggers being unavailable, with enough samples', () => {
    const unavailable = (received: number, failed: number) =>
      runRule('eval.unavailable', context({ days: [day('2026-12-19', { 'triggers.received': received, 'triggers.unavailable': failed })] }))
    expect(unavailable(10, 3)).toHaveLength(1)
    expect(unavailable(10, 3)[0]!.baselineMetrics).toEqual({ 'triggers.unavailable': 3, 'triggers.received': 10 })
    expect(unavailable(100, 10)).toEqual([])
    // Nine triggers is one short of the sample floor, even at 33%.
    expect(unavailable(9, 3)).toEqual([])
  })

  it('outbox.failures: proposes when one reply effect failed three times, not at two', () => {
    const failing = (attempts: number) => runRule('outbox.failures', context({ outbox: [{ key: 'm1', attempts, error: 'boom' }] }))
    expect(failing(3)).toHaveLength(1)
    expect(failing(3)[0]!.baselineMetrics).toEqual({ 'outbox.failed': 1 })
    expect(failing(2)).toEqual([])
    expect(runRule('outbox.failures', context())).toEqual([])
  })

  it('dimension rules: each proposes only over its line, with the measured numbers in its evidence', () => {
    const dimDay = (metrics: Record<string, number>) => [day('2026-12-19', metrics)]
    // 维1 阶段瓶颈：只越一条线也提案，两条都越时说清是哪两段。
    const stage = runRule('stage.bottleneck', context({ days: dimDay({ 'stage.closeLagMin': STAGE_CLOSE_LAG_MIN }) }))
    expect(stage).toHaveLength(1)
    expect(stage[0]!.fingerprint).toBe('stage:bottleneck')
    expect(stage[0]!.hypothesis).toContain('关单')
    expect(stage[0]!.evidence).toContain(`待关单→关单中位 ${STAGE_CLOSE_LAG_MIN} 分钟`)
    expect(runRule('stage.bottleneck', context({ days: dimDay({ 'stage.closeLagMin': STAGE_CLOSE_LAG_MIN - 1 }) }))).toEqual([])
    expect(runRule('stage.bottleneck', context({ days: dimDay({ 'stage.workP90Min': STAGE_WORK_P90_MIN }) }))[0]!.hypothesis).toContain('施工')
    // 维2 返工根因：打回率过线且样本够，点名主导根因；分母不足时不出。
    const rework = runRule('rework.roots', context({ days: dimDay({ 'rework.returned': 5, 'reviews.passed': 5,
      'rework.reviewAuthored': 4, 'rework.unverifiedReady': 1, 'rework.reopened': 2 }) }))
    expect(rework).toHaveLength(1)
    expect(rework[0]!.fingerprint).toBe('rework:roots')
    expect(rework[0]!.evidence).toContain('打回率 50.0%')
    expect(rework[0]!.hypothesis).toContain('review')
    expect(runRule('rework.roots', context({ days: dimDay({ 'rework.returned': 2, 'reviews.passed': 8 }) }))).toEqual([])
    expect(runRule('rework.roots', context({ days: dimDay({ 'rework.returned': 3 }) }))).toEqual([])
    // 维3 蜂群效能：写域冲突、nudge 热点、产出比过低任一条都提案；都正常时不出。
    const swarm = (metrics: Record<string, number>) => runRule('swarm.efficiency', context({ days: dimDay(metrics) }))
    expect(swarm({ 'swarm.writeConflicts': 1 })).toHaveLength(1)
    expect(swarm({ 'swarm.nudges': SWARM_NUDGE_HOTSPOT })).toHaveLength(1)
    expect(swarm({ 'swarm.outputRatio': SWARM_OUTPUT_RATIO - 0.2 })).toHaveLength(1)
    expect(swarm({ 'swarm.nudges': SWARM_NUDGE_HOTSPOT - 1, 'swarm.outputRatio': 0.9 })).toEqual([])
    // 维4 工具摩擦：样本不足不出；过线时点名占比最高的一类。
    const tools = (metrics: Record<string, number>) => runRule('tools.friction', context({ days: dimDay(metrics) }))
    expect(tools({ 'tools.failedCalls': RSI_MIN_SAMPLES - 1, 'tools.paramInvalid': 8 })).toEqual([])
    const friction = tools({ 'tools.failedCalls': RSI_MIN_SAMPLES, 'tools.paramInvalid': 7, 'tools.guardBlocked': 3 })
    expect(friction).toHaveLength(1)
    expect(friction[0]!.fingerprint).toBe('tools:friction')
    expect(friction[0]!.hypothesis).toContain('参数校验')
    expect(friction[0]!.evidence).toContain('70.0%')
    expect(tools({ 'tools.failedCalls': RSI_MIN_SAMPLES })).toEqual([])
    // 维5 上下文健康：轮次中位或 compaction 数任一越线。
    const economy = (metrics: Record<string, number>) => runRule('context.economy', context({ days: dimDay(metrics) }))
    expect(economy({ 'context.assignmentsMedian': CONTEXT_ASSIGNMENTS_MEDIAN })).toHaveLength(1)
    expect(economy({ 'context.compactions': CONTEXT_COMPACTIONS })).toHaveLength(1)
    expect(economy({ 'context.assignmentsMedian': CONTEXT_ASSIGNMENTS_MEDIAN - 1, 'context.compactions': CONTEXT_COMPACTIONS - 1 })).toEqual([])
    // 维6 模型稳定性：失败报告过样本下限且错误占比过线才算，一次通过数写进证据。
    const models = (metrics: Record<string, number>) => runRule('models.stability', context({ days: dimDay(metrics) }))
    expect(models({ 'models.failedReports': RSI_MIN_SAMPLES - 1, 'models.malformed': 9 })).toEqual([])
    const stability = models({ 'models.failedReports': RSI_MIN_SAMPLES, 'models.malformed': 4, 'models.timeouts': 1, 'models.firstPass': 2 })
    expect(stability).toHaveLength(1)
    expect(stability[0]!.fingerprint).toBe('models:stability')
    expect(stability[0]!.evidence).toContain('一次通过 2')
    expect(models({ 'models.failedReports': RSI_MIN_SAMPLES, 'models.malformed': 1 })).toEqual([])
    // 每条规则的指纹都是类级的：没有实例 id。
    for (const rule of RSI_RULES) for (const output of rule.run(context({ days: dimDay({ 'stage.closeLagMin': 999, 'stage.workP90Min': 999,
      'rework.returned': 99, 'reviews.passed': 1, 'swarm.writeConflicts': 9, 'swarm.nudges': 9, 'swarm.outputRatio': 0.1,
      'tools.failedCalls': 99, 'tools.paramInvalid': 99, 'context.assignmentsMedian': 9, 'context.compactions': 9,
      'models.failedReports': 99, 'models.malformed': 99 }) })))
      expect(output.fingerprint).not.toMatch(/t\d{4,}|[0-9a-f]{8}-[0-9a-f]{4}/)
  })
})

describe('RSI proposals', () => {
  it('stores the contract view only, dispatches idempotently, links a ticket, and dismisses with a 14-day cool-down', () => {
    const { rsi, relayed } = rsiOf(() => NOW)
    const stored = rsi.add(proposal())!
    expect(Object.keys(stored).sort()).toEqual(['baselineMetrics', 'createdAt', 'evidence', 'expectedDelta', 'fingerprint', 'hypothesis', 'proposalId', 'risk',
      'status', 'target'].sort())
    expect(rsi.dispatch('p1')).toMatchObject({ status: 'sent' })
    expect(rsi.dispatch('p1')).toMatchObject({ status: 'sent' })
    // A replay of the dispatch carries the same request id and sends nothing a second time.
    expect(relayed).toHaveLength(1)
    expect(relayed[0]).toContain('rsi-proposal:p1')
    // Linking the change's ticket after the send records it without a second relay.
    expect(rsi.dispatch('p1', 't-linked')).toMatchObject({ status: 'sent', ticketId: 't-linked' })
    expect(relayed).toHaveLength(1)
    expect(rsi.dismiss('p1')).toMatchObject({ status: 'dismissed' })
    expect(store.get(KV.maintenance.proposalCooldown('fp-1'))).toMatchObject({ reason: 'dismissed', until: '2027-01-02T12:00:00.000Z' })
    // A dismissed fingerprint is not proposed again inside the cool-down.
    expect(rsi.add(proposal({ proposalId: 'p2' }))).toBeUndefined()
    expect(rsi.dispatch('unknown')).toBeUndefined()
  })

  it('generates a proposal once per fingerprint, and again only after a dismissal\'s cool-down', async () => {
    let clock = NOW
    const { rsi } = rsiOf(() => clock)
    store.maintenance.metrics.save(day('2026-12-19', { 'tax.orchestratorChars': 27_000, 'tax.orchestratorBytes': 30_000 }))
    const drafts = () => rsi.list().filter(item => item.fingerprint === 'tax:pressure:orchestrator')
    await rsi.evaluate()
    expect(drafts()).toHaveLength(1)
    await rsi.evaluate()
    // A second round finds the same fingerprint live and proposes nothing new.
    expect(drafts()).toHaveLength(1)
    rsi.dismiss(drafts()[0]!.proposalId)
    await rsi.evaluate()
    expect(drafts()).toHaveLength(1)
    clock = '2027-01-03T12:00:00.000Z'
    await rsi.evaluate()
    expect(drafts().map(item => item.status).sort()).toEqual(['dismissed', 'draft'])
    expect(new Set(drafts().map(item => item.proposalId)).size).toBe(2)
  })

  it('verifies a gain once the linked ticket completed and the window improved without a regression', async () => {
    store.tickets.save(ticket('done', { ended: ended('2026-12-01T00:00:00.000Z') }))
    // The baseline window (11-25..11-30) is fully collected: one row per day, with collection running before it.
    rowsOf('2026-11-24', '2026-11-30', (date): Record<string, number> => date === '2026-11-30' ? { 'tickets.completed': 10, 'reviews.returned': 4 } : {})
    store.maintenance.metrics.save(day('2026-12-02', { 'tickets.completed': 12, 'reviews.returned': 2 }))
    // The post window (12-02..12-07) is collected as well: only 12-02 carries the readings.
    rowsOf('2026-12-03', '2026-12-07')
    const { rsi, relayed } = rsiOf(() => NOW)
    rsi.add(proposal({ baselineMetrics: { 'tickets.completed': 10, 'reviews.returned': 4 } }))
    rsi.dispatch('p1', 'done')
    expect((await rsi.evaluate()).find(item => item.proposalId === 'p1')).toMatchObject({ status: 'verified_gain',
      postMetrics: { 'tickets.completed': 12, 'reviews.returned': 2 } })
    expect(relayed.filter(item => item.startsWith('rsi-regress:p1'))).toEqual([])
  })

  it('marks a regression and pushes one alert when a metric moved the wrong way', async () => {
    store.tickets.save(ticket('done', { ended: ended('2026-12-01T00:00:00.000Z') }))
    // A baseline reading of the gauge: one row in the baseline window is enough for a gauge.
    rowsOf('2026-11-24', '2026-11-30', (date): Record<string, number> => date === '2026-11-30' ? { 'tax.workerChars': 10_000 } : {})
    store.maintenance.metrics.save(day('2026-12-02', { 'tax.workerChars': 12_000 }))
    const { rsi, relayed } = rsiOf(() => NOW)
    rsi.add(proposal({ baselineMetrics: { 'tax.workerChars': 10_000 } }))
    rsi.dispatch('p1', 'done')
    const verified = (await rsi.evaluate()).find(item => item.proposalId === 'p1')
    expect(verified).toMatchObject({ status: 'verified_regress', postMetrics: { 'tax.workerChars': 12_000 } })
    const alerts = relayed.filter(item => item.startsWith('rsi-regress:p1'))
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toContain('tax.workerChars 10000 → 12000')
    // The verdict is final: another round neither re-judges nor re-alerts.
    await rsi.evaluate()
    expect(relayed.filter(item => item.startsWith('rsi-regress:p1'))).toHaveLength(1)
  })

  it('projects the same gauge value for the panel and for the posterior comparison', async () => {
    store.tickets.save(ticket('done', { ended: ended('2026-12-01T00:00:00.000Z') }))
    // An unclassified metric pair keeps the seven-day default window, which is the panel's own projection range here.
    // The baseline rows carry the gauge's earlier level but no count, so the panel's count is the post window's sum.
    // The count was recorded before the panel's 30-day window and then went quiet: inside the baseline window it is a
    // measured 0, and the panel still sums only the post rows (so both readings agree).
    store.maintenance.metrics.save(day('2026-11-18', { 'tickets.completed': 1 }))
    rowsOf('2026-11-24', '2026-11-30', (date): Record<string, number> => date === '2026-11-30' ? { 'followup.pool': 10 } : {})
    // The post window (12-02..12-07) is collected as well; the two readings below land on their days.
    rowsOf('2026-12-02', '2026-12-07')
    store.maintenance.metrics.save(day('2026-12-02', { 'followup.pool': 9, 'tickets.completed': 2 }))
    store.maintenance.metrics.save(day('2026-12-05', { 'followup.pool': 8, 'tickets.completed': 3 }))
    const { rsi } = rsiOf(() => NOW)
    rsi.add(proposal({ baselineMetrics: { 'followup.pool': 10, 'tickets.completed': 1 } }))
    rsi.dispatch('p1', 'done')
    const verified = (await rsi.evaluate()).find(item => item.proposalId === 'p1')!
    const panel = telemetryView(store.maintenance.metrics.list(), Date.parse(NOW)).window30
    // Both windows hold the same days here: the gauge is the latest day, the count is the sum, on both sides.
    expect(verified.postMetrics).toEqual({ 'followup.pool': 8, 'tickets.completed': 5 })
    expect(panel['followup.pool']).toBe(verified.postMetrics!['followup.pool'])
    expect(panel['tickets.completed']).toBe(verified.postMetrics!['tickets.completed'])
  })

  it('keeps a dispatched proposal open until the seven-day observation window after landing elapses', async () => {
    let clock = '2026-12-01T00:00:00.000Z'
    // The change landed: the window starts at the completed ticket, as it does for every verified proposal.
    store.tickets.save(ticket('done', { ended: ended('2026-12-01T00:00:00.000Z') }))
    rowsOf('2026-11-24', '2026-11-30', () => ({ 'tickets.completed': 1 }))
    // The post window (12-02..12-07) is collected as well: only 12-03 carries the reading.
    rowsOf('2026-12-02', '2026-12-07')
    store.maintenance.metrics.save(day('2026-12-03', { 'tickets.completed': 20 }))
    const { rsi } = rsiOf(() => clock)
    rsi.add(proposal({ baselineMetrics: { 'tickets.completed': 10 } }))
    rsi.dispatch('p1', 'done')
    clock = '2026-12-07T12:00:00.000Z'
    expect((await rsi.evaluate()).find(item => item.proposalId === 'p1')).toMatchObject({ status: 'sent' })
    clock = '2026-12-08T00:00:01.000Z'
    expect((await rsi.evaluate()).find(item => item.proposalId === 'p1')).toMatchObject({ status: 'verified_gain', postMetrics: { 'tickets.completed': 20 } })
  })

  it('evaluates once a day, once per completed-ticket batch, or on demand, and not otherwise', async () => {
    let clock = NOW
    const { rsi } = rsiOf(() => clock)
    store.maintenance.metrics.save(day('2026-12-19', { 'tax.orchestratorChars': 27_000, 'tax.orchestratorBytes': 30_000 }))
    // First pass: nothing was evaluated yet, so the daily tick runs it.
    expect((await rsi.due())?.map(item => item.fingerprint)).toContain('tax:pressure:orchestrator')
    expect(await rsi.due()).toBeUndefined()
    for (let index = 0; index < RSI_BATCH_SIZE; index++) store.tickets.save(ticket(`c${index}`, { ended: ended(NOW) }))
    expect(await rsi.due()).not.toBeUndefined()
    expect(await rsi.due()).toBeUndefined()
    expect(store.get(KV.maintenance.evaluation)).toMatchObject({ completed: RSI_BATCH_SIZE })
    // A configured batch size is what the next round waits for.
    const { rsi: small } = rsiOf(() => clock, 3)
    for (let index = 0; index < 3; index++) store.tickets.save(ticket(`s${index}`, { ended: ended(NOW) }))
    expect(await small.due()).not.toBeUndefined()
    expect(await small.due()).toBeUndefined()
    // A manual evaluation resets the cadence, so the next pass does not run it again.
    for (let index = 0; index < RSI_BATCH_SIZE; index++) store.tickets.save(ticket(`m${index}`, { ended: ended(NOW) }))
    await rsi.evaluate()
    expect(await rsi.due()).toBeUndefined()
    // The next day the daily tick runs it again even with no new completed ticket.
    clock = '2026-12-20T00:00:01.000Z'
    expect(await rsi.due()).not.toBeUndefined()
  })
})
