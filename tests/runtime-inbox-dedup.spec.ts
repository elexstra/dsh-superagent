/**
 * 2026-12-22（工单 d8e8a90f）：主会话收件箱不能把已经办完的决策再送一遍。
 *
 * 三条判据在这里锁住：
 * - 出门前按实态复核（`Runtime.takeBatch` → `recheck`）：等窗口的条目若已不欠（预结案撤回、条目被裁决/接手），
 *   当场截掉、不发送，也不写 `decisionDelivered`；
 * - 办完当场截掉（`ticket.*` 事件与 orchestrator_verify/authorize 的结果）：不等 2 秒窗口；
 * - 回合收尾兜底（`turn/end` → `owedDecisions`）：仍欠而箱里/记录里都没有的补一次，同一欠项同一状态不重复。
 */
import { afterEach, expect, it, vi } from 'vitest'
import { feishu, startRuntime, tagged, type Host } from './fixtures/host.ts'
import { sleep, waitUntil } from './fixtures/async.ts'
import { KV } from '../src/kv.ts'
import type { Ticket } from '../src/core/index.ts'

let h: Host | undefined
afterEach(async () => { vi.restoreAllMocks(); await h?.stop(); h = undefined })

/** Deliveries to the main Session, oldest first. */
const main = (host: Host) => host.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === host.runtime.masterId)
/** The text of the main Session's deliveries that mention `needle`. */
const sent = (host: Host, needle: string) => main(host).map(call => call.text).filter(text => text.includes(needle))
const pause = (host: Host, paused: boolean) => host.api('POST', 'executor/pause', { paused })
/** The inbox' private map, read to see whether a delivery is still waiting before the window. */
const inboxOf = (host: Host) => (host.runtime as unknown as { inbox: Map<string, unknown> }).inbox
/** The main Session's turn boundaries, as DSH reports them: the round the ended hook defers within. */
const turnStart = (host: Host, turn = 1) => host.ctx.emit('session/event', { id: host.runtime.masterId } as never,
  { type: 'turn/start', data: { turn } } as never)
const turnEnd = (host: Host, turn = 1) => host.ctx.emit('session/event', { id: host.runtime.masterId } as never,
  { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } } as never)
/** A follow-up ticket that took up `items` from `source`: what `Tickets.createFollowup` writes, saved directly so no event fires. */
const taker = (source: Ticket, items: readonly string[]): Ticket => ({ id: `taker-${source.id}`, title: 'T', createdAt: '2026-12-22T00:00:00.000Z',
  updatedAt: '2026-12-22T00:00:00.000Z', channels: [], inputs: [], assignments: [], undelivered: [], followups: [],
  mandate: { strength: 'explicit', basis: [], scope: items.join('\n'), policyVersion: 'v1', actor: { id: 'ou_alice', kind: 'person' } },
  origin: { triggerId: `om_${source.id}`, triggerIds: [`om_${source.id}`], followupOf: source.id } }) as unknown as Ticket
/** An ended ticket whose follow-ups no verdict covers yet: what a start replays as a verification decision. */
const endedOwning = (id: string, followups: string[], at: string): Ticket => ({ id, title: `T ${id}`, createdAt: at, updatedAt: at,
  followups, channels: [], inputs: [], assignments: [], undelivered: [],
  ended: { at, by: 'orchestrator', outcome: 'completed', reason: 'completed' },
  mandate: { strength: 'explicit', basis: [], scope: 'fix it', policyVersion: 'v1', actor: { id: 'ou_alice', kind: 'person' } },
  origin: { triggerId: `om_${id}`, triggerIds: [`om_${id}`] } }) as unknown as Ticket

it('drops a waiting pre-close at send time once it is no longer owed', { timeout: 20_000 }, async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  await pause(h, true)
  h.deliveries.mockClear()
  h.runtime.engine.reviewResult(ticket.id, true, undefined, tagged(['补一条回归测试']))
  const stored = h.runtime.store.tickets.get(ticket.id)!
  expect(stored.pendingClose).toBeDefined()
  expect([...inboxOf(h).keys()].some(id => id.startsWith(`close-request:${ticket.id}:`))).toBe(true)
  // 预结案被撤回（直接写库，不发事件）：只有出门前复核能发现这条决策已不欠。
  const { pendingClose: _pending, ...withdrawn } = stored
  h.runtime.store.tickets.save(withdrawn as Ticket)
  await pause(h, false)
  await h.runtime.idle()
  await sleep(2_500)
  expect(sent(h, '待你正式关单')).toEqual([])
})

