/**
 * 主会话收件箱：多条评估完成的待决策在同一环节一次递送，让编排者在一轮里一起评估，而不是一条一条唤醒。
 *
 * 2026-12-02 主人定稿：窗口 2 秒从第一条进箱起算（后来的并入、不重新计时），一批最多 5 条、8000 字节两者取小，
 * 单条照样单独递；一批只装恰好同时到达的待办，`origin.links` 那种「多条需求并成一张工单」是关系数据，不在这里做
 * （见 `Runtime.deliver`）。每条投递各自记一条凭据，所以一批里漏掉的那条下次自己补，已到的那些不会重投。
 */
import { afterEach, expect, it, vi, type Mock } from 'vitest'
import { CHAT, feishu, startRuntime, tagged, type Host } from './fixtures/host.ts'
import { waitUntil } from './fixtures/async.ts'
import { KV } from '../src/kv.ts'
import type { Ticket } from '../src/core/index.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })

/** Deliveries to the main Session, oldest first. */
const main = (host: Host) => host.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === host.runtime.masterId)
/** 收进收件箱的决策：review 的结案先送一条待关单决策、结束再送核验决策（都不进批，见 `Runtime.deliverSettled`），这里只看要凑批的那些。 */
const batched = (host: Host) => main(host).filter(call => !call.text.includes('的 review 结了') && !call.text.includes('待你正式关单'))
/** Ends a ticket the way its review layer does, then has the check pass, so the follow-ups are in the pool and owe a decision. */
const end = (host: Host, ticketId: string, followups: string[]) => {
  host.runtime.engine.reviewResult(ticketId, true, undefined, tagged(followups))
  // 2026-12-20：review 通过只交预结案，正式关单由 orchestrator 做。
  host.runtime.engine.closeTicket(ticketId)
  host.runtime.engine.verifyTicket(ticketId, [{ items: followups, state: 'confirmed',
    facts: '清单里写着这几条 → file:prompts/review.md:1 → 成立', reason: '成立，进池。' }])
}
/** The record a delivery leaves once it went out, by its own request id. */
const record = (host: Host, ticketId: string, at: string) => host.runtime.store.get(KV.runtime.decisionDelivered(`followups:${ticketId}:${at}`))
/** An ended ticket that still owes its follow-ups: what a start replays (see `Runtime.initialize`). */
const owed = (id: string, followups: string[]): Ticket => ({ id, title: `T ${id}`, createdAt: '2026-09-09T00:00:00.000Z',
  updatedAt: '2026-09-09T00:00:00.000Z', followups, channels: [], inputs: [], assignments: [], undelivered: [],
  // 池里的条目都核过（2026-12-07）：重放只重发池里的决策。这里的凭据是工单自己那份记录。
  followupVerdicts: [{ state: 'confirmed', items: followups, facts: '清单里写着这些条目 → file:prompts/review.md:1 → 成立',
    reason: '成立，进池。', at: '2026-09-09T00:01:00.000Z' }],
  ended: { at: '2026-09-09T00:01:00.000Z', by: 'executor', outcome: 'completed', reason: 'completed' },
  mandate: { strength: 'explicit', basis: [], scope: 'fix it', policyVersion: 'v1', actor: { id: 'ou_alice', kind: 'person' } },
  origin: { triggerId: `om_${id}`, triggerIds: [`om_${id}`] } } as unknown as Ticket)

it('sends the decisions of one window as one numbered message', { timeout: 20_000 }, async () => {
  h = await startRuntime()
  const one = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const two = await h.acceptedTicket(feishu('2', '@bot 再加一个按钮'))
  const three = await h.acceptedTicket(feishu('3', '@bot 顺手清理日志'))
  for (const { ticket, sessionId } of [one, two, three]) await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  h.deliveries.mockClear()
  end(h, one.ticket.id, ['补一条回归测试', '更新 CHANGELOG'])
  end(h, two.ticket.id, ['补一条回归测试', '更新 CHANGELOG'])
  end(h, three.ticket.id, ['把日志目录删掉'])
  await waitUntil(() => batched(h!).length === 1, 5000)
  const [message] = batched(h)
  expect(batched(h)).toHaveLength(1)
  // 三张单的核查决策在裁决落库前都没有出门：出门前按实态复核把它们截掉了（已判完的核验请求不再发，
  // 见 runtime-inbox-dedup.spec.ts），主会话一条也收不到。
  expect(main(h).filter(call => call.text.includes('的 review 结了'))).toHaveLength(0)
  // 一批 = 一条消息：表头 + 三个编号，每条都是它本来那句决策正文。
  expect(message!.mode).toBe('queue')
  expect(message!.text.startsWith('这一批有 3 条待决策，逐条判断、各自给结论：')).toBe(true)
  expect(message!.text.trim().split('\n').filter(line => /^【[123]】/.test(line))).toHaveLength(3)
  for (const { ticket } of [one, two, three]) expect(message!.text).toContain(`工单 ${ticket.id} 已结束：Fix`)
  // 同一件事的两条表述（one 与 two 的 followup 逐字相同）仍是两条决策：批不比较正文，合并留给拿到这一批的那一轮。
  expect(message!.text.split('补一条回归测试')).toHaveLength(3)
  // 三条各记一条凭据，于是重启不会因为「投过的是整批」而重投其中任何一条。
  for (const { ticket } of [one, two, three]) {
    const stored = h.runtime.store.tickets.get(ticket.id)!
    expect(record(h, ticket.id, stored.ended!.at)).toBeDefined()
  }
})

