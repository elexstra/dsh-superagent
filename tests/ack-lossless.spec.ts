/**
 * 2026-12-02：worker 的 `orchestrator_ack` 两次返回 `invalid output: value is not lossless JSON`，回执没送达。
 * 根因不是 JSON 本身：12-01 的规则把 `kind === 'acknowledgement'` 一律算成链条状态，主会话与会话来源「回复集中到」
 * 的那个会话都不收；worker 对真人的回执因此在 `Outbox.send` 里被静默吞掉（没有 receipt），`executor.ts` 又把
 * `replyStatus()` 的 undefined 原样塞进返回值。
 * 2026-12-05 起「回复集中到」的会话按主人的要求连 worker 的开办回执也不收（见 `tests/main-session-notices.spec.ts`），
 * 这条路径仍必须无损：源头丢弃的回执报 `dropped`，不是 undefined。这里走真实的 `orchestrator_ack` 工具路径锁住：
 * 1) 丢弃时 JSON 往返不变、没有 receipt；2) 自动开单回执与工单结束通知也仍不进人读链条的会话。
 */
import { afterEach, beforeEach, expect, it } from 'vitest'
import { key, type Trigger } from '../src/core/index.ts'
import { apply as applySessionSource } from '../src/sources/session.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

/** 会话来源监听的那条会话（人写请求的地方），以及「回复集中到」的另一个会话（`replySessionId`，人读链条的地方）。 */
const SESSION = 'session-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const REPLY = 'session-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
const ACCEPTED = '收到，修复回归。'
const ACK_TEXT = '收到：修 orchestrator_ack 的 lossless JSON 与回执投递。'

let h: Host
beforeEach(async () => {
  h = await startRuntime()
  // 会话来源是单独挂的插件（`session-watch`）：注册它，并把「回复集中到」配成不等于主会话的会话——12-01 之后
  // 丢回执的正是这份配置（主会话只算 `masterId` 时，改道到 `replySessionId` 的回执能出去；把它也算主会话后就被吞）。
  applySessionSource(h.ctx)
  await h.controller.create({ sessionId: REPLY })
  // 夹具的假 Session 没有 `header`；`Sessions.decorate` 会读 `agent.session.header.parentSession` 判断它是不是子会话，
  // 补上空 header 让它走到「顶层会话」那一支（真实 DSH 的会话都有 header）。
  ;(h.agents.get(REPLY) as unknown as { session: { header?: Record<string, unknown> } }).session.header = {}
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings,
    sources: { ...settings.sources, session: { enabled: true, config: { sessionIds: [{ id: SESSION }], replySessionId: REPLY } } },
    policy: { ...settings.policy, sources: { ...settings.policy.sources, session: { allowed: [{ id: 'user' }] } } } })
})
afterEach(async () => { await h.stop() })

/** A message a person wrote in `SESSION`, as the Session Source normalizes it. */
const sessionMessage = (id: string, text: string): Trigger => ({
  id, source: 'session', threads: [{ source: 'session', id: SESSION }], actor: { source: 'session', id: 'user' },
  human: true, addressed: 'direct', at: '2026-12-02T00:00:00.000Z', text,
  channel: { source: 'session', thread: SESSION, address: { sessionId: SESSION } }, meta: { sessionId: SESSION } })

/** The texts delivered into `sessionId`, in delivery order. */
const delivered = (sessionId: string) => h.deliveries.mock.calls.map(([call]) => call)
  .filter(call => call.sessionId === sessionId).map(call => call.text).join('\n')

it('returns lossless JSON for an acknowledgement dropped at the source, and delivers nothing into the reply conversation', async () => {
  const trigger = sessionMessage('message-1', '修一下 ack 的回执')
  const { sessionId } = await h.acceptedTicket(trigger)
  // 开单回执与 worker 的回执都是链条状态：目标是「人读链条」的那个会话时都在源头丢掉，连 receipt 都不该有。
  expect(h.runtime.store.receipts.get(key('ack', trigger.id))).toBeUndefined()
  expect(delivered(REPLY)).not.toContain(ACCEPTED)
  const result = await h.runTool(sessionId, 'orchestrator_ack', { trigger_id: trigger.id, text: ACK_TEXT })
  // 工具返回值必须能无损往返：有 undefined 时 DSH 会报 `value is not lossless JSON` 并丢掉整条结果。
  expect(JSON.parse(JSON.stringify(result))).toStrictEqual(result)
  expect(result).toEqual({ trigger_id: trigger.id, acknowledgement: 'dropped', reused: false })
  expect(h.runtime.store.receipts.get(key('ack', trigger.id))).toBeUndefined()
  expect(delivered(REPLY)).toBe('')
})

it('still keeps a ticket\'s start and end status out of the conversation the person reads the chain in', async () => {
  const trigger = sessionMessage('message-2', '再修一个')
  const { ticket, sessionId } = await h.acceptedTicket(trigger)
  // 自动开单回执（链条状态）不进那个会话；worker 的 ack 才进。
  expect(delivered(REPLY)).not.toContain(ACCEPTED)
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done.' })
  await h.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: true })
  h.runtime.engine.closeTicket(ticket.id)
  await h.runtime.idle()
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toMatchObject({ outcome: 'completed' })
  // 工单结束通知（12-01 锁住的那条规则）仍被丢弃：没有 receipt，也没有投到回复会话。
  expect(h.runtime.store.receipts.get(`end:${ticket.id}:${SESSION}`)).toBeUndefined()
  expect(delivered(REPLY)).not.toContain('已结束')
})

it('reports an acknowledgement receipt that was already dropped as dropped, and still returns lossless JSON', async () => {
  const trigger = sessionMessage('message-3', '第三个')
  const { ticket, sessionId } = await h.acceptedTicket(trigger)
  // 之前某次投递把这条回执落成 dropped（例如来源不再监听那个对话）：工具不能报成 pending，也不能返回 undefined。
  h.runtime.store.receipts.settle({ id: key('ack', trigger.id), channel: trigger.channel!, text: '早先的回执',
    kind: 'acknowledgement', ticketId: ticket.id }, 'channelIgnored')
  const result = await h.runTool(sessionId, 'orchestrator_ack', { trigger_id: trigger.id, text: ACK_TEXT })
  expect(JSON.parse(JSON.stringify(result))).toStrictEqual(result)
  expect(result).toEqual({ trigger_id: trigger.id, acknowledgement: 'dropped', reused: true })
  expect(h.runtime.store.receipts.get(key('ack', trigger.id))).toMatchObject({ status: 'dropped',
    dropped: { reason: 'channelIgnored' } })
})