it('drops a waiting verification at send time once every item is judged', { timeout: 20_000 }, async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  await pause(h, true)
  h.deliveries.mockClear()
  h.runtime.engine.reviewResult(ticket.id, true, undefined, tagged(['补一条回归测试']))
  h.runtime.engine.closeTicket(ticket.id)
  const stored = h.runtime.store.tickets.get(ticket.id)!
  expect(stored.ended).toBeDefined()
  expect([...inboxOf(h).keys()]).toContain(`verify:${ticket.id}:${stored.ended!.at}`)
  // 裁决直接落库（不发 ticket.verified 事件）：出门前复核应当看到没有未判条目了。
  h.runtime.store.tickets.save({ ...stored, followupVerdicts: [{ at: '2026-12-22T00:00:00.000Z', state: 'confirmed',
    items: ['补一条回归测试'], facts: '清单里写着这一条 → file:prompts/review.md:1 → 成立', reason: '成立，进池。' }] })
  await pause(h, false)
  await h.runtime.idle()
  await sleep(2_500)
  expect(sent(h, '的 review 结了')).toEqual([])
})

it('drops a waiting follow-up decision at send time once its items are taken up', { timeout: 20_000 }, async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  await pause(h, true)
  h.deliveries.mockClear()
  h.runtime.engine.reviewResult(ticket.id, true, undefined, tagged(['补一条回归测试']))
  h.runtime.engine.closeTicket(ticket.id)
  h.runtime.engine.verifyTicket(ticket.id, [{ items: ['补一条回归测试'], state: 'confirmed',
    facts: '清单里写着这一条 → file:prompts/review.md:1 → 成立', reason: '成立，进池。' }])
  const ended = h.runtime.store.tickets.get(ticket.id)!.ended!
  expect([...inboxOf(h).keys()]).toContain(`followups:${ticket.id}:${ended.at}`)
  // 条目被另一张单接手（直接写库，不发事件）。
  h.runtime.store.tickets.save(taker(h.runtime.store.tickets.get(ticket.id)!, ['补一条回归测试']))
  await pause(h, false)
  await h.runtime.idle()
  await sleep(2_500)
  expect(sent(h, `工单 ${ticket.id} 已结束：`)).toEqual([])
})

it('cuts a ticket\'s waiting decisions the moment the tool that settled them returns', { timeout: 20_000 }, async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  await pause(h, true)
  h.deliveries.mockClear()
  h.runtime.engine.reviewResult(ticket.id, true, undefined, tagged(['补一条回归测试']))
  const id = `close-request:${ticket.id}:${h.runtime.store.tickets.get(ticket.id)!.pendingClose!.proposedAt}`
  expect(inboxOf(h).has(id)).toBe(true)
  // 主会话请求退回，工具落库后结果回到会话：不等 2 秒窗口，箱里那条当场截掉。
  const callId = 'call-authorize'
  h.ctx.emit('session/event', { id: h.runtime.masterId } as never, { type: 'tool/call', data: { name: 'orchestrator_authorize',
    callId, turn: 1, step: 1, arguments: JSON.stringify({ ticket_id: ticket.id, instruction: '继续收尾', to_review: true }) } } as never)
  h.runtime.engine.authorizeTicket(ticket.id, '继续收尾', undefined, true)
  expect(h.runtime.store.tickets.get(ticket.id)!.pendingClose).toBeUndefined()
  h.ctx.emit('session/event', { id: h.runtime.masterId } as never, { type: 'tool/result',
    data: { message: { id: 'result-1', role: 'tool', content: [], source: { kind: 'tool', callId }, toolCallId: callId } } } as never)
  expect(inboxOf(h).has(id)).toBe(false)
  await pause(h, false)
  await h.runtime.idle()
  await sleep(2_500)
  expect(sent(h, '待你正式关单')).toEqual([])
})

