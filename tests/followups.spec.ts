/**
 * Follow-up routing: intake no longer fans a message out to the tickets subscribed to its thread, so only an explicit attach
 * gives it to a ticket's worker. A worker's `ready` waits for the ticket's review layer, and a ticket ends on the review's
 * pass, a `dropped` report, a person's stop, or a followed pull request's close.
 */
import { afterEach, expect, it, vi } from 'vitest'
import { CHAT, feishu, startRuntime, type Host , tagged} from './fixtures/host.ts'
import { parseNotice } from './fixtures/notices.ts'
import { repliedTo } from '../src/app/links.ts'
import { ticketCard } from '../src/app/cards.ts'
import { followupDecision } from '../src/app/notices.ts'
import { key, unclaimedFollowups } from '../src/core/index.ts'
import { inputMessage } from '../src/executor/dsh.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })
const THREAD = `feishu:${CHAT}:om_1`
const followup = (id: string, text: string, overrides: Record<string, unknown> = {}) => feishu(id, text, { mentions: [], root_id: 'om_1',
  ...overrides })
const notices = (host: Host) => host.relays(host.runtime.masterId).filter(item => item.kind === 'follow_up')
/**
 * follow-up 进池前必须核过（2026-12-07 定案：follow-up 是建单入口）：这些用例核对的是过闸之后的路由，先让条目
 * 拿到 confirmed。走 engine 而不是工具，省掉主会话的往返。
 */
const confirm = (host: Host, ticketId: string, items: readonly string[]) => host.runtime.engine.verifyTicket(ticketId,
  [{ items: [...items], state: 'confirmed', facts: '断言 → file:prompts/orchestrator.md:1 → 这一行读得到', reason: '过闸：条目成立，进池。' }])
/** review 通过只交预结案（2026-12-20）：这些用例要一张已结束的单，由 orchestrator 正式关单。 */
const close = (ticketId: string) => h!.runtime.engine.closeTicket(ticketId)

it('attaches a follow-up to the ticket it points at, so its worker has it and no Eval decides it', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  h.deliveries.mockClear()
  const message = followup('2', '顺便把标题也改了', { parent_id: 'om_1' })
  h.runtime.receive(message)
  // Intake leaves the message to no ticket (see `Intake.receive`); the main Session's attach is what gives it to the worker.
  expect(await h.route({ kind: 'attach', ticket_id: ticket.id, trigger_id: message.id }))
    .toMatchObject({ ticket: expect.objectContaining({ ticket_id: ticket.id }) })
  await h.runtime.idle()
  // The worker reads the message itself; the message it answers is the ticket's origin, which the worker has already.
  const worker = h.deliveries.mock.calls.filter(([call]) => call.sessionId === sessionId).map(([call]) => call.text)
  expect(worker).toHaveLength(1)
  expect(parseNotice(worker[0]!)).toMatchObject({ trigger_id: message.id, text: '顺便把标题也改了' })
  expect(parseNotice(worker[0]!)).not.toHaveProperty('replies_to')
  // No candidate card and no follow-up card: the main Session routed the message itself, so nothing waits on it.
  expect(h.candidates()).toEqual([])
  expect(notices(h)).toEqual([])
  expect(h.runtime.store.threads.get(THREAD)).toMatchObject({ pending: [] })
  expect(h.runtime.store.threads.get(THREAD)).not.toHaveProperty('evaluating')
  // The Eval intake had queued for it ended as routed, so it decided nothing about the message.
  expect(h.runtime.store.decisions.byThread(THREAD).filter(decision => decision.triggerIds.includes(message.id)))
    .toEqual([expect.objectContaining({ kind: 'ignore', reason: [expect.objectContaining({ code: 'routed' })] })])
  expect(h.runtime.store.triggers.disposition(message.id)).toMatchObject({ fanout: [ticket.id] })
  expect(h.runtime.store.triggers.disposition(message.id)).not.toHaveProperty('context')
})

it('sends a person\'s message that reaches no ticket, such as only one a person stopped, to Eval', async () => {
  h = await startRuntime()
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  h.runtime.engine.stopTicket(ticket.id)
  h.deliveries.mockClear()
  const message = followup('2', '@bot 换个方式修', { mentions: [{ id: 'ou_bot' }] })
  h.runtime.receive(message)
  await h.runtime.idle()
  expect(notices(h)).toEqual([])
  expect(h.candidates()).toEqual([message.id])
})

it('leaves an attached follow-up to its ticket\'s worker: the main Session may stop the ticket on it, and route it only once handed back',
  async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const other = await h.acceptedTicket(feishu('3', '@bot 另一件事'))
  const settle = async (id: string, text: string, sender?: string) => {
    const message = followup(id, text, sender ? { sender_id: sender } : {})
    h!.runtime.receive(message)
    // Only an explicit attach gives the message to a ticket's worker (see `Intake.receive`).
    await h!.route({ kind: 'attach', ticket_id: ticket.id, trigger_id: message.id })
    await h!.runtime.idle()
    return message.id
  }
  const master = (name: string, args: Record<string, unknown>) => h!.runTool(h!.runtime.masterId, name, args)
  const decides = /its worker decides whether it belongs there/
  // A guest's follow-up stays inferred, so its stop does not stop the work; the main Session cannot route or requeue it.
  const guest = await settle('4', '别做了', 'ou_guest')
  expect(await h!.route({ kind: 'stop', ticket_id: ticket.id, trigger_id: guest })).toMatchObject({ decision: 'ignore' })
  await expect(h!.route({ kind: 'accept', trigger_id: guest, title: 'More', worktree_name: 'more', acknowledgement: 'ok', facts: '无事实断言（纯指令）' }))
    .rejects.toThrow(decides)
  await expect(master('orchestrator_trigger_requeue', { trigger_id: guest })).rejects.toThrow(decides)
  // A person may still send it to Eval from the panel.
  expect(await h.api('POST', `triggers/${encodeURIComponent(guest)}/requeue`)).toMatchObject({ status: 200, body: { queued: true } })
  await h.runtime.pump(); await h.runtime.idle()
  expect(h.candidates()).toContain(guest)
  // Alice's follow-ups carry her authority once the worker hands them back: one goes to the other ticket, one becomes new work.
  const attach = await settle('5', '这个其实是另一件事的')
  await expect(h!.route({ kind: 'attach', ticket_id: other.ticket.id, trigger_id: attach })).rejects.toThrow(decides)
  await h.runTool(sessionId, 'orchestrator_trigger_handback', { trigger_id: attach, reason: 'It is about the other request.' })
  expect(await h!.route({ kind: 'attach', ticket_id: other.ticket.id, trigger_id: attach }))
    .toMatchObject({ ticket: expect.objectContaining({ ticket_id: other.ticket.id }) })
  const work = await settle('6', '另外把导出按钮也加上')
  const request = { trigger_id: work, title: '导出按钮', worktree_name: 'export', acknowledgement: '收到，加导出按钮。', facts: '无事实断言（纯指令）' }
  await expect(h!.route({ kind: 'accept', ...request })).rejects.toThrow(decides)
  // Attaching it to the other ticket makes that worker decide it too: it is new work once both hand it back.
  await h.runTool(sessionId, 'orchestrator_trigger_handback', { trigger_id: work, reason: 'It asks for an export button.' })
  expect(await h!.route({ kind: 'attach', ticket_id: other.ticket.id, trigger_id: work }))
    .toMatchObject({ ticket: expect.objectContaining({ ticket_id: other.ticket.id }) })
  await expect(h!.route({ kind: 'accept', ...request })).rejects.toThrow(decides)
  await h.runTool(other.sessionId, 'orchestrator_trigger_handback', { trigger_id: work, reason: 'Not this ticket either.' })
  const accepted = await h!.route({ kind: 'accept', ...request })
  expect(h.runtime.store.tickets.get((accepted.ticket as { ticket_id: string }).ticket_id)!.mandate).toMatchObject({ strength: 'explicit' })
  // A stop on a person's request needs no hand-back.
  const stop = await settle('7', '先停一下')
  expect(await h!.route({ kind: 'stop', ticket_id: ticket.id, trigger_id: stop })).toMatchObject({ decision: 'stop' })
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toMatchObject({ by: 'human', outcome: 'stopped' })
})

