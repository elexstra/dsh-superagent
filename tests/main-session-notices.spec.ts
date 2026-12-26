/**
 * 2026-12-05 主人定稿：会话来源的工单，开办回执（worker 的 `orchestrator_ack`）与结案回执（review 的
 * `orchestrator_reply purpose=result`）也算链条状态，目标是主会话时在源头丢弃。主会话只收决策：评估候选卡、
 * review 上报的人工问题、结束时的 followup 决策，以及回答真人问题的 `answer`。判据仍是消息自己的 `lifecycle`
 * 标记，不按 `kind` 一刀切（2026-12-02 的教训：worker 的回执曾是唯一的「acknowledgement」，一刀切会连它一起吞）；
 * 非主会话的会话与飞书照旧收发。
 */
import { afterEach, expect, it, vi } from 'vitest'
import { key, type Trigger } from '../src/core/index.ts'
import { apply as applySessionSource } from '../src/sources/session.ts'
import { feishu, startRuntime, type Host , tagged} from './fixtures/host.ts'
import { waitUntil } from './fixtures/async.ts'
import { parseNotice } from './fixtures/notices.ts'

/** 人写请求的那个会话。 */
const SESSION = 'session-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
/** 「回复集中到」的会话：与 Router 的 `masterId` 一起算主会话。 */
const REPLY = 'session-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
const ACK_TEXT = '收到：修主会话的开办与结案回执。'
const RESULT_TEXT = '改好了，回归用例也补上了。'

const started: Host[] = []
afterEach(async () => { for (const host of started.splice(0)) await host.stop() })

/** A message a person wrote in `session`, as the Session Source normalizes it. */
const sessionMessage = (id: string, text: string, session = SESSION): Trigger => ({
  id, source: 'session', threads: [{ source: 'session', id: session }], actor: { source: 'session', id: 'user' },
  human: true, addressed: 'direct', at: '2026-12-05T00:00:00.000Z', text,
  channel: { source: 'session', thread: session, address: { sessionId: session } }, meta: { sessionId: session } })

/**
 * A host with the Session Source watching `watch` (`'master'` for the Router Session itself) and concentrating replies
 * on `reply` when that is set. Both watched sessions and the reply conversation have an agent, so a message targeted at
 * one of them is delivered instead of waiting for a conversation that is gone.
 */
async function sessionHost({ watch = SESSION, reply }: { watch?: string; reply?: string } = {}) {
  const host = await startRuntime()
  started.push(host)
  const watched = watch === 'master' ? host.runtime.masterId : watch
  applySessionSource(host.ctx)
  for (const id of new Set([watched, ...reply ? [reply] : []])) {
    await host.controller.create({ sessionId: id })
    // The fixture's fake Session has no `header`; `Sessions.decorate` reads it to tell a child Session from a top-level
    // one, and the real DSH gives every Session one.
    ;(host.agents.get(id) as unknown as { session: { header?: Record<string, unknown> } }).session.header = {}
  }
  const settings = host.runtime.store.settings()
  host.runtime.store.saveSettings({ ...settings,
    sources: { ...settings.sources, session: { enabled: true, config: { sessionIds: [{ id: watched }], ...reply ? { replySessionId: reply } : {} } } },
    policy: { ...settings.policy, sources: { ...settings.policy.sources, session: { allowed: [{ id: 'user' }] } } } })
  return { host, watched }
}

/** Everything the Sessions in `ids` received: injected notices and woken deliveries, in arrival order. */
function received(host: Host, ids: readonly string[]): string[] {
  const injected = ids.flatMap(id => host.agents.get(id)?.inject.mock.calls
    .map(([message]) => message.content.map(block => block.type === 'text' ? block.text : '').join('')) ?? [])
  const woken = host.deliveries.mock.calls.map(([call]) => call).filter(call => ids.includes(call.sessionId)).map(call => call.text)
  return [...injected, ...woken]
}
/** The main conversations: the Router Session and the Session Source's concentrated reply conversation. */
const mainInputs = (host: Host): string[] => received(host, [host.runtime.masterId, REPLY])
/** Forgets what the main conversations received so far, so the next phase counts on its own. */
function forget(host: Host) {
  host.deliveries.mockClear()
  for (const agent of host.agents.values()) agent.inject.mockClear()
}

