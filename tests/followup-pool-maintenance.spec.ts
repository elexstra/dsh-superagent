/**
 * 维修单的 follow-up 尾巴与普通单走同一条链路（工单 a2c41529）：
 * - 池的唯一口径（`src/core/model.ts` 的 `pooled` / `unjudgedFollowups`）不再按维修字段排除，注销单仍不欠；
 * - 来源聚合、标签聚合、手工并单的 links 都接手已结案且带执行目录的维修单，未结案或没有执行目录的仍拒收；
 * - 启动清理 `settleFollowupPool`（`src/app/migration.ts`）不再给维修单条目记收口，只补 `未分类` 的真实标签，幂等。
 * 池视图与夹具的用法同 `tests/followup-tags.spec.ts`。
 */
import { afterEach, expect, it } from 'vitest'
import { startRuntime, type Host } from './fixtures/host.ts'
import { harness } from './fixtures/core.ts'
import { settleFollowupPool, tagLegacyFollowups } from '../src/app/migration.ts'
import { DEFAULT_FOLLOWUP_TAGS, UNTAGGED_FOLLOWUP, aggregatablePool, followupGroups, followupPool, followupSourceGroups,
  unclaimedFollowups, unjudgedFollowups, type Ticket } from '../src/core/index.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })
const AT = '2026-12-12T00:00:00.000Z'

/** 一张可直接落库的工单：默认已结束、带执行目录；`overrides` 盖掉池用例关心的字段。 */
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

/** A Store-shaped fake for the migration's reads; `saved` holds what it wrote. */
function fakeStore(rows: readonly Ticket[], tags: readonly string[] = DEFAULT_FOLLOWUP_TAGS) {
  const saved = new Map(rows.map(row => [row.id, structuredClone(row)]))
  const store = {
    tickets: {
      get: (id: string) => saved.get(id),
      save: (value: Ticket) => { saved.set(value.id, structuredClone(value)) },
      list: () => [...saved.values()].reverse(),
      open: () => [...saved.values()].filter(value => !value.ended),
      active: () => [],
    },
    atomic: <T>(work: () => T): T => work(),
    settings: () => ({ followup: { tags: [...tags] } }),
  } as unknown as Parameters<typeof settleFollowupPool>[0]
  return { store, saved }
}

it('pools a maintenance ticket\'s judged follow-ups like any other ticket\'s, and still skips a revoked one', () => {
  const items = ['维修尾巴 A', '维修尾巴 B']
  const repair = ticket('repair', { ...repairFields, followups: items, followupTags: entries(items), followupVerdicts: [verdict(items)] })
  const normal = ticket('normal', { followups: ['普通尾巴'], followupTags: entries(['普通尾巴']), followupVerdicts: [verdict(['普通尾巴'])] })
  const revoked = ticket('revoked', { ...repairFields, revoked: { at: AT, reason: '过期' }, followups: ['注销尾巴'],
    followupTags: entries(['注销尾巴']), followupVerdicts: [verdict(['注销尾巴'])] })
  const all = [repair, normal, revoked]
  const textsOf = (id: string, view: readonly { ticketId: string; text: string }[] = followupPool(all)) =>
    view.filter(item => item.ticketId === id).map(item => item.text)
  // 池、可聚合池、来源分组与标签分组都看见维修单的条目，与普通单同口径。
  expect(textsOf('repair')).toEqual(items)
  expect(textsOf('repair', aggregatablePool(all))).toEqual(items)
  expect(followupSourceGroups(all).find(group => group.ticketId === 'repair')!.items.map(item => item.text)).toEqual(items)
  expect(followupGroups(all).flatMap(group => group.items).filter(item => item.ticketId === 'repair').map(item => item.text)).toEqual(items)
  // 口径本身：判过的条目不再欠核查，已结案的维修单和普通单一样欠接手。
  expect(unclaimedFollowups(repair, all)).toEqual(items)
  expect(unjudgedFollowups(repair, all)).toEqual([])
  // 注销单仍是历史参考，不因维修字段放开而进池。
  expect(textsOf('revoked')).toEqual([])
  expect(unclaimedFollowups(revoked, all)).toEqual([])
})

it('opens a source aggregate for a maintenance ticket\'s whole pool', async () => {
  const items = ['维修 A', '维修 B']
  h = await startRuntime(store => store.tickets.save(ticket('repair', { ...repairFields, followups: items,
    followupTags: entries(items), followupVerdicts: [verdict(items)] })))
  await pass(h)
  const opened = h.runtime.store.tickets.list().filter(value => value.origin.aggregate)
  expect(opened).toHaveLength(1)
  expect(opened[0]!.origin.aggregate).toEqual({ source: 'repair' })
  expect(opened[0]!.mandate.scope.split('\n').sort()).toEqual([...items].sort())
})

