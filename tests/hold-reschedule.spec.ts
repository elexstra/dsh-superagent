/**
 * hold 自动排期与复查唤醒（工单 b2d8fdf5 / 卷宗 fix-hold-rescheduler-and-wake-gaps）：
 * T1 waiting_external 到期复查唤醒 + 指数退避续排（不释放、不打扰人）
 * T2 waiting_tickets 前置单结案直驱秒醒
 * T3 reviewState=blocked 且无 hold/attention 的僵死单 30min 节流重投
 * T4 远期 wakeAt 6h 分片（不溢出、不立即误触发，到期触发）
 * T5 重载后按 nextCheckAt / 远期 wakeAt 正确续排
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'
import { KV } from '../src/kv.ts'
import { HOLD_EXTERNAL_RECHECK_MAX_MS, HOLD_EXTERNAL_RECHECK_MS, HOLD_RECHECK_TIMER_SLICE_MS } from '../src/core/index.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { vi.useRealTimers(); await h.stop() })

const swarm = (on: boolean) => {
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, swarm: on } })
}
const reviewOf = (ticketId: string) => `review-${ticketId}`
const callsTo = (sessionId: string) => h.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === sessionId)
const holdRecheckCalls = (ticketId: string) => callsTo(reviewOf(ticketId)).filter(call => call.text.includes('【hold 外部等待复查】'))
const holdWakeCalls = (ticketId: string) => callsTo(reviewOf(ticketId)).filter(call => call.text.includes('hold 自愈'))
// 2026-12-20：只有 orchestrator 能落 hold；review 侧调用一律拒收。
const decideHold = (ticketId: string, args: Record<string, unknown>) => h.runTool(h.runtime.masterId, 'orchestrator_authorize',
  { ticket_id: ticketId, instruction: '继续等', hold: true, ...args })

describe('T1 waiting_external 周期复查排期', () => {
  it('到 recheckEveryMs 触发复查唤醒，不解除 hold、不打扰人；连续未满足指数退避封顶 24h', async () => {
    swarm(true)
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const ticketId = one.ticket.id
    const at = new Date(Date.now() - 10_000).toISOString()
    // 种一个已到期的 waiting_external hold（模拟旧记录/到点）。
    h.runtime.store.tickets.save({
      ...h.runtime.store.tickets.get(ticketId)!,
      hold: { at, sinceAt: at, reason: '等上游窗口', kind: 'waiting_external', recheckEveryMs: HOLD_EXTERNAL_RECHECK_MS, lastCheckedAt: at,
        nextCheckAt: new Date(Date.now() - 1).toISOString() },
      updatedAt: at,
    })
    h.deliveries.mockClear()

    await h.runtime.executor.swarmTick(ticketId)

    const t1 = h.runtime.store.tickets.get(ticketId)!
    expect(t1.hold).toMatchObject({ kind: 'waiting_external', reason: '等上游窗口' })
    expect(t1.hold?.at).toBe(at)
    expect(t1.hold?.sinceAt).toBe(at)
    expect(t1.hold?.lastCheckedAt).not.toBe(at)
    expect(t1.hold?.recheckEveryMs).toBe(4 * 3_600_000) // 2h -> 4h
    const next1 = Date.parse(t1.hold?.nextCheckAt ?? '')
    const last1 = Date.parse(t1.hold?.lastCheckedAt ?? '')
    expect(Number.isFinite(next1)).toBe(true)
    expect(next1 - last1).toBe(4 * 3_600_000)
    expect(holdRecheckCalls(ticketId)).toHaveLength(1)
    expect(holdRecheckCalls(ticketId)[0]!.text).toContain('一手只读复查')
    expect(holdRecheckCalls(ticketId)[0]!.text).toContain('不要打扰前厅/主人')
    expect(holdRecheckCalls(ticketId)[0]!.text).toContain('不要调用 orchestrator_review_result 或 orchestrator_authorize')
    expect(holdRecheckCalls(ticketId)[0]!.text).toContain('本轮直接结束')
    expect(holdWakeCalls(ticketId)).toHaveLength(0) // 不解除 hold

    // 第二次：把 nextCheckAt 拨到已到期，验证 4h -> 8h。
    h.runtime.store.tickets.save({ ...h.runtime.store.tickets.get(ticketId)!, hold: { ...t1.hold!, nextCheckAt: new Date(Date.now() - 1).toISOString() } })
    await h.runtime.executor.swarmTick(ticketId)
    const t2 = h.runtime.store.tickets.get(ticketId)!
    expect(t2.hold?.recheckEveryMs).toBe(8 * 3_600_000)
    expect(Date.parse(t2.hold?.nextCheckAt ?? '') - Date.parse(t2.hold?.lastCheckedAt ?? '')).toBe(8 * 3_600_000)

    // 继续退避到封顶 24h。
    for (const expected of [16 * 3_600_000, 24 * 3_600_000, 24 * 3_600_000]) {
      h.runtime.store.tickets.save({ ...h.runtime.store.tickets.get(ticketId)!, hold: { ...h.runtime.store.tickets.get(ticketId)!.hold!, nextCheckAt: new Date(Date.now() - 1).toISOString() } })
      await h.runtime.executor.swarmTick(ticketId)
      const cur = h.runtime.store.tickets.get(ticketId)!.hold!
      expect(cur.recheckEveryMs).toBe(expected)
      expect(Date.parse(cur.nextCheckAt ?? '') - Date.parse(cur.lastCheckedAt ?? '')).toBe(expected)
    }
    // 仍未解除，且只发了复查提示（每个到期点一次；重复 tick 同一到期点不重复）。
    expect(h.runtime.store.tickets.get(ticketId)!.hold?.kind).toBe('waiting_external')
  })

  it('keeps a covering waiting_external hold when review reports an unmet recheck via review_result(passed=false)', async () => {
    swarm(true)
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const ticketId = one.ticket.id
    const review = reviewOf(ticketId)
    const base = h.runtime.store.tickets.get(ticketId)!
    // 2026-12-24（维修单 d930d160，来源 5fb17fca 07:46Z）：复查未满足时 review 若用 passed=false 报「保持等待」，
    // 不得把它当授权恢复执行而清掉正在覆盖的 waiting_external hold。
    const at = new Date(Math.max(Date.now(), Date.parse(base.authorizedAt ?? '') || 0,
      ...base.inputs.map(input => Date.parse(input.at) || 0)) + 1).toISOString()
    const nextCheckAt = new Date(Date.parse(at) + HOLD_EXTERNAL_RECHECK_MS).toISOString()
    h.runtime.store.tickets.save({
      ...base,
      hold: { at, sinceAt: at, reason: '等共享仓清场', kind: 'waiting_external', staleAfterMs: 14 * 24 * 3_600_000,
        recheckEveryMs: HOLD_EXTERNAL_RECHECK_MS, lastCheckedAt: at, nextCheckAt },
      updatedAt: at,
    })
    const held = h.runtime.store.tickets.get(ticketId)!
    const authorizedAt = held.authorizedAt
    const kept = await h.runTool(review, 'orchestrator_review_result', {
      ticket_id: ticketId, passed: false,
      instruction: '只读复查（未改任何文件）：条件未满足，保持等待；不要重新派工。',
    }) as Record<string, unknown>
    await h.runtime.idle()
    const after = h.runtime.store.tickets.get(ticketId)!
    expect(after.hold).toMatchObject({ at, sinceAt: at, kind: 'waiting_external', nextCheckAt })
    expect(after.authorizedAt).toBe(authorizedAt)
    expect(after.reviewState?.state).not.toBe('reworking')
    expect(kept).toMatchObject({ ticket_id: ticketId, resumed: false, hold_kept: true })

    // 条件满足后显式授权才恢复执行：authorize 照旧解除 hold 并推进下一步。
    await h.runTool(review, 'orchestrator_authorize', { ticket_id: ticketId, instruction: '条件已满足：合入 fac764f 并继续闭环' })
    await h.runtime.idle()
    const resumed = h.runtime.store.tickets.get(ticketId)!
    expect(resumed.hold).toBeUndefined()
    expect(resumed.authorizedAt).not.toBe(authorizedAt)
  })
  it('未到期的 waiting_external 不复查不解除，只续排', async () => {
    swarm(true)
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const ticketId = one.ticket.id
    const at = new Date().toISOString()
    const nextCheckAt = new Date(Date.now() + 2 * 3_600_000).toISOString()
    h.runtime.store.tickets.save({ ...h.runtime.store.tickets.get(ticketId)!, hold: { at, sinceAt: at, reason: '等外部', kind: 'waiting_external', recheckEveryMs: HOLD_EXTERNAL_RECHECK_MS, lastCheckedAt: at, nextCheckAt }, updatedAt: at })
    h.deliveries.mockClear()
    await h.runtime.executor.swarmTick(ticketId)
    const t = h.runtime.store.tickets.get(ticketId)!
    expect(t.hold?.nextCheckAt).toBe(nextCheckAt)
    expect(t.hold?.lastCheckedAt).toBe(at)
    expect(holdRecheckCalls(ticketId)).toHaveLength(0)
    expect(holdWakeCalls(ticketId)).toHaveLength(0)
  })
})

describe('T2 waiting_tickets 前置单结案直驱秒醒', () => {
  it('前置单 end 后 watcher 毫秒级直驱解冻唤醒', async () => {
    swarm(true)
    const a = await h.acceptedTicket(feishu('1', '@bot 修 A'))
    const b = await h.acceptedTicket(feishu('2', '@bot 修 B'))
    await decideHold(a.ticket.id, { hold_kind: 'waiting_tickets', watch_tickets: [b.ticket.id] })
    await h.runtime.idle()
    expect(h.runtime.store.tickets.get(a.ticket.id)!.hold?.kind).toBe('waiting_tickets')

    // B 走到 pendingClose 再由 orchestrator 正式关单 -> ticket.ended -> wakeWaitingTickets。
    await h.runTool(reviewOf(b.ticket.id), 'orchestrator_review_result', { ticket_id: b.ticket.id, passed: true })
    await h.runtime.idle()
    h.deliveries.mockClear()
    await h.runTool(h.runtime.masterId, 'orchestrator_verify', { ticket_id: b.ticket.id, close: true })
    await h.runtime.idle()

    await vi.waitFor(() => {
      expect(h.runtime.store.tickets.get(a.ticket.id)!.hold).toBeUndefined()
    }, { timeout: 3000 })
    expect(holdWakeCalls(a.ticket.id).length).toBeGreaterThan(0)
  })
})

describe('T3 僵死 blocked 自愈', () => {
  it('reviewState blocked + 无 hold + 无 attention，静默>=30min 重投 review_settled；节流防重复', async () => {
    swarm(true)
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const ticketId = one.ticket.id
    const blockedAt = new Date(Date.now() - 31 * 60_000).toISOString()
    h.runtime.store.tickets.save({ ...h.runtime.store.tickets.get(ticketId)!, reviewState: { state: 'blocked', at: blockedAt, summary: '等外部结论' }, updatedAt: blockedAt })
    const spy = vi.spyOn(h.runtime.engine, 'resubmitReviewSettled')

    await h.runtime.executor.swarmTick(ticketId)
    expect(spy).toHaveBeenCalledWith(ticketId)
    expect(spy.mock.results.some(r => r.value === true)).toBe(true)

    // 节流：短时间内再次 tick 不重复重投。
    spy.mockClear()
    await h.runtime.executor.swarmTick(ticketId)
    expect(spy).not.toHaveBeenCalled()
  })

  it('有 attention / 有 hold / 未超时 不触发', async () => {
    swarm(true)
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const ticketId = one.ticket.id
    const spy = vi.spyOn(h.runtime.engine, 'resubmitReviewSettled')

    // 未超时
    h.runtime.store.tickets.save({ ...h.runtime.store.tickets.get(ticketId)!, reviewState: { state: 'blocked', at: new Date(Date.now() - 5 * 60_000).toISOString(), summary: 'x' } })
    await h.runtime.executor.swarmTick(ticketId)
    expect(spy).not.toHaveBeenCalled()

    // 有 attention
    const blockedAt = new Date(Date.now() - 31 * 60_000).toISOString()
    h.runtime.store.tickets.save({ ...h.runtime.store.tickets.get(ticketId)!, attention: { id: 'a1', question: 'q', askedAt: blockedAt }, reviewState: { state: 'blocked', at: blockedAt, summary: 'x' } })
    await h.runtime.executor.swarmTick(ticketId)
    expect(spy).not.toHaveBeenCalled()

    // 有 hold
    h.runtime.store.tickets.save({ ...h.runtime.store.tickets.get(ticketId)!, attention: undefined, hold: { at: blockedAt, sinceAt: blockedAt, reason: '等人', kind: 'waiting_external', nextCheckAt: new Date(Date.now() + 3_600_000).toISOString() }, reviewState: { state: 'blocked', at: blockedAt, summary: 'x' } })
    await h.runtime.executor.swarmTick(ticketId)
    expect(spy).not.toHaveBeenCalled()
  })
})

describe('T4 远期 wakeAt 分片不溢出', () => {
  it('超 24.8 天 delay 分片不立即误触发，到期后触发', async () => {
    swarm(true)
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const ticketId = one.ticket.id
    const far = new Date(Date.now() + 30 * 24 * 3_600_000).toISOString() // 30 天后
    h.runtime.store.tickets.save({ ...h.runtime.store.tickets.get(ticketId)!, hold: { at: new Date().toISOString(), sinceAt: new Date().toISOString(), reason: '等远期窗口', kind: 'waiting_schedule', wakeAt: far }, updatedAt: new Date().toISOString() })

    const delays: number[] = []
    const original = globalThis.setTimeout
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: any, ms?: number, ...args: any[]) => {
      if (typeof ms === 'number') delays.push(ms)
      return original(fn, ms, ...args)
    }) as any)

    await h.runtime.executor.swarmTick(ticketId)
    spy.mockRestore()

    const holdDelays = delays.filter(d => d >= 60_000)
    expect(holdDelays.length).toBeGreaterThan(0)
    expect(holdDelays.every(d => d <= HOLD_RECHECK_TIMER_SLICE_MS)).toBe(true)
    expect(delays.every(d => d <= 2_147_483_647)).toBe(true)
    expect(h.runtime.store.tickets.get(ticketId)!.hold?.kind).toBe('waiting_schedule')

    // 到期后触发释放。
    h.runtime.store.tickets.save({ ...h.runtime.store.tickets.get(ticketId)!, hold: { ...h.runtime.store.tickets.get(ticketId)!.hold!, wakeAt: new Date(Date.now() - 1).toISOString() } })
    h.deliveries.mockClear()
    await h.runtime.executor.swarmTick(ticketId)
    await vi.waitFor(() => expect(h.runtime.store.tickets.get(ticketId)!.hold).toBeUndefined(), { timeout: 3000 })
  })
})

describe('T5 重载续排', () => {
  it('带 nextCheckAt 的 waiting_external 在 resume 后按 nextCheckAt 正确续排不丢失', async () => {
    swarm(true)
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const ticketId = one.ticket.id
    const at = new Date(Date.now() - 60_000).toISOString()
    const nextCheckAt = new Date(Date.now() + 2 * 3_600_000).toISOString()
    h.runtime.store.tickets.save({ ...h.runtime.store.tickets.get(ticketId)!, hold: { at, sinceAt: at, reason: '等外部', kind: 'waiting_external', recheckEveryMs: HOLD_EXTERNAL_RECHECK_MS, lastCheckedAt: at, nextCheckAt }, updatedAt: at })

    const delays: number[] = []
    const original = globalThis.setTimeout
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: any, ms?: number, ...args: any[]) => {
      if (typeof ms === 'number') delays.push(ms)
      return original(fn, ms, ...args)
    }) as any)

    h.runtime.executor.dispose()
    h.runtime.executor.resume()
    await h.runtime.idle()
    spy.mockRestore()

    const t = h.runtime.store.tickets.get(ticketId)!
    expect(t.hold?.kind).toBe('waiting_external')
    expect(t.hold?.nextCheckAt).toBe(nextCheckAt)
    expect(holdRecheckCalls(ticketId)).toHaveLength(0)
    const holdDelays = delays.filter(d => d >= 60_000)
    expect(holdDelays.some(d => d > 3_600_000 && d <= 2 * 3_600_000 + 120_000)).toBe(true)
  })

  it('远期 waiting_schedule 在 resume 后分片续排不丢失，到期后可触发', async () => {
    swarm(true)
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const ticketId = one.ticket.id
    const far = new Date(Date.now() + 30 * 24 * 3_600_000).toISOString()
    h.runtime.store.tickets.save({ ...h.runtime.store.tickets.get(ticketId)!, hold: { at: new Date().toISOString(), sinceAt: new Date().toISOString(), reason: '等远期', kind: 'waiting_schedule', wakeAt: far }, updatedAt: new Date().toISOString() })

    const delays: number[] = []
    const original = globalThis.setTimeout
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: any, ms?: number, ...args: any[]) => {
      if (typeof ms === 'number') delays.push(ms)
      return original(fn, ms, ...args)
    }) as any)

    h.runtime.executor.dispose()
    h.runtime.executor.resume()
    await h.runtime.idle()
    spy.mockRestore()

    const holdDelays = delays.filter(d => d >= 60_000)
    expect(holdDelays.length).toBeGreaterThan(0)
    expect(holdDelays.every(d => d <= HOLD_RECHECK_TIMER_SLICE_MS)).toBe(true)
    expect(h.runtime.store.tickets.get(ticketId)!.hold?.kind).toBe('waiting_schedule')

    h.runtime.store.tickets.save({ ...h.runtime.store.tickets.get(ticketId)!, hold: { ...h.runtime.store.tickets.get(ticketId)!.hold!, wakeAt: new Date(Date.now() - 1).toISOString() } })
    h.deliveries.mockClear()
    h.runtime.executor.resume()
    await vi.waitFor(() => expect(h.runtime.store.tickets.get(ticketId)!.hold).toBeUndefined(), { timeout: 3000 })
  })
})
