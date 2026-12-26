/**
 * 单向层级通道（2026-11-28 主人定稿）：worker → review → orchestrator（工单）→ 主会话。worker 的报告只到这张工单的
 * review 层，review 的结论留在工单链里；主会话只收决策——review 决定不了时上报的人工问题，以及 review 通过时列出的
 * followups（`orchestrator_followup` 只有主会话能调）。工单的建立与结束不向主会话发状态通知。
 * 2026-11-29 主人定稿：review pass 以 completed 结束工单时，结论回给它的非会话渠道（GitHub、飞书），PR 合并/关闭仍由
 * `pullEndNotices` 通知；主会话两条都收不到。
 */
import { afterEach, expect, it, vi } from 'vitest'
import { feishu, startRuntime, type Host , tagged} from './fixtures/host.ts'
import { waitUntil } from './fixtures/async.ts'
import { parseNotice } from './fixtures/notices.ts'
import { followupDecision } from '../src/app/notices.ts'
import { Outbox } from '../src/app/outbox.ts'
import { key, unclaimedFollowups } from '../src/core/index.ts'
import { Commands } from '../src/infra/commands.ts'
import { IM_WORDS, checkedImText, wordCount } from '../src/infra/text.ts'
import { observePull } from '../src/sources/github-pull.ts'
import { issueTrigger } from '../src/sources/github-trigger.ts'
import { githubKind } from '../src/sources/github.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })
/** Everything the main Session received: injected notices and woken deliveries, in arrival order. */
function mainInputs(host: Host) {
  const injected = host.agents.get(host.runtime.masterId)!.inject.mock.calls
    .map(([message]) => message.content.map(block => block.type === 'text' ? block.text : '').join(''))
  const woken = host.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === host.runtime.masterId)
    .map(call => call.text)
  return [...injected, ...woken]
}
/** Forgets what the main Session received so far, so the next phase of a test counts on its own. */
function forgetMain(host: Host) {
  host.deliveries.mockClear()
  host.agents.get(host.runtime.masterId)!.inject.mockClear()
}

it('keeps a ticket\'s creation and ready report out of the main Session, its review end arriving as one verification decision', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  // 建票与派工只给主会话一张评估候选卡（它是决策卡，不是状态通报）：没有 ticket_created。
  expect(mainInputs(h)).toHaveLength(1)
  expect(parseNotice(mainInputs(h)[0]!).kind).toBe('candidate')
  forgetMain(h)
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done.' })
  await h.runtime.idle()
  // 报告只到 review：主会话这时还没收到任何东西。
  expect(mainInputs(h).filter(text => !text.includes('待你正式关单'))).toEqual([])
  expect(await h.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: true }))
    .toMatchObject({ pending_close: true, ended: null })
  await h.runtime.idle()
  // review 交卷只推一条待关单决策给主会话；正式关单由 orchestrator 做。
  await waitUntil(() => mainInputs(h!).some(text => text.includes('待你正式关单')), 5000)
  forgetMain(h)
  await h.runTool(h.runtime.masterId, 'orchestrator_verify', { ticket_id: ticket.id, close: true })
  await h.runtime.idle()
  // 没有 followup 就没有待核查的条目：关单后主会话不再收别的决策（结束结论只回来源渠道）。
  expect(mainInputs(h).filter(text => !text.includes('待你正式关单'))).toEqual([])
})

