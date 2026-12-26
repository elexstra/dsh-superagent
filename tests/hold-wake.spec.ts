/**
 * hold 自愈（工单 fae67d38，hold-wake）：结构化 hold 的纯判定、dead-hold 探针的四类判定、维修桥接的自动解冻
 * 幂等 / 冷却 / 第三次升级，以及 DshExecutor 在重载、前置结案与计划到期时的续接唤醒。
 *
 * 前三组只用 Store 与注入的时钟，端到端一组用 fixture 宿主真正启动 Runtime（与 `swarm-resume.spec.ts` 同一做法）。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'
import { KV } from '../src/kv.ts'
import { Store } from '../src/app/store.ts'
import type { MaintenanceProbeFinding } from '../src/app/views/maintenance.ts'
import { holdReleaseStreak, judgeHold, releasedHold, ticketIdMatches, watchedTickets, HOLD_WAKE_LIMIT, HOLD_WAKE_WINDOW_MS,
  type HoldJudgement, type Ticket } from '../src/core/index.ts'
import { inspect, type InspectorDeps } from '../src/maintenance/inspector.ts'
import { RepairBridge } from '../src/maintenance/repair-bridge.ts'

const NOW_MS = Date.parse('2026-12-19T12:00:00.000Z')
const NOW = new Date(NOW_MS).toISOString()
const ago = (minutes: number): string => new Date(NOW_MS - minutes * 60_000).toISOString()
const MINUTE = 60_000

/** A minimal open ticket, as the core reads it: only the fields a hold judgement touches are meaningful. */
const ticket = (id: string, extra: Partial<Ticket> = {}): Ticket => ({ id, title: id, decisionId: 'd', channels: [], assignments: [], inputs: [],
  undelivered: [], createdAt: NOW, updatedAt: NOW, origin: { triggerId: 'e1', triggerIds: ['e1'] },
  mandate: { strength: 'explicit', policyVersion: 'v', basis: { via: 'listed' }, actor: { source: 'feishu', id: 'ou_a' }, scope: '' }, ...extra })
/**
 * A hold carrying `sinceAt`, the start of its continuous stretch: the core field the long-hold thresholds time from.
 */
const heldSince = (sinceAt: string, hold: NonNullable<Ticket['hold']>): NonNullable<Ticket['hold']> => ({ ...hold, sinceAt })

