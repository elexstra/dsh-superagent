/**
 * 2026-12-26 自愈回归：卡死的 review / hold / 维修 ready 报告不靠人工点击也能重新获得一次决定。
 * - blocked review 的重投换新决定/消息 id，不能被上次送达记录和 DSH 历史去重吞掉；
 * - 蜂群 review 自己的 failed 报告落在 pending Assignment 上时，resume/stall 仍要认出它欠一个 verdict；
 * - 每个 pass 都兜底 hold：没有前置工单的旧式挂起直接解冻，维修单挂起交给 orchestrator；
 * - 维修单 ready 后久未关，定期提醒 orchestrator；
 * - review 后来的 blocked 新问题盖过旧 attention 时，旧提问被清掉（保留仍有效的当前提问）。
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { latestAssignment, waitsForPerson, type Ticket } from '../src/core/index.ts'
import { KV } from '../src/kv.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })

/** Flip the executor's swarm switch the way the panel writes it, before the ticket is created. */
const swarm = (on: boolean) => {
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, swarm: on } })
}
const deliveries = (sessionId: string) => h.deliveries.mock.calls.map(([call]) => call)
  .filter(call => call.sessionId === sessionId)
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()

it('re-drives a swarm review whose failed report sits on the latest pending Assignment', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const id = one.ticket.id
  const review = `review-${id}`
  const current = h.runtime.store.tickets.get(id)!
  const latest = latestAssignment(current)!
  const deliveredAt = new Date(Date.now() - 2 * 3_600_000).toISOString()
  const at = minutesAgo(31)
  const { attention: _attention, hold: _hold, ...base } = current
  h.runtime.store.tickets.save({ ...base, authorizedAt: deliveredAt, updatedAt: at,
    assignments: [...current.assignments.slice(0, -1), { ...latest, state: 'pending', deliveredAt,
      report: { state: 'failed', by: 'review', summary: '429 配额耗尽', at } }] })
  const stored = h.runtime.store.tickets.get(id)!
  expect(waitsForPerson(stored)).toBe(false)
  // Review has been woken by the tool dispatch above; mark its turn idle as DSH does when the turn ends.
  const agent = h.agents.get(review)!
  agent.status = 'running'
  h.ctx.emit('agent/status', { agent, status: 'running' } as never)
  agent.status = 'idle'
  h.ctx.emit('agent/status', { agent, status: 'idle' } as never)
  // The dispatch above made the review active now; age its activity with the ticket so this is the silent window.
  const executor = h.runtime.executor as unknown as { swarmActivity: { set(key: string, value: number): void } }
  executor.swarmActivity.set(review, Date.now() - 20 * 60_000)
  const before = deliveries(review).length
  await (h.runtime.executor as unknown as { stallReview(ticket: Ticket): Promise<void> }).stallReview(stored)
  await vi.waitFor(() => expect(deliveries(review).length).toBeGreaterThan(before))
  expect(deliveries(review).at(-1)?.text).toContain('执行体的完成通知')
})

it('re-delivers a blocked review with a fresh decision id instead of being swallowed by delivery dedupe', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const id = one.ticket.id
  const blockedAt = minutesAgo(31)
  const current = h.runtime.store.tickets.get(id)!
  const { attention: _attention, hold: _hold, ...base } = current
  h.runtime.store.tickets.save({ ...base, updatedAt: blockedAt,
    reviewState: { state: 'blocked', at: blockedAt, summary: '等外部结论' } })
  const blockedDecisions = () => deliveries(h.runtime.masterId).filter(call => call.text.includes('review 报 blocked'))
  expect(h.runtime.engine.resubmitReviewSettled(id)).toBe(true)
  await vi.waitFor(() => expect(blockedDecisions()).toHaveLength(1))
  const firstResubmit = h.runtime.store.tickets.get(id)!.reviewState!.resubmitAt!
  expect(h.runtime.store.get(KV.runtime.decisionDelivered(`review-blocked:${id}:${blockedAt}:resubmit:${firstResubmit}`))).toBeDefined()
  await new Promise(resolve => setTimeout(resolve, 5))
  expect(h.runtime.engine.resubmitReviewSettled(id)).toBe(true)
  await vi.waitFor(() => expect(blockedDecisions()).toHaveLength(2))
  expect(h.runtime.store.tickets.get(id)!.reviewState!.resubmitAt).not.toBe(firstResubmit)
})

