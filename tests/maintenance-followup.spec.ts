/**
 * 维修单顺带发现转普通 follow-up 路由（架构卷宗 §五，2026-12-23 主人追加定案）：
 * - 只有「已结案且带 execution」的维修单进入正常池 / verify / followup 链路，在办单与无 execution 的老单照旧拒收；
 * - `orchestrator_maintenance_close` / `Tickets.closeMaintenance` 的可选 followups 走 `tagged` 校验并记在维修单上；
 * - 派生子单是标准普通工单：不带维修字段、basis 是 `review-followup`、`origin.followupOf` 指向维修单。
 * 池视图的夹具用法同 `tests/followup-pool-maintenance.spec.ts`。
 */
import { afterEach, expect, it } from 'vitest'
import { harness } from './fixtures/core.ts'
import { startRuntime, type Host } from './fixtures/host.ts'
import { settleFollowupPool } from '../src/app/migration.ts'
import { maintenanceTicket, unclaimedFollowups, unjudgedFollowups, type Ticket } from '../src/core/index.ts'
import { SettingsSchema, settingsPolicy } from '../src/policy.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })
const AT = '2026-12-12T00:00:00.000Z'

/** 一张可直接落库的工单：默认已结束、带执行目录；`overrides` 盖掉用例关心的字段。 */
function ticket(id: string, overrides: Partial<Ticket> = {}): Ticket {
  const base = {
    id, title: id, decisionId: `decision-${id}`, createdAt: AT, updatedAt: AT,
    mandate: { strength: 'explicit', policyVersion: 'v1', basis: { via: 'listed' }, actor: { source: 'feishu', id: 'ou_alice' }, scope: '' },
    channels: [], assignments: [], inputs: [], undelivered: [], ended: { at: AT, by: 'executor', outcome: 'completed' },
    execution: { name: `seed-${id}`, directory: `C:/worktrees/seed-${id}`, assignment: 'Do it.' },
    origin: { triggerId: `trigger-${id}`, triggerIds: [] },
  } as unknown as Ticket
  return { ...base, ...overrides }
}
/** 维修单字段：`maintenanceTicket` 只认它是否定义。 */
const repairFields = { maintenance: { problem: { code: 'flow:test', detail: '探针失败' }, occurrences: 3, at: AT } }
/** 一条已判的 verdict；缺省是进池的 confirmed。 */
const verdict = (items: readonly string[], state: 'confirmed' | 'rejected' = 'confirmed') =>
  ({ at: AT, state, facts: '断言 → file:model.ts:1 → 成立', reason: '成立', items: [...items] })
/** 每条 follow-up 的标签记录。 */
const entries = (items: readonly string[], tags: readonly string[] = ['维护']) => items.map(text => ({ text, tags: [...tags] }))

it('pools a maintenance ticket\'s findings like any other ended ticket\'s', () => {
  const items = ['顺带发现 A']
  const repair = ticket('repair', { ...repairFields, followups: items, followupTags: entries(items), followupVerdicts: [verdict(items)] })
  const revoked = ticket('repair-revoked', { ...repairFields, revoked: { at: AT, reason: '过期' }, followups: ['注销发现'],
    followupTags: entries(['注销发现']), followupVerdicts: [verdict(['注销发现'])] })
  const all = [repair, revoked]
  // 池不按维修字段排除：已结案的维修单和普通单一样欠接手；注销单仍是历史参考，不因放开而进池。
  expect(unclaimedFollowups(repair, all)).toEqual(items)
  expect(unclaimedFollowups(revoked, all)).toEqual([])
  // 还没判过的条目仍欠主会话一条核查。
  const unjudged = ticket('repair-unjudged', { ...repairFields, followups: items, followupTags: entries(items) })
  expect(unjudgedFollowups(unjudged, [...all, unjudged])).toEqual(items)
})

it('opens an ordinary ticket from an ended maintenance ticket, linked by followupOf', () => {
  const { engine, repo } = harness()
  repo.tickets.save(ticket('repair', { ...repairFields, followups: ['顺带发现 A'], followupTags: entries(['顺带发现 A']),
    followupVerdicts: [verdict(['顺带发现 A'])] }))
  const child = engine.followupTicket('repair', ['顺带发现 A']) as Ticket
  // 标准普通工单：没有维修字段，basis 是 review-followup（不带 source: 'maintenance'）。
  expect(maintenanceTicket(child)).toBe(false)
  expect(child.maintenance).toBeUndefined()
  expect(child.mandate.basis).toEqual({ via: 'review-followup' })
  expect(child.origin.followupOf).toBe('repair')
  // 普通工单列表按同一判据看见它：不是维修单、也不是历史维修记录。
  expect(repo.tickets.list().filter(value => !maintenanceTicket(value) && value.mandate.basis.source !== 'maintenance').map(value => value.id))
    .toContain(child.id)
})

it('joins a maintenance ticket\'s tail through links', () => {
  const { engine, repo } = harness()
  repo.tickets.save(ticket('source', { followups: ['要做的 A'], followupTags: entries(['要做的 A']), followupVerdicts: [verdict(['要做的 A'])] }))
  repo.tickets.save(ticket('repair', { ...repairFields, followups: ['维修顺带 B'], followupTags: entries(['维修顺带 B']),
    followupVerdicts: [verdict(['维修顺带 B'])] }))
  const child = engine.followupTicket('source', ['要做的 A'], undefined, ['repair']) as Ticket
  expect(child.origin.followupOf).toBe('source')
  expect(child.origin.links).toEqual(['repair'])
  expect(child.mandate.scope.split('\n')).toEqual(['要做的 A', '维修顺带 B'])
})