it('hands the follow-ups of a review pass to the main Session as its check first, its one decision after', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  forgetMain(h)
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done.' })
  await h.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: true,
    followups: tagged(['补一条回归测试', '更新 CHANGELOG']) })
  await h.runtime.idle()
  // review 交卷先推一条待关单决策；正式关单后条目才等核验。
  expect(mainInputs(h)).toHaveLength(1)
  expect(mainInputs(h)[0]).toContain('待你正式关单')
  forgetMain(h)
  await h.runTool(h.runtime.masterId, 'orchestrator_verify', { ticket_id: ticket.id, close: true })
  await h.runtime.idle()
  // 先是一条核查决策：条目进池前必须核过，这时还没有「已结束」那条建单决策。
  const checks = mainInputs(h)
  expect(checks).toHaveLength(1)
  expect(checks[0]).toContain(`工单 ${ticket.id} 的 review 结了`)
  expect(checks[0]).toContain('补一条回归测试')
  expect(checks[0]).toContain('orchestrator_verify')
  expect(checks[0]).not.toContain(`工单 ${ticket.id} 已结束：`)
  // 核成 confirmed 之后才发建单决策，走批量窗口。
  h.runtime.engine.verifyTicket(ticket.id, [{ items: ['补一条回归测试', '更新 CHANGELOG'], state: 'confirmed',
    facts: '清单里写着这两条 → file:prompts/review.md:1 → 成立', reason: '两条都成立，进池。' }])
  await waitUntil(() => mainInputs(h!).some(text => text.includes(`工单 ${ticket.id} 已结束：`)), 6000)
  const followups = mainInputs(h).find(text => text.includes(`工单 ${ticket.id} 已结束：`))!
  // 2026-12-01 主人定稿：决策是句式，不是 JSON——标题一行、每条 followup 一行、链位置一行、下一步一行。
  expect(followups).toContain('1. 补一条回归测试')
  expect(followups).toContain('2. 更新 CHANGELOG')
  // 链位置：这张单是链根，所以下一层才会是第 1 层。
  expect(followups).toContain('这条决策在链上第 0 层')
  expect(followups).toContain(`链根 ${ticket.id}`)
  expect(followups).toContain(`用 orchestrator_followup（ticket_id=${ticket.id}）开新工单，followups 里点名这张单要接的那几条`)
  // 这条决策可以直接执行：主会话用 orchestrator_followup 为它开新工单，也可以带 close 与理由关掉它们。
  expect(followups).toContain('close')
  expect(followups).not.toContain('{"kind"')
  const opened = await h.runTool(h.runtime.masterId, 'orchestrator_followup', { ticket_id: ticket.id,
    followups: ['补一条回归测试'] }) as { ticket_id: string }
  expect(h.runtime.store.tickets.get(opened.ticket_id)!.origin.followupOf).toBe(ticket.id)
})

it('relays a question the review cannot decide to the main Session, and only that', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  forgetMain(h)
  await h.runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'Needs a decision.', human_action: 'Desktop too?' })
  await h.runtime.idle()
  // worker 的提问先到 review：主会话这时什么都没收到，工单也还没有人工问题。
  expect(mainInputs(h).filter(text => !text.includes('待你正式关单'))).toEqual([])
  expect(h.runtime.store.tickets.get(ticket.id)!.attention).toBeUndefined()
  await h.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: false, question: 'Desktop too?',
    attention_check: 'cmd:gh api /rate → 200 OK → 仍在' })
  await h.runtime.idle()
  // 2026-12-20：review 不再替订单转等人工，只标 blocked 并回传 orchestrator 裁决；工单不落 attention。
  expect(h.runtime.store.tickets.get(ticket.id)!.attention).toBeUndefined()
  expect(h.runtime.store.tickets.get(ticket.id)!.reviewState).toMatchObject({ state: 'blocked', summary: 'Desktop too?',
    check: 'cmd:gh api /rate → 200 OK → 仍在' })
  const questions = mainInputs(h)
  expect(questions).toHaveLength(1)
  expect(questions[0]).toContain('review 报 blocked')
  expect(questions[0]).toContain('Desktop too?')
  expect(questions[0]).toContain('cmd:gh api /rate → 200 OK → 仍在')
  expect(questions[0]).toContain('orchestrator_authorize')
})

it('never relays a worker\'s report to the main Session, whatever it reports', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  forgetMain(h)
  const atReview = () => h!.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === `review-${ticket.id}`)
    .map(call => call.text).join('\n')
  // ready 收尾，另三种先报：同一张工单的 worker 在收工前可以改报遇阻。
  for (const state of ['progress', 'blocked', 'failed', 'ready'] as const) {
    await h.runTool(sessionId, 'orchestrator_report', { state, summary: `Report ${state}.` })
    await h.runtime.idle()
    // 报告走的是链条内部的那一层，不是主会话：四种 state 都收不到。
    expect(mainInputs(h).filter(text => !text.includes('待你正式关单'))).toEqual([])
  }
  // progress 只更新内部记录；blocked / failed / ready 都由这张工单的 review 层接手。
  expect(atReview()).not.toContain('报 progress')
  expect(atReview()).toContain('报 blocked')
  expect(atReview()).toContain('报 failed')
  expect(atReview()).toContain('报 ready')
})

