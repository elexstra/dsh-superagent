/**
 * followup 的标签、按来源/按标签聚合、聚合窗口与超层转 needsReply（2026-12-12 主人定稿 11 条；窗口 2026-12-18 工单
 * c6f93b6c）。判据只在两处：分组建池在 `src/core/model.ts` 的 `aggregatablePool`，开单与闸门在 `src/core/tickets.ts`，
 * 回复门禁在 `src/core/replies.ts`。这里逐条锁住它们的对外行为；链深那条走工具的回归在 `tests/followups.spec.ts`。
 */
import { afterEach, expect, it } from 'vitest'
import { feishu, startRuntime, tagged, type Host } from './fixtures/host.ts'
import { tagLegacyFollowups } from '../src/app/migration.ts'
import { replayDecisions } from '../src/app/runtime.ts'
import { DEFAULT_FOLLOWUP_TAGS, FOLLOWUP_AGGREGATE_SETTLE_MS, FOLLOWUP_SOURCE_AGGREGATE_SIZE, FOLLOWUP_TAG_AGGREGATE_SIZE, UNTAGGED_FOLLOWUP,
  aggregatablePool, followupGroups, followupPool, followupSourceGroups, followupTailMatter, key, unclaimedFollowups, type Ticket } from '../src/core/index.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })
const AT = '2026-12-12T00:00:00.000Z'

/**
 * 一张已经结束、池里还欠着 `items` 的工单，直接落库：聚合用例要的是池里的条目数量，不是再走十遍 review。
 * 每张单都带执行目录（聚合单的目录长在来源目录旁边），`chainDepth` 让它的层数可以摆到链深闸之外。
 * `updatedAt` 缺省是 AT（早就过了聚合窗口）；要测窗口内的行为就显式给一个刚写的时间。
 */
function seeded(store: { tickets: { save(ticket: Ticket): void } }, options: {
  id: string; items: readonly { text: string; tags: string[]; verdict?: 'confirmed' | 'rejected' | 'invalid' | 'unverified' | 'none' }[]
  chainDepth?: number; closed?: readonly string[]; updatedAt?: string
}): void {
  const { id, items } = options
  const ticket = {
    id, title: `池里的 ${id}`, decisionId: `decision-${id}`, createdAt: AT, updatedAt: options.updatedAt ?? AT,
    mandate: { strength: 'explicit', policyVersion: 'v1', basis: { via: 'listed' }, actor: { source: 'feishu', id: 'ou_alice' },
      scope: items.map(item => item.text).join('\n') },
    channels: [], assignments: [], inputs: [], undelivered: [],
    ended: { at: AT, by: 'executor', outcome: 'completed' },
    execution: { name: `seed-${id}`, directory: `C:/worktrees/seed-${id}`, assignment: 'Do it.' },
    followups: items.map(item => item.text),
    followupTags: items.map(item => ({ text: item.text, tags: item.tags })),
    // `verdict: 'none'` 是还没判过的那条（`unjudgedFollowups` 认得它）；缺省是按 confirmed 落库。
    followupVerdicts: items.filter(item => item.verdict !== 'none').map(item => ({ at: AT, state: item.verdict ?? 'confirmed',
      facts: '断言 → file:a.ts:1 → 成立', reason: '成立', items: [item.text] })),
    ...options.closed?.length ? { followupClosures: [{ at: AT, reason: '不做了', items: [...options.closed] }] } : {},
    // 层数：`chainDepth` 张空壳父单串起来，聚合单按最深的那条算层。
    origin: { triggerId: `trigger-${id}`, triggerIds: [], ...options.chainDepth ? { followupOf: `${id}-parent` } : {} },
  } as unknown as Ticket
  store.tickets.save(ticket)
  for (let layer = 0; layer < (options.chainDepth ?? 0); layer++) {
    const parent = `${id}-parent${layer ? `-${layer}` : ''}`
    store.tickets.save({ id: parent, title: parent, decisionId: `decision-${parent}`, createdAt: AT, updatedAt: AT,
      mandate: { strength: 'explicit', policyVersion: 'v1', basis: { via: 'listed' }, actor: { source: 'feishu', id: 'ou_alice' }, scope: parent },
      channels: [], assignments: [], inputs: [], undelivered: [], ended: { at: AT, by: 'executor', outcome: 'completed' },
      origin: { triggerId: `trigger-${id}`, triggerIds: [], ...layer ? { followupOf: `${id}-parent${layer > 1 ? `-${layer - 1}` : ''}` } : {} },
    } as unknown as Ticket)
  }
}