describe('hold judgement', () => {
  it('wakes a waiting_workers hold when no executor Session is alive and it stayed silent', () => {
    const held = ticket('w1', { hold: { at: ago(40), reason: '等执行体跑完', kind: 'waiting_workers' }, updatedAt: ago(40) })
    const judge = (extra: Partial<HoldJudgement> = {}) => judgeHold(held, { now: NOW_MS, executorSessions: ['review-w1'], ...extra })
    expect(judge({ liveSessions: new Set() })).toMatchObject({ state: 'wake', kind: 'workers' })
    // A running seat is real work: nothing is released under it.
    expect(judge({ liveSessions: new Set(['review-w1']) })).toMatchObject({ state: 'waiting' })
    // Below the silence threshold the hold keeps waiting.
    expect(judge({ liveSessions: new Set(), workerStaleMs: 60 * MINUTE })).toMatchObject({ state: 'waiting' })
    // The ticket's own staleAfterMs wins over the judgement default.
    expect(judgeHold({ ...held, hold: { ...held.hold!, staleAfterMs: 90 * MINUTE } }, { now: NOW_MS, liveSessions: new Set() }))
      .toMatchObject({ state: 'waiting' })
  })

  it('tells a dead executor Session from a pending Assignment, and keeps the Assignment inference without the executor list', () => {
    const pending = (): Ticket => ticket('w2', { hold: { at: ago(40), reason: '等执行体', kind: 'waiting_workers' }, updatedAt: ago(40),
      assignments: [{ id: 'a1', state: 'pending', createdAt: ago(40) }] })
    // A live executor Session keeps the hold even though its Assignment already ended.
    const ended = { ...pending(), assignments: [{ id: 'a1', state: 'ended' as const, createdAt: ago(40), endedAt: ago(35) }] }
    expect(judgeHold(ended, { now: NOW_MS, liveSessions: new Set(['worker-w2']), executorSessions: ['worker-w2'] }))
      .toMatchObject({ state: 'waiting', why: expect.stringContaining('仍在跑') })
    // A dead Session with a still-pending Assignment is exactly what the live set is for: the hold wakes after the threshold.
    expect(judgeHold(pending(), { now: NOW_MS, liveSessions: new Set(), executorSessions: ['worker-w2'] }))
      .toMatchObject({ state: 'wake', kind: 'workers' })
    // The live set alone names no executor of this ticket: it must not read as "no executor alive".
    expect(judgeHold(pending(), { now: NOW_MS, liveSessions: new Set() })).toMatchObject({ state: 'waiting' })
  })

  it('wakes a waiting_tickets hold only once every watched ticket ended', () => {
    const held = ticket('p1', { hold: { at: ago(5), reason: '等前置单', kind: 'waiting_tickets', watchTickets: ['b1', 'c2'] }, updatedAt: ago(5) })
    const ended = (state: Record<string, boolean | undefined>) => (id: string) => state[id]
    expect(judgeHold(held, { now: NOW_MS, ended: ended({ b1: true, c2: false }) })).toMatchObject({ state: 'waiting' })
    // An id this store does not know is not treated as ended.
    expect(judgeHold(held, { now: NOW_MS, ended: ended({ b1: true }) })).toMatchObject({ state: 'waiting' })
    expect(judgeHold(held, { now: NOW_MS, ended: ended({ b1: true, c2: true }) })).toMatchObject({ state: 'wake', kind: 'tickets' })
    // Declared waiting_tickets without any ticket to watch is a record problem, not a silent wait.
    expect(judgeHold({ ...held, hold: { ...held.hold!, watchTickets: [] } }, { now: NOW_MS })).toMatchObject({ state: 'warn' })
  })

  it('wakes a waiting_schedule hold once wakeAt passed, with the probe grace on top', () => {
    const held = (wakeAt: string) => ticket('s1', { hold: { at: ago(10), reason: '计划窗口', kind: 'waiting_schedule', wakeAt }, updatedAt: ago(10) })
    expect(judgeHold(held(new Date(NOW_MS + 10 * MINUTE).toISOString()), { now: NOW_MS })).toMatchObject({ state: 'waiting' })
    expect(judgeHold(held(ago(10)), { now: NOW_MS })).toMatchObject({ state: 'wake', kind: 'schedule' })
    // The probe leaves 30 minutes of grace; the release itself (no grace) does not.
    expect(judgeHold(held(ago(10)), { now: NOW_MS, scheduleGraceMs: 30 * MINUTE })).toMatchObject({ state: 'waiting' })
    expect(judgeHold(held(ago(40)), { now: NOW_MS, scheduleGraceMs: 30 * MINUTE })).toMatchObject({ state: 'wake', kind: 'schedule' })
    expect(judgeHold({ ...held(ago(10)), hold: { ...held(ago(10)).hold!, wakeAt: 'not a time' } }, { now: NOW_MS })).toMatchObject({ state: 'warn' })
  })

  it('keeps old holds meaningful: reads their reason, declares external waits, warns at 6h and mismatches at 24h', () => {
    const legacy = (reason: string, minutes = 5) => ticket('l1', { hold: { at: ago(minutes), reason }, updatedAt: ago(minutes) })
    // An old reason naming a prerequisite ticket wakes once that ticket ended (8-character id form).
    expect(judgeHold(legacy('等待前置单 dead0001'), { now: NOW_MS, ended: id => id === 'dead0001' ? true : undefined }))
      .toMatchObject({ state: 'wake', kind: 'tickets' })
    expect(judgeHold(legacy('等待前置单 dead0001'), { now: NOW_MS, ended: () => false })).toMatchObject({ state: 'waiting' })
    // A declared external wait is legitimate at any silence.
    expect(judgeHold(legacy('等已订阅的外部触发', 30 * 60), { now: NOW_MS })).toMatchObject({ state: 'waiting' })
    // An old reason about executors is judged like a waiting_workers hold.
    expect(judgeHold(legacy('等执行体跑完', 40), { now: NOW_MS })).toMatchObject({ state: 'wake', kind: 'workers' })
    // No structure and no declared wait: a warning at 6 hours, a mismatch at 24.
    expect(judgeHold(legacy('再看看', 7 * 60), { now: NOW_MS })).toMatchObject({ state: 'warn' })
    expect(judgeHold(legacy('再看看', 25 * 60), { now: NOW_MS })).toMatchObject({ state: 'stuck' })
    expect(judgeHold(legacy('再看看', 2 * 60), { now: NOW_MS })).toMatchObject({ state: 'waiting' })
    // A hold already moved past by a later report is none of this: it is judged as before.
    expect(judgeHold(ticket('m1', { hold: { at: ago(5), reason: 'x' }, updatedAt: ago(1),
      assignments: [{ id: 'a1', state: 'running', createdAt: ago(0), report: { state: 'progress', summary: 's', at: ago(1) } }] }), { now: NOW_MS }))
      .toEqual({ state: 'none' })
  })

  it('reads watched tickets from the field first, then from an old reason, and matches an 8-character prefix', () => {
    expect(watchedTickets({ id: 'aa', hold: { at: NOW, reason: 'x', watchTickets: ['b1', ' b1 ', 'c2'] } })).toEqual({ ids: ['b1', 'c2'], from: 'field' })
    const full = 'dead0001beef0002cafe0003f00d0004'
    expect(watchedTickets({ id: 'aa', hold: { at: NOW, reason: `等 ${full} 与 3f0436a7` } })).toEqual({ ids: ['dead0001', '3f0436a7'], from: 'reason' })
    expect(ticketIdMatches('dead0001', full)).toBe(true)
    expect(ticketIdMatches('dead0001', '3f0436a7')).toBe(false)
    expect(ticketIdMatches(full, full)).toBe(true)
  })

  it('releases one hold once and counts a streak that a long gap breaks', () => {
    const held = ticket('r1', { hold: { at: NOW, reason: '等', kind: 'waiting_tickets' }, updatedAt: NOW })
    const once = releasedHold(held, ago(-5), '前置单已结束')!
    expect(once.hold).toBeUndefined()
    expect(once.holdReleases).toEqual([{ at: ago(-5), holdAt: NOW, kind: 'waiting_tickets', why: '前置单已结束' }])
    // The helper is pure: the stale record still carries the hold, but the saved one names it and is never released twice.
    expect(releasedHold(held, ago(-6), 'again')).toBeDefined()
    expect(releasedHold(once, ago(-7), 'again')).toBeUndefined()
    const release = (at: string) => ({ at, holdAt: at, why: 'w' })
    expect(holdReleaseStreak(ticket('x', { holdReleases: [release(ago(20)), release(ago(10)), release(ago(0))] }))).toBe(3)
    // A release further than the window from the previous one starts a new streak.
    expect(holdReleaseStreak(ticket('x', { holdReleases: [release(ago(80)), release(ago(60)), release(ago(0))] }))).toBe(1)
    expect(holdReleaseStreak(ticket('x'), HOLD_WAKE_WINDOW_MS)).toBe(0)
  })
})

