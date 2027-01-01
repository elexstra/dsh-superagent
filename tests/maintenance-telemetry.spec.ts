/**
 * The runtime performance and static-surface telemetry (dimension 7): the day's rolling maintenance-round
 * distribution (P50 / P90 / sample count), the latest round's stage timings, process / storage / reload readings,
 * and the zero-call tool and skill surface. Everything runs on a real Store in a temporary directory with injected
 * clocks and readings, so nothing here waits for a queue of real rounds or reads the machine's own profile.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { KV, type MaintenancePerf } from '../src/kv.ts'
import { Store } from '../src/app/store.ts'
import type { PrefixMeasure, PrefixRole } from '../src/app/tax.ts'
import { dailyMetrics, METRICS, recordMetrics, recordRoundPerf, slowestStageOf, type MaintenanceEvent, type MetricSpec } from '../src/maintenance/telemetry.ts'
import { ARCH_ROUND_MS, PERF_ROUND_MIN_SAMPLES, PERF_ROUND_P90_MS, PERF_ROUND_SAMPLES_MAX, SURFACE_TOP,
  SURFACE_ZERO_CALL_DAYS, SWARM_RECLAIMS_HOTSPOT } from '../src/maintenance/thresholds.ts'

const NOW = '2026-12-23T12:00:00.000Z'
const DAY = 86_400_000
const at = (iso: string): Date => new Date(iso)
const plusDays = (days: number): Date => new Date(Date.parse(NOW) + days * DAY)

let directory: string
let store: Store
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'dsh-superagent-telemetry-')); store = new Store(join(directory, 'orchestrator.sqlite')) })
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })

const size = { chars: 1, bytes: 2 }
/** A prefix measurement with the injected names the surface reading judges (chars/bytes are not what this test reads). */
const measured = (roles: Partial<Record<PrefixRole, { tools?: string[]; skills?: string[] }>> = {}): Record<PrefixRole, PrefixMeasure> => {
  const role = (name: PrefixRole): PrefixMeasure => ({ chars: 10, bytes: 12, skills: size, tools: size, prompts: size,
    toolNames: roles[name]?.tools ?? [], skillNames: roles[name]?.skills ?? [] })
  return { orchestrator: role('orchestrator'), worker: role('worker'), review: role('review') }
}
const result = (seq: number, tool: string, time: string): MaintenanceEvent => ({ seq, at: time, kind: 'tool-result', tool })
const skill = (seq: number, name: string, time: string): MaintenanceEvent => ({ seq, at: time, kind: 'skill-call', skill: name })