it('keeps one candidate card per thread, so two messages on a thread ride one card', { timeout: 20_000 }, async () => {
  h = await startRuntime()
  // 暂停期间两条都进不来评估，恢复时同一 thread 的两条一起进一个 Eval——这正是「同一件事的两句话」该有的样子。
  await h.api('POST', 'executor/pause', { paused: true })
  h.runtime.receive(feishu('1', '@bot 修一下回归'))
  h.runtime.receive(feishu('2', '顺便把标题也改了', { root_id: 'om_1' }))
  await h.runtime.idle()
  await h.api('POST', 'executor/pause', { paused: false })
  await waitUntil(() => main(h!).some(call => call.text.includes('kind：candidate')), 6000)
  const cards = main(h).filter(call => call.text.includes('kind：candidate'))
  // 同一 thread 的两条候选本来就在一个 Eval、一张卡的 `batch` 里：它们是「同一件事的两句话」，不是两次投递。
  expect(cards).toHaveLength(1)
  expect(cards[0]!.text).toContain('batch：')
  expect(cards[0]!.text).toContain('顺便把标题也改了')
})

it('delivers a lone decision on its own instead of holding it for a fuller batch', { timeout: 20_000 }, async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  h.deliveries.mockClear()
  const started = Date.now()
  end(h, ticket.id, ['补一条回归测试'])
  // 低频：等到窗口就走，不为了凑批而把人挂着。
  await new Promise(resolve => setTimeout(resolve, 500))
  expect(batched(h)).toHaveLength(0)
  await waitUntil(() => batched(h!).length === 1, 5000)
  const [message] = batched(h)
  // 一条就一条：没有表头、没有编号，正文就是那条决策本身，等的时间不超过一个窗口。
  expect(message!.text.startsWith(`工单 ${ticket.id} 已结束`)).toBe(true)
  expect(message!.text).not.toContain('这一批')
  expect(Date.now() - started).toBeLessThan(4000)
  await new Promise(resolve => setTimeout(resolve, 2500))
  expect(batched(h)).toHaveLength(1)
})

it('counts the window from the first delivery, so a later one never pushes it back', { timeout: 20_000 }, async () => {
  h = await startRuntime()
  const one = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const two = await h.acceptedTicket(feishu('2', '@bot 再加一个按钮'))
  for (const { ticket, sessionId } of [one, two]) await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  h.deliveries.mockClear()
  // 定时器只在第一条进箱时起算一次：滚动重置会让「已经在箱里那条」被后到的推到下一个窗口，低频需求就是这样被挂住的。
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    end(h, one.ticket.id, ['补一条回归测试'])
    await vi.advanceTimersByTimeAsync(1_800)
    expect(batched(h)).toHaveLength(0)
    end(h, two.ticket.id, ['更新 CHANGELOG'])
    // 第一条进箱第 2.1 秒：窗口按它算，第二条一起走；滚动重置要到第 3.8 秒才发。
    await vi.advanceTimersByTimeAsync(300)
    expect(batched(h)).toHaveLength(1)
    const [message] = batched(h)
    expect(message!.text).toContain(one.ticket.id)
    expect(message!.text).toContain(two.ticket.id)
  } finally {
    vi.useRealTimers()
  }
})