it('keeps a session ticket\'s acknowledgement, result and end out of the main conversations', async () => {
  const { host: h } = await sessionHost({ reply: REPLY })
  const { trigger, ticket, sessionId } = await h.acceptedTicket(sessionMessage('message-1', '修一下回归'))
  // 建票只给主会话一张评估候选卡：它是决策，不是状态通报。
  const card = mainInputs(h)
  expect(card).toHaveLength(1)
  expect(parseNotice(card[0]!)).toMatchObject({ kind: 'candidate' })
  forget(h)

  // 开办：worker 的回执是链条状态，目标又是主会话——源头丢弃，没有 receipt，工具如实报 dropped。
  const ack = await h.runTool(sessionId, 'orchestrator_ack', { trigger_id: trigger.id, text: ACK_TEXT })
  expect(JSON.parse(JSON.stringify(ack))).toStrictEqual(ack)
  expect(ack).toEqual({ trigger_id: trigger.id, acknowledgement: 'dropped', reused: false })
  expect(h.runtime.store.receipts.get(key('ack', trigger.id))).toBeUndefined()
  expect(mainInputs(h)).toEqual([])

  // 结案：review 的 result 回执也是链条状态，同样丢弃。
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done.' })
  const result = await h.runTool(h.runtime.masterId, 'orchestrator_reply', { ticket_id: ticket.id, purpose: 'result', text: RESULT_TEXT })
  expect(result).toEqual({ status: 'dropped' })
  expect(h.runtime.store.receipts.get(key('reply', ticket.id, RESULT_TEXT))).toBeUndefined()
  expect(mainInputs(h)).toEqual([])

  // 结束通知（`kind: 'notice'`）2026-12-01 起就已丢弃，这一单不再回退；没有 follow-up 就没有待核查的建单需求，
  // 主会话这一轮什么也不收（2026-12-07）。
  await h.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: true })
  await h.runTool(h.runtime.masterId, 'orchestrator_verify', { ticket_id: ticket.id, close: true })
  await h.runtime.idle()
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toMatchObject({ outcome: 'completed' })
  expect(h.runtime.store.receipts.get(`end:${ticket.id}:${SESSION}`)).toBeUndefined()
  // 主会话只收待关单决策（它是决策，不是状态通报），没有任何结束通知。
  expect(mainInputs(h).filter(text => !text.includes('待你正式关单'))).toEqual([])
})

it('still hands the end\'s follow-ups to the main Session, as its check first and its one decision after', async () => {
  const { host: h } = await sessionHost({ reply: REPLY })
  const { ticket, sessionId } = await h.acceptedTicket(sessionMessage('message-2', '修一下回归'))
  forget(h)
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done.' })
  await h.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: true, followups: tagged(['补一条回归测试']) })
  await h.runtime.idle()
  // review 交卷先推一条待关单决策；正式关单后条目才等核验。
  expect(mainInputs(h)).toHaveLength(1)
  expect(mainInputs(h)[0]).toContain('待你正式关单')
  forget(h)
  await h.runTool(h.runtime.masterId, 'orchestrator_verify', { ticket_id: ticket.id, close: true })
  await h.runtime.idle()
  // 先一条核查决策：条目进池前必须核过，这时还没有建单决策。
  const checks = mainInputs(h)
  expect(checks).toHaveLength(1)
  expect(checks[0]).toContain(`工单 ${ticket.id} 的 review 结了`)
  expect(checks[0]).toContain('orchestrator_verify')
  expect(checks[0]).not.toContain(`工单 ${ticket.id} 已结束：`)
  // 核成 confirmed 之后才是建单决策。
  h.runtime.engine.verifyTicket(ticket.id, [{ items: ['补一条回归测试'], state: 'confirmed',
    facts: '清单里写着这一条 → file:prompts/review.md:1 → 成立', reason: '成立，进池。' }])
  await waitUntil(() => mainInputs(h).some(text => text.includes(`工单 ${ticket.id} 已结束：`)), 6000)
  const followups = mainInputs(h).find(text => text.includes(`工单 ${ticket.id} 已结束：`))!
  // followup 决策是句式，不是 JSON：标题一行、每条 followup 一行、下一步一行。
  expect(followups).toContain('1. 补一条回归测试')
  expect(followups).toContain('orchestrator_followup')
})