it('counts a maintenance entry toward a tag pool', async () => {
  h = await startRuntime(store => {
    for (let index = 0; index < 4; index++) store.tickets.save(ticket(`tag-${index}`, { followups: [`维护项 ${index}`],
      followupTags: entries([`维护项 ${index}`]), followupVerdicts: [verdict([`维护项 ${index}`])] }))
    store.tickets.save(ticket('repair', { ...repairFields, followups: ['维修项'], followupTags: entries(['维修项']), followupVerdicts: [verdict(['维修项'])] }))
  })
  // 4 条普通 + 1 条维修：维修单的条目同样计数，正好满 5。
  expect(followupGroups(h.runtime.store.tickets.list()).find(group => group.tag === '维护')!.items).toHaveLength(5)
  await pass(h)
  const opened = h.runtime.store.tickets.list().filter(value => value.origin.aggregate)
  expect(opened).toHaveLength(1)
  expect(opened[0]!.mandate.scope.split('\n')).toContain('维修项')
})

it('lets a maintenance ticket be a source of a tag aggregate', async () => {
  const repairItem = '维修项'
  h = await startRuntime(store => {
    for (let index = 0; index < 5; index++) store.tickets.save(ticket(`tag-${index}`, { followups: [`维护项 ${index}`],
      followupTags: entries([`维护项 ${index}`]), followupVerdicts: [verdict([`维护项 ${index}`])] }))
    store.tickets.save(ticket('repair', { ...repairFields, followups: [repairItem], followupTags: entries([repairItem]), followupVerdicts: [verdict([repairItem])] }))
  })
  await pass(h)
  const opened = h.runtime.store.tickets.list().filter(value => value.origin.aggregate)
  expect(opened).toHaveLength(1)
  // 维修单 id 排序最前，成了这张标签聚合单的主来源；它的条目也写进 scope。
  expect([opened[0]!.origin.followupOf, ...opened[0]!.origin.links ?? []]).toContain('repair')
  expect(opened[0]!.mandate.scope.split('\n')).toContain(repairItem)
})

it('links an ended maintenance ticket\'s tail into a follow-up, and refuses a live or execution-less one', () => {
  const { engine, repo } = harness()
  repo.tickets.save(ticket('source', { followups: ['要做的 A'], followupTags: entries(['要做的 A']), followupVerdicts: [verdict(['要做的 A'])] }))
  repo.tickets.save(ticket('repair', { ...repairFields, followups: ['维修尾巴'], followupTags: entries(['维修尾巴']), followupVerdicts: [verdict(['维修尾巴'])] }))
  // 带执行目录的已结案维修单可以并进 links：它的尾巴交给这张新单。
  const opened = engine.followupTicket('source', ['要做的 A'], undefined, ['repair']) as Ticket
  expect(opened.origin).toMatchObject({ followupOf: 'source', links: ['repair'] })
  expect(opened.mandate.scope.split('\n')).toEqual(['要做的 A', '维修尾巴'])
  // 未结案的维修单仍由 followupSourceOpen 拒收。
  repo.tickets.save(ticket('live-repair', { ...repairFields, ended: undefined, followups: ['在办尾巴'], followupTags: entries(['在办尾巴']) }))
  expect(() => engine.followupTicket('source', ['要做的 A'], undefined, ['live-repair'])).toThrow(/still open/)
  // 没有执行目录的历史老单，与主来源同一道门（links 与主来源都一样）。
  repo.tickets.save(ticket('bare-repair', { ...repairFields, execution: undefined, followups: ['老尾巴'],
    followupTags: entries(['老尾巴']), followupVerdicts: [verdict(['老尾巴'])] }))
  expect(() => engine.followupTicket('source', ['要做的 A'], undefined, ['bare-repair'])).toThrow(/execution directory/)
  expect(() => engine.followupTicket('bare-repair', ['老尾巴'])).toThrow(/execution directory/)
})

it('refuses follow-ups a review lists on a maintenance ticket, writing nothing', () => {
  const { engine, repo } = harness()
  const repair = engine.maintenanceTicket('flow:test', '探针失败', 3)
  // 维修单没有 review 层，这道守卫挡住绕过执行器直接调 core 的调用。
  expect(() => engine.reviewResult(repair.id, true, undefined, [{ text: '补一条回归测试', tags: ['维护'] }])).toThrow(/execution directory/)
  const after = repo.tickets.get(repair.id)!
  expect(after.followups).toBeUndefined()
  expect(after.followupTags).toBeUndefined()
  expect(after.pendingClose).toBeUndefined()
})