/** Run one pass the way the runtime does, and wait for what it started. */
async function pass(host: Host): Promise<void> {
  host.runtime.passes.request()
  await host.runtime.passes.idle()
  await host.runtime.idle()
}

/**
 * 把一张单的 `updatedAt` 摆到聚合窗口之外，代替等待：窗口按来源单最后一次写算（`FOLLOWUP_AGGREGATE_SETTLE_MS`），
 * 测试不 sleep。AT 是 2026-12-12，早于当前时间一个窗口以上。
 */
function settle(id: string, host: Host): void {
  const ticket = host.runtime.store.tickets.get(id)
  if (!ticket) throw new Error(`no ticket ${id}`)
  host.runtime.store.tickets.save({ ...ticket, updatedAt: AT })
}

it('refuses a follow-up with no tag, with a tag outside the set, or with the migration marker', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done.' })
  // 第 1 条：缺标签在 `Tickets.review` 直接拒收（核心这一层是唯一的判据，工具 schema 只是同一判据的早退）。
  expect(() => h!.runtime.engine.reviewResult(ticket.id, true, undefined, [{ text: '补一条回归测试', tags: ['  '] }]))
    .toThrow(/at least one tag/)
  await expect(h.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: true,
    followups: [{ text: '补一条回归测试', tags: [] }] })).rejects.toThrow()
  // 第 2 条：不在集内拒收，并把当前集合回给它。
  expect(() => h!.runtime.engine.reviewResult(ticket.id, true, undefined, [{ text: '补一条回归测试', tags: ['架构'] }]))
    .toThrow(new RegExp(`架构 is not in it. The set now holds: ${DEFAULT_FOLLOWUP_TAGS.join('、')}`))
  // 第 10 条：未分类是迁移标记，新条目不许用。
  expect(() => h!.runtime.engine.reviewResult(ticket.id, true, undefined, [{ text: '补一条回归测试', tags: [UNTAGGED_FOLLOWUP] }]))
    .toThrow(/migration marker/)
  // 三次都拒在落库之前：工单没有 follow-up 记录，也还没结束。
  expect(h.runtime.store.tickets.get(ticket.id)!.followups).toBeUndefined()
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toBeUndefined()
})

it('keeps the tag set in settings, one lower-case spelling per English tag, and files items under it', async () => {
  h = await startRuntime()
  const block = (): number => h!.runtime.store.blockRevision('followup')
  // 第 2 条：英文统一一种写法，存进来就归一；重复、带空格、空集都拒。
  await h.runtime.settings.save('followup', { tags: ['Build', '文档'] }, block(), 'panel')
  expect(h.runtime.store.settings().followup.tags).toEqual(['build', '文档'])
  await expect(h.runtime.settings.save('followup', { tags: ['build', 'Build'] }, block(), 'panel')).rejects.toThrow()
  await expect(h.runtime.settings.save('followup', { tags: ['两 个词'] }, block(), 'panel')).rejects.toThrow(/one word/)
  await expect(h.runtime.settings.save('followup', { tags: [] }, block(), 'panel')).rejects.toThrow()
  // 精确匹配：集里是小写 build，条目写 Build 就不在集内，不会被折成同一个标签。
  const { ticket } = await h.acceptedTicket(feishu('2', '@bot 修一下回归'))
  expect(() => h!.runtime.engine.reviewResult(ticket.id, true, undefined, [{ text: '补一条回归测试', tags: ['Build'] }]))
    .toThrow(/Build is not in it/)
  const ended = h.runtime.engine.reviewResult(ticket.id, true, undefined, tagged(['补一条回归测试'], ['build']))
  expect(ended.followups).toEqual(['补一条回归测试'])
  expect(ended.followupTags).toEqual([{ text: '补一条回归测试', tags: ['build'] }])
})

