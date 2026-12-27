/**
 * hold 的前置工单语义（2026-12-27 重写）：hold 只等仍在办的前置工单，无条件 hold 不再成立。
 * 覆盖纯判定、dead-hold 探针、RepairBridge 解冻与 DshExecutor 的自动解冻/断点续接。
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
  it('wakes a hold with no watched ticket, and one whose watched tickets all ended', () => {
    const held = ticket('p1', { hold: { at: ago(5), reason: '等前置单', kind: 'waiting_tickets', watchTickets: ['b1', 'c2'] }, updatedAt: ago(5) })
    const ended = (state: Record<string, boolean | undefined>) => (id: string) => state[id]
    expect(judgeHold(held, { now: NOW_MS, ended: ended({ b1: true, c2: false }) })).toMatchObject({ state: 'waiting' })
    // An id this store does not know is not treated as ended.
    expect(judgeHold(held, { now: NOW_MS, ended: ended({ b1: true }) })).toMatchObject({ state: 'waiting' })
    expect(judgeHold(held, { now: NOW_MS, ended: ended({ b1: true, c2: true }) })).toMatchObject({ state: 'wake', kind: 'tickets' })
    // A hold that names no ticket to wait for is no longer an allowed wait: whatever its old kind said.
    for (const kind of ['waiting_workers', 'waiting_schedule', 'waiting_external'] as const) {
      expect(judgeHold(ticket(`n-${kind}`, { hold: { at: ago(40), reason: kind, kind }, updatedAt: ago(40) }), { now: NOW_MS }))
        .toMatchObject({ state: 'wake', kind: 'tickets' })
    }
  })

  it('reads watched tickets from the field first, then from an old reason, and matches an 8-character prefix', () => {
    expect(watchedTickets({ id: 'aa', hold: { at: NOW, reason: 'x', watchTickets: ['b1', ' b1 ', 'c2'] } })).toEqual({ ids: ['b1', 'c2'], from: 'field' })
    const full = 'dead0001beef0002cafe0003f00d0004'
    expect(watchedTickets({ id: 'aa', hold: { at: NOW, reason: `等 ${full} 与 3f0436a7` } })).toEqual({ ids: ['dead0001', '3f0436a7'], from: 'reason' })
    expect(ticketIdMatches('dead0001', full)).toBe(true)
    expect(ticketIdMatches('dead0001', '3f0436a7')).toBe(false)
    expect(ticketIdMatches(full, full)).toBe(true)
    // 旧 reason 文本不再让 hold 等待（2026-12-27）：没有结构化 watchTickets 就 wake，日期片段（如 20261226）也不能把单钉住。
    const old = ticket('l1', { hold: { at: ago(5), reason: '等待前置单 dead0001 20261226' }, updatedAt: ago(5) })
    expect(judgeHold(old, { now: NOW_MS, ended: () => false })).toMatchObject({ state: 'wake', kind: 'tickets' })
  })

  it('leaves a hold a later report moved past alone', () => {
    expect(judgeHold(ticket('m1', { hold: { at: ago(5), reason: 'x' }, updatedAt: ago(1),
      assignments: [{ id: 'a1', state: 'running', createdAt: ago(0), report: { state: 'progress', summary: 's', at: ago(1) } }] }), { now: NOW_MS }))
      .toEqual({ state: 'none' })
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

  it('reports holds with no prerequisite or with every prerequisite ended, and keeps a wait for a live ticket', async () => {
    store.tickets.save(ticket('no-watch', { hold: { at: ago(45), reason: '等外部窗口', kind: 'waiting_external' }, updatedAt: ago(45) }))
    store.tickets.save(ticket('prereq', { hold: { at: ago(45), reason: '等前置单', kind: 'waiting_tickets', watchTickets: ['done-1'] }, updatedAt: ago(45) }))
    store.tickets.save(ticket('done-1', { ended: { at: ago(30), by: 'executor', outcome: 'completed' } }))
    store.tickets.save(ticket('waiting', { hold: { at: ago(45), reason: '等前置单', kind: 'waiting_tickets', watchTickets: ['open-1'] }, updatedAt: ago(45) }))
    store.tickets.save(ticket('open-1'))
    // The repair must not open a repair for itself.
    store.tickets.save(ticket('repair', { hold: { at: ago(45), reason: '等执行体', kind: 'waiting_workers' }, updatedAt: ago(45),
      maintenance: { problem: { code: 'x', detail: 'd' }, occurrences: 3, at: ago(60) } }))
    const findings = await deadHold()
    const byTicket = (id: string) => findings.filter(item => item.fingerprint.includes(`:${id}:`))
    expect(byTicket('no-watch')[0]).toMatchObject({ severity: 'mismatch', code: expect.stringContaining('dead_hold_prereq') })
    expect(byTicket('prereq')[0]).toMatchObject({ severity: 'mismatch', code: expect.stringContaining('dead_hold_prereq') })
    expect(byTicket('prereq')[0]!.evidence).toContain('done-1')
    expect(byTicket('waiting')).toEqual([])
    expect(byTicket('open-1')).toEqual([])
    expect(byTicket('repair')).toEqual([])
    expect(byTicket('no-watch')[0]!.evidence).not.toContain('done-1')
  })

  it('flags a legacy reason-only hold even while the ticket it names is live, and matches an 8-character prefix', async () => {
    store.tickets.save(ticket('old', { hold: { at: ago(30), reason: '等待前置单 dead0001 收尾' }, updatedAt: ago(30) }))
    store.tickets.save(ticket('dead0001ab', { ended: { at: ago(20), by: 'executor', outcome: 'completed' } }))
    expect((await deadHold())[0]).toMatchObject({ severity: 'mismatch', code: expect.stringContaining('dead_hold_prereq') })
    // 旧 reason 文本不再算 watchTickets：即使它点名的工单仍在办，也按无前置单报告。
    store.tickets.save({ ...store.tickets.get('dead0001ab')!, ended: undefined, updatedAt: ago(1) })
    const legacy = await deadHold()
    expect(legacy).toHaveLength(1)
    expect(legacy[0]).toMatchObject({ severity: 'mismatch', code: expect.stringContaining('dead_hold_prereq') })
  })

  it('flags a long hold timed from sinceAt, even while its prerequisite ticket is still live', async () => {
    store.tickets.save(ticket('long', { hold: heldSince(ago(25 * 60), { at: ago(10), reason: '等前置单', kind: 'waiting_tickets', watchTickets: ['open-1'] }),
      updatedAt: ago(10) }))
    store.tickets.save(ticket('fresh', { hold: heldSince(ago(20), { at: ago(10), reason: '等前置单', kind: 'waiting_tickets', watchTickets: ['open-1'] }),
      updatedAt: ago(10) }))
    store.tickets.save(ticket('open-1'))
    const findings = await deadHold()
    const byTicket = (id: string) => findings.filter(item => item.fingerprint.includes(`:${id}:`))
    expect(byTicket('long')[0]).toMatchObject({ severity: 'mismatch', code: expect.stringContaining('long_hold') })
    expect(byTicket('long')[0]!.evidence).toContain('连续挂起')
    expect(byTicket('fresh')).toEqual([])
  })

  it('judges a declared wait by the stale window its hold declares', async () => {
    store.tickets.save(ticket('open-1'))
    const base = { at: ago(10), reason: '等前置单', kind: 'waiting_tickets' as const, watchTickets: ['open-1'] }
    store.tickets.save(ticket('declared', { hold: heldSince(ago(25 * 60), { ...base, staleAfterMs: 7 * 24 * 60 * MINUTE }), updatedAt: ago(10) }))
    store.tickets.save(ticket('short', { hold: heldSince(ago(25 * 60), { ...base, staleAfterMs: 2 * 60 * MINUTE }), updatedAt: ago(10) }))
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
    .filter(call => call.sessionId === reviewOf(ticketId) && call.text.includes('hold 解冻'))
  // 只有 orchestrator 能落 hold；新的 hold 必须带前置工单（watch_tickets）。
  const decide = (ticketId: string, args: Record<string, unknown>) => h.runTool(h.runtime.masterId, 'orchestrator_authorize',
    { ticket_id: ticketId, instruction: '继续等', hold: true, ...args })

  it('refuses a hold from the review layer: only the orchestrator parks a ticket', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    h.runtime.store.tickets.save(ticket('watch-1'))
    // 拒绝文案点名正式通道：review 只把本轮标 blocked，hold 由 orchestrator 落。
    await expect(h.runTool(reviewOf(one.ticket.id), 'orchestrator_authorize',
      { ticket_id: one.ticket.id, instruction: '继续等', hold: true, watch_tickets: ['watch-1'] }))
      .rejects.toThrow(/Only the orchestrator decides a ticket's hold: the review reports its round as blocked with orchestrator_review_result/)
    expect(h.runtime.store.tickets.get(one.ticket.id)!.hold).toBeUndefined()
  })

  it('refuses an unconditional hold, and one naming an unknown, ended or the ticket itself', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const id = one.ticket.id
    await expect(decide(id, {})).rejects.toThrow(/hold needs watch_tickets/)
    h.runtime.store.tickets.save(ticket('watch-1'))
    await expect(decide(id, { watch_tickets: [id] })).rejects.toThrow(/cannot name this ticket/)
    await expect(decide(id, { watch_tickets: ['missing-1'] })).rejects.toThrow(/Unknown ticket/)
    h.runtime.store.tickets.save(ticket('done-1', { ended: { at: NOW, by: 'executor', outcome: 'completed' } }))
    await expect(decide(id, { watch_tickets: ['done-1'] })).rejects.toThrow(/has already ended/)
    expect(h.runtime.store.tickets.get(id)!.hold).toBeUndefined()
  })

  it('keeps a prerequisite hold while the watched ticket is open, then releases it and continues review when it ends', async () => {
    swarm(true)
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const watch = await h.acceptedTicket(feishu('2', '@bot 修二'))
    await decide(one.ticket.id, { watch_tickets: [watch.ticket.id] })
    await h.runtime.idle()
    expect(h.runtime.store.tickets.get(one.ticket.id)!.hold).toMatchObject({ kind: 'waiting_tickets', watchTickets: [watch.ticket.id] })
    // Still waiting while the prerequisite is open: a scheduler tick neither releases it nor wakes review.
    const beforeWait = holdWakes(one.ticket.id).length
    await h.runtime.executor.swarmTick(one.ticket.id)
    await h.runtime.idle()
    expect(h.runtime.store.tickets.get(one.ticket.id)!.hold).toBeDefined()
    expect(holdWakes(one.ticket.id)).toHaveLength(beforeWait)
    // B reaches pendingClose through its review and is formally closed by the orchestrator -> ticket.ended -> wake.
    await h.runTool(reviewOf(watch.ticket.id), 'orchestrator_review_result', { ticket_id: watch.ticket.id, passed: true })
    await h.runtime.idle()
    await h.runTool(h.runtime.masterId, 'orchestrator_verify', { ticket_id: watch.ticket.id, close: true })
    await h.runtime.idle()
    await vi.waitFor(() => {
      expect(h.runtime.store.tickets.get(one.ticket.id)!.hold).toBeUndefined()
    }, { timeout: 3000 })
    expect(holdWakes(one.ticket.id).length).toBeGreaterThan(beforeWait)
    expect(holdWakes(one.ticket.id).at(-1)!.text).toContain('断点续接')
  })

  it('leaves a prerequisite hold alone while a watched ticket is still open after a reload', async () => {
    swarm(true)
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    h.runtime.store.tickets.save(ticket('watch-1'))
    await decide(one.ticket.id, { watch_tickets: ['watch-1'] })
    await h.runtime.idle()
    const before = holdWakes(one.ticket.id).length
    h.runtime.executor.resume()
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(holdWakes(one.ticket.id)).toHaveLength(before)
    expect(h.runtime.store.tickets.get(one.ticket.id)!.hold).toBeDefined()
  })

  it('releases a legacy unconditional hold on the executor pass, and a prerequisite wait past the old streak cap', async () => {
    swarm(true)
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const id = one.ticket.id
    // A hold written by an older version with no watched ticket: not an allowed wait any more.
    h.runtime.store.tickets.save({ ...h.runtime.store.tickets.get(id)!,
      hold: { at: new Date(Date.now() + 1000).toISOString(), reason: '等外部窗口', kind: 'waiting_external' } })
    const before = holdWakes(id).length
    await h.runtime.executor.swarmTick(id)
    await h.runtime.idle()
    expect(h.runtime.store.tickets.get(id)!.hold).toBeUndefined()
    expect(holdWakes(id).length).toBeGreaterThan(before)
    // A queue release is not capped by the old self-heal streak: three releases in a row do not stop the next one.
    h.runtime.store.tickets.save(ticket('watch-1'))
    const current = h.runtime.store.tickets.get(id)!
    const at = new Date(Date.now() + 2000).toISOString()
    h.runtime.store.tickets.save({ ...current, holdReleases: [1, 2, 3].map(step => ({ at, holdAt: new Date(Date.parse(at) - step * 60_000).toISOString(), why: 'old' })) })
    await decide(id, { watch_tickets: ['watch-1'] })
    await h.runtime.idle()
    const held = h.runtime.store.tickets.get(id)!
    expect(held.hold).toMatchObject({ kind: 'waiting_tickets', watchTickets: ['watch-1'] })
    h.runtime.store.tickets.save({ ...h.runtime.store.tickets.get('watch-1')!, ended: { at: new Date().toISOString(), by: 'executor', outcome: 'completed' } })
    await h.runtime.executor.swarmTick(id)
    await h.runtime.idle()
    await vi.waitFor(() => expect(h.runtime.store.tickets.get(id)!.hold).toBeUndefined(), { timeout: 3000 })
  })

  it('releases a satisfied prerequisite hold in a non-swarm executor too (holdHealth in the pass)', async () => {
    swarm(false)
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const id = one.ticket.id
    h.runtime.store.tickets.save(ticket('watch-1'))
    await decide(id, { watch_tickets: ['watch-1'] })
    await h.runtime.idle()
    const held = h.runtime.store.tickets.get(id)!
    expect(held.hold).toBeDefined()
    h.runtime.store.tickets.save({ ...h.runtime.store.tickets.get('watch-1')!, ended: { at: new Date().toISOString(), by: 'executor', outcome: 'completed' } })
    h.runtime.executor.reconcile()
    await h.runtime.idle()
    await vi.waitFor(() => expect(h.runtime.store.tickets.get(id)!.hold).toBeUndefined(), { timeout: 3000 })
  })
})