describe('maintenance round distribution and stage attribution', () => {
  it('writes the sample count and the P50 from one sample, and the P90 only once enough samples exist', async () => {
    const rounds = Array.from({ length: PERF_ROUND_MIN_SAMPLES - 1 }, (_, index) => 100 * (index + 1))
    const fewer = await dailyMetrics(store, at(NOW), { tickets: [], perf: { roundsMs: rounds } })
    expect(fewer.metrics['perf.roundSamples']).toBe(PERF_ROUND_MIN_SAMPLES - 1)
    expect(fewer.metrics['perf.roundP50Ms']).toBe(rounds[Math.floor((rounds.length - 1) / 2)])
    expect(fewer.metrics['perf.roundP90Ms']).toBeUndefined()
    const enough = await dailyMetrics(store, at(NOW), { tickets: [], perf: { roundsMs: [...rounds, 900] } })
    expect(enough.metrics['perf.roundSamples']).toBe(PERF_ROUND_MIN_SAMPLES)
    expect(enough.metrics['perf.roundP90Ms']).toBe(900)
    // One sample is already a reading: P50 present, P90 absent.
    const single = await dailyMetrics(store, at(NOW), { tickets: [], perf: { roundsMs: [50] } })
    expect(single.metrics['perf.roundSamples']).toBe(1)
    expect(single.metrics['perf.roundP50Ms']).toBe(50)
    expect(single.metrics['perf.roundP90Ms']).toBeUndefined()
  })

  it('reads the day record from KV when no rounds are injected, and ignores another day\'s record', async () => {
    recordRoundPerf(store, at(NOW), { durationMs: 120, stages: { inspectProbesMs: 40, archScanMs: 55, metricsMs: 20, rsiCycleMs: 5 } })
    const row = await dailyMetrics(store, at(NOW), { tickets: [] })
    expect(row.metrics['perf.roundSamples']).toBe(1)
    expect(row.metrics['perf.roundP50Ms']).toBe(120)
    // The stage timings of the latest round are the attribution: heptest stage has its own metric and the slowest is named.
    expect(row.metrics['perf.inspectProbesMs']).toBe(40)
    expect(row.metrics['perf.archScanMs']).toBe(55)
    expect(row.metrics['perf.metricsMs']).toBe(20)
    expect(row.metrics['perf.rsiCycleMs']).toBe(5)
    expect(store.get<{ slowestStage?: string }>(KV.maintenance.perf)!.slowestStage).toBe('archScanMs')
    // Tomorrow the same stored record belongs to yesterday: no sample, no stage reading.
    const tomorrow = await dailyMetrics(store, plusDays(1), { tickets: [] })
    expect(tomorrow.metrics['perf.roundSamples']).toBeUndefined()
    expect(tomorrow.metrics['perf.roundP50Ms']).toBeUndefined()
    expect(tomorrow.metrics['perf.archScanMs']).toBeUndefined()
  })

  it('appends samples across rounds, caps the day, resets on a new day and keeps the latest stages', async () => {
    recordRoundPerf(store, at(NOW), { durationMs: 100.4, stages: { inspectProbesMs: 10, metricsMs: 30 } })
    recordRoundPerf(store, at(NOW), { durationMs: 200.6 })
    const kept = store.get<MaintenancePerf>(KV.maintenance.perf)!
    expect(kept.date).toBe('2026-12-23')
    expect(kept.rounds).toEqual([100, 201])
    // A round without stage timings keeps the previous round's attribution instead of clearing it.
    expect(kept.stages).toEqual({ inspectProbesMs: 10, metricsMs: 30 })
    expect(kept.slowestStage).toBe('metricsMs')
    // The next day starts a fresh distribution and drops yesterday's attribution.
    recordRoundPerf(store, plusDays(1), { durationMs: 300 })
    const next = store.get<{ date: string; rounds: number[]; stages?: unknown }>(KV.maintenance.perf)!
    expect(next.date).toBe('2026-12-24')
    expect(next.rounds).toEqual([300])
    expect(next.stages).toBeUndefined()
    // The sample list is bounded: more rounds never grow the record without bound.
    for (let index = 0; index < PERF_ROUND_SAMPLES_MAX + 10; index++) recordRoundPerf(store, plusDays(2), { durationMs: index })
    expect(store.get<{ rounds: number[] }>(KV.maintenance.perf)!.rounds.length).toBe(PERF_ROUND_SAMPLES_MAX)
  })

  it('keeps the last archScanMs on non-scan rounds but attributes slowestStage from this round only', async () => {
    recordRoundPerf(store, at(NOW), { durationMs: 120, stages: { inspectProbesMs: 40, archScanMs: 55, metricsMs: 20, rsiCycleMs: 5 } })
    // A later round measured no arch scan; it must not erase the last scan reading or let it win slowestStage.
    recordRoundPerf(store, at(NOW), { durationMs: 200, stages: { inspectProbesMs: 10, metricsMs: 30, rsiCycleMs: 150 } })
    const kept = store.get<MaintenancePerf>(KV.maintenance.perf)!
    expect(kept.stages).toEqual({ inspectProbesMs: 10, metricsMs: 30, rsiCycleMs: 150, archScanMs: 55 })
    expect(kept.slowestStage).toBe('rsiCycleMs')
    const row = await dailyMetrics(store, at(NOW), { tickets: [] })
    expect(row.metrics['perf.archScanMs']).toBe(55)
    expect(row.metrics['perf.inspectProbesMs']).toBe(10)
    expect(row.metrics['perf.metricsMs']).toBe(30)
    expect(row.metrics['perf.rsiCycleMs']).toBe(150)
  })

  it('does not carry archScanMs across a new day', async () => {
    recordRoundPerf(store, at(NOW), { durationMs: 120, stages: { inspectProbesMs: 40, archScanMs: 55, metricsMs: 20, rsiCycleMs: 5 } })
    recordRoundPerf(store, plusDays(1), { durationMs: 200, stages: { inspectProbesMs: 10, metricsMs: 30, rsiCycleMs: 150 } })
    const next = store.get<MaintenancePerf>(KV.maintenance.perf)!
    expect(next.date).toBe('2026-12-24')
    expect(next.stages).toEqual({ inspectProbesMs: 10, metricsMs: 30, rsiCycleMs: 150 })
    expect(next.slowestStage).toBe('rsiCycleMs')
  })

  it('reports archScanMs on the scan round when the arch scan runs during recordMetrics', async () => {
    const stages: { archScanMs?: number } = {}
    const files = {
      read: async (path: string) => path.endsWith('a.ts') ? 'export const a = 1\n' : undefined,
      list: async () => ['v/src/a.ts'],
      size: async () => 20,
    }
    const row = await recordMetrics(store, at(NOW), {
      arch: { sourceDir: 'v/src', files, lagSamples: [], now: at(NOW), onScanMs: (ms: number) => { stages.archScanMs = ms } },
      perf: { stages },
    })
    expect(stages.archScanMs).toBeTypeOf('number')
    expect(stages.archScanMs).toBeGreaterThanOrEqual(0)
    // Same convention as perfMetrics: a positive reading is written; a sub-ms zero is omitted.
    const rounded = Math.round(stages.archScanMs!)
    if (rounded > 0) expect(row.metrics['perf.archScanMs']).toBe(rounded)
    else expect(row.metrics['perf.archScanMs']).toBeUndefined()
  })

  it('keeps archScanMs visible on a non-scan round when a live stages object is passed', async () => {
    store.set(KV.maintenance.perf, { date: '2026-12-23', rounds: [100], stages: { inspectProbesMs: 10, archScanMs: 55, metricsMs: 20, rsiCycleMs: 5 } })
    // Non-scan round: no arch scan, but the service passes the live stages ref (without archScanMs).
    const stages = { inspectProbesMs: 12, metricsMs: 25, rsiCycleMs: 8 }
    const row = await recordMetrics(store, at(NOW), { perf: { stages } })
    expect(row.metrics['perf.archScanMs']).toBe(55)
    expect(row.metrics['perf.inspectProbesMs']).toBe(12)
  })

  it('names the slowest stage, keeping the fixed stage order on a tie', () => {
    expect(slowestStageOf({ inspectProbesMs: 10, archScanMs: 50, metricsMs: 20, rsiCycleMs: 5 })).toBe('archScanMs')
    expect(slowestStageOf({ inspectProbesMs: 50, rsiCycleMs: 50 })).toBe('inspectProbesMs')
    expect(slowestStageOf({})).toBeUndefined()
  })

  it('keeps PERF_ROUND_P90_MS at or below the historical maintenance round line', () => {
    expect(PERF_ROUND_P90_MS).toBeLessThanOrEqual(ARCH_ROUND_MS)
    expect(PERF_ROUND_MIN_SAMPLES).toBeGreaterThan(1)
    expect(SWARM_RECLAIMS_HOTSPOT).toBeGreaterThan(0)
  })
})