it('falls back at turn end for an owed decision the inbox never got, once per state', { timeout: 30_000 }, async () => {
  h = await startRuntime()
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const stored = h.runtime.store.tickets.get(ticket.id)!
  const at = '2026-12-22T01:00:00.000Z'
  // 直接写一份预结案：不经过事件，收件箱里没有它（模拟决策在投递前丢掉）。
  h.runtime.store.tickets.save({ ...stored, pendingClose: { at, by: 'review', outcome: 'completed', summary: '交付完成', proposedAt: at },
    reviewState: { state: 'completed', at, summary: '交付完成' } })
  const requestId = `close-request:${ticket.id}:${at}`
  const requestMid = h.runtime.sessions.promptedId(requestId)
  // close-request 送达后默认仍在 inbox（未被主会话消费）：turnEnd 不得误发 reminder。
  const locate = vi.spyOn(h.runtime.sessions, 'locate').mockResolvedValue({ where: 'inbox' })
  h.deliveries.mockClear()
  turnEnd(h!, 1)
  await waitUntil(() => sent(h!, '待你正式关单').length === 1, 5000)
  expect(sent(h, '待你正式关单')).toHaveLength(1)
  await h.runtime.idle()
  // 原决策仅送达入队、未消费进 history：不提醒。
  h.deliveries.mockClear()
  turnEnd(h!, 2)
  await sleep(300)
  expect(sent(h, '待你正式关单')).toEqual([])
  // 原决策已被主会话消费进 history（at <= turnEnd 时刻），且仍未关也没退：下一轮只提醒一次它本身。
  locate.mockImplementation(async (_sid: string, id: string) =>
    id === requestMid ? { where: 'history', at: Date.parse('2026-12-22T01:00:02.000Z') } : { where: 'none' })
  h.deliveries.mockClear()
  turnEnd(h!, 3)
  await waitUntil(() => sent(h!, '待你正式关单').length === 1, 5000)
  expect(sent(h, '待你正式关单')).toHaveLength(1)
  await h.runtime.idle()
  // 已提醒过：同一欠项同一状态不再补。
  h.deliveries.mockClear()
  turnEnd(h!, 4)
  await sleep(300)
  expect(sent(h, '待你正式关单')).toEqual([])
  // 状态变了（新的预结案）：新身份，再送一次 close-request；新 close-request 未消费则不提醒。
  const again = h.runtime.store.tickets.get(ticket.id)!
  const at2 = '2026-12-22T01:05:00.000Z'
  h.runtime.store.tickets.save({ ...again, pendingClose: { ...again.pendingClose!, at: at2, proposedAt: at2, summary: '又补了一轮收尾' } })
  const requestId2 = `close-request:${ticket.id}:${at2}`
  const requestMid2 = h.runtime.sessions.promptedId(requestId2)
  locate.mockImplementation(async (_sid: string, id: string) => {
    if (id === requestMid2) return { where: 'inbox' }
    if (id === requestMid) return { where: 'history', at: Date.parse('2026-12-22T01:00:02.000Z') }
    return { where: 'none' }
  })
  h.deliveries.mockClear()
  turnEnd(h!, 5)
  await waitUntil(() => sent(h!, '又补了一轮收尾').length === 1, 5000)
  expect(sent(h, '待你正式关单')).toHaveLength(1)
  await h.runtime.idle()
  // 已办（关单）之后：不再补。
  h.runtime.engine.closeTicket(ticket.id)
  h.deliveries.mockClear()
  turnEnd(h!, 6)
  await sleep(300)
  expect(sent(h, '待你正式关单')).toEqual([])
})

it('cuts the superseded pre-close but still delivers a new one whose content changed', { timeout: 20_000 }, async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  await pause(h, true)
  h.deliveries.mockClear()
  h.runtime.engine.reviewResult(ticket.id, true, undefined, tagged(['第一条收尾']))
  const first = h.runtime.store.tickets.get(ticket.id)!.pendingClose!
  // 同一份再交一次：身份不变，不换 proposedAt，也就没有第二条。
  h.runtime.engine.reviewResult(ticket.id, true, undefined, tagged(['第一条收尾']))
  expect(h.runtime.store.tickets.get(ticket.id)!.pendingClose!.proposedAt).toBe(first.proposedAt)
  // 内容真的变了：新的预结案，旧的那条被截掉，只送新的。
  h.runtime.engine.reviewResult(ticket.id, true, undefined, tagged(['第二条收尾']))
  expect(h.runtime.store.tickets.get(ticket.id)!.pendingClose!.proposedAt).not.toBe(first.proposedAt)
  await pause(h, false)
  await h.runtime.idle()
  await waitUntil(() => sent(h!, '待你正式关单').length === 1, 5000)
  const [request] = sent(h, '待你正式关单')
  expect(request).toContain('第二条收尾')
  expect(request).not.toContain('第一条收尾')
  await sleep(2_500)
  expect(sent(h, '待你正式关单')).toHaveLength(1)
})