/**
 * Count main-session model turns a candidate card costs: a delivery while idle starts one, and deliveries
 * arriving while running join one turn (a steer the next step, a followup the next turn).
 */
function modelCalls(host: Host) {
  const master = host.agents.get(host.runtime.masterId)!
  const seen: string[] = []
  for (const send of [master.steer, master.followup]) {
    const original = send.getMockImplementation() as (message: unknown) => void
    send.mockImplementation((message: unknown) => { seen.push(master.status); original(message) })
  }
  return () => seen.filter(status => status === 'idle').length + (seen.includes('running') ? 1 : 0)
}

it('costs the main Session one model call for a burst of follow-ups, which arrive as one candidate card', async () => {
  for (const busy of [true, false]) {
    h = await startRuntime()
    await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
    const master = h.agents.get(h.runtime.masterId)!
    master.status = busy ? 'running' : 'idle'
    h.deliveries.mockClear()
    const calls = modelCalls(h)
    for (const id of ['2', '3', '4', '5', '6']) h.runtime.receive(followup(id, `第 ${id} 条补充`, { sender_id: 'ou_guest' }))
    await h.runtime.idle()
    // Intake sends the burst to one Eval on its thread; the card is one delivery, so one turn either way.
    expect([notices(h).length, h.candidates().length, calls()]).toEqual([0, 1, 1])
    await h.stop(); h = undefined
  }
})

it('keeps a candidate\'s card in the effect queue until the main Session takes it, and sends it once', async () => {
  h = await startRuntime()
  await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  h.deliveries.mockClear()
  h.agents.get(h.runtime.masterId)!.steer.mockImplementationOnce(() => { throw new Error('session gone') })
  const message = followup('2', '补充一点')
  h.runtime.receive(message)
  expect(h.runtime.receive(followup('2', '补充一点'))).toBe('duplicate')
  // 第一次投递被拒：卡片留在队列里，收件箱下一个窗口把它单独再试一次，送到的仍是一条。
  await h.runtime.idle()
  expect(h.candidates()).toEqual([message.id])
  expect(h.runtime.effects.pending('assessment')).toBe(false)
})

it('relays a message a worker handed back as a candidate with the worker\'s reason', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const message = followup('2', '另外把导出按钮也加上')
  h.runtime.receive(message)
  // The worker can only hand back a message it has, so the main Session attaches it first.
  await h.route({ kind: 'attach', ticket_id: ticket.id, trigger_id: message.id })
  await h.runtime.idle()
  expect(await h.runTool(sessionId, 'orchestrator_trigger_handback', { trigger_id: message.id, reason: 'It asks for an export button.' }))
    .toEqual({ trigger_id: message.id, queued: true })
  await h.runtime.pump(); await h.runtime.idle()
  // The candidate tells the main Session; no requeue notice comes before it.
  const injected = h.agents.get(h.runtime.masterId)!.inject.mock.calls.map(([notice]) => JSON.stringify(notice))
  expect(injected.filter(notice => notice.includes('trigger_requeued'))).toEqual([])
  expect(h.relays(h.runtime.masterId).find(item => item.kind === 'candidate'
    && item.trigger_id === message.id)).toMatchObject({ strength: 'explicit',
    handed_back: [{ trigger_id: message.id, ticket_id: ticket.id, reason: 'It asks for an export button.' }] })
  await expect(h.runTool(sessionId, 'orchestrator_trigger_handback', { trigger_id: message.id,
    reason: 'Again' })).rejects.toThrow(/handed that trigger back/)
  // Attaching it back to the ticket that returned it is refused.
  await expect(h.route({ kind: 'attach', ticket_id: ticket.id, trigger_id: message.id }))
    .rejects.toThrow(/handed that trigger back as beyond it/)
})

it('lets a worker follow a related thread for context, which the main Session hears of without waking, and notes a ticket', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const master = h.agents.get(h.runtime.masterId)!
  master.inject.mockClear(); h.deliveries.mockClear()
  expect(await h.runTool(sessionId, 'orchestrator_thread_follow', { thread: 'github:7',
    reason: 'The issue it fixes.' })).toEqual({ followed: true, thread: 'github:7' })
  await h.runtime.idle()
  expect(h.runtime.store.threads.get('github:7')).toMatchObject({ subscriptions: [ticket.id], context: [ticket.id] })
  const text = (message: unknown) => (message as { content: { text: string }[] }).content[0]!.text
  const injected = master.inject.mock.calls.map(([message]) => text(message))
  expect(injected).toHaveLength(1)
  expect(injected[0]).toContain('thread_followed')
  expect(injected[0]).toContain(ticket.id)
  expect(h.relays(h.runtime.masterId)).toEqual([])
  await expect(h.runTool(sessionId, 'orchestrator_thread_follow', { thread: 'github', reason: 'x' })).rejects.toThrow(/<source>:<id>/)
  expect(await h.runTool(h.runtime.masterId, 'orchestrator_ticket_note', { ticket_id: ticket.id, text: 'Ticket B renamed the setting.' }))
    .toMatchObject({ reason: 'Noted for the worker' })
  await h.runtime.idle()
  expect(h.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === sessionId).map(call => call.text))
    .toEqual([expect.stringContaining('Note from the orchestrator, for context only: Ticket B renamed the setting.')])
})

it('takes the message a follow-up answers from its Source kind, whichever kind it is', async () => {
  h = await startRuntime()
  const parent = feishu('1', 'the earlier message')
  h.runtime.store.triggers.save(parent)
  const reply = { ...feishu('2', 'a reply'), source: 'other' }
  expect(repliedTo({ store: h.runtime.store, sources: { repliesTo: trigger => trigger.id === reply.id ? parent.id : undefined } },
    reply)).toEqual(parent)
  expect(repliedTo({ store: h.runtime.store, sources: { repliesTo: () => undefined } }, reply)).toBeUndefined()
  expect(repliedTo(h.runtime, followup('3', 'yes', { parent_id: 'om_1' }))).toEqual(parent)
})

it('tells the main Session of a follow-up attached to an ended ticket when the ticket resumes on it, and not while paused', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  // A ready report waits for the review layer: the ticket ends only once the orchestrator closes the pre-close it submits.
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toBeUndefined()
  await h.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: true })
  close(ticket.id)
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toMatchObject({ outcome: 'completed' })
  // While processing is paused the attached message waits for the ticket, which has not resumed: the main Session hears nothing yet.
  await h.runtime.settings.pause(true, 'panel')
  h.deliveries.mockClear()
  const message = followup('2', '再改一下标题')
  h.runtime.receive(message); await h.runtime.idle()
  await h.route({ kind: 'attach', ticket_id: ticket.id, trigger_id: message.id })
  await h.runtime.idle()
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toBeDefined()
  expect(notices(h)).toEqual([])
  await h.runtime.settings.pause(false, 'panel')
  await h.runtime.pump(); await h.runtime.idle()
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toBeUndefined()
  expect(notices(h)).toEqual([expect.objectContaining({ trigger_id: message.id, delivered_to: [expect.objectContaining({ ticket_id: ticket.id })] })])
})