it('leaves a maintenance ticket\'s follow-ups to the ordinary pool, writing no closure', () => {
  const items = ['欠的 A', '欠的 B', '判死的 C', '已关的 D', '已接手的 E']
  const repair = ticket('repair', { ...repairFields, followups: items, followupTags: entries(items),
    followupVerdicts: [verdict(['欠的 A', '欠的 B']), verdict(['判死的 C'], 'rejected')],
    followupClosures: [{ at: AT, reason: '早先的决定', items: ['已关的 D'] }] })
  // 一条子单已经把 E 接手。
  const child = ticket('child', { origin: { triggerId: 'trigger-child', triggerIds: [], followupOf: 'repair' },
    mandate: { strength: 'explicit', policyVersion: 'v1', basis: { via: 'listed' }, actor: { source: 'feishu', id: 'ou_alice' }, scope: '已接手的 E' } })
  const { store } = fakeStore([repair, child])
  // 维修单的条目不再需要收口：迁移不改它，已有的旧收口原样保留。
  expect(settleFollowupPool(store)).toEqual([])
  const after = store.tickets.get('repair')!
  expect(after.followups).toEqual(items)
  expect(after.followupClosures).toEqual([{ at: AT, reason: '早先的决定', items: ['已关的 D'] }])
  expect(after.followupTags).toEqual(entries(items))
  expect(after.updatedAt).toBe(AT)
  expect(settleFollowupPool(store)).toEqual([])
})

it('files a legacy 未分类 entry under a real tag, once, without touching updatedAt', () => {
  const { store } = fakeStore([ticket('legacy', { followups: ['旧条目'], followupTags: [{ text: '旧条目', tags: [UNTAGGED_FOLLOWUP] }] })])
  expect(settleFollowupPool(store)).toEqual(['legacy'])
  expect(store.tickets.get('legacy')!.followupTags).toEqual([{ text: '旧条目', tags: ['维护'] }])
  // 补记录不是工单的新动静：与 `tagLegacyFollowups` 同一语义。
  expect(store.tickets.get('legacy')!.updatedAt).toBe(AT)
  // 幂等：第二遍零改动。
  expect(settleFollowupPool(store)).toEqual([])
})

it('keeps the one configured tag a legacy entry names, and falls back to 维护', () => {
  const { store } = fakeStore([
    ticket('doc', { followups: ['补文档说明'], followupTags: [{ text: '补文档说明', tags: [UNTAGGED_FOLLOWUP] }] }),
    ticket('both', { followups: ['文档与测试都要'], followupTags: [{ text: '文档与测试都要', tags: [UNTAGGED_FOLLOWUP] }] }),
    ticket('none', { followups: ['修一下发送失败'], followupTags: [{ text: '修一下发送失败', tags: [] }] }),
  ])
  settleFollowupPool(store)
  expect(store.tickets.get('doc')!.followupTags).toEqual([{ text: '补文档说明', tags: ['文档'] }])
  // 同时点名两个标签不算「明显属于」，退回默认。
  expect(store.tickets.get('both')!.followupTags).toEqual([{ text: '文档与测试都要', tags: ['维护'] }])
  expect(store.tickets.get('none')!.followupTags).toEqual([{ text: '修一下发送失败', tags: ['维护'] }])
  // 配置集里没有「维护」时取集合第一个，不写一个不在集内的标签。
  const custom = fakeStore([ticket('legacy', { followups: ['旧条目'], followupTags: [{ text: '旧条目', tags: [UNTAGGED_FOLLOWUP] }] })], ['构建', '测试'])
  settleFollowupPool(custom.store)
  expect(custom.store.tickets.get('legacy')!.followupTags).toEqual([{ text: '旧条目', tags: ['构建'] }])
})