it('aggregates a whole pool an ended maintenance ticket left', () => {
  const { engine, repo } = harness()
  const items = ['维修 A', '维修 B']
  repo.tickets.save(ticket('repair', { ...repairFields, updatedAt: '2026-01-01T00:00:00.000Z', followups: items,
    followupTags: entries(items), followupVerdicts: [verdict(items)] }))
  const opened = engine.aggregateFollowups()
  expect(opened).toHaveLength(1)
  expect(opened[0]!.origin.aggregate).toEqual({ source: 'repair' })
  expect(opened[0]!.origin.followupOf).toBe('repair')
  expect(opened[0]!.mandate.scope.split('\n')).toEqual(items)
})

it('holds the derived mandate under the real Policy', () => {
  const policy = settingsPolicy(SettingsSchema.parse({}), { scope: () => ({ listened: true, observed: false }) })
  const mandate = { strength: 'explicit', policyVersion: 'v', basis: { via: 'review-followup' },
    actor: { source: 'maintenance', id: 'ops' }, scope: '顺带发现 A' } as unknown as Parameters<typeof policy.revalidate>[0]
  // 源单（via maintenance）与派生单（via review-followup）都成立；派生单不读 source: 'maintenance'。
  expect(policy.revalidate(mandate)).toBe(true)
  expect(policy.revalidate({ ...mandate, basis: { via: 'maintenance' } })).toBe(true)
})

const settle = async () => { for (let turn = 0; turn < 4; turn++) await h!.runtime.idle() }
/** Files a maintenance ticket, has its worker report ready, and returns the ticket id and worker Session. */
async function readyRepair(code = 'flow:test'): Promise<{ ticketId: string; worker: string }> {
  h = await startRuntime()
  const filed = await h.runTool(h.runtime.masterId, 'orchestrator_maintenance', { error_code: code, error_detail: '探针失败', occurrences: 3 }) as { ticket_id: string }
  await settle()
  const worker = `worker-${filed.ticket_id}`
  await h.runTool(worker, 'orchestrator_report', { state: 'ready', summary: '修好了。\n\n命令：pnpm test\n实际输出：1 passed' })
  await settle()
  return { ticketId: filed.ticket_id, worker }
}

it('closes a maintenance ticket with tagged findings, which the main Session verifies and takes up as an ordinary ticket', async () => {
  const { ticketId } = await readyRepair()
  const closed = await h!.runTool(h!.runtime.masterId, 'orchestrator_maintenance_close', { ticket_id: ticketId,
    recheck: 'pwsh -c "node state/pass.mjs" → 通过', followups: [{ text: '补一条回归测试', tags: ['测试'] }] }) as { closed: unknown; followups: string[] }
  expect(closed.closed).toBeTruthy()
  expect(closed.followups).toEqual(['补一条回归测试'])
  const repair = h!.runtime.store.tickets.get(ticketId)!
  expect(repair.ended).toMatchObject({ outcome: 'completed', by: 'orchestrator' })
  expect(repair.followupTags).toEqual([{ text: '补一条回归测试', tags: ['测试'] }])
  // 启动清理不再替它收口：可转出的维修单条目照常留在池里（还没判过，先欠核查）。
  expect(settleFollowupPool(h!.runtime.store)).toEqual([])
  expect(unjudgedFollowups(repair, h!.runtime.store.tickets.list())).toEqual(['补一条回归测试'])
  // 主会话核过再开单：verify → followup，子单是普通工单。
  await h!.runTool(h!.runtime.masterId, 'orchestrator_verify', { ticket_id: ticketId,
    verdicts: [{ followups: ['补一条回归测试'], state: 'confirmed', facts: '断言 → file:tests/x.spec.ts:1 → 成立', reason: '成立' }] })
  const opened = await h!.runTool(h!.runtime.masterId, 'orchestrator_followup', { ticket_id: ticketId, followups: ['补一条回归测试'] }) as { ticket_id: string }
  const child = h!.runtime.store.tickets.get(opened.ticket_id)!
  expect(child.maintenance).toBeUndefined()
  expect(child.mandate.basis).toEqual({ via: 'review-followup' })
  expect(child.origin.followupOf).toBe(ticketId)
  // 工作目录由 prepareFollowup 派生在维修单目录旁边，不是同一个目录。
  expect(child.execution!.directory).not.toBe(repair.execution!.directory)
  expect(child.execution!.directory).toContain(`${repair.execution!.name}-followup-`)
})

it('refuses an unknown tag when closing, writing no finding and leaving the repair open', async () => {
  const { ticketId } = await readyRepair()
  await expect(h!.runTool(h!.runtime.masterId, 'orchestrator_maintenance_close', { ticket_id: ticketId, recheck: '再次通过',
    followups: [{ text: '坏标签', tags: ['不存在的标签'] }] })).rejects.toThrow(/not in it/)
  const repair = h!.runtime.store.tickets.get(ticketId)!
  expect(repair.maintenance?.closed).toBeUndefined()
  expect(repair.followups).toBeUndefined()
  expect(repair.ended).toBeUndefined()
})