it('tells the main Session nothing of a message it attached to an ended ticket, which resumes for it', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'dropped', summary: 'nothing to do' })
  const request = feishu('40', '@bot 上次那个改动还要改一下', { root_id: undefined })
  h.runtime.receive(request); await h.runtime.idle()
  await h.route({ kind: 'attach', ticket_id: ticket.id, trigger_id: request.id })
  await h.runtime.idle()
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toBeUndefined()
  expect(notices(h)).toEqual([])
})

it('tells the main Session of a follow-up an earlier version queued for Eval, when the queue lets it go', async () => {
  h = await startRuntime()
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const message = followup('2', '顺便看看日志')
  h.deliveries.mockClear()
  // An earlier version delivered the follow-up to the ticket, queued it for Eval as well, and told the main Session nothing.
  h.runtime.store.atomic(() => {
    h!.runtime.store.triggers.save(message)
    h!.runtime.store.triggers.saveDisposition(message.id, { fanout: [ticket.id], at: message.at })
    h!.runtime.store.threads.save({ ...h!.runtime.store.threads.get(THREAD)!, pending: [message.id] })
  })
  await h.runtime.pump(); await h.runtime.idle()
  expect(h.runtime.store.threads.get(THREAD)).toMatchObject({ pending: [] })
  expect(notices(h)).toEqual([expect.objectContaining({ trigger_id: message.id, delivered_to: [expect.objectContaining({ ticket_id: ticket.id })] })])
})

it('sends a request on a thread a worker follows only for context to Eval, and leaves the worker\'s copy out', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.runTool(sessionId, 'orchestrator_thread_follow', { thread: `feishu:${CHAT}:om_9`, reason: 'The same page.' })
  h.deliveries.mockClear()
  const thread = `feishu:${CHAT}:om_9`
  const request = feishu('10', '@bot 把这里的按钮也改了', { root_id: 'om_9' })
  h.runtime.receive(request)
  await h.runtime.idle()
  // It is nobody's follow-up: intake fans it out to no ticket, the main Session assesses it, and the worker reads nothing.
  expect(h.candidates()).toEqual([request.id])
  expect(notices(h)).toEqual([])
  expect(h.runtime.store.triggers.disposition(request.id)).toMatchObject({ fanout: [] })
  expect(h.runtime.store.triggers.disposition(request.id)).not.toHaveProperty('context')
  expect(h.relays(sessionId)).toEqual([])
  // The ticket still follows the thread for context; only the automatic delivery to it is gone.
  expect(h.runtime.store.threads.get(thread)).toMatchObject({ subscriptions: [ticket.id], context: [ticket.id] })
})

it('shows a candidate\'s message as its workers would read it, with the message it answers', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const long = `另外，${'导出按钮的文案也需要改。'.repeat(60)}`
  const reply = followup('2', long, { parent_id: 'om_1' })
  h.runtime.receive(reply)
  // The worker reads the message first; handing it back is what turns it into a candidate.
  await h.route({ kind: 'attach', ticket_id: ticket.id, trigger_id: reply.id })
  await h.runtime.idle()
  await h.runTool(sessionId, 'orchestrator_trigger_handback', { trigger_id: reply.id, reason: 'Another change.' })
  await h.runtime.pump(); await h.runtime.idle()
  const card = h.relays(h.runtime.masterId).find(item => item.kind === 'candidate' && item.trigger_id === reply.id)!
  expect(card).toMatchObject({ from: 'ou_alice', text: long.slice(0, 600) + '…', chars: long.length, read: `trigger/${reply.id}`,
    replies_to: { trigger_id: ticket.origin.triggerId, preview: '@bot 修一下回归' } })
  expect(card).not.toHaveProperty('triggers')
})

it('keeps a listed member\'s request attached to its ticket\'s thread to that ticket, so it is not done twice', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下设置页保存按钮的文案'))
  h.deliveries.mockClear()
  // The benchmark's case: an addressed request from a listed member on the ticket's own thread.
  const request = followup('2', '@bot [W1-a] 概览页的保存按钮也按同样方式改一下', { mentions: [{ id: 'ou_bot' }] })
  h.runtime.receive(request)
  await h.route({ kind: 'attach', ticket_id: ticket.id, trigger_id: request.id })
  await h.runtime.idle()
  // The worker has it and decides; the main Session routed it itself, so no card comes back, and it cannot open a second ticket.
  expect(h.relays(sessionId)).toEqual([expect.objectContaining({ trigger_id: request.id })])
  expect(notices(h)).toEqual([])
  await expect(h.route({ kind: 'accept', trigger_id: request.id, title: '概览页按钮',
    worktree_name: 'overview-button', acknowledgement: '收到。', facts: '无事实断言（纯指令）' })).rejects.toThrow(/its worker decides whether it belongs there/)
  // The worker takes it as within its ticket and says so.
  expect(await h.runTool(sessionId, 'orchestrator_ack', { trigger_id: request.id, text: '收到：概览页的保存按钮也一起改。' }))
    .toMatchObject({ trigger_id: request.id })
  expect(h.runtime.store.tickets.list().map(item => item.id)).toEqual([ticket.id])
  expect(h.candidates()).toEqual([])
})

it('leaves an attached follow-up to its ticket\'s worker after the main Session drops the subscriptions of its thread', async () => {
  h = await startRuntime()
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const request = followup('2', '@bot 另外把导出按钮也加上', { mentions: [{ id: 'ou_bot' }] })
  h.runtime.receive(request)
  await h.route({ kind: 'attach', ticket_id: ticket.id, trigger_id: request.id })
  await h.runtime.idle()
  const master = (name: string, args: Record<string, unknown>) => h!.runTool(h!.runtime.masterId, name, args)
  expect(await master('orchestrator_thread_unsubscribe', { thread: THREAD })).toEqual({ removed: true, thread: THREAD })
  // The worker had the message and still decides it, though no subscription carries it any more.
  await expect(h!.route({ kind: 'accept', trigger_id: request.id, title: '导出按钮', worktree_name: 'export',
    acknowledgement: '收到，加导出按钮。', facts: '无事实断言（纯指令）' })).rejects.toThrow(/its worker decides whether it belongs there/)
  expect(h.runtime.store.tickets.list().map(item => item.id)).toEqual([ticket.id])
})