it('still relays the review\'s question for a person to the main Session, and only that', async () => {
  const { host: h } = await sessionHost({ reply: REPLY })
  const { ticket, sessionId } = await h.acceptedTicket(sessionMessage('message-3', '修一下回归'))
  forget(h)
  await h.runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'Need a decision.', human_action: '桌面端也改吗？' })
  await h.runtime.idle()
  expect(mainInputs(h)).toEqual([])
  await h.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: false, question: '桌面端也改吗？',
    attention_check: 'cmd:gh api /rate → 200 OK → 仍在' })
  await h.runtime.idle()
  // 2026-12-20：review 不再替订单转等人工，只标 blocked 并回传 orchestrator；工单不落 attention。
  expect(h.runtime.store.tickets.get(ticket.id)!.attention).toBeUndefined()
  expect(h.runtime.store.tickets.get(ticket.id)!.reviewState).toMatchObject({ state: 'blocked', summary: '桌面端也改吗？' })
  const questions = mainInputs(h)
  expect(questions).toHaveLength(1)
  expect(questions[0]).toContain('review 报 blocked')
  expect(questions[0]).toContain('桌面端也改吗？')
  expect(questions[0]).toContain('cmd:gh api /rate → 200 OK → 仍在')
})

it('still delivers the answer to the person\'s question where the person asked it', async () => {
  const { host: h } = await sessionHost({ reply: REPLY })
  const { trigger, sessionId } = await h.acceptedTicket(sessionMessage('message-4', '这个设置项该填什么？'))
  forget(h)
  await h.runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'Read it from the config.', reply_to_trigger_id: trigger.id })
  const answer = await h.runTool(h.runtime.masterId, 'orchestrator_reply', { trigger_id: trigger.id, purpose: 'answer', text: '按这个配置走。' })
  expect(answer).toEqual({ status: 'sent' })
  const main = mainInputs(h)
  expect(main).toHaveLength(1)
  expect(main[0]).toContain('按这个配置走。')
})

it('keeps the status out of the Router Session itself when the person wrote there', async () => {
  const { host: h, watched } = await sessionHost({ watch: 'master' })
  const { trigger, ticket, sessionId } = await h.acceptedTicket(sessionMessage('message-5', '修一下回归', watched))
  expect(mainInputs(h)).toHaveLength(1)
  forget(h)
  await h.runTool(sessionId, 'orchestrator_ack', { trigger_id: trigger.id, text: ACK_TEXT })
  expect(h.runtime.store.receipts.get(key('ack', trigger.id))).toBeUndefined()
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done.' })
  expect(await h.runTool(h.runtime.masterId, 'orchestrator_reply', { ticket_id: ticket.id, purpose: 'result', text: RESULT_TEXT }))
    .toEqual({ status: 'dropped' })
  await h.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: true })
  await h.runTool(h.runtime.masterId, 'orchestrator_verify', { ticket_id: ticket.id, close: true })
  await h.runtime.idle()
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toMatchObject({ outcome: 'completed' })
  // 没有 follow-up 就没有核查决策；状态通报（结束通知）也照旧不送（2026-12-07），只有待关单决策。
  expect(mainInputs(h).filter(text => !text.includes('待你正式关单'))).toEqual([])
})