describe('process, storage and reload readings', () => {
  it('writes rss / heap / db / reload only when perf is given, rounding MB to one decimal', async () => {
    const bare = await dailyMetrics(store, at(NOW), { tickets: [] })
    expect(Object.keys(bare.metrics).filter(key => key.startsWith('perf.'))).toEqual([])
    const row = await dailyMetrics(store, at(NOW), { tickets: [], perf: { rssMb: 128.44, heapUsedMb: 64.26, dbSizeMb: 12.34, reloadMs: 345.6 } })
    expect(row.metrics['perf.rssMb']).toBe(128.4)
    expect(row.metrics['perf.heapUsedMb']).toBe(64.3)
    expect(row.metrics['perf.dbSizeMb']).toBe(12.3)
    expect(row.metrics['perf.reloadMs']).toBe(346)
  })

  it('samples the process memory by default once perf is given, and reads a same-day reload record from KV', async () => {
    store.set(KV.maintenance.reload, { at: NOW, ms: 480.4 })
    const row = await dailyMetrics(store, at(NOW), { tickets: [], perf: {} })
    expect(row.metrics['perf.rssMb']).toBeGreaterThan(0)
    expect(row.metrics['perf.heapUsedMb']).toBeGreaterThan(0)
    expect(row.metrics['perf.dbSizeMb']).toBeUndefined()
    expect(row.metrics['perf.reloadMs']).toBe(480)
    // A reload recorded on an earlier day is not reported again today.
    store.set(KV.maintenance.reload, { at: plusDays(-1).toISOString(), ms: 900 })
    const next = await dailyMetrics(store, plusDays(1), { tickets: [], perf: { reloadMs: 77 } })
    expect(next.metrics['perf.reloadMs']).toBe(77)
    const stale = await dailyMetrics(store, plusDays(1), { tickets: [], perf: {} })
    expect(stale.metrics['perf.reloadMs']).toBeUndefined()
  })
})