it('keeps the migration marker on an entry that no longer owes a pool decision', () => {
  const items = ['已接手的旧条目', '还欠着的旧条目']
  const source = ticket('source', { followups: items, followupTags: items.map(text => ({ text, tags: [UNTAGGED_FOLLOWUP] })),
    followupVerdicts: [verdict(['已接手的旧条目']), verdict(['还欠着的旧条目'])] })
  // 子单的 scope 覆盖第一条：它已被接手，不再欠决策。
  const child = ticket('child', { origin: { triggerId: 'trigger-child', triggerIds: [], followupOf: 'source' },
    mandate: { strength: 'explicit', policyVersion: 'v1', basis: { via: 'listed' }, actor: { source: 'feishu', id: 'ou_alice' }, scope: '已接手的旧条目' } })
  const { store } = fakeStore([source, child])
  expect(settleFollowupPool(store)).toEqual(['source'])
  const after = store.tickets.get('source')!
  // 接手的保留历史标记，仍欠的补真实标签。
  expect(after.followupTags).toEqual([
    { text: '已接手的旧条目', tags: [UNTAGGED_FOLLOWUP] },
    { text: '还欠着的旧条目', tags: ['维护'] },
  ])
  // 池视图不变：接手的照旧不欠，另一条照旧在池里。
  expect(unclaimedFollowups(after, store.tickets.list())).toEqual(['还欠着的旧条目'])
  expect(after.updatedAt).toBe(AT)
  expect(settleFollowupPool(store)).toEqual([])
})

it('settles the pool at startup without closing a maintenance ticket\'s entries, and a second run changes nothing', async () => {
  const legacyItems = Array.from({ length: 6 }, (_, index) => `旧账 ${index}`)
  const repairA = ['维修 A1', '维修 A2', '维修 A3', '维修 A4']
  const repairB = ['未判的 B1', '判死的 B2', '已关的 B3', '确认的 B4']
  h = await startRuntime(store => {
    store.tickets.save(ticket('legacy', { followups: legacyItems, followupVerdicts: [verdict(legacyItems)] }))
    store.tickets.save(ticket('repair-a', { ...repairFields, followups: repairA, followupTags: entries(repairA), followupVerdicts: [verdict(repairA)] }))
    store.tickets.save(ticket('repair-b', { ...repairFields, followups: repairB,
      followupVerdicts: [verdict(['判死的 B2'], 'rejected'), verdict(['确认的 B4'])],
      followupClosures: [{ at: AT, reason: '早先的决定', items: ['已关的 B3'] }] }))
  })
  const store = h.runtime.store
  const all = (): Ticket[] => store.tickets.list()
  // 启动迁移只补 `未分类` 的真实标签：6 条旧账进池。
  expect(store.tickets.get('legacy')!.followupTags).toEqual(legacyItems.map(text => ({ text, tags: ['维护'] })))
  // 维修单的条目一条也不记收口：旧收口原样保留，新的不写。
  expect(store.tickets.get('repair-a')!.followupClosures).toBeUndefined()
  expect(store.tickets.get('repair-b')!.followupClosures).toEqual([{ at: AT, reason: '早先的决定', items: ['已关的 B3'] }])
  expect(store.tickets.get('repair-b')!.updatedAt).toBe(AT)
  // 未判与确认的条目仍欠决策，补上真实标签；判死与已关的保留 `未分类` 历史标记（`tagLegacyFollowups` 先补的）。
  expect(store.tickets.get('repair-b')!.followupTags).toEqual([
    { text: '未判的 B1', tags: ['维护'] }, { text: '判死的 B2', tags: ['未分类'] },
    { text: '已关的 B3', tags: ['未分类'] }, { text: '确认的 B4', tags: ['维护'] }])
  // 维修单的条目不因维修字段被清出池：来源聚合把 legacy 与 repair-a 的整池接走。
  expect(unclaimedFollowups(store.tickets.get('repair-a')!, all())).toEqual(repairA)
  for (let round = 0; round < 5; round++) await pass(h)
  const carriers = all().filter(value => value.origin.aggregate)
  expect(carriers.some(value => value.mandate.scope.split('\n').includes('维修 A1'))).toBe(true)
  expect(carriers.some(value => value.mandate.scope.split('\n').includes('旧账 0'))).toBe(true)
  // 只剩 repair-b 还在等它未判的那条：池里没有别的来源。
  expect(followupPool(all()).every(item => item.ticketId === 'repair-b')).toBe(true)
  // 重复跑稳定：两次迁移都零改动，记录逐字不变。
  const snapshot = JSON.stringify(all())
  expect(settleFollowupPool(store)).toEqual([])
  expect(tagLegacyFollowups(store)).toEqual([])
  expect(JSON.stringify(all())).toEqual(snapshot)
})

/** Run one pass the way the runtime does, and wait for what it started. */
async function pass(host: Host): Promise<void> {
  host.runtime.passes.request()
  await host.runtime.passes.idle()
  await host.runtime.idle()
}