it('sends no follow-up or verification at turn end when the pre-close was delivered and the ticket closed', { timeout: 30_000 }, async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  turnStart(h!)
  h.runtime.engine.reviewResult(ticket.id, true, undefined, tagged(['补一条回归测试']))
  await waitUntil(() => sent(h!, '待你正式关单').length === 1, 5000)
  await h.runtime.idle()
  h.deliveries.mockClear()
  h.runtime.engine.closeTicket(ticket.id)
  await h.runtime.idle()
  await sleep(2_500)
  // 原序列：close-request 独发送出后关单，旧钩子的 followups/verify 不在两秒批窗口里再送一遍。
  expect(sent(h, '的 review 结了')).toEqual([])
  expect(sent(h, `工单 ${ticket.id} 已结束：`)).toEqual([])
  // 回合收尾也不再重发：余项已逐条列在 close-request 里，主会话可以带 verdicts 裁决或另调 orchestrator_followup。
  turnEnd(h!, 1)
  await sleep(500)
  expect(sent(h, '的 review 结了')).toEqual([])
  expect(sent(h, `工单 ${ticket.id} 已结束：`)).toEqual([])
  // 下一轮同样不再补。
  turnStart(h!, 2)
  turnEnd(h!, 2)
  await sleep(500)
  expect(sent(h, '的 review 结了')).toEqual([])
  expect(sent(h, `工单 ${ticket.id} 已结束：`)).toEqual([])
})

it('reminds an unhandled pre-close once at turn end instead of resending its items', { timeout: 30_000 }, async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  turnStart(h!)
  h.runtime.engine.reviewResult(ticket.id, true, undefined, tagged(['补一条回归测试']))
  await waitUntil(() => sent(h!, '待你正式关单').length === 1, 5000)
  await h.runtime.idle()
  const requestId = `close-request:${ticket.id}:${h.runtime.store.tickets.get(ticket.id)!.pendingClose!.proposedAt}`
  const requestMid = h.runtime.sessions.promptedId(requestId)
  // close-request 仅送达入队、未被主会话消费进 history：turnEnd 不得发 reminder（bug 场景）。
  h.deliveries.mockClear()
  turnEnd(h!, 1)
  await sleep(500)
  expect(sent(h, '待你正式关单')).toEqual([])
  expect(sent(h, '的 review 结了')).toEqual([])
  expect(sent(h, `工单 ${ticket.id} 已结束：`)).toEqual([])
  // 模拟该 close-request 已被主会话消费进 history（at <= turnEnd 时刻），且仍未关也没退：只补发一次 reminder。
  const locate = vi.spyOn(h.runtime.sessions, 'locate').mockImplementation(async (_sid: string, id: string) =>
    id === requestMid ? { where: 'history', at: Date.parse('2026-12-22T00:00:00.000Z') } : { where: 'none' })
  h.deliveries.mockClear()
  turnEnd(h!, 2)
  await waitUntil(() => sent(h!, '待你正式关单').length === 1, 5000)
  // 只提醒待关单本身：不生成 followups/verify 对。
  expect(sent(h, '待你正式关单')).toHaveLength(1)
  expect(sent(h, '的 review 结了')).toEqual([])
  expect(sent(h, `工单 ${ticket.id} 已结束：`)).toEqual([])
  await h.runtime.idle()
  h.deliveries.mockClear()
  turnStart(h!, 3)
  turnEnd(h!, 3)
  await sleep(500)
  // 同一预结案同一状态：不再提醒。
  expect(sent(h, '待你正式关单')).toEqual([])
  locate.mockRestore()
})