describe('dead-hold probe', () => {
  let directory: string
  let store: Store
  beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'dsh-superagent-hold-')); store = new Store(join(directory, 'orchestrator.sqlite')) })
  afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })
  const deps = (overrides: Partial<InspectorDeps> = {}): InspectorDeps => ({ store, settings: () => store.settings(),
    machine: { stateDir: directory }, now: () => new Date(NOW_MS), ...overrides })
  const deadHold = async (overrides: Partial<InspectorDeps> = {}) => (await inspect(deps(overrides))).filter(item => item.probeId === 'session.dead-hold')

  it('reports workers, prerequisites and overdue schedules, and warns then mismatches an unstructured hold', async () => {
    store.tickets.save(ticket('workers', { hold: { at: ago(45), reason: '等执行体', kind: 'waiting_workers' }, updatedAt: ago(45) }))
    store.tickets.save(ticket('prereq', { hold: { at: ago(45), reason: '等前置单', kind: 'waiting_tickets', watchTickets: ['done-1'] }, updatedAt: ago(45) }))
    store.tickets.save(ticket('done-1', { ended: { at: ago(30), by: 'executor', outcome: 'completed' } }))
    store.tickets.save(ticket('schedule', { hold: { at: ago(90), reason: '计划窗口', kind: 'waiting_schedule', wakeAt: ago(60) }, updatedAt: ago(90) }))
    store.tickets.save(ticket('loose', { hold: { at: ago(7 * 60), reason: '再看看' }, updatedAt: ago(7 * 60) }))
    store.tickets.save(ticket('stuck', { hold: { at: ago(25 * 60), reason: '再看看' }, updatedAt: ago(25 * 60) }))
    store.tickets.save(ticket('external', { hold: { at: ago(30), reason: '等外部窗口', kind: 'waiting_external' }, updatedAt: ago(30) }))
    // The repair must not open a repair for itself.
    store.tickets.save(ticket('repair', { hold: { at: ago(45), reason: '等执行体', kind: 'waiting_workers' }, updatedAt: ago(45),
      maintenance: { problem: { code: 'x', detail: 'd' }, occurrences: 3, at: ago(60) } }))
    const findings = await deadHold()
    const byTicket = (id: string) => findings.filter(item => item.fingerprint.includes(`:${id}:`))
    expect(byTicket('workers')[0]).toMatchObject({ severity: 'mismatch', code: expect.stringContaining('dead_hold_workers') })
    expect(byTicket('workers')[0]!.summary).toContain('执行体')
    expect(byTicket('prereq')[0]).toMatchObject({ severity: 'mismatch', code: expect.stringContaining('dead_hold_prereq') })
    expect(byTicket('schedule')[0]).toMatchObject({ severity: 'mismatch', code: expect.stringContaining('dead_hold_schedule') })
    expect(byTicket('loose')[0]).toMatchObject({ severity: 'warn' })
    expect(byTicket('stuck')[0]).toMatchObject({ severity: 'mismatch', code: expect.stringContaining('dead_hold_unstructured') })
    expect(byTicket('external')).toEqual([])
    expect(byTicket('repair')).toEqual([])
    // The evidence names the hold, its silence and what the ticket's assignments were doing.
    expect(byTicket('prereq')[0]!.evidence).toContain('done-1')
    expect(byTicket('prereq')[0]!.evidence).toContain('hold at')
  })

  it('judges workers on the live Session set only with the executor list, and names the criterion in its evidence', async () => {
    const hold = { at: ago(45), reason: '等执行体', kind: 'waiting_workers' as const }
    store.tickets.save(ticket('live', { hold, updatedAt: ago(45), assignments: [{ id: 'a1', state: 'ended', createdAt: ago(45) }] }))
    store.tickets.save(ticket('dead', { hold, updatedAt: ago(45), assignments: [{ id: 'a2', state: 'pending', createdAt: ago(45) }] }))
    const findings = await deadHold({ liveSessions: () => new Set(['worker-live']), executorSessions: id => [`worker-${id}`] })
    const byTicket = (id: string) => findings.filter(item => item.fingerprint.includes(`:${id}:`))
    // The live Session of 'live' keeps its hold although every Assignment of it ended.
    expect(byTicket('live')).toEqual([])
    // The dead Session of 'dead' is not hidden by its still-pending Assignment.
    expect(byTicket('dead')[0]).toMatchObject({ severity: 'mismatch', code: expect.stringContaining('dead_hold_workers') })
    expect(byTicket('dead')[0]!.evidence).toContain('判据 活会话集合')
    expect(byTicket('dead')[0]!.evidence).toContain('在跑 0 个')
  })

  it('keeps the Assignment inference when the live Session set is missing or unreadable', async () => {
    store.tickets.save(ticket('pending', { hold: { at: ago(45), reason: '等执行体', kind: 'waiting_workers' }, updatedAt: ago(45),
      assignments: [{ id: 'a1', state: 'pending', createdAt: ago(45) }] }))
    // A live set without the executor list, and an unreadable table with one: both fall back, neither thaws.
    for (const overrides of [{ liveSessions: () => new Set() },
      { liveSessions: () => undefined, executorSessions: (id: string) => [`worker-${id}`] }] satisfies Partial<InspectorDeps>[]) {
      const findings = await deadHold(overrides)
      expect(findings).toHaveLength(1)
      expect(findings[0]).toMatchObject({ severity: 'ok' })
      expect(findings[0]!.evidence).toContain('判据 Assignment 推断')
    }
  })

  it('reads a legacy reason and reports nothing when every hold is legitimate', async () => {
    store.tickets.save(ticket('old', { hold: { at: ago(30), reason: '等待前置单 dead0001 收尾' }, updatedAt: ago(30) }))
    store.tickets.save(ticket('dead0001ab', { ended: { at: ago(20), by: 'executor', outcome: 'completed' } }))
    expect((await deadHold())[0]).toMatchObject({ severity: 'mismatch', code: expect.stringContaining('dead_hold_prereq') })
    // Nothing is reported as ok per ticket: a clean round is one ok finding for the whole probe.
    store.tickets.save({ ...store.tickets.get('old')!, hold: { at: ago(1), reason: '等外部触发' } })
    const clean = await deadHold()
    expect(clean).toHaveLength(1)
    expect(clean[0]).toMatchObject({ severity: 'ok' })
  })

  it('flags a long hold even when its kind declares a legitimate wait, timed from sinceAt', async () => {
    // waiting_workers with live executors but four hours without progress: the hold itself is the anomaly.
    store.tickets.save(ticket('busy', { hold: heldSince(ago(4 * 60 + 5), { at: ago(10), reason: '等执行体', kind: 'waiting_workers' }),
      updatedAt: ago(10), assignments: [{ id: 'a1', state: 'running', createdAt: ago(10) }] }))
    // A waiting_external refreshed ten minutes ago but held for 13 hours: a refresh never resets the stretch.
    store.tickets.save(ticket('external-old', { hold: heldSince(ago(13 * 60), { at: ago(10), reason: '等外部窗口', kind: 'waiting_external' }),
      updatedAt: ago(10) }))
    store.tickets.save(ticket('external-worse', { hold: heldSince(ago(25 * 60), { at: ago(10), reason: '等外部窗口', kind: 'waiting_external' }),
      updatedAt: ago(10) }))
    // Records from before sinceAt fall back to hold.at.
    store.tickets.save(ticket('external-legacy', { hold: { at: ago(13 * 60), reason: '等外部窗口', kind: 'waiting_external' }, updatedAt: ago(13 * 60) }))
    // A short hold of the same kind is not reported.
    store.tickets.save(ticket('external-fresh', { hold: heldSince(ago(20), { at: ago(10), reason: '等外部窗口', kind: 'waiting_external' }),
      updatedAt: ago(10) }))
    const findings = await deadHold({ liveSessions: () => new Set(['worker-busy']), executorSessions: id => [`worker-${id}`] })
    const byTicket = (id: string) => findings.filter(item => item.fingerprint.includes(`:${id}:`))
    expect(byTicket('busy')[0]).toMatchObject({ severity: 'mismatch', code: expect.stringContaining('long_hold_workers') })
    expect(byTicket('busy')[0]!.evidence).toContain('连续挂起')
    expect(byTicket('external-old')[0]).toMatchObject({ severity: 'warn', code: expect.stringContaining('long_hold') })
    expect(byTicket('external-worse')[0]).toMatchObject({ severity: 'mismatch', code: expect.stringContaining('long_hold') })
    expect(byTicket('external-legacy')[0]).toMatchObject({ severity: 'warn', code: expect.stringContaining('long_hold') })
    expect(byTicket('external-fresh')).toEqual([])
  })

  it('judges a declared wait by the stale window its hold declares', async () => {
    // 维修单 fe1f6f04（工单 5fb17fca）：waiting_external 声明了七天，25 小时仍在窗口内，只该是 12 小时的提醒。
    store.tickets.save(ticket('declared', { hold: heldSince(ago(25 * 60), { at: ago(10), reason: '等外部窗口', kind: 'waiting_external', staleAfterMs: 7 * 24 * 60 * MINUTE }), updatedAt: ago(10) }))
    // 声明的窗口更短时以它为准：两小时的窗口在 25 小时早已过期。
    store.tickets.save(ticket('short', { hold: heldSince(ago(25 * 60), { at: ago(10), reason: '等外部窗口', kind: 'waiting_external', staleAfterMs: 2 * 60 * MINUTE }), updatedAt: ago(10) }))
    const findings = await deadHold()
    const byTicket = (id: string) => findings.filter(item => item.fingerprint.includes(`:${id}:`))
    expect(byTicket('declared')[0]).toMatchObject({ severity: 'warn', code: expect.stringContaining('long_hold') })
    expect(byTicket('declared')[0]!.evidence).toContain('hold 声明的 staleAfterMs 168.0h')
    expect(byTicket('short')[0]).toMatchObject({ severity: 'mismatch', code: expect.stringContaining('long_hold') })
  })
})