it('tells a worker it may hand back a message beyond its ticket or for another one, also when the message resumed it', async () => {
  expect(inputMessage({ id: 'r', kind: 'resumed', triggerId: 't', at: '' })).toContain('hand it back with orchestrator_trigger_handback')
  h = await startRuntime()
  const { sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  expect((h.tools.get(sessionId)!.get('orchestrator_trigger_handback') as unknown as { description: string }).description)
    .toContain('beyond this ticket or for another one')
})

it('opens a new ticket for the follow-ups a ticket ended with, leaving the source ended and archived', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  await h.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: true,
    followups: tagged(['补一条回归测试', '更新 CHANGELOG']) })
  close(ticket.id)
  // 只核其中一条：另一条未判，引擎的池内聚合整张等着（`aggregatablePool`），手工点名这条才轮得到。
  confirm(h!, ticket.id, ['补一条回归测试'])
  await vi.waitFor(() => expect(h!.workspaceRegistry.archivedSessionIds)
    .toEqual(expect.arrayContaining([`review-${ticket.id}`, sessionId])))
  // 核过之后才进池，主会话收到的是建单决策。
  const source = h.runtime.store.tickets.get(ticket.id)!
  expect(source.ended).toMatchObject({ outcome: 'completed' })
  // The ended notice names the tool, because resuming the source would pull its archived Sessions back into the sidebar.
  // 决策先走主会话收件箱（窗口 2 秒），`idle` 等它落地。
  await h.runtime.idle()
  const ended = h.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === h!.runtime.masterId).map(call => call.text)
  expect(ended.some(text => text.includes('orchestrator_followup'))).toBe(true)

  // 开单点名条目：这条单接的是「补一条回归测试」，另一条留给主会话自己决定（一条需求一张单）。
  const opened = await h.runTool(h.runtime.masterId, 'orchestrator_followup', { ticket_id: ticket.id,
    followups: ['补一条回归测试'] }) as {
    ticket_id: string; source_ticket_id: string; title: string; directory: string }
  expect(opened).toMatchObject({ source_ticket_id: ticket.id, title: '补一条回归测试' })
  const followup = h.runtime.store.tickets.get(opened.ticket_id)!
  expect(followup.ended).toBeUndefined()
  expect(followup.assignments).toHaveLength(1)
  expect(followup.channels).toEqual(source.channels)
  expect(followup.inputs.map(input => input.kind === 'text' ? input.text : ''))
    .toEqual([expect.stringContaining(`ticket ${ticket.id}`)])
  expect(followup.inputs[0]).toMatchObject({ kind: 'text' })
  // 输入正文只交代这张单点名的活：没被点的那条留在源单上等主会话另开单，不写进这张单的交代。
  const brief = (followup.inputs[0] as { text: string }).text
  expect(brief).toContain('补一条回归测试')
  expect(brief).not.toContain('更新 CHANGELOG')
  expect(followup.execution?.directory).toBe(`${source.execution!.directory}-followup-${opened.ticket_id.slice(0, 8)}`)
  // Its own review layer starts in the new directory; the source ticket's Sessions stay archived and its registration stays gone.
  await h.runtime.idle()
  expect(h.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === `review-${opened.ticket_id}`)
    .some(call => call.text.includes('已创建'))).toBe(true)
  expect(h.workspaceRegistry.archivedSessionIds).toEqual(expect.arrayContaining([`review-${ticket.id}`, sessionId]))
  expect(h.workspaces.has(source.execution!.directory)).toBe(false)
})

it('briefs a follow-up ticket\'s worker in plain text, not as the JSON payload a launch used to deliver', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  await h.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: true, followups: tagged(['补一条回归测试']) })
  close(ticket.id)
  confirm(h!, ticket.id, ['补一条回归测试'])
  const opened = await h.runTool(h.runtime.masterId, 'orchestrator_followup', { ticket_id: ticket.id,
    followups: ['补一条回归测试'] }) as { ticket_id: string }
  await h.runtime.idle()
  h.deliveries.mockClear()
  await h.dispatch(opened.ticket_id)
  // 2026-12-01 17:24 的那条（worker-cc2b33be2be973dfa4b99ef8abcb785f）：派工正文是
  // `{"ticket_id":…,"title":…,"assignment":…}`，人读到的是一条 JSON。交代的信息一条不少——编号、标题、要做什么、
  // 首个 Input 在哪——只是排成纯文本，与主会话收到的通知同一种写法。
  const launch = h.deliveries.mock.calls.map(([call]) => call).find(call => call.sessionId === `worker-${opened.ticket_id}`)!
  expect(launch.text.startsWith('{"')).toBe(false)
  expect(launch.text).not.toContain('":"')
  expect(launch.text).toContain(`ticket_id：${opened.ticket_id}`)
  expect(launch.text).toContain('title：补一条回归测试')
  expect(launch.text).toContain("this ticket's first Input carries them")
  // 首个 Input 随后到达，正文就是 followup 原文：截断时才换成读全文的资源路径。
  const worker = h.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === `worker-${opened.ticket_id}`)
  expect(worker[0]).toBe(launch)
  expect(worker.map(call => call.text).find(text => text.includes('listed as follow-ups outside its mandate'))!).toContain('补一条回归测试')
})

it('refuses a ticket without follow-ups and returns the ticket a repeated call opened', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const open = (args: Record<string, unknown>) => h!.runTool(h!.runtime.masterId, 'orchestrator_followup', args) as Promise<{ ticket_id: string }>
  // 不给条目就报错（2026-12-07）：开单要点名它接的活，不能把池里有什么就都收进来。
  await expect(open({ ticket_id: ticket.id })).rejects.toThrow(/Name the follow-ups this new ticket takes up/)
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  await h.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: true,
    followups: tagged(['补回归测试', '更新 CHANGELOG']) })
  close(ticket.id)
  confirm(h!, ticket.id, ['补回归测试', '更新 CHANGELOG'])
  const first = await open({ ticket_id: ticket.id, followups: ['补回归测试'] })
  const again = await open({ ticket_id: ticket.id, followups: ['补回归测试'] })
  expect(again.ticket_id).toBe(first.ticket_id)
  expect(h.runtime.store.tickets.list()).toHaveLength(2)
  const source = h.runtime.store.tickets.get(ticket.id)!
  const followup = h.runtime.store.tickets.get(first.ticket_id)!
  expect(followup.title).toBe('补回归测试')
  // The new ticket's authorization is its own variant: it is the source ticket's accepted work, not a thread follow-up, and
  // its origin names the ticket whose review listed it rather than a Trigger (see `MandateBasis`' `review-followup`).
  expect(followup.mandate).toMatchObject({ scope: '补回归测试', basis: { via: 'review-followup', sender: 'Alice' } })
  // Only the common admission facts carry over: the source variant's own fields (`addressed` here) do not belong to it.
  const carried = source.mandate.basis
  const common = ['source', 'scope', 'row', 'sender', 'rules'] as const
  expect(Object.keys(followup.mandate.basis).sort()).toEqual(['via', ...common.filter(key => carried[key] !== undefined)].sort())
  expect(followup.mandate.basis).not.toHaveProperty('addressed')
  expect(followup.origin).toEqual({ triggerId: source.origin.triggerId, triggerIds: [], followupOf: ticket.id })
})

it('adds a repeated call\'s items to the follow-up ticket the source already opened, instead of a second one', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const open = (args: Record<string, unknown>) => h!.runTool(h!.runtime.masterId, 'orchestrator_followup', args) as Promise<{ ticket_id: string }>
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  await h.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: true,
    followups: tagged(['补回归测试', '更新 CHANGELOG']) })
  close(ticket.id)
  confirm(h!, ticket.id, ['补回归测试', '更新 CHANGELOG'])
  const first = await open({ ticket_id: ticket.id, followups: ['补回归测试'] })
  // The same review list reaches the ops layer again, in another order and with another item: the ticket already on that
  // work takes these items as a further Input, so the same place is not worked by two tickets in parallel.
  const again = await open({ ticket_id: ticket.id, followups: ['更新 CHANGELOG', '补回归测试'] })
  expect(again.ticket_id).toBe(first.ticket_id)
  expect(h.runtime.store.tickets.list()).toHaveLength(2)
  const carried = h.runtime.store.tickets.get(first.ticket_id)!.inputs.flatMap(input => input.kind === 'text' ? [input.text] : [])
  expect(carried).toHaveLength(2)
  expect(carried[0]).toContain('1. 补回归测试')
  expect(carried[1]).toContain('1. 更新 CHANGELOG')
  // 并入的条目也进了授权范围，同一条只记一次。
  expect(h.runtime.store.tickets.get(first.ticket_id)!.mandate.scope.split('\n')).toEqual(['补回归测试', '更新 CHANGELOG'])
})

it('opens a second follow-up ticket for items the open one does not carry, rather than merging unrelated work', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const open = (args: Record<string, unknown>) => h!.runTool(h!.runtime.masterId, 'orchestrator_followup', args) as Promise<{ ticket_id: string }>
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  await h.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: true,
    followups: tagged(['补回归测试', '更新 CHANGELOG']) })
  close(ticket.id)
  confirm(h!, ticket.id, ['补回归测试', '更新 CHANGELOG'])
  const first = await open({ ticket_id: ticket.id, followups: ['补回归测试'] })
  const other = await open({ ticket_id: ticket.id, followups: ['更新 CHANGELOG'] })
  expect(other.ticket_id).not.toBe(first.ticket_id)
  expect(h.runtime.store.tickets.list()).toHaveLength(3)
  expect(h.runtime.store.tickets.get(first.ticket_id)!.mandate.scope).toBe('补回归测试')
  expect(h.runtime.store.tickets.get(other.ticket_id)!.mandate.scope).toBe('更新 CHANGELOG')
})