it('still delivers the acknowledgement and the result to a Session that is not a main conversation', async () => {
  // 没有「回复集中到」：回复回触发会话。那个会话不是主会话，链条状态照旧送出去。
  const { host: h } = await sessionHost()
  const { trigger, ticket, sessionId } = await h.acceptedTicket(sessionMessage('message-6', '修一下回归'))
  // 开单回执（链条状态）照旧进那个会话；worker 的 `orchestrator_ack` 用同一个 id，复用它、不另发一条。
  expect(h.runtime.store.receipts.get(key('ack', trigger.id))).toMatchObject({ status: 'sent', channel: { source: 'session', address: { sessionId: SESSION } } })
  expect(received(h, [SESSION]).join('\n')).toContain('收到，修复回归。')
  expect(await h.runTool(sessionId, 'orchestrator_ack', { trigger_id: trigger.id, text: ACK_TEXT }))
    .toEqual({ trigger_id: trigger.id, acknowledgement: 'sent', reused: true })
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done.' })
  expect(await h.runTool(h.runtime.masterId, 'orchestrator_reply', { ticket_id: ticket.id, purpose: 'result', text: RESULT_TEXT }))
    .toEqual({ status: 'sent' })
  expect(received(h, [SESSION]).join('\n')).toContain(RESULT_TEXT)
  // Router Session 照旧收不到任何一条链条状态（建票时的候选卡是决策，已在上面计过）。
  forget(h)
  expect(received(h, [h.runtime.masterId])).toEqual([])
})

/**
 * 2026-12-05 上报的 teardown flake（父单 1dd4e0d2 的范围外事项）：`host.stop()` 只 abort `runtime.lifetime`，
 * 会话来源那个 30 秒 reminder 定时器要等 `ctx.effect` 的 disposer 才 `clearInterval`，于是它活过
 * `Store.close()`；下一跳走到 `src/sources/session.ts` 的 `context.config` → `store.settings()` →
 * `Versions.current` → `Store.get`，SQLite 抛 `database is not open`。不真等 30 秒：拿到那个句柄，
 * 停掉运行时，再要求它已被清掉、且事后被叫到也不抛错。
 */
it('clears the Session Source\'s reminder timer when the runtime stops', async () => {
  const ticks: { callback: () => void; handle: unknown }[] = []
  const cleared: unknown[] = []
  const realSetInterval = globalThis.setInterval, realClearInterval = globalThis.clearInterval
  vi.spyOn(globalThis, 'setInterval').mockImplementation(((callback: () => void, ms: number) => {
    const handle = realSetInterval(callback, ms)
    // 只收 30 秒那一档：runtime 自己的 heartbeat 是 10 秒。
    if (ms === 30_000) ticks.push({ callback, handle })
    return handle
  }) as typeof setInterval)
  // 记在本地数组里：`host.stop()` 会 `vi.restoreAllMocks()`，spy 自己的 calls 留不住。
  vi.spyOn(globalThis, 'clearInterval').mockImplementation(((handle: unknown) => {
    cleared.push(handle)
    realClearInterval(handle as never)
  }) as typeof clearInterval)
  const { host: h } = await sessionHost()
  // `runSession` 等 `context.ready` 之后才起定时器，让它的微任务先跑完。
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(ticks).toHaveLength(1)
  const [tick] = ticks
  try {
    await h.stop()
    // 停完之后那一跳（生产里是真等 30 秒来的）：信号已 abort，回调必须早退，不能碰已关的库。
    expect(() => tick!.callback()).not.toThrow()
    expect(cleared).toContain(tick!.handle)
  } finally {
    // 红跑时定时器没被清掉（正是这条回归要抓的），别让 30 秒句柄拖住测试进程。
    realClearInterval(tick!.handle as never)
  }
})

it('still sends a Feishu ticket\'s acknowledgement and result to Feishu', async () => {
  const h = await startRuntime()
  started.push(h)
  const { trigger, ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  // 飞书来源同样是链条状态的接收方：开单回执照旧送到飞书，worker 的回执复用同一条。
  expect(h.runtime.store.receipts.get(key('ack', trigger.id))).toMatchObject({ status: 'sent', channel: { source: 'feishu' } })
  expect(await h.runTool(sessionId, 'orchestrator_ack', { trigger_id: trigger.id, text: ACK_TEXT }))
    .toEqual({ trigger_id: trigger.id, acknowledgement: 'sent', reused: true })
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done.' })
  expect(await h.runTool(h.runtime.masterId, 'orchestrator_reply', { ticket_id: ticket.id, purpose: 'result', text: RESULT_TEXT }))
    .toEqual({ status: 'sent' })
})