it('sends nothing at turn end after the pre-close is returned for more work', { timeout: 30_000 }, async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  turnStart(h!)
  h.runtime.engine.reviewResult(ticket.id, true, undefined, tagged(['补一条回归测试']))
  await waitUntil(() => sent(h!, '待你正式关单').length === 1, 5000)
  await h.runtime.idle()
  h.deliveries.mockClear()
  // 退回续单：预结案作废，工单仍是 open。
  h.runtime.engine.authorizeTicket(ticket.id, '继续收尾', undefined, true)
  expect(h.runtime.store.tickets.get(ticket.id)!.pendingClose).toBeUndefined()
  turnEnd(h!, 1)
  await sleep(500)
  expect(sent(h, '待你正式关单')).toEqual([])
  expect(sent(h, '的 review 结了')).toEqual([])
  expect(sent(h, `工单 ${ticket.id} 已结束：`)).toEqual([])
})

it('sends nothing when the pre-close is closed with verdicts that settle its items', { timeout: 30_000 }, async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  turnStart(h!)
  h.runtime.engine.reviewResult(ticket.id, true, undefined, tagged(['补一条回归测试']))
  await waitUntil(() => sent(h!, '待你正式关单').length === 1, 5000)
  h.deliveries.mockClear()
  // 判死的余项既不进池也不欠核验：带 verdicts 关单后一条都没有。
  h.runtime.engine.verifyTicket(ticket.id, [{ items: ['补一条回归测试'], state: 'rejected',
    facts: '清单里的路径读不到 → file:prompts/review.md:1 → 不成立', reason: '读不到，判死。' }])
  h.runtime.engine.closeTicket(ticket.id)
  await h.runtime.idle()
  await sleep(2_500)
  expect(sent(h, '的 review 结了')).toEqual([])
  expect(sent(h, `工单 ${ticket.id} 已结束：`)).toEqual([])
  turnEnd(h!, 1)
  await sleep(500)
  expect(sent(h, '的 review 结了')).toEqual([])
  expect(sent(h, `工单 ${ticket.id} 已结束：`)).toEqual([])
})

it('takes a confirmed follow-up decision no further once the pre-close was delivered and the ticket closed', { timeout: 30_000 }, async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  turnStart(h!)
  h.runtime.engine.reviewResult(ticket.id, true, undefined, tagged(['补一条回归测试']))
  await waitUntil(() => sent(h!, '待你正式关单').length === 1, 5000)
  await h.runtime.idle()
  h.deliveries.mockClear()
  h.runtime.engine.verifyTicket(ticket.id, [{ items: ['补一条回归测试'], state: 'confirmed',
    facts: '清单里写着这一条 → file:prompts/review.md:1 → 成立', reason: '成立，进池。' }])
  h.runtime.engine.closeTicket(ticket.id)
  await h.runtime.idle()
  await sleep(2_500)
  // 已裁决但还没被接手的余项仍欠一条建单决策：本轮里也压着，不在批窗口里发。
  expect(sent(h, `工单 ${ticket.id} 已结束：`)).toEqual([])
  turnEnd(h!, 1)
  await sleep(2_500)
  // 关单后的 turn/end 不再重发：同一批余项已由 close-request 列过，主会话自己决定裁决或开单。
  expect(sent(h, `工单 ${ticket.id} 已结束：`)).toEqual([])
})

it('replays no follow-up or verification for an end whose pre-close was already delivered', { timeout: 30_000 }, async () => {
  const at = '2026-12-22T02:10:00.000Z'
  // 实机样张的形状：ended.at 与 close-request 的时间戳相同，followups/verify 的 id 也带它。
  h = await startRuntime(store => {
    store.tickets.save(endedOwning('t-pre', ['余项 A'], at))
    store.set(KV.runtime.decisionDelivered(`close-request:t-pre:${at}`), '2026-12-22T02:10:01.000Z')
    store.tickets.save(endedOwning('t-other', ['余项 B'], at))
  })
  await waitUntil(() => sent(h!, '的 review 结了').some(text => text.includes('t-other')), 5000)
  // 没有 close-request 记录的那张照旧送核验；有记录的那张不重发。
  expect(sent(h, '的 review 结了').some(text => text.includes('t-pre'))).toBe(false)
  expect(sent(h, '的 review 结了').some(text => text.includes('t-other'))).toBe(true)
})