it('takes a repeated item into the ticket that already ended on it, which resumes with what it reached', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const open = (args: Record<string, unknown>) => h!.runTool(h!.runtime.masterId, 'orchestrator_followup', args) as Promise<{ ticket_id: string }>
  const stored = (id: string) => h!.runtime.store.tickets.get(id)!
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  await h.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: true, followups: tagged(['补回归测试']) })
  close(ticket.id)
  confirm(h!, ticket.id, ['补回归测试'])
  const first = await open({ ticket_id: ticket.id, followups: ['补回归测试'] })
  await h.runtime.idle()
  await h.dispatch(first.ticket_id)
  await h.runTool(`worker-${first.ticket_id}`, 'orchestrator_report', { state: 'ready', summary: '加了两条回归用例' })
  await h.runTool(`review-${first.ticket_id}`, 'orchestrator_review_result', { ticket_id: first.ticket_id, passed: true })
  h.runtime.engine.closeTicket(first.ticket_id)
  expect(stored(first.ticket_id).ended).toMatchObject({ outcome: 'completed' })
  h.deliveries.mockClear()
  // 同一段文字在另一次 review 里又出现了（这次还带着新条目）：不是新活，是那张单的续做。
  const again = await open({ ticket_id: ticket.id, followups: ['更新 CHANGELOG', '补回归测试'] })
  await h.runtime.idle()
  expect(again.ticket_id).toBe(first.ticket_id)
  expect(h.runtime.store.tickets.list()).toHaveLength(2)
  // 它重新在办，多了一次派工，授权范围也含并进来的条目。
  const resumed = stored(first.ticket_id)
  expect(resumed.ended).toBeUndefined()
  expect(resumed.assignments).toHaveLength(2)
  expect(resumed.mandate.scope.split('\n')).toEqual(['补回归测试', '更新 CHANGELOG'])
  // 正文写明这是接着做，并带上它停在哪里：worker 不必再审一遍同一个问题。
  const text = resumed.inputs.flatMap(input => input.kind === 'text' ? [input.text] : []).at(-1)!
  expect(text).toContain('goes on with the work it already began on them')
  expect(text).toContain('It ended as completed')
  expect(text).toContain('Its last report: 加了两条回归用例')
  // 真的唤起来了：那条正文投进了它的 worker 会话。
  expect(h.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === `worker-${first.ticket_id}`)
    .some(call => call.text.includes('goes on with the work it already began on them'))).toBe(true)
})

it('resumes the completed ticket that already carries the items, even when a stopped sibling carries them too', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const open = (args: Record<string, unknown>) => h!.runTool(h!.runtime.masterId, 'orchestrator_followup', args) as Promise<{ ticket_id: string }>
  const stored = (id: string) => h!.runtime.store.tickets.get(id)!
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  await h.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: true,
    followups: tagged(['补回归测试', '更新 CHANGELOG']) })
  h.runtime.engine.closeTicket(ticket.id)
  confirm(h!, ticket.id, ['补回归测试', '更新 CHANGELOG'])
  const done = await open({ ticket_id: ticket.id, followups: ['补回归测试'] })
  await h.runtime.idle()
  await h.dispatch(done.ticket_id)
  await h.runTool(`worker-${done.ticket_id}`, 'orchestrator_report', { state: 'ready', summary: '用例补好了' })
  await h.runTool(`review-${done.ticket_id}`, 'orchestrator_review_result', { ticket_id: done.ticket_id, passed: true })
  close(done.ticket_id)
  const halted = await open({ ticket_id: ticket.id, followups: ['更新 CHANGELOG'] })
  await h.runtime.idle()
  await h.dispatch(halted.ticket_id)
  await h.runTool(`worker-${halted.ticket_id}`, 'orchestrator_report', { state: 'progress', summary: '改到一半' })
  h.runtime.engine.stopTicket(halted.ticket_id, '先不弄了')
  h.deliveries.mockClear()
  // 这一次两项都在：一张 completed 的、一张人叫停的都算同一问题；能续做的 completed 优先，并回它续做，不再另开一张。
  const both = await open({ ticket_id: ticket.id, followups: ['补回归测试', '更新 CHANGELOG'] })
  await h.runtime.idle()
  expect(both.ticket_id).toBe(done.ticket_id)
  expect(h.runtime.store.tickets.list()).toHaveLength(3)
  // 人的停止不撤销：那张停掉的单仍 stopped、仍只有一次派工，不被唤起。
  expect(stored(halted.ticket_id).ended).toMatchObject({ by: 'human', outcome: 'stopped' })
  expect(stored(halted.ticket_id).assignments).toHaveLength(1)
  // 续做的那张回到在办、多一次派工，授权范围含并进来的条目，正文写明接着做并带上它做到哪一步。
  const resumed = stored(done.ticket_id)
  expect(resumed.ended).toBeUndefined()
  expect(resumed.assignments).toHaveLength(2)
  expect(resumed.mandate.scope.split('\n')).toEqual(['补回归测试', '更新 CHANGELOG'])
  const text = resumed.inputs.flatMap(input => input.kind === 'text' ? [input.text] : []).at(-1)!
  expect(text).toContain('goes on with the work it already began on them')
  expect(text).toContain('It ended as completed')
  expect(text).toContain('Its last report: 用例补好了')
})

it('opens a new ticket when only a stopped one carries the items, naming where it stopped and what it last reported', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const open = (args: Record<string, unknown>) => h!.runTool(h!.runtime.masterId, 'orchestrator_followup', args) as Promise<{ ticket_id: string }>
  const stored = (id: string) => h!.runtime.store.tickets.get(id)!
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  await h.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: true,
    followups: tagged(['更新 CHANGELOG', '补回归测试']) })
  close(ticket.id)
  confirm(h!, ticket.id, ['更新 CHANGELOG', '补回归测试'])
  const halted = await open({ ticket_id: ticket.id, followups: ['更新 CHANGELOG'] })
  await h.runtime.idle()
  await h.dispatch(halted.ticket_id)
  await h.runTool(`worker-${halted.ticket_id}`, 'orchestrator_report', { state: 'progress', summary: '改到一半' })
  h.runtime.engine.stopTicket(halted.ticket_id, '先不弄了')
  h.deliveries.mockClear()
  // 只有人叫停的那张命中：停止收回授权，它续不了，只作上下文，另开一张把「停在哪、到哪一步」写进首条 Input。
  const fresh = await open({ ticket_id: ticket.id, followups: ['更新 CHANGELOG', '补回归测试'] })
  await h.runtime.idle()
  expect(fresh.ticket_id).not.toBe(halted.ticket_id)
  expect(h.runtime.store.tickets.list()).toHaveLength(3)
  // 停掉的那张不被唤起：仍 stopped、仍只有一次派工。
  expect(stored(halted.ticket_id).ended).toMatchObject({ by: 'human', outcome: 'stopped' })
  expect(stored(halted.ticket_id).assignments).toHaveLength(1)
  const text = stored(fresh.ticket_id).inputs.flatMap(input => input.kind === 'text' ? [input.text] : [])[0]!
  expect(text).toContain(`ticket ${halted.ticket_id} carried and can no longer take up itself`)
  expect(text).toContain('It ended as stopped (先不弄了)')
  expect(text).toContain('Its last report: 改到一半')
  expect(text).toContain('1. 更新 CHANGELOG')
  expect(text).toContain('2. 补回归测试')
})