it('opens one ticket for a whole tag pool once it reaches the threshold, taking every unclaimed item of that tag', async () => {
  // 跨来源的标签池：每个来源只留一条，来源聚合不会先把它们收走。
  const items = Array.from({ length: FOLLOWUP_TAG_AGGREGATE_SIZE }, (_, index) => ({ source: `tag-${index}`, text: `维护项 ${index}` }))
  // 第 5 条：主来源已经在一代链上，聚合单要开就是下一代——满额优先于链深，照样开。
  h = await startRuntime(store => {
    for (const [index, item] of items.entries()) seeded(store, { id: item.source, items: [{ text: item.text, tags: ['维护'] }], chainDepth: index === 0 ? 1 : 0 })
  })
  expect(followupGroups(h.runtime.store.tickets.list()).find(group => group.tag === '维护')!.items).toHaveLength(FOLLOWUP_TAG_AGGREGATE_SIZE)
  const before = h.runtime.store.tickets.list().length
  await pass(h)
  const opened = h.runtime.store.tickets.list().filter(ticket => ticket.origin.aggregate)
  expect(opened).toHaveLength(1)
  expect(h.runtime.store.tickets.list()).toHaveLength(before + 1)
  // 接走该标签全部未接手条目，并且直接下发：mandate 就是这些条目，第一条 Input 说清接的是哪个标签的池。
  expect(opened[0]!.origin).toMatchObject({ followupOf: 'tag-0', aggregate: { tag: '维护' } })
  expect(opened[0]!.mandate.scope.split('\n').sort()).toEqual(items.map(item => item.text).sort())
  expect((opened[0]!.inputs[0] as { text: string }).text).toContain('the whole pool filed under the tag 维护')
  expect(opened[0]!.assignments).toHaveLength(1)
  // 池里这个标签被接空：再跑一轮 pass 不会再开第二张。
  expect(followupGroups(h.runtime.store.tickets.list())).toEqual([])
  await pass(h)
  expect(h.runtime.store.tickets.list().filter(ticket => ticket.origin.aggregate)).toHaveLength(1)
})

it('counts an item under each of its tags once, so two tags never count the same item twice', async () => {
  const shared = Array.from({ length: FOLLOWUP_TAG_AGGREGATE_SIZE }, (_, index) => ({ source: `both-${index}`, text: `两头都算 ${index}` }))
  h = await startRuntime(store => {
    for (const item of shared) seeded(store, { id: item.source, items: [{ text: item.text, tags: ['维护', '测试'] }] })
  })
  const groups = followupGroups(h.runtime.store.tickets.list())
  const of = (tag: string) => groups.find(group => group.tag === tag)!.items
  // 第 11 条：计数口径是 `unclaimedFollowups` 里的池条目，一条双标签条目在每个组里只算一条。
  expect(of('维护').map(item => item.text).sort()).toEqual(shared.map(item => item.text).sort())
  expect(of('测试').map(item => item.text).sort()).toEqual(shared.map(item => item.text).sort())
  expect(followupPool(h.runtime.store.tickets.list())).toHaveLength(FOLLOWUP_TAG_AGGREGATE_SIZE)
  await pass(h)
  // 维护满额开单接走全部条目：那一单同时把「测试」组里的条目也接走了，于是两个组都空，第二个标签不会再开一张。
  const opened = h.runtime.store.tickets.list().filter(ticket => ticket.origin.aggregate)
  expect(opened).toHaveLength(1)
  expect(opened[0]!.origin).toMatchObject({ aggregate: { tag: '维护' } })
  expect(followupGroups(h.runtime.store.tickets.list())).toEqual([])
})