it('opens a maintenance ticket without a word to the main Session, and brings its report back as a relay it must act on', async () => {
  h = await startRuntime()
  const master = h.runtime.masterId
  forgetMain(h)
  const filed = await h.runTool(master, 'orchestrator_maintenance',
    { error_code: 'missing_tool', error_detail: 'Fix a stuck worker', occurrences: 3 }) as { ticket_id: string }
  await h.runtime.idle()
  // 开单与启动是工单内部的状态：主会话不收到状态通报（维修单也没有 review 层替它接报告）。
  expect(mainInputs(h).filter(text => !text.includes('待你正式关单'))).toEqual([])
  expect(h.runtime.store.tickets.get(filed.ticket_id)!.maintenance?.problem.code).toBe('missing_tool')
  // 维修 agent 报 ready 直接回到开单的主会话：那是让它核对并关单的一条 relay，不是 review 会话。
  await h.runTool(`worker-${filed.ticket_id}`, 'orchestrator_report', { state: 'ready', summary: 'Fixed the missing tool.' })
  await h.runtime.idle()
  expect(mainInputs(h).some(text => text.includes('维修单') && text.includes('orchestrator_maintenance_close'))).toBe(true)
  expect(h.agents.has(`review-${filed.ticket_id}`)).toBe(false)
})

it('names a follow-up decision by the end it belongs to, so a replay of that end is one message', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done.' })
  await h.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: true, followups: tagged(['补一条回归测试']) })
  h.runtime.engine.closeTicket(ticket.id)
  // 条目核过才进池（2026-12-07）：决策说的是池，不是 review 的清单。
  h.runtime.engine.verifyTicket(ticket.id, [{ items: ['补一条回归测试'], state: 'confirmed',
    facts: '清单里写着这一条 → file:prompts/review.md:1 → 成立', reason: '成立，进池。' }])
  const ended = h.runtime.store.tickets.get(ticket.id)!
  const items = unclaimedFollowups(ended, h.runtime.store.tickets.list())
  expect(items).toEqual(['补一条回归测试'])
  const records = h.runtime.store.tickets.list()
  expect(followupDecision(ended, items, records)).toEqual(followupDecision(ended, items, records))
  expect(followupDecision(ended, [], records)).toBeUndefined()
})

it('sends no lifecycle message to a session conversation that is the main Session, and still sends answers', () => {
  const queued = vi.fn()
  const channel = { source: 'session', thread: 'main-session', address: { sessionId: 'main-session' } }
  const outbox = new Outbox({ masterId: 'main-session', paused: () => false, commands: {} as never,
    mainConversations: () => new Set(['main-session']),
    store: { atomic: (run: () => void) => run(), receipts: { add: () => true } } as never,
    effects: { enqueue: queued, handle: () => undefined, cancel: () => undefined, idle: async () => undefined } as never,
    sources: { instance: () => ({ enabled: true, config: {} }), channelAllowed: () => true } as never })
  outbox.send({ id: 'ack', channel, text: '收到，修复回归。', kind: 'acknowledgement', lifecycle: true })
  outbox.send({ id: 'end', channel, text: '工单已结束', kind: 'notice' })
  expect(queued).not.toHaveBeenCalled()
  // 2026-12-05：链条状态看消息自己的 `lifecycle`，不看 `kind`——worker 的开办回执与结案的结果回复同样带它。
  outbox.send({ id: 'worker-ack', channel, text: '收到：改完了。', kind: 'acknowledgement', lifecycle: true })
  outbox.send({ id: 'worker-result', channel, text: '工单已完成。', kind: 'reply', lifecycle: true })
  expect(queued).not.toHaveBeenCalled()
  // 只配 `masterId`（不设 `replySessionId`）时，别的会话来源照旧收：丢弃只针对这两个主会话。
  const other = { source: 'session', thread: 'other-session', address: { sessionId: 'other-session' } }
  outbox.send({ id: 'worker-ack-other', channel: other, text: '收到：改完了。', kind: 'acknowledgement', lifecycle: true })
  expect(queued).toHaveBeenCalledWith('reply', 'worker-ack-other', {})
  // 问答是决策：主会话问的问题照样回到它。
  outbox.send({ id: 'answer', channel, text: '按这个配置。', kind: 'reply' })
  expect(queued).toHaveBeenCalledWith('reply', 'answer', {})
})