it('opens a new ticket when the completed one carrying the items no longer holds under the policy', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const open = (args: Record<string, unknown>) => h!.runTool(h!.runtime.masterId, 'orchestrator_followup', args) as Promise<{ ticket_id: string }>
  const stored = (id: string) => h!.runtime.store.tickets.get(id)!
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  await h.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: true, followups: tagged(['补回归测试']) })
  close(ticket.id)
  confirm(h!, ticket.id, ['补回归测试'])
  const done = await open({ ticket_id: ticket.id, followups: ['补回归测试'] })
  await h.runtime.idle()
  await h.dispatch(done.ticket_id)
  await h.runTool(`worker-${done.ticket_id}`, 'orchestrator_report', { state: 'ready', summary: '用例补好了' })
  await h.runTool(`review-${done.ticket_id}`, 'orchestrator_review_result', { ticket_id: done.ticket_id, passed: true })
  close(done.ticket_id)
  expect(stored(done.ticket_id).ended).toMatchObject({ outcome: 'completed' })
  // 群不再被监听：那张单的接收范围过不了当前 Policy，与 `authorize` 对结束单的要求一致，于是它不算能续做的那张。
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, sources: { ...settings.sources,
    feishu: { ...settings.sources.feishu!, config: { ...settings.sources.feishu!.config, chats: [] } } } })
  h.deliveries.mockClear()
  const fresh = await open({ ticket_id: ticket.id, followups: ['补回归测试', '改文案'] })
  await h.runtime.idle()
  expect(fresh.ticket_id).not.toBe(done.ticket_id)
  // completed 的那张不被续做：仍结束、仍只有一次派工，只把它的结局与最后报告带进新单。
  expect(stored(done.ticket_id).ended).toMatchObject({ outcome: 'completed' })
  expect(stored(done.ticket_id).assignments).toHaveLength(1)
  const text = stored(fresh.ticket_id).inputs.flatMap(input => input.kind === 'text' ? [input.text] : [])[0]!
  expect(text).toContain(`ticket ${done.ticket_id} carried and can no longer take up itself`)
  expect(text).toContain('It ended as completed')
  expect(text).toContain('Its last report: 用例补好了')
})

it('opens a follow-up ticket for items no ended one carries, rather than calling a finished sibling the same work', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const open = (args: Record<string, unknown>) => h!.runTool(h!.runtime.masterId, 'orchestrator_followup', args) as Promise<{ ticket_id: string }>
  const stored = (id: string) => h!.runtime.store.tickets.get(id)!
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  await h.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: true, followups: tagged(['补回归测试']) })
  close(ticket.id)
  confirm(h!, ticket.id, ['补回归测试'])
  const done = await open({ ticket_id: ticket.id, followups: ['补回归测试'] })
  await h.runtime.idle()
  await h.dispatch(done.ticket_id)
  await h.runTool(`worker-${done.ticket_id}`, 'orchestrator_report', { state: 'ready', summary: '用例补好了' })
  await h.runTool(`review-${done.ticket_id}`, 'orchestrator_review_result', { ticket_id: done.ticket_id, passed: true })
  close(done.ticket_id)
  const other = await open({ ticket_id: ticket.id, followups: ['改文案'] })
  expect(other.ticket_id).not.toBe(done.ticket_id)
  expect(h.runtime.store.tickets.list()).toHaveLength(3)
  // 结束的那张照旧结束，新单照旧新开：有历史单不等于都是同一件事。
  expect(stored(done.ticket_id).ended).toMatchObject({ outcome: 'completed' })
  expect(stored(other.ticket_id).ended).toBeUndefined()
  expect(stored(other.ticket_id).mandate.scope).toBe('改文案')
})

it('opens a follow-up only for an ended ticket, creating nothing when it refuses', async () => {
  h = await startRuntime()
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const open = (args: Record<string, unknown>) => h!.runTool(h!.runtime.masterId, 'orchestrator_followup', args) as Promise<{ ticket_id: string }>
  const tickets = () => h!.runtime.store.tickets.list().map(item => ({ id: item.id, assignments: item.assignments.length, inputs: item.inputs.length }))
  const before = tickets()
  // A live ticket still owns its follow-ups: nothing may be opened from it.
  await expect(open({ ticket_id: ticket.id, followups: ['补回归测试'] })).rejects.toThrow(/still open/)
  expect(tickets()).toEqual(before)
  expect(h.runtime.store.tickets.get(ticket.id)!.assignments).toHaveLength(1)
})

it('gives an accept, a maintenance ticket, and a follow-up ticket one path for their first Assignment and event', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  const maintenance = await h.runTool(h.runtime.masterId, 'orchestrator_maintenance',
    { error_code: 'missing_tool', error_detail: 'Fix a stuck worker', occurrences: 3 }) as { ticket_id: string }
  await h.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: true, followups: tagged(['补回归测试']) })
  close(ticket.id)
  confirm(h!, ticket.id, ['补回归测试'])
  const opened = await h.runTool(h.runtime.masterId, 'orchestrator_followup', { ticket_id: ticket.id,
    followups: ['补回归测试'] }) as { ticket_id: string }
  // One Assignment, a decision, and an origin each: the three creators differ only in what they hand the shared path
  // (prepared trace, acknowledgement, follow-up directory and input), not in how a ticket starts.
  expect([ticket.id, maintenance.ticket_id, opened.ticket_id].map(id => {
    const item = h!.runtime.store.tickets.get(id)!
    return { assignments: item.assignments.length, decision: !!item.decisionId, origin: !!item.origin.triggerId }
  })).toEqual([{ assignments: 1, decision: true, origin: true }, { assignments: 1, decision: true, origin: true },
    { assignments: 1, decision: true, origin: true }])
  // The accepted source ended with its review pass and the follow-up it opened stays open; the maintenance ticket is work
  // in its first state, running, until the orchestrator closes it.
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toMatchObject({ outcome: 'completed' })
  expect(h.runtime.store.tickets.get(opened.ticket_id)!.ended).toBeUndefined()
  expect(h.runtime.store.tickets.get(maintenance.ticket_id)!.ended).toBeUndefined()
  expect(h.runtime.store.tickets.get(maintenance.ticket_id)!.execution).toBeDefined()
  await h.runtime.idle()
})

it('follows the follow-ups\' language, not the source request\'s, in a follow-up ticket\'s PR notice, and names the source', async () => {
  h = await startRuntime()
  // The source request is English; the follow-ups the review listed are Chinese and are this ticket's own request.
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot fix the regression'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  await h.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: true, followups: tagged(['补一条回归测试']) })
  close(ticket.id)
  confirm(h!, ticket.id, ['补一条回归测试'])
  const opened = await h.runTool(h.runtime.masterId, 'orchestrator_followup', { ticket_id: ticket.id,
    followups: ['补一条回归测试'] }) as { ticket_id: string }
  const followup = h.runtime.store.tickets.get(opened.ticket_id)!
  h.runtime.store.tickets.save({ ...followup, follows: [{ thread: 'github:42', own: true }] })
  await h.runtime.idle()
  h.runtime.engine.threadClosed({ source: 'github', id: '42' }, 'merged', new Date().toISOString())
  expect(h.runtime.store.tickets.get(opened.ticket_id)!.ended).toMatchObject({ outcome: 'merged' })
  const notice = h.runtime.store.receipts.waiting().find(item => item.kind === 'notice' && item.ticketId === opened.ticket_id)!
  expect(notice.text).toBe(`[PR #42](https://github.com/acme/widgets/pull/42) 已合并（承接工单 ${ticket.id}）。`)
})