describe('static surface: tools and skills the event stream never calls', () => {
  const measure = (): Record<PrefixRole, PrefixMeasure> => measured({
    orchestrator: { tools: ['cold-tool', 'hot-tool'], skills: ['cold-skill', 'hot-skill'] },
    worker: { tools: ['cold-tool', 'hot-tool'], skills: ['cold-skill', 'hot-skill'] },
    review: { tools: ['hot-tool'] },
  })

  it('counts the injected names with no call in the window and stores the Top names in KV', async () => {
    const earlier = new Date(Date.parse(NOW) - 2 * DAY).toISOString()
    const events = [result(1, 'hot-tool', NOW), skill(2, 'hot-skill', NOW), result(9, 'hot-tool', earlier)]
    const row = await dailyMetrics(store, at(NOW), { tickets: [], tax: measure, events })
    expect(row.metrics['surface.zeroCallTools']).toBe(1)
    expect(row.metrics['surface.zeroCallSkills']).toBe(1)
    const surface = store.get<{ windowDays: number; tools: number; skills: number; zeroCallTools: string[]; zeroCallSkills: string[]; at: string; coverageInsufficient?: boolean; coverageNote?: string }>(KV.maintenance.surface)!
    expect(surface.windowDays).toBe(SURFACE_ZERO_CALL_DAYS)
    expect(surface.tools).toBe(2)
    expect(surface.skills).toBe(2)
    expect(surface.zeroCallTools).toEqual(['cold-tool'])
    expect(surface.zeroCallSkills).toEqual(['cold-skill'])
    expect(surface.at).toBe(NOW)
    expect(surface.coverageInsufficient).toBe(false)
    expect(surface.coverageNote).toContain('可能漏计 MCP 或离线 session 调用')
  })

  it('treats a call inside the window as used and one older than the window as unused', async () => {
    const recent = new Date(Date.parse(NOW) - (SURFACE_ZERO_CALL_DAYS - 1) * DAY).toISOString()
    const expired = new Date(Date.parse(NOW) - (SURFACE_ZERO_CALL_DAYS + 1) * DAY).toISOString()
    const row = await dailyMetrics(store, at(NOW), { tickets: [], tax: measure,
      events: [result(1, 'hot-tool', recent), skill(2, 'hot-skill', expired)] })
    // hot-tool was called inside the window; hot-skill's only call is older than it.
    expect(row.metrics['surface.zeroCallTools']).toBe(1)
    expect(row.metrics['surface.zeroCallSkills']).toBe(2)
    expect(store.get<{ zeroCallSkills: string[] }>(KV.maintenance.surface)!.zeroCallSkills.sort()).toEqual(['cold-skill', 'hot-skill'])
  })

  it('keeps only the heaviest Top names and counts every cold one', async () => {
    const tools = Array.from({ length: SURFACE_TOP + 3 }, (_, index) => `cold-${String(index).padStart(2, '0')}`)
    const earlier = new Date(Date.parse(NOW) - 2 * DAY).toISOString()
    const events = [result(1, 'other-tool', NOW), result(2, 'other-tool', earlier)]
    const row = await dailyMetrics(store, at(NOW), { tickets: [], tax: () => measured({ orchestrator: { tools } }), events })
    expect(row.metrics['surface.zeroCallTools']).toBe(SURFACE_TOP + 3)
    const surface = store.get<{ zeroCallTools: string[]; tools: number; coverageInsufficient?: boolean }>(KV.maintenance.surface)!
    expect(surface.tools).toBe(SURFACE_TOP + 3)
    expect(surface.zeroCallTools).toEqual(tools.slice(0, SURFACE_TOP))
    expect(surface.coverageInsufficient).toBe(false)
  })

  it('writes no surface reading without an event source or without names', async () => {
    const noEvents = await dailyMetrics(store, at(NOW), { tickets: [], tax: measure })
    expect(noEvents.metrics['surface.zeroCallTools']).toBeUndefined()
    expect(store.get(KV.maintenance.surface)).toBeUndefined()
    const noNames = await dailyMetrics(store, at(NOW), { tickets: [], tax: () => measured(), events: [] })
    expect(noNames.metrics['surface.zeroCallTools']).toBeUndefined()
    expect(store.get(KV.maintenance.surface)).toBeUndefined()
  })

  it('folds the same stream idempotently and clears the keys once everything is called', async () => {
    const earlier = new Date(Date.parse(NOW) - 2 * DAY).toISOString()
    const events = [result(1, 'hot-tool', NOW), skill(2, 'hot-skill', NOW), result(90, 'hot-tool', earlier)]
    const first = await recordMetrics(store, at(NOW), { tax: measure, events })
    expect(first.metrics['surface.zeroCallTools']).toBe(1)
    expect(first.metrics['surface.zeroCallSkills']).toBe(1)
    // The same stream again moves nothing: the last-call times are a maximum, not a count.
    const second = await recordMetrics(store, at(NOW), { tax: measure, events })
    expect(second.metrics['surface.zeroCallTools']).toBe(1)
    expect(store.get<{ tools: Record<string, string> }>(KV.maintenance.surfaceCalls)!.tools['hot-tool']).toBe(NOW)
    // Calling the two cold names today makes the day's fresh reading empty: the keys are cleared, never stale.
    const third = await recordMetrics(store, at(NOW), { tax: measure,
      events: [...events, result(3, 'cold-tool', NOW), skill(4, 'cold-skill', NOW)] })
    expect(third.metrics['surface.zeroCallTools']).toBeUndefined()
    expect(third.metrics['surface.zeroCallSkills']).toBeUndefined()
    expect(store.get<{ zeroCallTools: string[]; zeroCallSkills: string[] }>(KV.maintenance.surface)!.zeroCallTools).toEqual([])
  })

  it('withholds zero-call metrics on first baseline when event coverage is under 1 day (insufficient baseline)', async () => {
    // First establishment (no stored surfaceCalls) + events span 0ms => coverage insufficient.
    const events = [result(1, 'hot-tool', NOW), skill(2, 'hot-skill', NOW)]
    const row = await dailyMetrics(store, at(NOW), { tickets: [], tax: measure, events })
    expect(row.metrics['surface.zeroCallTools']).toBeUndefined()
    expect(row.metrics['surface.zeroCallSkills']).toBeUndefined()
    const surface = store.get<{ coverageInsufficient?: boolean; coverageNote?: string; zeroCallTools: string[] }>(KV.maintenance.surface)!
    expect(surface.coverageInsufficient).toBe(true)
    expect(surface.coverageNote).toContain('覆盖不足')
    expect(surface.coverageNote).toContain('MCP')
    // But the last-call table is still accumulated for future rounds.
    const calls = store.get<{ tools: Record<string, string> }>(KV.maintenance.surfaceCalls)!
    expect(calls.tools['hot-tool']).toBe(NOW)
    // Once baseline exists and coverage is sufficient, zero-call becomes reportable.
    const later = new Date(Date.parse(NOW) + 2 * DAY).toISOString()
    const row2 = await dailyMetrics(store, new Date(later), { tickets: [], tax: measure,
      events: [...events, result(3, 'hot-tool', later)] })
    expect(row2.metrics['surface.zeroCallTools']).toBe(1)
    expect(store.get<{ coverageInsufficient?: boolean }>(KV.maintenance.surface)!.coverageInsufficient).toBe(false)
  })
})