it('keeps a waiting pre-close when the review also blocks, because both are still owed', { timeout: 30_000 }, async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  await pause(h, true)
  h.deliveries.mockClear()
  h.runtime.engine.reviewResult(ticket.id, true, undefined, tagged(['补一条回归测试']))
  const closeId = `close-request:${ticket.id}:${h.runtime.store.tickets.get(ticket.id)!.pendingClose!.proposedAt}`
  expect(inboxOf(h).has(closeId)).toBe(true)
  // 提问分支只写 reviewState=blocked，不清 pendingClose：两条决策同时欠着，不能互相截掉。
  h.runtime.engine.reviewResult(ticket.id, false, undefined, undefined, '还要人拍板？', 'cmd:gh api /rate → 200 OK → 仍在')
  expect(h.runtime.store.tickets.get(ticket.id)!.pendingClose).toBeDefined()
  expect(h.runtime.store.tickets.get(ticket.id)!.reviewState).toMatchObject({ state: 'blocked' })
  expect(inboxOf(h).has(closeId)).toBe(true)
  await pause(h, false)
  await h.runtime.idle()
  await waitUntil(() => sent(h!, '待你正式关单').length === 1, 5000)
  expect(sent(h, '待你正式关单')).toHaveLength(1)
  expect(sent(h, 'review 报 blocked')).toHaveLength(1)
})

it('still delivers the verification of an end whose pre-close never reached the main Session', { timeout: 30_000 }, async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  turnStart(h!)
  await pause(h, true)
  h.deliveries.mockClear()
  h.runtime.engine.reviewResult(ticket.id, true, undefined, tagged(['补一条回归测试']))
  // close-request 还在箱里（暂停中），没有送达记录；关单把它截掉，但核验照旧要送。
  h.runtime.engine.closeTicket(ticket.id)
  await pause(h, false)
  await h.runtime.idle()
  await waitUntil(() => sent(h!, '的 review 结了').length === 1, 5000)
  expect(sent(h, '的 review 结了')).toHaveLength(1)
  expect(sent(h, '待你正式关单')).toEqual([])
})

it('does not emit close-reminder at turn A end when close-request is still queued in inbox (not consumed)', { timeout: 30_000 }, async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  turnStart(h!, 1)
  h.runtime.engine.reviewResult(ticket.id, true, undefined, tagged(['补一条回归测试']))
  await waitUntil(() => sent(h!, '待你正式关单').length === 1, 5000)
  await h.runtime.idle()
  // close-request 已送达入队（decisionDelivered 已写入），但仍在 inbox 未被消费。
  const requestId = `close-request:${ticket.id}:${h.runtime.store.tickets.get(ticket.id)!.pendingClose!.proposedAt}`
  expect(h.runtime.store.get(KV.runtime.decisionDelivered(requestId))).toBeTypeOf('string')
  const locate = vi.spyOn(h.runtime.sessions, 'locate').mockResolvedValue({ where: 'inbox' })
  h.deliveries.mockClear()
  turnEnd(h!, 1)
  await sleep(500)
  expect(sent(h, '待你正式关单')).toEqual([])
  expect(locate).toHaveBeenCalled()
  locate.mockRestore()
})

it('emits no close-reminder at turn B end when close-request was consumed and ticket was closed', { timeout: 30_000 }, async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  turnStart(h!, 1)
  h.runtime.engine.reviewResult(ticket.id, true, undefined, tagged(['补一条回归测试']))
  await waitUntil(() => sent(h!, '待你正式关单').length === 1, 5000)
  await h.runtime.idle()
  // turn A 结束时 close-request 仍未消费：不提醒（前置条件）。
  const requestId = `close-request:${ticket.id}:${h.runtime.store.tickets.get(ticket.id)!.pendingClose!.proposedAt}`
  const requestMid = h.runtime.sessions.promptedId(requestId)
  const locate = vi.spyOn(h.runtime.sessions, 'locate').mockResolvedValue({ where: 'inbox' })
  h.deliveries.mockClear()
  turnEnd(h!, 1)
  await sleep(300)
  expect(sent(h, '待你正式关单')).toEqual([])

  // turn B 消费了 close-request 并关单。
  locate.mockImplementation(async (_sid: string, id: string) =>
    id === requestMid ? { where: 'history', at: Date.parse('2026-12-22T00:00:10.000Z') } : { where: 'none' })
  h.runtime.engine.closeTicket(ticket.id)
  await h.runtime.idle()
  h.deliveries.mockClear()
  turnStart(h!, 2)
  turnEnd(h!, 2)
  await sleep(500)
  expect(sent(h, '待你正式关单')).toEqual([])
  locate.mockRestore()
})