it('releases legacy unconditional holds on every pass and reports a released maintenance hold to the orchestrator', async () => {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const id = one.ticket.id
  const review = `review-${id}`
  const past = minutesAgo(1)
  const holdAt = new Date(Date.now() + 1000).toISOString()
  const { attention: _attention, hold: _hold, ...base } = h.runtime.store.tickets.get(id)!
  h.runtime.store.tickets.save({ ...base, updatedAt: past,
    hold: { at: holdAt, sinceAt: holdAt, reason: '等上游回音', kind: 'waiting_external',
      lastCheckedAt: past, recheckEveryMs: 7_200_000, nextCheckAt: past } })
  h.runtime.executor.reconcile()
  await vi.waitFor(() => expect(deliveries(review).some(call => call.text.includes('hold 解冻'))).toBe(true))
  expect(h.runtime.store.tickets.get(id)!.hold).toBeUndefined()

  const repair = h.runtime.engine.maintenanceTicket('probe:hold-health', '挂起等待窗口', 3)
  const repairNow = h.runtime.store.tickets.get(repair.id)!
  h.runtime.store.tickets.save({ ...repairNow,
    hold: { at: past, sinceAt: past, reason: '等窗口', kind: 'waiting_schedule', wakeAt: past } })
  h.runtime.executor.reconcile()
  await vi.waitFor(() => expect(deliveries(h.runtime.masterId)
    .some(call => call.text.includes(`【hold 解冻】维修单 ${repair.id}`))).toBe(true))
  expect(h.runtime.store.tickets.get(repair.id)!.hold).toBeUndefined()
})

it('nudges the orchestrator when an open maintenance ticket stays unclosed after its ready report', async () => {
  const repair = h.runtime.engine.maintenanceTicket('probe:ready-nudge', '维修后仍未关单', 3)
  const current = h.runtime.store.tickets.get(repair.id)!
  const latest = latestAssignment(current)!
  const at = minutesAgo(31)
  h.runtime.store.tickets.save({ ...current,
    assignments: [...current.assignments.slice(0, -1), { ...latest, report: { state: 'ready', summary: '已修复', at } }] })
  const nudges = () => deliveries(h.runtime.masterId).filter(call => call.text.includes(`【维修单续办】维修单 ${repair.id}`))
  ;(h.runtime as unknown as { reconcileMaintenanceReports(): void }).reconcileMaintenanceReports()
  await vi.waitFor(() => expect(nudges()).toHaveLength(1))
  ;(h.runtime as unknown as { reconcileMaintenanceReports(): void }).reconcileMaintenanceReports()
  await h.runtime.idle()
  expect(nudges()).toHaveLength(1)
})

it('nudges the orchestrator when a maintenance worker stays idle after a blocked report', async () => {
  const repair = h.runtime.engine.maintenanceTicket('probe:blocked-nudge', '维修受阻待指令', 3)
  const current = h.runtime.store.tickets.get(repair.id)!
  const latest = latestAssignment(current)!
  const at = minutesAgo(31)
  h.runtime.store.tickets.save({ ...current, undelivered: [], updatedAt: at,
    assignments: [...current.assignments.slice(0, -1), { ...latest, state: 'running', report: { state: 'blocked', summary: '需要复测', at } }] })
  const nudges = () => deliveries(h.runtime.masterId).filter(call => call.text.includes(`【维修单待指令】维修单 ${repair.id}`))
  ;(h.runtime as unknown as { reconcileMaintenanceReports(): void }).reconcileMaintenanceReports()
  await vi.waitFor(() => expect(nudges()).toHaveLength(1))
  expect(nudges()[0]!.text).toContain('orchestrator_authorize')
  ;(h.runtime as unknown as { reconcileMaintenanceReports(): void }).reconcileMaintenanceReports()
  await h.runtime.idle()
  expect(nudges()).toHaveLength(1)
})

it('clears stale attention a later blocked review round superseded and leaves current ones alone', async () => {
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const id = one.ticket.id
  const store = h.runtime.store
  const ticket = store.tickets.get(id)!
  const before = ticket.updatedAt
  store.tickets.save({ ...ticket,
    attention: { id: 'attention:old', question: '旧问题？', askedAt: '2026-12-24T08:16:15.000Z', lastAskedAt: '2026-12-24T08:16:15.000Z', askCount: 1 },
    reviewState: { state: 'blocked', at: '2026-12-24T08:19:29.000Z', summary: '新问题？' } })
  expect(h.runtime.engine.settleStaleAttention()).toContain(id)
  const cleared = store.tickets.get(id)!
  expect(cleared.attention).toBeUndefined()
  expect(cleared.updatedAt).toBe(before)
  expect(h.runtime.engine.settleStaleAttention()).toEqual([])
  // A live same-question ask newer than the blocked round, and a same-question re-report, are kept.
  store.tickets.save({ ...cleared,
    attention: { id: 'attention:fresh', question: '新问题？', askedAt: '2026-12-24T08:20:00.000Z', lastAskedAt: '2026-12-24T08:20:00.000Z', askCount: 1 } })
  expect(h.runtime.engine.settleStaleAttention()).toEqual([])
  store.tickets.save({ ...store.tickets.get(id)!,
    attention: { id: 'attention:same', question: '新问题？', askedAt: '2026-12-24T08:16:00.000Z', lastAskedAt: '2026-12-24T08:16:00.000Z', askCount: 1 } })
  expect(h.runtime.engine.settleStaleAttention()).toEqual([])
  expect(store.tickets.get(id)!.attention?.id).toBe('attention:same')
})