it('opens the next aggregate for a tag only after the one in hand ends and the pool fills again', async () => {
  h = await startRuntime(store => {
    for (let index = 0; index < FOLLOWUP_TAG_AGGREGATE_SIZE; index++) seeded(store, { id: `docs-${index}`, items: [{ text: `第一批 ${index}`, tags: ['文档'] }] })
  })
  await pass(h)
  const opened = h.runtime.store.tickets.list().find(ticket => ticket.origin.aggregate)!
  // 在办期间池里又攒满：同一标签同时只允许一张在办，第二张不开（第 9 条）。
  for (let index = 0; index < FOLLOWUP_TAG_AGGREGATE_SIZE; index++) {
    seeded(h.runtime.store, { id: `docs-2-${index}`, items: [{ text: `第二批 ${index}`, tags: ['文档'] }] })
  }
  expect(followupGroups(h.runtime.store.tickets.list()).find(group => group.tag === '文档')!.items).toHaveLength(FOLLOWUP_TAG_AGGREGATE_SIZE)
  await pass(h)
  expect(h.runtime.store.tickets.list().filter(ticket => ticket.origin.aggregate)).toHaveLength(1)
  // 它结束后再跑一轮才开下一张，接的是新攒的那一批（review 交预结案，orchestrator 正式关单）。
  h.runtime.engine.reviewResult(opened.id, true)
  h.runtime.engine.closeTicket(opened.id)
  await pass(h)
  const aggregates = h.runtime.store.tickets.list().filter(ticket => ticket.origin.aggregate)
  expect(aggregates).toHaveLength(2)
  expect(aggregates.map(ticket => ticket.mandate.scope.split('\n')[0]).sort()).toEqual(['第一批 0', '第二批 0'])
})

it('leaves a tag below its threshold alone: no fallback ticket, nothing pooled for it', async () => {
  h = await startRuntime(store => {
    for (let index = 0; index < FOLLOWUP_TAG_AGGREGATE_SIZE - 1; index++) seeded(store, { id: `below-${index}`, items: [{ text: `维护项 ${index}`, tags: ['维护'] }] })
  })
  await pass(h)
  expect(h.runtime.store.tickets.list().filter(ticket => ticket.origin.aggregate)).toEqual([])
  // 第 7 条：不满额什么也不兜底，条目仍在池里等凑满、手工开单或关掉。
  expect(followupGroups(h.runtime.store.tickets.list())[0]!.items).toHaveLength(FOLLOWUP_TAG_AGGREGATE_SIZE - 1)
})

it('lets a follow-up reply through only for an ended ticket whose layer the depth gate held back', async () => {
  h = await startRuntime()
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const reply = (ticketId: string, text: string) => h!.runTool(h!.runtime.masterId, 'orchestrator_reply', { purpose: 'followup', ticket_id: ticketId, text }) as Promise<{ status: string }>
  // 在办：没有可发回的层。
  await expect(reply(ticket.id, '这一层不开')).rejects.toThrow(/no such layer left open/)
  // 结束了但没有被闸住：同样不放行（门禁写死为「工单 ended 且这一层被闸住」）。
  h.runtime.engine.reviewResult(ticket.id, true)
  h.runtime.engine.closeTicket(ticket.id)
  await expect(reply(ticket.id, '这一层不开')).rejects.toThrow(/no such layer left open/)
  // 被闸住的那一层：放行，且落点是这条链最初的 trigger 的会话。
  const ended = h.runtime.store.tickets.get(ticket.id)!
  h.runtime.store.tickets.save({ ...ended, followupNeedsReply: { at: AT, depth: 3, limit: 2, items: ['第三层'] } })
  expect(await reply(ticket.id, '这一层不开')).toMatchObject({ status: 'sent' })
  expect(h.runtime.store.receipts.get(key('reply', ticket.id, '这一层不开'))!.channel).toMatchObject({ source: 'feishu', thread: 'feishu:oc_team' })
})