describe('metric table entries (dimension 7)', () => {
  it('defines every perf.* and surface.* metric with a kind, a direction and dimension 7', () => {
    const table = METRICS as Record<string, MetricSpec>
    const names = Object.keys(table).filter(key => key.startsWith('perf.') || key.startsWith('surface.')).sort()
    expect(names).toEqual(['perf.archScanMs', 'perf.dbSizeMb', 'perf.heapUsedMb', 'perf.inspectProbesMs', 'perf.metricsMs',
      'perf.reloadMs', 'perf.roundP50Ms', 'perf.roundP90Ms', 'perf.roundSamples', 'perf.rsiCycleMs', 'perf.rssMb',
      'surface.zeroCallSkills', 'surface.zeroCallTools'])
    for (const name of names) {
      expect(table[name]!.dimension, name).toBe(7)
      expect(['count', 'gauge'], name).toContain(table[name]!.kind)
      // Durations, occupancy and cold counts are lower-is-better; the sample count is neutral.
      if (name === 'perf.roundSamples') expect(table[name]!.direction, name).toBeUndefined()
      else expect(table[name]!.direction, name).toBe('lower')
    }
  })

  it('registers the four subtraction metrics under dimension 7 with the lower direction', () => {
    const table = METRICS as Record<string, MetricSpec>
    for (const name of ['arch.deadExports', 'arch.orphanFiles', 'arch.unusedBundles', 'arch.netLineDelta']) {
      expect(table[name], name).toMatchObject({ kind: 'gauge', direction: 'lower', dimension: 7 })
    }
  })
})