describe('repair bridge thawing', () => {
  let directory: string
  let store: Store
  beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'dsh-superagent-thaw-')); store = new Store(join(directory, 'orchestrator.sqlite')) })
  afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })
  const finding = (fingerprint: string): MaintenanceProbeFinding => ({ probeId: 'session.dead-hold', category: 'session', severity: 'mismatch',
    code: 'maintenance.probe.session.dead-hold.dead_hold_workers', summary: '挂起等执行体但无活执行体/活席位（t1）', evidence: 'hold at ... 静默 1.0h',
    fingerprint, checkedAt: NOW })

  it('thaws a dead hold once, appends nothing, and escalates to a repair after the third release', () => {
    let clock = NOW_MS
    const relayed: string[] = []
    const engine = { note: (ticketId: string, text: string) => { void text; return store.tickets.get(ticketId)! } }
    const bridge = new RepairBridge({ store, engine, relay: (id, text) => { relayed.push(`${id}\n${text}`) }, now: () => new Date(clock) })
    const holdAgain = (): void => {
      const current = store.tickets.get('t1')!
      store.tickets.save({ ...current, hold: { at: new Date(clock).toISOString(), reason: '等执行体', kind: 'waiting_workers' },
        updatedAt: new Date(clock).toISOString() })
    }
    store.tickets.save(ticket('t1', { hold: { at: NOW, reason: '等执行体', kind: 'waiting_workers' } }))
    const target = finding('session:dead-hold:t1:dead_hold_workers')
    const first = bridge.handle([target])
    expect(first.woken).toEqual(['t1'])
    expect(first.escalated).toEqual([])
    expect(relayed).toHaveLength(1)
    expect(relayed[0]).toContain('hold-thaw:t1')
    expect(store.tickets.get('t1')!.hold).toBeUndefined()
    expect(store.tickets.get('t1')!.holdReleases).toHaveLength(1)
    // The same hold is not released twice: the record names hold.at.
    expect(bridge.handle([target]).woken).toEqual([])
    expect(relayed).toHaveLength(1)
    // A second and a third hold: each released, the third one filling the streak.
    for (const step of [1, 2]) {
      clock += 10 * MINUTE
      holdAgain()
      expect(bridge.handle([target]).woken).toEqual(['t1'])
      expect(relayed).toHaveLength(1 + step)
    }
    // The fourth hit sees a full streak: no more thawing, the escalation is relayed and a repair request goes to the
    // orchestrator (the bridge opens no ticket itself).
    clock += 10 * MINUTE
    holdAgain()
    const last = bridge.handle([target])
    expect(last.woken).toEqual([])
    expect(last.escalated).toEqual(['t1'])
    expect(store.tickets.list().filter(item => item.maintenance)).toEqual([])
    expect(last.requested).toHaveLength(1)
    expect(relayed.some(item => item.includes('hold-thaw-limit:t1'))).toBe(true)
    expect(relayed.at(-1)).toContain('【维修单请求】maintenance.probe.session.dead-hold.dead_hold_workers')
    expect(relayed.at(-1)).toContain('升级原因')
    expect(holdReleaseStreak(store.tickets.get('t1')!)).toBe(HOLD_WAKE_LIMIT)
  })

  it('starts a fresh streak when the releases are further apart than the cool-down window', () => {
    let clock = NOW_MS
    const bridge = new RepairBridge({ store, engine: { note: () => { throw new Error('no repair in this test') } },
      relay: () => { /* nothing */ }, now: () => new Date(clock) })
    const target = finding('session:dead-hold:t1:dead_hold_workers')
    const holdAgain = (): void => {
      const current = store.tickets.get('t1')!
      store.tickets.save({ ...current, hold: { at: new Date(clock).toISOString(), reason: '等执行体', kind: 'waiting_workers' },
        updatedAt: new Date(clock).toISOString() })
    }
    store.tickets.save(ticket('t1', { hold: { at: NOW, reason: '等执行体', kind: 'waiting_workers' } }))
    expect(bridge.handle([target]).woken).toEqual(['t1'])
    // Past the window the next release is a new problem, not the fourth of a streak.
    clock += HOLD_WAKE_WINDOW_MS + MINUTE
    holdAgain()
    expect(bridge.handle([target]).woken).toEqual(['t1'])
    expect(holdReleaseStreak(store.tickets.get('t1')!)).toBe(1)
  })

  it('reports a long declared hold instead of releasing it: the orchestrator decides', () => {
    const clock = NOW_MS
    const relayed: string[] = []
    const bridge = new RepairBridge({ store, engine: { note: () => { throw new Error('no repair in this test') } },
      relay: (id, text) => { relayed.push(`${id}\n${text}`) }, now: () => new Date(clock) })
    store.tickets.save(ticket('t1', { hold: heldSince(ago(25 * 60), { at: ago(10), reason: '等外部窗口', kind: 'waiting_external' }), updatedAt: ago(10) }))
    const result = bridge.handle([finding('session:dead-hold:t1:long_hold')])
    // The hold stays: a long declared wait is not a dead one, and the decision to continue, bypass, close or revoke is
    // the orchestrator's. The bridge neither releases it nor appends anything to it before a request is due.
    expect(result.woken).toEqual([])
    expect(store.tickets.get('t1')!.hold).toMatchObject({ kind: 'waiting_external' })
    expect(relayed).toEqual([])
  })

  it('writes a closed repair ticket back onto the archived sheet that asked for it', () => {
    const asked = finding('session:dead-hold:t1:dead_hold_workers')
    store.maintenance.sheets.add({ sheetId: 'insp-20261219-1200', seq: 1, startedAt: NOW, finishedAt: NOW, durationMs: 1, trigger: 'scheduled',
      health: 'mismatch', status: 'repair_dispatched', archivedAt: NOW,
      stallCheck: { scanned: 1, holds: 1, stuck: 1, woken: [], repairs: [], unresolved: [] },
      findings: [asked], optimizationPaths: [], repairTicketIds: ['repair-9'], rsiBatchId: null, errors: [] })
    store.tickets.save(ticket('repair-9', { ended: { at: NOW, by: 'orchestrator', outcome: 'completed' },
      maintenance: { problem: { code: asked.code, detail: 'x' }, occurrences: 3, at: NOW } }))
    store.set(KV.maintenance.mismatch(asked.fingerprint), { probeId: asked.probeId, code: asked.code,
      severity: 'mismatch', count: 2, firstAt: NOW, lastAt: NOW, evidence: 'e', ticketId: 'repair-9' })
    const bridge = new RepairBridge({ store, engine: { note: () => store.tickets.get('repair-9')! }, relay: () => {}, now: () => new Date(NOW_MS) })
    expect(bridge.handle([asked]).closed).toEqual(['repair-9'])
    // 闭环落在当初发请求的那张已归档巡检单上（卷宗 §2.3.2），不只留在本轮结果里。
    expect(store.maintenance.sheets.get('insp-20261219-1200')).toMatchObject({ repairClosedTicketIds: ['repair-9'] })
  })
})