it('names a gated layer as one contract the front hall decides, no longer a main-Session decision', async () => {
  h = await startRuntime()
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  h.runtime.engine.reviewResult(ticket.id, true)
  h.runtime.engine.closeTicket(ticket.id)
  const ended = h.runtime.store.tickets.get(ticket.id)!
  h.runtime.store.tickets.save({ ...ended, followupNeedsReply: { at: AT, depth: 3, limit: 2, items: ['第三层'] } })
  const record = h.runtime.store.tickets.get(ticket.id)!
  // 阶段三：这一层是契约件（去重键由工单与闸门那一刻决定），前厅从 dragon_inbox 读，正文说清条目还在池里与下一步。
  const matter = followupTailMatter(record)!
  expect(matter).toMatchObject({ dedupeKey: `needs-reply:${ticket.id}:${AT}`, kind: 'followup_tail', sourceTicketId: ticket.id })
  expect(matter.facts).toContain('- 第三层')
  expect(matter.facts).toContain('purpose=followup')
  // 旧的决策重放不再投它：这张单不再欠主会话一条 needs-reply 决策。
  const delivered: string[] = []
  replayDecisions(h.runtime.store, (kind, decision) => delivered.push(`${kind}:${decision.id}`))
  expect(delivered.some(item => item.includes('needs-reply'))).toBe(false)
})

it('opens one aggregate for a source whose items span several tags, not one ticket per item', async () => {
  // 一张来源单五条混合标签：每个标签都不到阈值，旧规矩下一条也不聚合，主会话只能逐条开单。
  const items = [
    { text: '重载后执行体丢失', tags: ['维护'] },
    { text: 'hold 状态没有唤醒', tags: ['维护'] },
    { text: '补一段文档', tags: ['文档'] },
    { text: '补一条回归', tags: ['测试'] },
    { text: '重建产物', tags: ['构建'] },
  ]
  h = await startRuntime(store => seeded(store, { id: 'many', items }))
  await pass(h)
  const opened = h.runtime.store.tickets.list().filter(ticket => ticket.origin.aggregate)
  expect(opened).toHaveLength(1)
  expect(opened[0]!.origin).toMatchObject({ followupOf: 'many', aggregate: { source: 'many' } })
  expect(opened[0]!.mandate.scope.split('\n')).toEqual(items.map(item => item.text))
  // 一张单接走整池：池里不再剩这个来源的条目。
  expect(followupGroups(h.runtime.store.tickets.list())).toEqual([])
})

it('takes two items of one source as one aggregate: the threshold is the smallest batch', async () => {
  const items = Array.from({ length: FOLLOWUP_SOURCE_AGGREGATE_SIZE }, (_, index) => ({ text: `两件里的 ${index}`, tags: index ? ['文档'] : ['维护'] }))
  h = await startRuntime(store => seeded(store, { id: 'pair', items }))
  await pass(h)
  const opened = h.runtime.store.tickets.list().filter(ticket => ticket.origin.aggregate)
  expect(opened).toHaveLength(1)
  expect(opened[0]!.mandate.scope.split('\n')).toEqual(items.map(item => item.text))
})

