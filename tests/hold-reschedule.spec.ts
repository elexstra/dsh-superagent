/**
 * hold 解冻后的队列排程（2026-12-27 重写）：hold 只等前置工单，前置单结束即解冻续接；旧的定时/外部复查消失。
 * T1 前置单结束后，下一次调度 pass 解冻并续接 review（不靠事件）
 * T2 reviewState=blocked 且无 hold/attention 的僵死单 30min 节流重投
 * T3 重载时旧式无条件 hold 解冻续接（不再保留 waitAt/nextCheckAt 复查排期）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { vi.useRealTimers(); await h.stop() })

const swarm = (on: boolean) => {
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, swarm: on } })
}
const reviewOf = (ticketId: string) => `review-${ticketId}`
const callsTo = (sessionId: string) => h.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === sessionId)
const holdWakeCalls = (ticketId: string) => callsTo(reviewOf(ticketId)).filter(call => call.text.includes('hold 解冻'))
const decideHold = (ticketId: string, args: Record<string, unknown>) => h.runTool(h.runtime.masterId, 'orchestrator_authorize',
  { ticket_id: ticketId, instruction: '继续等', hold: true, ...args })

describe('T1 前置单解冻后的排程续接', () => {
  it('前置工单结束后，下一次调度 pass 立即解冻 hold 并把续接消息交给 review', async () => {
    swarm(true)
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const ticketId = one.ticket.id
    h.runtime.store.tickets.save({
      id: 'watch-1', title: 'watch-1', decisionId: 'd', channels: [], assignments: [], inputs: [], undelivered: [],
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      origin: { triggerId: 'e1', triggerIds: ['e1'] },
      mandate: { strength: 'explicit', policyVersion: 'v', basis: { via: 'listed' }, actor: { source: 'feishu', id: 'ou_a' }, scope: '' },
    } as never)
    await decideHold(ticketId, { watch_tickets: ['watch-1'] })
    await h.runtime.idle()
    expect(h.runtime.store.tickets.get(ticketId)!.hold).toMatchObject({ kind: 'waiting_tickets', watchTickets: ['watch-1'] })
    h.deliveries.mockClear()

    // The prerequisite ends outside the ticket.ended event (for example an older record or a repair): the pass must still wake it.
    const watch = h.runtime.store.tickets.get('watch-1')!
    h.runtime.store.tickets.save({ ...watch, ended: { at: new Date().toISOString(), by: 'orchestrator', outcome: 'completed' } })
    h.runtime.executor.reconcile()
    await h.runtime.idle()

    await vi.waitFor(() => expect(h.runtime.store.tickets.get(ticketId)!.hold).toBeUndefined(), { timeout: 3000 })
    expect(holdWakeCalls(ticketId).length).toBeGreaterThan(0)
    expect(holdWakeCalls(ticketId)[0]!.text).toContain('断点续接')
  })
})

describe('T2 僵死 blocked 自愈', () => {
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

    // 有 hold（仍然等一个没结束的前置单）
    h.runtime.store.tickets.save({
      id: 'watch-1', title: 'watch-1', decisionId: 'd', channels: [], assignments: [], inputs: [], undelivered: [],
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      origin: { triggerId: 'e1', triggerIds: ['e1'] },
      mandate: { strength: 'explicit', policyVersion: 'v', basis: { via: 'listed' }, actor: { source: 'feishu', id: 'ou_a' }, scope: '' },
    } as never)
    h.runtime.store.tickets.save({ ...h.runtime.store.tickets.get(ticketId)!, attention: undefined,
      hold: { at: blockedAt, sinceAt: blockedAt, reason: '等前置单', kind: 'waiting_tickets', watchTickets: ['watch-1'] },
      reviewState: { state: 'blocked', at: blockedAt, summary: 'x' } })
    await h.runtime.executor.swarmTick(ticketId)
    expect(spy).not.toHaveBeenCalled()
  })
})

describe('T3 重载时旧式 hold 的收口', () => {
  it('旧式无条件 waiting_external hold 在 resume 时解冻并续接，不再靠复查排期', async () => {
    swarm(true)
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const ticketId = one.ticket.id
    const at = new Date().toISOString()
    h.runtime.store.tickets.save({ ...h.runtime.store.tickets.get(ticketId)!,
      hold: { at, sinceAt: at, reason: '等外部', kind: 'waiting_external', recheckEveryMs: 2 * 3_600_000, lastCheckedAt: at,
        nextCheckAt: new Date(Date.now() + 2 * 3_600_000).toISOString() }, updatedAt: at })
    h.deliveries.mockClear()
    h.runtime.executor.resume()
    await h.runtime.idle()
    await vi.waitFor(() => expect(h.runtime.store.tickets.get(ticketId)!.hold).toBeUndefined(), { timeout: 3000 })
    expect(holdWakeCalls(ticketId).length).toBeGreaterThan(0)
  })
})