it('sends no lifecycle message to the Session Source\'s reply conversation either, and still sends answers', () => {
  // 2026-12-01：主会话是 `masterId`，而人读通知的会话是会话来源的「回复集中到」——`session-4735db50` 就是这样同时收到
  // 开单回执与结束通知的。两处都算主会话：状态通报在此丢弃，问答照旧。
  const queued = vi.fn()
  const reply = { source: 'session', thread: 'reply-session', address: { sessionId: 'reply-session' } }
  const watched = { source: 'session', thread: 'watched-session', address: { sessionId: 'watched-session' } }
  const outbox = new Outbox({ masterId: 'router-session', paused: () => false, commands: {} as never,
    mainConversations: () => new Set(['router-session', 'reply-session']),
    store: { atomic: (run: () => void) => run(), receipts: { add: () => true } } as never,
    effects: { enqueue: queued, handle: () => undefined, cancel: () => undefined, idle: async () => undefined } as never,
    sources: { instance: () => ({ enabled: true, config: { replySessionId: 'reply-session' } }), channelAllowed: () => true } as never })
  outbox.send({ id: 'ack', channel: reply, text: '收到，修复回归。', kind: 'acknowledgement', lifecycle: true })
  outbox.send({ id: 'end', channel: reply, text: '工单已结束', kind: 'notice' })
  // 别的被监视会话被改道到「回复集中到」，落地处同样是主会话：同样丢弃。
  outbox.send({ id: 'end-watched', channel: watched, text: '工单已结束', kind: 'notice' })
  expect(queued).not.toHaveBeenCalled()
  // 2026-12-05：worker 的开办回执与结案结果也是链条状态，改道到「回复集中到」之后同样丢弃。
  outbox.send({ id: 'worker-ack', channel: watched, text: '收到：改完了。', kind: 'acknowledgement', lifecycle: true })
  outbox.send({ id: 'worker-result', channel: watched, text: '工单已完成。', kind: 'reply', lifecycle: true })
  expect(queued).not.toHaveBeenCalled()
  outbox.send({ id: 'answer', channel: reply, text: '按这个配置。', kind: 'reply' })
  expect(queued).toHaveBeenCalledWith('reply', 'answer', {})
})

it('回给已知私有的 GitHub Issue 来源一条 completed 结论，公开仓库来源一条都不回，同一结束重复 review_result 只发一条', async () => {
  h = await startRuntime()
  const source = (number: number, place: { private?: boolean } = {}) => issueTrigger({ number, title: `Fix the margin ${number}`,
    body: `The margin ${number} is off.\n\n@agent-bot please fix`, user: { login: 'alice', type: 'User' }, created_at: '2026-09-09T00:00:00Z',
    html_url: `https://github.com/acme/widgets/issues/${number}` }, 'agent-bot', place)
  // 标题不用 trigger id：它是 32 位十六进制内部 id，词闸会因此拦下即使是私有仓库的 GitHub 正文（见 outbound.ts），
  // 这条用例要分辨的是公开/私有，不是词闸。
  const accept = async (trigger: ReturnType<typeof issueTrigger>, number: number, name: string) => {
    h!.runtime.receive(trigger)
    await h!.runtime.idle()
    const result = await h!.route({ kind: 'accept', trigger_id: trigger.id, title: `Fix the margin ${number}`, worktree_name: name,
      acknowledgement: '收到，修复回归。', facts: '无事实断言（纯指令）' })
    await h!.runtime.idle()
    const ticket = h!.runtime.store.tickets.get((result.ticket as { ticket_id: string }).ticket_id)!
    await h!.dispatch(ticket.id)
    return { ticket, sessionId: `worker-${ticket.id}` }
  }
  const pub = await accept(source(7), 7, 'fix-margin')
  const priv = await accept(source(8, { private: true }), 8, 'fix-margin-private')
  forgetMain(h)
  for (const item of [pub, priv]) {
    await h.runTool(item.sessionId, 'orchestrator_report', { state: 'ready', summary: 'Fixed the margin and verified it.' })
    await h.runTool(`review-${item.ticket.id}`, 'orchestrator_review_result', { ticket_id: item.ticket.id, passed: true })
    await h.runTool(h.runtime.masterId, 'orchestrator_verify', { ticket_id: item.ticket.id, close: true })
  }
  await h.runtime.idle()
  expect(h.runtime.store.tickets.get(pub.ticket.id)!.ended).toMatchObject({ outcome: 'completed' })
  expect(h.runtime.store.tickets.get(priv.ticket.id)!.ended).toMatchObject({ outcome: 'completed' })
  const notices = (ticketId: string) => h!.runtime.store.receipts.waiting().filter(item => item.ticketId === ticketId && item.kind === 'notice')
  // 公开仓库：结案结论是链条状态，仓库读者不在工作流里，一条也不发（含可见性未知，见 core/channels.ts）。
  expect(notices(pub.ticket.id)).toHaveLength(0)
  // 2026-12-07：完结不再等主会话盖章（核查只判 follow-up 的建单需求），review 的 pass 当场回结论；已知私有的仓库照发。
  expect(notices(priv.ticket.id)).toHaveLength(1)
  // 英文请求 → 英文结论，带标题、结局与 worker ready 报告的摘要；GitHub 正文不带工单号与内部术语。
  expect(notices(priv.ticket.id)[0]).toMatchObject({ channel: { source: 'github' } })
  expect(notices(priv.ticket.id)[0]!.text).toContain('Completed')
  expect(notices(priv.ticket.id)[0]!.text).toContain(priv.ticket.title)
  expect(notices(priv.ticket.id)[0]!.text).toContain('Fixed the margin and verified it.')
  expect(notices(priv.ticket.id)[0]!.text).not.toContain(priv.ticket.id)
  // 同一结束再报一次 passed：工单已结束，不再发第二条。
  expect(await h.runTool(`review-${priv.ticket.id}`, 'orchestrator_review_result', { ticket_id: priv.ticket.id, passed: true }))
    .toMatchObject({ ended: 'completed' })
  expect(notices(priv.ticket.id)).toHaveLength(1)
  // 没有 follow-up 就没有待核查的条目：主会话这一轮什么也不收（结束结论只回来源渠道）。
  expect(mainInputs(h).filter(text => !text.includes('待你正式关单'))).toEqual([])
})