it('waits until every item of a source is judged, then takes them all in one', async () => {
  const items = [
    { text: '第一件', tags: ['维护'] },
    { text: '第二件', tags: ['文档'] },
    { text: '还没核', tags: ['测试'], verdict: 'none' as const },
  ]
  h = await startRuntime(store => seeded(store, { id: 'waiting', items }))
  await pass(h)
  // 还有未判条目：一张也不开，免得边核边开、越开越多。
  expect(h.runtime.store.tickets.list().filter(ticket => ticket.origin.aggregate)).toEqual([])
  h.runtime.engine.verifyTicket('waiting', [{ items: ['还没核'], state: 'confirmed', facts: '断言 → file:a.ts:1 → 成立', reason: '成立' }])
  // 核验也写来源单的 updatedAt，窗口从最后一次写算起：把它摆到窗口之外，再让 pass 聚合（不 sleep）。
  settle('waiting', h)
  await pass(h)
  const opened = h.runtime.store.tickets.list().filter(ticket => ticket.origin.aggregate)
  expect(opened).toHaveLength(1)
  expect(opened[0]!.mandate.scope.split('\n')).toEqual(items.map(item => item.text))
})

it('leaves a single item to the ordinary path: one item is no aggregate', async () => {
  h = await startRuntime(store => seeded(store, { id: 'lonely', items: [{ text: '单独一件', tags: ['维护'] }] }))
  await pass(h)
  expect(h.runtime.store.tickets.list().filter(ticket => ticket.origin.aggregate)).toEqual([])
})

it('never takes one item into two aggregates: the source pool opens first, the tag pool takes only the rest', async () => {
  const mine = [
    { text: '来源里的维护项 0', tags: ['维护'] },
    { text: '来源里的维护项 1', tags: ['维护'] },
  ]
  h = await startRuntime(store => {
    seeded(store, { id: 'source-a', items: mine })
    for (let index = 0; index < FOLLOWUP_TAG_AGGREGATE_SIZE; index++) seeded(store, { id: `single-${index}`, items: [{ text: `别人的维护项 ${index}`, tags: ['维护'] }] })
  })
  await pass(h)
  const opened = h.runtime.store.tickets.list().filter(ticket => ticket.origin.aggregate)
  expect(opened).toHaveLength(2)
  const scopes = opened.map(ticket => ticket.mandate.scope.split('\n'))
  expect(scopes.flat().filter(text => text.startsWith('来源里的'))).toEqual(mine.map(item => item.text))
  expect(scopes.flat().filter(text => text.startsWith('别人的'))).toHaveLength(FOLLOWUP_TAG_AGGREGATE_SIZE)
  // 同一段话不会同时落在两张单的 scope 里。
  expect(new Set(scopes.flat()).size).toBe(scopes.flat().length)
})

it('keeps closed and judged-against items out of the source aggregate', async () => {
  const items = [
    { text: '要做的 A', tags: ['维护'] },
    { text: '要做的 B', tags: ['文档'] },
    { text: '关掉的 C', tags: ['测试'] },
    { text: '判死的 D', tags: ['测试'], verdict: 'rejected' as const },
    { text: '没证据的 E', tags: ['构建'], verdict: 'unverified' as const },
  ]
  h = await startRuntime(store => seeded(store, { id: 'mixed', items, closed: ['关掉的 C'] }))
  await pass(h)
  const opened = h.runtime.store.tickets.list().filter(ticket => ticket.origin.aggregate)
  expect(opened).toHaveLength(1)
  expect(opened[0]!.mandate.scope.split('\n')).toEqual(['要做的 A', '要做的 B'])
})

it('opens a whole tag pool at the re-set threshold, across sources', async () => {
  h = await startRuntime(store => {
    for (let index = 0; index < FOLLOWUP_TAG_AGGREGATE_SIZE; index++) seeded(store, { id: `tagged-${index}`, items: [{ text: `维护项 ${index}`, tags: ['维护'] }] })
  })
  expect(followupGroups(h.runtime.store.tickets.list()).find(group => group.tag === '维护')!.items).toHaveLength(FOLLOWUP_TAG_AGGREGATE_SIZE)
  await pass(h)
  const opened = h.runtime.store.tickets.list().filter(ticket => ticket.origin.aggregate)
  expect(opened).toHaveLength(1)
  expect(opened[0]!.mandate.scope.split('\n').sort()).toEqual(Array.from({ length: FOLLOWUP_TAG_AGGREGATE_SIZE }, (_, index) => `维护项 ${index}`).sort())
})