/**
 * A chain a review keeps extending: each layer passes its report, lists one more item "outside its mandate", and the main
 * Session opens the next ticket. Two layers open on their own; the third comes back gated, its items stay in the pool, and
 * the main Session answers that layer back to the conversation the chain started in (2026-12-12 主人定稿第 6 条).
 */
it('opens a chain two layers deep on its own and answers the third layer back to the conversation the chain started in', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  type Opened = { ticket_id: string; chain_layer: number; chain_root: string }
  type Gated = { source_ticket_id: string; needs_reply: true; chain_layer: number; chain_limit: number; items: string[]; remaining_followups: string[] }
  const open = (id: string, item: string, extra: Record<string, unknown> = {}) =>
    h!.runTool(h!.runtime.masterId, 'orchestrator_followup', { ticket_id: id, followups: [item], ...extra }) as Promise<Opened | Gated>
  /** 这一代做完、review 通过并列出下一层的那一条。 */
  const pass = async (id: string, round: number) => {
    await h!.dispatch(id)
    await h!.runTool(`worker-${id}`, 'orchestrator_report', { state: 'ready', summary: `第 ${round} 层做完` })
    await h!.runTool(`review-${id}`, 'orchestrator_review_result', { ticket_id: id, passed: true, followups: tagged([`链条第 ${round + 1} 层`]) })
    close(id)
    confirm(h!, id, [`链条第 ${round + 1} 层`])
  }
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  await h.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: true, followups: tagged(['链条第 1 层']) })
  close(ticket.id)
  confirm(h!, ticket.id, ['链条第 1 层'])
  const first = await open(ticket.id, '链条第 1 层') as Opened
  expect(first).toMatchObject({ chain_layer: 1, chain_root: ticket.id })
  await h.runtime.idle()
  await pass(first.ticket_id, 1)
  const second = await open(first.ticket_id, '链条第 2 层') as Opened
  expect(second).toMatchObject({ chain_layer: 2, chain_root: ticket.id })
  expect(h.runtime.store.tickets.list()).toHaveLength(3)
  await h.runtime.idle()
  await pass(second.ticket_id, 2)
  // 第三层不再默默开一层、也不留 hold：条目原样留在池里，层数与上限交回主会话（第 6 条）。
  const gated = await open(second.ticket_id, '链条第 3 层') as Gated
  expect(gated).toMatchObject({ source_ticket_id: second.ticket_id, needs_reply: true, chain_layer: 3, chain_limit: 2,
    items: ['链条第 3 层'], remaining_followups: ['链条第 3 层'] })
  expect(h.runtime.store.tickets.list()).toHaveLength(3)
  expect(h.runtime.store.tickets.get(second.ticket_id)!.followupNeedsReply).toMatchObject({ depth: 3, limit: 2, items: ['链条第 3 层'] })
  // reason 的自签整根拔掉：开单带理由不再是放行条件，工具直接拒（它只剩 close 一个用处）。
  await expect(open(second.ticket_id, '链条第 3 层', { reason: '这一段仍是同一条链上的同一处修复' }))
    .rejects.toThrow(/reason only settles a close/)
  expect(h.runtime.store.tickets.list()).toHaveLength(3)
  // 这一层的话改由 orchestrator_reply 的 purpose=followup 发回这条链最初的会话。
  const replied = await h.runTool(h.runtime.masterId, 'orchestrator_reply', { purpose: 'followup', ticket_id: second.ticket_id,
    text: '这两代已经把这件事做完了，第三层不再开单。' }) as { status: string }
  expect(replied.status).toBe('sent')
  // 回执的落点就是这条链最初那条 trigger 的会话：链上每张单的 `origin.triggerId` 都继承自它（第 6 条）。
  const receipt = h.runtime.store.receipts.get(key('reply', second.ticket_id, '这两代已经把这件事做完了，第三层不再开单。'))!
  expect(receipt.channel).toMatchObject({ source: 'feishu', thread: `feishu:${CHAT}` })
  expect(receipt.text).toContain('第三层不再开单')
})

it('closes the follow-ups its review listed instead of opening another layer, and its end then owes them nothing', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const stored = (id: string) => h!.runtime.store.tickets.get(id)!
  const records = () => h!.runtime.store.tickets.list()
  const close = (args: Record<string, unknown>) => h!.runTool(h!.runtime.masterId, 'orchestrator_followup', args) as Promise<{ ticket_id: string;
    closed: string[]; remaining_followups: string[] }>
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  await h.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: true,
    followups: tagged(['补一条回归测试', '更新 CHANGELOG', '改文案']) })
  h.runtime.engine.closeTicket(ticket.id)
  // 第三条不判：引擎的池内聚合见它有未判条目就整张等着，主会话的关单/拆单才有窗口。
  confirm(h!, ticket.id, ['补一条回归测试', '更新 CHANGELOG'])
  await h.runtime.idle()
  // 关掉要说理由：没有理由的「不做」和「还没做」在主会话那里分不出来。
  await expect(close({ ticket_id: ticket.id, followups: ['更新 CHANGELOG'], close: true })).rejects.toThrow(/needs the reason/)
  const closed = await close({ ticket_id: ticket.id, followups: ['更新 CHANGELOG'], close: true, reason: 'CHANGELOG 已由这张单的改动一并带出' })
  // 不新开工单，源工单保持结束：关掉的是这一层，不是这张单的终局。
  expect(h.runtime.store.tickets.list()).toHaveLength(1)
  expect(stored(ticket.id).ended).toMatchObject({ outcome: 'completed' })
  expect(closed).toMatchObject({ ticket_id: ticket.id, closed: ['更新 CHANGELOG'], remaining_followups: ['补一条回归测试'] })
  // 决定与理由留在工单上：卡片（orchestrator_read 读工单时看到的）带着它，主会话不必记住。
  expect(stored(ticket.id).followupClosures).toEqual([expect.objectContaining({ reason: 'CHANGELOG 已由这张单的改动一并带出', items: ['更新 CHANGELOG'] })])
  expect(ticketCard(stored(ticket.id))).toMatchObject({ followups_closed: [expect.objectContaining({ items: ['更新 CHANGELOG'] })] })
  expect(unclaimedFollowups(stored(ticket.id), records())).toEqual(['补一条回归测试'])
  // 再开仍然可以，而且新单的正文写明上次关掉它的理由：这条决定是可翻的，不是删除。
  const reopened = await h.runTool(h.runtime.masterId, 'orchestrator_followup', { ticket_id: ticket.id, followups: ['更新 CHANGELOG'] }) as {
    ticket_id: string; closed_before: { reason: string }[] }
  expect(reopened.closed_before).toEqual([expect.objectContaining({ reason: 'CHANGELOG 已由这张单的改动一并带出' })])
  expect((stored(reopened.ticket_id).inputs.at(-1) as { text: string }).text).toContain('An earlier decision closed part of this work')
  // 两条都关掉之后，结束不再欠主会话任何决策：重启重放那一遍也不会再问。
  await close({ ticket_id: ticket.id, followups: ['补一条回归测试'], close: true, reason: '这条已在工单 1234abcd 上做了' })
  expect(unclaimedFollowups(stored(ticket.id), records())).toEqual([])
  expect(followupDecision(stored(ticket.id), unclaimedFollowups(stored(ticket.id), records()), records())).toBeUndefined()
})

/**
 * 几件事要一起收：三张单各自结束、各留一条尾巴，其中一张的尾巴主会话决定不做（`close`）。主会话开一张新单把
 * 还欠着的那些尾巴一起接住（`links`）：新单正文按来源逐条列出原文，被接住的单不再欠决策，两边都查得到关系。
 */