it('回给飞书来源一条中文结论，摘要按 IM 词数上限截断', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  forgetMain(h)
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: '修复了回归，补了三条用例，并核对旧行为仍然一致。'.repeat(40) })
  await h.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: true })
  await h.runTool(h.runtime.masterId, 'orchestrator_verify', { ticket_id: ticket.id, close: true })
  await h.runtime.idle()
  // 2026-12-06 复核：结论在正式关单后发出。
  const ended = h.runtime.store.tickets.get(ticket.id)!
  const channel = ended.channels.find(item => item.source === 'feishu')!
  const receipt = h.runtime.store.receipts.get(key('review-end', ticket.id, ended.ended!.at, channel.source, JSON.stringify(channel.address)))
  expect(receipt).toMatchObject({ kind: 'notice', ticketId: ticket.id, status: 'sent' })
  expect(receipt!.text).toContain(`工单 ${ticket.id} 已完成（completed）`)
  expect(receipt!.text).toContain(ticket.title)
  expect(receipt!.text).toContain('结论：')
  expect(wordCount(receipt!.text)).toBeLessThanOrEqual(IM_WORDS)
  expect(receipt!.text.endsWith('…')).toBe(true)
  // 没有 follow-up：主会话这一轮不收决策；结束结论只回来源渠道。
  expect(mainInputs(h).filter(text => !text.includes('待你正式关单'))).toEqual([])
})