it('splits ten decisions a start replays into batches of five', { timeout: 30_000 }, async () => {
  h = await startRuntime(store => { for (let index = 1; index <= 10; index++) store.tickets.save(owed(`t${index}`, ['补一条回归测试'])) })
  await waitUntil(() => main(h!).length >= 2, 10_000)
  const batches = main(h).filter(call => call.text.includes('这一批'))
  expect(batches).toHaveLength(2)
  for (const message of batches) {
    expect(message.text.startsWith('这一批有 5 条待决策')).toBe(true)
    expect(message.text.trim().split('\n').filter(line => /^【[1-5]】/.test(line))).toHaveLength(5)
  }
  // 十条都递到了，各记一条凭据；两批合起来正好十条，没有一条被留在箱里，也没有一条被递两遍。
  const ids = batches.flatMap(message => [...message.text.matchAll(/工单 (t\d+) 已结束/g)].map(match => match[1]!))
  expect([...ids].sort()).toEqual(['t1', 't10', 't2', 't3', 't4', 't5', 't6', 't7', 't8', 't9'])
  for (let index = 1; index <= 10; index++) expect(record(h, `t${index}`, '2026-09-09T00:01:00.000Z')).toBeDefined()
})

it('records each delivery on its own, so a later batch never repeats one that already went out', { timeout: 25_000 }, async () => {
  h = await startRuntime()
  const one = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const two = await h.acceptedTicket(feishu('2', '@bot 再加一个按钮'))
  for (const { ticket, sessionId } of [one, two]) await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  h.deliveries.mockClear()
  end(h, one.ticket.id, ['补一条回归测试'])
  end(h, two.ticket.id, ['更新 CHANGELOG'])
  await waitUntil(() => batched(h!).length === 1, 5000)
  const first = batched(h)[0]!
  expect(first.text).toContain(one.ticket.id)
  expect(first.text).toContain(two.ticket.id)
  // 第三条到时前两条已有凭据：新的一批只带它自己，不把前两条再走一遍。
  const three = await h.acceptedTicket(feishu('3', '@bot 顺手清理日志'))
  await h.runTool(three.sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  h.deliveries.mockClear()
  end(h, three.ticket.id, ['把日志目录删掉'])
  await waitUntil(() => batched(h!).length === 1, 5000)
  const second = batched(h)[0]!
  expect(second.text).toContain(three.ticket.id)
  expect(second.text).not.toContain(one.ticket.id)
  expect(second.text).not.toContain(two.ticket.id)
  expect(second.text).not.toContain('这一批')
})

it('falls back to one message per item when the batch is refused, recording only what arrived', { timeout: 30_000 }, async () => {
  h = await startRuntime()
  const one = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const two = await h.acceptedTicket(feishu('2', '@bot 再加一个按钮'))
  for (const { ticket, sessionId } of [one, two]) await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  // 模拟两次投递被 Session 拒收：整批那条，以及随后单独补 A 的那条；B 与两条核验决策照常送到。
  const followup = h.agents.get(h.runtime.masterId)!.followup as unknown as Mock
  const deliver = followup.getMockImplementation()!
  let refusals = 0
  followup.mockImplementation((message: unknown) => {
    const body = JSON.stringify(message)
    if (refusals < 1 && body.includes('这一批')) { refusals++; throw new Error('refused') }
    if (refusals < 2 && body.includes(`工单 ${one.ticket.id} 已结束`)) { refusals++; throw new Error('refused') }
    return deliver(message)
  })
  h.deliveries.mockClear()
  end(h, one.ticket.id, ['补一条回归测试'])
  end(h, two.ticket.id, ['更新 CHANGELOG'])
  await waitUntil(() => batched(h!).some(call => call.text.includes(two.ticket.id)), 5000)
  // 整批拒了，不能连累别人：B 单独送到、单独记凭据；A 一条都没出去、没有凭据。
  expect(refusals).toBe(2)
  expect(batched(h).filter(call => call.text.includes(two.ticket.id))).toHaveLength(1)
  expect(batched(h).some(call => call.text.includes('这一批'))).toBe(false)
  expect(batched(h).some(call => call.text.includes(one.ticket.id))).toBe(false)
  expect(record(h, two.ticket.id, h.runtime.store.tickets.get(two.ticket.id)!.ended!.at)).toBeDefined()
  expect(record(h, one.ticket.id, h.runtime.store.tickets.get(one.ticket.id)!.ended!.at)).toBeUndefined()
  // 下一次窗口把 A 单独补上，B 不跟着重投。
  await waitUntil(() => batched(h!).some(call => call.text.includes(one.ticket.id)), 6000)
  const replaced = batched(h).filter(call => call.text.includes(one.ticket.id))
  expect(replaced).toHaveLength(1)
  expect(replaced[0]!.text.startsWith(`工单 ${one.ticket.id} 已结束`)).toBe(true)
  expect(batched(h).filter(call => call.text.includes(two.ticket.id))).toHaveLength(1)
  expect(record(h, one.ticket.id, h.runtime.store.tickets.get(one.ticket.id)!.ended!.at)).toBeDefined()
})