it('emits exactly one close-reminder at turn B end when close-request was consumed but ticket is still pendingClose', { timeout: 30_000 }, async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  turnStart(h!, 1)
  h.runtime.engine.reviewResult(ticket.id, true, undefined, tagged(['补一条回归测试']))
  await waitUntil(() => sent(h!, '待你正式关单').length === 1, 5000)
  await h.runtime.idle()
  const requestId = `close-request:${ticket.id}:${h.runtime.store.tickets.get(ticket.id)!.pendingClose!.proposedAt}`
  const requestMid = h.runtime.sessions.promptedId(requestId)
  // turn A：close-request 未消费，不提醒。
  const locate = vi.spyOn(h.runtime.sessions, 'locate').mockResolvedValue({ where: 'inbox' })
  h.deliveries.mockClear()
  turnEnd(h!, 1)
  await sleep(300)
  expect(sent(h, '待你正式关单')).toEqual([])

  // turn B：消费了 close-request（history.at <= turnB.end），但既未关单也未退回。
  const consumedAt = Date.parse('2026-12-22T00:00:20.000Z')
  locate.mockImplementation(async (_sid: string, id: string) =>
    id === requestMid ? { where: 'history', at: consumedAt } : { where: 'none' })
  h.deliveries.mockClear()
  turnStart(h!, 2)
  turnEnd(h!, 2)
  await waitUntil(() => sent(h!, '待你正式关单').length === 1, 5000)
  expect(sent(h, '待你正式关单')).toHaveLength(1)
  await h.runtime.idle()
  // 同一预结案同一状态：不再提醒。
  h.deliveries.mockClear()
  turnStart(h!, 3)
  turnEnd(h!, 3)
  await sleep(500)
  expect(sent(h, '待你正式关单')).toEqual([])
  locate.mockRestore()
})

it('does not emit close-reminder when turn B consumes close-request during turn A owedDecisions async window (history.at > turnA.endedAt)', { timeout: 30_000 }, async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  turnStart(h!, 1)
  h.runtime.engine.reviewResult(ticket.id, true, undefined, tagged(['补一条回归测试']))
  await waitUntil(() => sent(h!, '待你正式关单').length === 1, 5000)
  await h.runtime.idle()
  const requestId = `close-request:${ticket.id}:${h.runtime.store.tickets.get(ticket.id)!.pendingClose!.proposedAt}`
  const requestMid = h.runtime.sessions.promptedId(requestId)

  const turnAEndedAt = Date.parse('2026-12-22T02:00:00.000Z')
  const turnBConsumedAt = Date.parse('2026-12-22T02:00:05.000Z') // > turnAEndedAt：turn B 刚消费
  let releaseLocate!: () => void
  const locateGate = new Promise<void>(resolve => { releaseLocate = resolve })
  let locateCalls = 0
  const locate = vi.spyOn(h.runtime.sessions, 'locate').mockImplementation(async (_sid: string, id: string) => {
    if (id !== requestMid) return { where: 'none' }
    locateCalls++
    // 首次 locate 悬停在异步窗口里；此时 turn B “刚刚消费”了 close-request（history.at > turnAEndedAt）。
    if (locateCalls === 1) await locateGate
    return { where: 'history', at: turnBConsumedAt }
  })

  h.deliveries.mockClear()
  // 手工发出带确定时间戳的 turn A 结束事件。
  h.ctx.emit('session/event', { id: h.runtime.masterId } as never,
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } }, time: turnAEndedAt } as never)

  // owedDecisions 已进入异步 locate 窗口。
  await waitUntil(() => locateCalls >= 1, 5000)
  // turn B 在此窗口内消费了 close-request；释放 locate，让 owedDecisions 继续判定。
  releaseLocate()
  await h.runtime.idle()
  await sleep(300)

  expect(sent(h, '待你正式关单')).toEqual([])
  expect(locateCalls).toBe(1)
  locate.mockRestore()
})