it('标题本身超长时也参与截断：长标题加长摘要的 completed 结论仍送达飞书', async () => {
  h = await startRuntime()
  const trigger = feishu('1', '@bot 修一下回归')
  h.runtime.receive(trigger)
  await h.runtime.idle()
  // accept 的 title 上限是 200 字符：这里用满，让标题单独就超过 IM 词数上限。
  const title = '修复设置页在窄屏下按钮换行与文案截断并补回归用例'.repeat(9).slice(0, 200)
  const accepted = await h.route({ kind: 'accept', trigger_id: trigger.id, title, worktree_name: 'fix-regression', acknowledgement: '收到，修复回归。', facts: '无事实断言（纯指令）' })
  await h.runtime.idle()
  const ticketId = (accepted.ticket as { ticket_id: string }).ticket_id
  await h.dispatch(ticketId)
  const ticket = h.runtime.store.tickets.get(ticketId)!
  expect(ticket.title).toHaveLength(200)
  expect(wordCount(title)).toBeGreaterThan(IM_WORDS)
  forgetMain(h)
  await h.runTool(`worker-${ticket.id}`, 'orchestrator_report', { state: 'ready', summary: '修复了回归，补了三条用例，并核对旧行为仍然一致。'.repeat(40) })
  await h.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: true })
  await h.runTool(h.runtime.masterId, 'orchestrator_verify', { ticket_id: ticket.id, close: true })
  await h.runtime.idle()
  const ended = h.runtime.store.tickets.get(ticket.id)!
  expect(ended.ended).toMatchObject({ outcome: 'completed' })
  const channel = ended.channels.find(item => item.source === 'feishu')!
  const receipt = h.runtime.store.receipts.get(key('review-end', ticket.id, ended.ended!.at, channel.source, JSON.stringify(channel.address)))
  // 飞书渠道投递时对每条消息跑 checkedImText：标题必须一起收窄，这条通知才送得出去。
  expect(receipt).toMatchObject({ kind: 'notice', ticketId: ticket.id, status: 'sent' })
  expect(receipt!.text).toContain(`工单 ${ticket.id} 已完成（completed）：`)
  expect(receipt!.text).not.toContain(title)
  expect(wordCount(receipt!.text)).toBeLessThanOrEqual(IM_WORDS)
  expect(() => checkedImText(receipt!.text)).not.toThrow()
  // 没有 follow-up：主会话这一轮不收决策；结束结论只回来源渠道。
  expect(mainInputs(h).filter(text => !text.includes('待你正式关单'))).toEqual([])
})

it.each(['merged', 'closed'] as const)('以 %s 结束的工单不发 completed 结论，PR 的终结通知照旧', async outcome => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  forgetMain(h)
  // 报告的 pr_number 走 readPull：让 acme/widgets 的 pulls/42 返回这张工单分支上的 agent PR。
  vi.mocked(Commands.prototype.gh).mockImplementation(async args => args[1]?.includes('/pulls/')
    ? { state: 'open', user: { login: 'agent-bot' }, body: '## Related\n\n- https://github.com/acme/widgets/issues/1',
      html_url: 'https://github.com/acme/widgets/pull/42',
      head: { ref: `agent/${h!.runtime.store.tickets.get(ticket.id)!.execution!.name}`, sha: 'head-1', repo: { full_name: 'acme/widgets' } } }
    : args[1] === 'user' ? { login: 'agent-bot' } : { default_branch: 'master', permissions: { push: true } })
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'merging', pr_number: 42 })
  await observePull(h.runtime.context(githubKind), { number: 42, state: 'closed', merged: outcome === 'merged',
    merged_at: outcome === 'merged' ? '2026-09-09T00:10:00.000Z' : null, closed_at: '2026-09-09T00:10:00.000Z',
    html_url: 'https://github.com/acme/widgets/pull/42', user: { login: 'agent-bot' },
    head: { sha: 'abc', ref: 'agent/fix-regression', repo: { full_name: 'acme/widgets' } } })
  // ready 报告让它等 review 的判定，不在这里提前结束：终点由 review pass 给出。
  expect(h.runtime.store.tickets.get(ticket.id)).not.toHaveProperty('ended')
  await h.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: true })
  await h.runTool(h.runtime.masterId, 'orchestrator_verify', { ticket_id: ticket.id, close: true })
  await h.runtime.idle()
  // 2026-12-06 复核：关单后也不发 completed 结论——这次结束的结局是 merged/closed，PR 的通知已经覆盖它。
  const ended = h.runtime.store.tickets.get(ticket.id)!
  expect(ended.ended).toMatchObject({ outcome })
  const channel = ended.channels.find(item => item.source === 'feishu')!
  expect(h.runtime.store.receipts.get(key('review-end', ticket.id, ended.ended!.at, channel.source, JSON.stringify(channel.address)))).toBeUndefined()
  // PR 合并/关闭的通知仍由 pullEndNotices 发，且只一条。
  expect(h.runtime.store.receipts.get(key('pr-terminal', '42', 'feishu', JSON.stringify(channel.address), outcome)))
    .toMatchObject({ kind: 'notice', status: 'sent' })
  // 没有 follow-up：主会话这一轮不收决策；PR 终结与结束结论只回来源渠道。
  expect(mainInputs(h).filter(text => !text.includes('待你正式关单'))).toEqual([])
})