it('files the follow-ups that predate tags under a real tag at startup, once, and counts them in the pool', async () => {
  h = await startRuntime(store => {
    // 标签体系之前落库的条目：只有 `followups`，没有 `followupTags`（第 8 条）。
    store.tickets.save({ id: 'legacy', title: '旧单', decisionId: 'decision-legacy', createdAt: AT, updatedAt: AT,
      mandate: { strength: 'explicit', policyVersion: 'v1', basis: { via: 'listed' }, actor: { source: 'feishu', id: 'ou_alice' }, scope: '旧条目' },
      channels: [], assignments: [], inputs: [], undelivered: [], ended: { at: AT, by: 'executor', outcome: 'completed' },
      followups: ['旧条目'], verification: { state: 'passed', at: AT }, origin: { triggerId: 'trigger-legacy', triggerIds: [] } } as unknown as Ticket)
  })
  const legacy = () => h!.runtime.store.tickets.get('legacy')!
  // 启动清理把迁移标记换成真实标签（工单 92dcbc85）：运行时不留下 `未分类`。
  expect(legacy().followupTags).toEqual([{ text: '旧条目', tags: ['维护'] }])
  // 幂等：再跑一遍不写第二次，`updatedAt` 也不动（补记录不是工单有了新动静）。
  const updated = legacy().updatedAt
  expect(tagLegacyFollowups(h.runtime.store)).toEqual([])
  expect(legacy().followupTags).toEqual([{ text: '旧条目', tags: ['维护'] }])
  expect(legacy().updatedAt).toBe(updated)
  // 补上真实标签后进入既有聚合视图；来源只有这一条，不满来源阈值 2，仍留在池里等标签池。
  expect(followupGroups(h.runtime.store.tickets.list()).find(group => group.tag === '维护')!.items).toHaveLength(1)
  expect(followupPool(h.runtime.store.tickets.list())).toMatchObject([{ ticketId: 'legacy', text: '旧条目', tags: ['维护'] }])
})

it('holds a freshly written source out of the pool, and takes it once the window has passed', async () => {
  const items = [{ text: '刚写完的 A', tags: ['维护'] }, { text: '刚写完的 B', tags: ['文档'] }]
  h = await startRuntime(store => seeded(store, { id: 'fresh', items, updatedAt: new Date().toISOString() }))
  // 窗口从来源单最后一次写算起：刚写完的来源整张不进池，两套聚合都看不见它。
  expect(followupSourceGroups(h.runtime.store.tickets.list())).toEqual([])
  await pass(h)
  expect(h.runtime.store.tickets.list().filter(ticket => ticket.origin.aggregate)).toEqual([])
  // 同一批条目，只是把时间摆到窗口之外：不丢，只是晚一步聚合。
  settle('fresh', h)
  await pass(h)
  const opened = h.runtime.store.tickets.list().filter(ticket => ticket.origin.aggregate)
  expect(opened).toHaveLength(1)
  expect(opened[0]!.origin).toMatchObject({ aggregate: { source: 'fresh' } })
})

it('lets the main Session close items during the window: nothing opens later, nothing is owed', async () => {
  const items = [{ text: '窗口内关掉的 A', tags: ['维护'] }, { text: '窗口内关掉的 B', tags: ['文档'] }]
  h = await startRuntime(store => seeded(store, { id: 'closing', items, updatedAt: new Date().toISOString() }))
  await pass(h)
  expect(h.runtime.store.tickets.list().filter(ticket => ticket.origin.aggregate)).toEqual([])
  // close 照旧记录决定并把条目移出池；它自己也写一次 updatedAt，窗口从那一刻重新开始。
  h.runtime.engine.closeFollowups('closing', undefined, '链上已有单在做')
  settle('closing', h)
  await pass(h)
  expect(h.runtime.store.tickets.list().filter(ticket => ticket.origin.aggregate)).toEqual([])
  const source = h.runtime.store.tickets.get('closing')!
  expect(source.followupClosures!.flatMap(closure => closure.items)).toEqual(items.map(item => item.text))
  // 「接走即不再欠决策」不变：关掉的条目不再欠主会话。
  expect(unclaimedFollowups(source, h.runtime.store.tickets.list())).toEqual([])
})