it('links several finished tickets\' tails in one new ticket, leaving a closed tail out', async () => {
  h = await startRuntime()
  const records = () => h!.runtime.store.tickets.list()
  const stored = (id: string) => h!.runtime.store.tickets.get(id)!
  const master = (args: Record<string, unknown>) => h!.runTool(h!.runtime.masterId, 'orchestrator_followup', args)
  /** 这一张做完、review 通过并留下它那条尾巴。 */
  const finished = async (id: string, text: string, tail: string) => {
    const { ticket, sessionId } = await h!.acceptedTicket(feishu(id, text))
    await h!.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: `${text} 已交付` })
    await h!.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: true, followups: tagged([tail]) })
    h!.runtime.engine.closeTicket(ticket.id)
    confirm(h!, ticket.id, [tail])
    return ticket.id
  }
  const a = await finished('1', '@bot 修一下登录回归', '登录页补一条回归测试')
  const b = await finished('2', '@bot 给导出加个按钮', '导出按钮补一条快照测试')
  const c = await finished('3', '@bot 整理一下文档', '文档目录补一页索引')
  await h.runtime.idle()
  await master({ ticket_id: c, close: true, reason: '索引页随文档重排一起做' })
  expect(unclaimedFollowups(stored(c), records())).toEqual([])
  const opened = await master({ ticket_id: a, followups: ['登录页补一条回归测试'], links: [b, c] }) as
    { ticket_id: string; linked_tickets: string[]; chain_layer: number }
  const joined = stored(opened.ticket_id)
  // 新单记得自己接着走的是 A，并进来的是 B；尾巴已关掉的 C 不记成来源，也没被当成它的活。
  expect(joined.origin).toMatchObject({ followupOf: a, links: [b] })
  expect(opened).toMatchObject({ linked_tickets: [b], chain_layer: 1 })
  // 同一次调用重试不会开出第二张：id 由来源、条目与链接的单决定，与尾巴此刻被接走多少无关。
  expect(await master({ ticket_id: a, followups: ['登录页补一条回归测试'], links: [b, c] })).toMatchObject({ ticket_id: opened.ticket_id })
  expect(records()).toHaveLength(4)
  expect(joined.mandate.scope.split('\n')).toEqual(['登录页补一条回归测试', '导出按钮补一条快照测试'])
  const body = (joined.inputs[0] as { text: string }).text
  expect(body).toContain(`ticket ${a} listed as follow-ups outside its mandate:`)
  expect(body).toContain('1. 登录页补一条回归测试')
  expect(body).toContain(`ticket ${b} listed as follow-ups outside its mandate:`)
  expect(body).toContain('1. 导出按钮补一条快照测试')
  expect(body).not.toContain('文档目录补一页索引')
  // 被接住的两张不再欠主会话决策；C 的条目早被关掉，同样不欠。
  for (const id of [a, b, c]) {
    expect(unclaimedFollowups(stored(id), records())).toEqual([])
    expect(followupDecision(stored(id), unclaimedFollowups(stored(id), records()), records())).toBeUndefined()
  }
  // 两边都查得到：新单记着来源（links），旧单记着被谁接住（taken_up_by）。
  expect(ticketCard(joined, records())).toMatchObject({ followup_of: a, links: [b] })
  expect(ticketCard(stored(a), records())).toMatchObject({ taken_up_by: [opened.ticket_id] })
  expect(ticketCard(stored(b), records())).toMatchObject({ taken_up_by: [opened.ticket_id] })
  expect(ticketCard(stored(c), records())).not.toHaveProperty('taken_up_by')
})

it('leaves a finished ticket still owing its follow-up when the new ticket does not link it', async () => {
  h = await startRuntime()
  const records = () => h!.runtime.store.tickets.list()
  const stored = (id: string) => h!.runtime.store.tickets.get(id)!
  const finished = async (id: string, text: string, tail: string) => {
    const { ticket, sessionId } = await h!.acceptedTicket(feishu(id, text))
    await h!.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: `${text} 已交付` })
    await h!.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: true, followups: tagged([tail]) })
    h!.runtime.engine.closeTicket(ticket.id)
  confirm(h!, ticket.id, [tail])
    return ticket.id
  }
  const a = await finished('1', '@bot 修一下登录回归', '登录页补一条回归测试')
  const b = await finished('2', '@bot 给导出加个按钮', '导出按钮补一条快照测试')
  await h.runtime.idle()
  await h.runTool(h.runtime.masterId, 'orchestrator_followup', { ticket_id: a, followups: ['登录页补一条回归测试'] })
  expect(unclaimedFollowups(stored(a), records())).toEqual([])
  // B 的尾巴没有单接：它照旧欠主会话一条决策，卡片上也不该冒出「被谁接住」。
  expect(unclaimedFollowups(stored(b), records())).toEqual(['导出按钮补一条快照测试'])
  expect(followupDecision(stored(b), unclaimedFollowups(stored(b), records()), records()))
    .toMatchObject({ value: { ticket_id: b, followups: ['导出按钮补一条快照测试'] } })
  expect(ticketCard(stored(b), records())).not.toHaveProperty('taken_up_by')
})

/**
 * 网状不能成为绕过层数门槛的后门：从链根开一张单，把已到第二层的单链接进来，新单按最深的那条算层数（第三层），
 * 于是和直接开第三层一样被闸住（2026-12-12 主人定稿第 6 条）。
 */
it('counts a linked chain in the new ticket\'s layer, so joining chains cannot pass the depth gate', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const open = (args: Record<string, unknown>) => h!.runTool(h!.runtime.masterId, 'orchestrator_followup', args) as Promise<{ ticket_id: string
    chain_layer: number; chain_root: string } | { needs_reply: true; chain_layer: number; chain_limit: number; items: string[] }>
  const pass = async (id: string, round: number) => {
    await h!.dispatch(id)
    await h!.runTool(`worker-${id}`, 'orchestrator_report', { state: 'ready', summary: `第 ${round} 层做完` })
    await h!.runTool(`review-${id}`, 'orchestrator_review_result', { ticket_id: id, passed: true, followups: tagged([`链条第 ${round + 1} 层`]) })
    close(id)
    confirm(h!, id, [`链条第 ${round + 1} 层`])
  }
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  await h.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: true, followups: tagged(['链条第 1 层']) })
  close(ticket.id)
  confirm(h!, ticket.id, ['链条第 1 层'])
  const first = await open({ ticket_id: ticket.id, followups: ['链条第 1 层'] }) as { ticket_id: string }
  await h.runtime.idle()
  await pass(first.ticket_id, 1)
  const deepest = (await open({ ticket_id: first.ticket_id, followups: ['链条第 2 层'] }) as { ticket_id: string }).ticket_id
  expect(h.runtime.store.tickets.list()).toHaveLength(3)
  // 第二层做完收尾，它的下一层还欠着：从链根另开一张单把它链接进来，层数按 2 算，新单就是第三层，照样被闸住。
  await h.runtime.idle()
  await pass(deepest, 2)
  await expect(open({ ticket_id: ticket.id, followups: ['两边的收尾拼成一处'], links: [deepest], reason: '这几条尾巴是同一处收尾' }))
    .rejects.toThrow(/reason only settles a close/)
  const gated = await open({ ticket_id: ticket.id, followups: ['两边的收尾拼成一处'], links: [deepest] }) as
    { needs_reply: true; chain_layer: number; chain_limit: number; items: string[] }
  // 这一层本来会接的条目：点名的这条，加上被链接那张单还欠着的尾巴。
  expect(gated).toMatchObject({ needs_reply: true, chain_layer: 3, chain_limit: 2, items: ['两边的收尾拼成一处', '链条第 3 层'] })
  expect(h.runtime.store.tickets.list()).toHaveLength(3)
  expect(h.runtime.store.tickets.get(ticket.id)!.followupNeedsReply).toMatchObject({ depth: 3, limit: 2 })
})