describe('executor hold wake', () => {
  let h: Host
  beforeEach(async () => { h = await startRuntime() })
  afterEach(async () => { await h.stop() })
  const swarm = (on: boolean) => {
    const settings = h.runtime.store.settings()
    h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, swarm: on } })
  }
  const reviewOf = (ticketId: string) => `review-${ticketId}`
  const holdWakes = (ticketId: string) => h.deliveries.mock.calls.map(([call]) => call)
    .filter(call => call.sessionId === reviewOf(ticketId) && call.text.includes('hold 自愈'))
  // 2026-12-20：只有 orchestrator 能落 hold；review 侧调用一律拒收（见下面那条测试），这里由主会话下决定。
  const decide = (ticketId: string, args: Record<string, unknown>) => h.runTool(h.runtime.masterId, 'orchestrator_authorize',
    { ticket_id: ticketId, instruction: '继续等', hold: true, ...args })

  it('refuses a hold from the review layer: only the orchestrator parks a ticket', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    // 拒绝文案点名正式通道：review 只把本轮标 blocked，hold 由 orchestrator 落。
    await expect(h.runTool(reviewOf(one.ticket.id), 'orchestrator_authorize',
      { ticket_id: one.ticket.id, instruction: '继续等', hold: true }))
      .rejects.toThrow(/Only the orchestrator decides a ticket's hold: the review reports its round as blocked with orchestrator_review_result/)
    expect(h.runtime.store.tickets.get(one.ticket.id)!.hold).toBeUndefined()
  })

  it('reads liveness from the host agent table: a running Session is live, an idle one is not', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    expect(h.runtime.sessions.executorSessions(one.ticket.id).slice(0, 2))
      .toEqual([`worker-${one.ticket.id}`, `review-${one.ticket.id}`])
    h.agents.set('probe-session', { id: 'probe-session', status: 'running' } as never)
    try {
      expect(h.runtime.sessions.liveSessions()?.has('probe-session')).toBe(true)
      h.agents.get('probe-session')!.status = 'idle'
      expect(h.runtime.sessions.liveSessions()?.has('probe-session')).toBe(false)
    } finally { h.agents.delete('probe-session') }
  })

  it('releases a waiting_workers hold after a reload when no executor is alive, and wakes its review', async () => {
    swarm(true)
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    await decide(one.ticket.id, { hold_kind: 'waiting_workers', stale_after_ms: 1 })
    await h.runtime.idle()
    expect(h.runtime.store.tickets.get(one.ticket.id)!.hold).toMatchObject({ kind: 'waiting_workers' })
    // What a reload leaves: the review turn was cut off, no executor runs any more.
    h.agents.get(reviewOf(one.ticket.id))!.status = 'idle'
    const before = holdWakes(one.ticket.id).length
    h.runtime.executor.resume()
    await vi.waitFor(() => expect(holdWakes(one.ticket.id).length).toBeGreaterThan(before), { timeout: 3000 })
    const woken = h.runtime.store.tickets.get(one.ticket.id)!
    expect(woken.hold).toBeUndefined()
    expect(woken.holdReleases).toHaveLength(1)
    expect(holdWakes(one.ticket.id).at(-1)!.text).toContain('自动解除')
  })

  it('leaves a waiting_workers hold alone while its review Session is running', async () => {
    swarm(true)
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    await decide(one.ticket.id, { hold_kind: 'waiting_workers', stale_after_ms: 1 })
    await h.runtime.idle()
    h.agents.get(reviewOf(one.ticket.id))!.status = 'running'
    const before = holdWakes(one.ticket.id).length
    h.runtime.executor.resume()
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(holdWakes(one.ticket.id)).toHaveLength(before)
    expect(h.runtime.store.tickets.get(one.ticket.id)!.hold).toBeDefined()
  })

  it('releases a waiting_tickets hold as soon as every watched ticket ended', async () => {
    swarm(true)
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    h.runtime.store.tickets.save(ticket('dead0001', { ended: { at: NOW, by: 'executor', outcome: 'completed' } }))
    await decide(one.ticket.id, { hold_kind: 'waiting_tickets', watch_tickets: ['dead0001'] })
    const before = holdWakes(one.ticket.id).length
    await h.runtime.idle()
    h.runtime.executor.resume()
    await vi.waitFor(() => expect(holdWakes(one.ticket.id).length).toBeGreaterThan(before), { timeout: 3000 })
    expect(h.runtime.store.tickets.get(one.ticket.id)!.hold).toBeUndefined()
  })

  it('releases a waiting_schedule hold once wakeAt passed', async () => {
    swarm(true)
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    await decide(one.ticket.id, { hold_kind: 'waiting_schedule', wake_at: new Date(Date.now() - MINUTE).toISOString() })
    const before = holdWakes(one.ticket.id).length
    await h.runtime.idle()
    h.runtime.executor.resume()
    await vi.waitFor(() => expect(holdWakes(one.ticket.id).length).toBeGreaterThan(before), { timeout: 3000 })
    expect(h.runtime.store.tickets.get(one.ticket.id)!.hold).toBeUndefined()
  })

  it('keeps a scheduled hold armed after a reload while wakeAt is still ahead', async () => {
    swarm(true)
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const before = holdWakes(one.ticket.id).length
    await decide(one.ticket.id, { hold_kind: 'waiting_schedule', wake_at: new Date(Date.now() + 800).toISOString() })
    await h.runtime.idle()
    // What a hot reload leaves behind: the old instance is disposed (its hold timer is cleared with the rest),
    // the new one resumes. A hold still waiting for its wakeAt must keep a check, or nothing ever wakes it.
    h.runtime.executor.dispose()
    h.runtime.executor.resume()
    await vi.waitFor(() => expect(holdWakes(one.ticket.id).length).toBeGreaterThan(before), { timeout: 5000 })
    expect(h.runtime.store.tickets.get(one.ticket.id)!.hold).toBeUndefined()
  })

  it('releases an old hold without kind whose reason names an ended prerequisite', async () => {
    swarm(true)
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    h.runtime.store.tickets.save(ticket('dead0002', { ended: { at: NOW, by: 'executor', outcome: 'completed' } }))
    h.runtime.store.tickets.save({ ...h.runtime.store.tickets.get(one.ticket.id)!, hold: { at: new Date().toISOString(), reason: '等待前置单 dead0002' } })
    const before = holdWakes(one.ticket.id).length
    h.runtime.executor.resume()
    await vi.waitFor(() => expect(holdWakes(one.ticket.id).length).toBeGreaterThan(before), { timeout: 3000 })
    expect(h.runtime.store.tickets.get(one.ticket.id)!.hold).toBeUndefined()
  })
})