it('counts only settled sources in a cross-source tag pool', async () => {
  h = await startRuntime(store => {
    for (let index = 0; index < FOLLOWUP_TAG_AGGREGATE_SIZE; index++) {
      seeded(store, { id: `mixed-${index}`, items: [{ text: `维护项 ${index}`, tags: ['维护'] }],
        updatedAt: index === 0 ? new Date().toISOString() : AT })
    }
  })
  // 一个来源还在窗口内：整组只数其余来源，达不到阈值。
  expect(followupGroups(h.runtime.store.tickets.list()).find(group => group.tag === '维护')!.items).toHaveLength(FOLLOWUP_TAG_AGGREGATE_SIZE - 1)
  await pass(h)
  expect(h.runtime.store.tickets.list().filter(ticket => ticket.origin.aggregate)).toEqual([])
  settle('mixed-0', h)
  await pass(h)
  const opened = h.runtime.store.tickets.list().filter(ticket => ticket.origin.aggregate)
  expect(opened).toHaveLength(1)
  expect(opened[0]!.origin).toMatchObject({ aggregate: { tag: '维护' } })
})

it('does not take back an aggregate that already opened: a later close only records the decision', async () => {
  const items = [{ text: '已被接走 A', tags: ['维护'] }, { text: '已被接走 B', tags: ['文档'] }]
  h = await startRuntime(store => seeded(store, { id: 'carried', items }))
  await pass(h)
  const opened = h.runtime.store.tickets.list().find(ticket => ticket.origin.aggregate)!
  h.runtime.engine.closeFollowups('carried', undefined, '其实链上已有单')
  // 本单有意保留的边界：已开的聚合单不被之后的 close 收回（收回要反转一张已接走的单，并改「接走即不再欠决策」）。
  const still = h.runtime.store.tickets.get(opened.id)!
  expect(still.ended).toBeUndefined()
  expect(still.mandate.scope.split('\n')).toEqual(items.map(item => item.text))
  // close 本身的语义一字不改：来源的池已空、不再欠决策。
  expect(followupSourceGroups(h.runtime.store.tickets.list())).toEqual([])
  expect(unclaimedFollowups(h.runtime.store.tickets.get('carried')!, h.runtime.store.tickets.list())).toEqual([])
  await pass(h)
  expect(h.runtime.store.tickets.list().filter(ticket => ticket.origin.aggregate)).toHaveLength(1)
})

it('measures the settle window from the source ticket\'s last write, exactly', () => {
  expect(FOLLOWUP_AGGREGATE_SETTLE_MS).toBeGreaterThan(0)
  const saved: Ticket[] = []
  seeded({ tickets: { save: ticket => saved.push(ticket) } }, { id: 'pure', items: [{ text: '一件', tags: ['维护'] }] })
  const at = (offset: number): string => new Date(Date.parse(AT) + offset).toISOString()
  // 差 1 毫秒仍在窗口内：整张不进池。
  expect(aggregatablePool([saved[0]!], at(FOLLOWUP_AGGREGATE_SETTLE_MS - 1))).toEqual([])
  // 正好满窗口就进：判据是「不足窗口」，不是「不超过」。
  expect(aggregatablePool([saved[0]!], at(FOLLOWUP_AGGREGATE_SETTLE_MS))).toHaveLength(1)
  // 缺省 now 是当前时间；AT 早已在窗口之外。
  expect(aggregatablePool([saved[0]!])).toHaveLength(1)
})
