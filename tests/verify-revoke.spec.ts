/**
 * 2026-12-06 主人定案、2026-12-07 改判据：
 *   ① 核查（`orchestrator_verify`）：orchestrator 负责单据层面的调度而不负责工作，follow-up 是建单入口，所以 review
 *      列出的每条 follow-up 进池前必须核过（`Tickets.verify`）：confirmed 进池等建单，rejected/invalid/unverified 出池。
 *      它不再判 review 的交付物，也不重开 review。
 *   ② 注销（`orchestrator_revoke`）：注销过期或与新通过工单矛盾的旧工单，保留全部流程记录、不再核对它的证据链，
 *      降级为历史参考记录（`Tickets.revoke` 只加标记）。
 * 主会话只收决策的既有定案不回退：核查是一条决策（`review_verification`），不是新增的结束通知。
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { KV } from '../src/kv.ts'
import { verifyDecision } from '../src/app/notices.ts'
import { feishu, startRuntime, type Host , tagged} from './fixtures/host.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })

let sequence = 0
/** 接受一张单、worker 报 ready、review 以 pass 交预结案并由 orchestrator 正式关单，返回工单与它的 worker 会话。 */
async function endedReview(text: string, followups: readonly string[] = ['补一条回归测试']) {
  sequence += 1
  const { ticket, sessionId } = await h.acceptedTicket(feishu(`verify-revoke-${sequence}`, text))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done.' })
  await h.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: true, followups: tagged([...followups]) })
  // 2026-12-20：review 通过只交预结案，工单由 orchestrator 正式关单（核验决策在关单时送出）。
  await h.runTool(h.runtime.masterId, 'orchestrator_verify', { ticket_id: ticket.id, close: true })
  await h.runtime.idle()
  return { ticket, sessionId }
}
/** What a Session was handed since the last `mockClear`: the texts `AgentDelivery` received. */
const received = (sessionId: string): string[] => h.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === sessionId).map(call => call.text)

it('hands the main Session a decision to check the follow-ups its review listed', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('verify-decision', '@bot 修一'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done.' })
  await h.runtime.idle()
  h.deliveries.mockClear()
  await h.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: true, followups: tagged(['补一条回归测试']) })
  await h.runTool(h.runtime.masterId, 'orchestrator_verify', { ticket_id: ticket.id, close: true })
  await h.runtime.idle()
  const decision = received(h.runtime.masterId).find(text => text.includes('review 结了'))!
  expect(decision).toContain(`工单 ${ticket.id}`)
  expect(decision).toContain('补一条回归测试')
  expect(decision).toContain('orchestrator_verify')
  // 正式关单当场成立（不再等一步盖章），条目等着核查：池里还没有它。
  const ended = h.runtime.store.tickets.get(ticket.id)!
  expect(ended.ended).toMatchObject({ by: 'orchestrator', outcome: 'completed' })
  expect(ended.verification).toBeUndefined()
  expect(ended.followupVerdicts).toBeUndefined()
  expect(verifyDecision(ended, h.runtime.store.tickets.list())).toBeDefined()
})

it('keeps a confirmed follow-up in the pool and leaves the ticket ended', async () => {
  const { ticket } = await endedReview('@bot 修二')
  const verified = await h.runTool(h.runtime.masterId, 'orchestrator_verify', { ticket_id: ticket.id, verdicts: [{
    followups: ['补一条回归测试'], state: 'confirmed',
    facts: 'review 的清单里写着这一条 → file:prompts/review.md:1 → 条目成立',
    reason: '报告里没有这条改动的证据，它确实还没做。',
  }] })
  expect(verified).toMatchObject({ ticket_id: ticket.id, verdicts: [{ state: 'confirmed', items: ['补一条回归测试'] }], pool: ['补一条回归测试'] })
  const current = h.runtime.store.tickets.get(ticket.id)!
  expect(current.ended).toMatchObject({ outcome: 'completed' })
  expect(current.followupVerdicts).toEqual([expect.objectContaining({ state: 'confirmed', items: ['补一条回归测试'] })])
  // 已终判：同一条不再核第二次，核验决策也不再欠着。
  await expect(h.runTool(h.runtime.masterId, 'orchestrator_verify', { ticket_id: ticket.id, verdicts: [{
    followups: ['补一条回归测试'], state: 'confirmed', facts: '断言 → file:prompts/review.md:1 → 成立', reason: '再判一次',
  }] })).rejects.toThrow(/already has its verdict/)
  expect(verifyDecision(current, h.runtime.store.tickets.list())).toBeUndefined()
})

it('keeps a rejected follow-up out of the pool without reopening the review', async () => {
  const { ticket } = await endedReview('@bot 修三')
  h.deliveries.mockClear()
  const verified = await h.runTool(h.runtime.masterId, 'orchestrator_verify', { ticket_id: ticket.id, verdicts: [{
    followups: ['补一条回归测试'], state: 'rejected',
    facts: '清单说回归测试没补 → file:tests/fixtures/host.ts:1 → 读不到任何断言点的实体',
    reason: '断言点名的文件与测试都不存在，事实不成立。',
  }] })
  await h.runtime.idle()
  expect(verified).toMatchObject({ ticket_id: ticket.id, verdicts: [{ state: 'rejected' }], pool: [], unjudged: [] })
  const current = h.runtime.store.tickets.get(ticket.id)!
  // 不开单、不重开：这张单的完结与它的派工都不动，判死的只是建单需求。
  expect(current.ended).toMatchObject({ outcome: 'completed' })
  expect(current.assignments).toHaveLength(1)
  expect(received(`review-${ticket.id}`).join('\n')).not.toContain('补一条回归测试')
  await expect(h.runTool(h.runtime.masterId, 'orchestrator_followup', { ticket_id: ticket.id,
    followups: ['补一条回归测试'] }))
    .rejects.toThrow(/not confirmed/)
})

it('refuses to check follow-ups on an open ticket', async () => {
  const { ticket } = await h.acceptedTicket(feishu('verify-untouched', '@bot 修四'))
  await expect(h.runTool(h.runtime.masterId, 'orchestrator_verify', { ticket_id: ticket.id, verdicts: [{
    followups: ['补一条回归测试'], state: 'confirmed', facts: '断言 → file:prompts/review.md:1 → 成立', reason: '过闸',
  }] })).rejects.toThrow(/Only an ended ticket/)
})

it('revokes an ended ticket to a historical reference whose records stay readable', async () => {
  const older = await endedReview('@bot 修五')
  const newer = await endedReview('@bot 修六')
  const reason = '新单已结束，旧单的结论已被它覆盖。'
  const revoked = await h.runTool(h.runtime.masterId, 'orchestrator_revoke', {
    ticket_id: older.ticket.id, reason, superseded_by: newer.ticket.id,
  })
  // 被哪张已结束的新单取代，跟着注销一起落库。
  expect(revoked).toMatchObject({ ticket_id: older.ticket.id, revoked: { reason, supersededBy: newer.ticket.id } })
  const record = h.runtime.store.tickets.get(older.ticket.id)!
  // 流程记录都还在：报告、输入、派工、结束原因。
  expect(record.ended).toMatchObject({ by: 'orchestrator', outcome: 'completed' })
  expect(record.assignments.some(assignment => assignment.report?.summary === 'Done.')).toBe(true)
  expect(record.inputs.length).toBeGreaterThan(0)
  expect(record.revoked).toMatchObject({ reason, supersededBy: newer.ticket.id })
  // 工单卡片与 review 的历史窗口都把它标成历史参考，并给出取代它的新单；历史窗口写明不再能当证据。
  const card = await h.runTool(h.runtime.masterId, 'orchestrator_read', { resource: `ticket/${older.ticket.id}` }) as Record<string, unknown>
  expect(card).toMatchObject({ state: 'revoked', revoked: { reason, superseded_by: newer.ticket.id } })
  const current = await h.acceptedTicket(feishu('review-history-1', '@bot 修七'))
  const whole = await h.runTool(`review-${current.ticket.id}`, 'orchestrator_review_history', { ticket_id: older.ticket.id }) as Record<string, unknown>
  expect(whole).toMatchObject({ ticket_id: older.ticket.id, state: 'revoked', revoked: { reason, superseded_by: newer.ticket.id } })
  expect(String(whole.note)).toContain('historical reference only')
  // superseded_by 不能指向这张单自己。
  await expect(h.runTool(h.runtime.masterId, 'orchestrator_revoke', { ticket_id: newer.ticket.id, reason, superseded_by: newer.ticket.id }))
    .rejects.toThrow(/another ticket/)
})

it('refuses to revoke a ticket a person stopped', async () => {
  const { ticket } = await h.acceptedTicket(feishu('revoke-stopped', '@bot 修八'))
  h.runtime.engine.stopTicket(ticket.id)
  await h.runtime.idle()
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toMatchObject({ by: 'human', outcome: 'stopped' })
  await expect(h.runTool(h.runtime.masterId, 'orchestrator_revoke', { ticket_id: ticket.id, reason: '过期了' }))
    .rejects.toThrow(/person stopped/)
})

it('refuses to revoke a ticket that is still open', async () => {
  const { ticket } = await h.acceptedTicket(feishu('revoke-open', '@bot 修九'))
  await expect(h.runTool(h.runtime.masterId, 'orchestrator_revoke', { ticket_id: ticket.id, reason: '过期了' }))
    .rejects.toThrow(/still open/)
})

it('takes nothing more into a revoked ticket', async () => {
  const { ticket } = await endedReview('@bot 修十')
  await h.runTool(h.runtime.masterId, 'orchestrator_revoke', { ticket_id: ticket.id, reason: '已被新单取代。' })
  const follow = feishu('revoke-attach', '@bot 旧单再补一句')
  h.runtime.receive(follow)
  await h.runtime.idle()
  expect(() => h.runtime.engine.attach(ticket.id, follow.id)).toThrow(/revoked/)
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toMatchObject({ outcome: 'completed' })
})

it('refuses to check follow-ups on an end a person stopped', async () => {
  const { ticket } = await h.acceptedTicket(feishu('verify-stopped', '@bot 修十一'))
  h.runtime.engine.stopTicket(ticket.id)
  await h.runtime.idle()
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toMatchObject({ by: 'human', outcome: 'stopped' })
  // 人停的单没有 follow-up 可核：核查只判建单需求，不判人已经定过的结局。
  await expect(h.runTool(h.runtime.masterId, 'orchestrator_verify', { ticket_id: ticket.id, verdicts: [{
    followups: ['补一条回归测试'], state: 'confirmed', facts: '断言 → file:prompts/review.md:1 → 成立', reason: '过闸',
  }] })).rejects.toThrow(/lists no such follow-up/)
})

it('sends the main Session\'s authorization to the review layer first', async () => {
  const { ticket } = await endedReview('@bot 授权一')
  h.deliveries.mockClear()
  const instruction = '把设置页的回归用例补上，再报 ready。'
  await h.runTool(h.runtime.masterId, 'orchestrator_authorize', { ticket_id: ticket.id, instruction, reopen_reason: 'rework' })
  await h.runtime.idle()
  // 主会话的授权是给 review 的下一步：它先到 review 会话，不越过 review 落到 worker。
  expect(received(`review-${ticket.id}`).join('\n')).toContain(instruction)
  expect(received(`worker-${ticket.id}`).join('\n')).not.toContain(instruction)
})

it('restores a reopened ticket\'s review Session and delivers the instruction to it when the Session was gone', async () => {
  const { ticket } = await endedReview('@bot 授权三')
  // 2026-12-20：重开先回 review。review 会话不在了时，resumed() 先补建它，再重排启动；指令作为 toReview 的 Input
  // 投给 review，而不是留在 undelivered 里等人来读。
  h.agents.delete(`review-${ticket.id}`)
  h.deliveries.mockClear()
  const instruction = '重开以后接着收尾：把没做完的回归补上。'
  await h.runTool(h.runtime.masterId, 'orchestrator_authorize', { ticket_id: ticket.id, instruction, reopen_reason: 'leftover' })
  await h.runtime.idle()
  const current = h.runtime.store.tickets.get(ticket.id)!
  expect(current.ended).toBeUndefined()
  const input = current.inputs.find(item => item.kind === 'text' && item.text === instruction)!
  expect(input.kind === 'text' ? input.toReview : 'not-text').toBe(true)
  expect(h.agents.has(`review-${ticket.id}`)).toBe(true)
  // 投递是 resumed() 在 afterCommit 里发起的异步链，不在 runtime.idle() 的等待范围内（排查结论 2026-12-20）：
  // 等它真的投到 review，再断言工单上的那条输入已送达而不是丢了。
  await vi.waitFor(() => {
    expect(received(`review-${ticket.id}`).join('\n')).toContain(instruction)
    expect(h.runtime.store.tickets.get(ticket.id)!.undelivered).not.toContain(input.id)
  })
})

it('sends the review layer\'s own authorization straight to the worker', async () => {
  const { ticket } = await h.acceptedTicket(feishu('authorize-review', '@bot 授权二'))
  await h.runtime.idle()
  // 夹具的派工走 review 会话的 orchestrator_authorize：那条 instruction 直接到 worker。
  expect(received(`worker-${ticket.id}`).join('\n')).toContain('Handle the ticket as its mandate says.')
  expect(received(`review-${ticket.id}`).join('\n')).not.toContain('Handle the ticket as its mandate says.')
})

it('keeps a verification decision the main Session refused, and sends it once the Session is back', { timeout: 30_000 }, async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('verify-retry', '@bot 重试一'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done.' })
  await h.runtime.idle()
  h.deliveries.mockClear()
  const master = h.agents.get(h.runtime.masterId)!
  // 主会话这时不可解析：核验决策的投递被拒，不写凭据，留在收件箱等下一次窗口。
  h.agents.delete(h.runtime.masterId)
  await h.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: true, followups: tagged(['补一条回归测试']) })
  // 主会话不可解析，但关单是引擎命令：直接调用它，核验决策随之进收件箱、投递被拒。
  h.runtime.engine.closeTicket(ticket.id)
  const decisionId = () => verifyDecision(h.runtime.store.tickets.get(ticket.id)!, h.runtime.store.tickets.list())!.id
  await vi.waitFor(() => expect(h.runtime.store.get(KV.runtime.decisionDelivered(decisionId()))).toBeUndefined())
  h.agents.set(h.runtime.masterId, master)
  await vi.waitFor(() => expect(received(h.runtime.masterId).join('\n')).toContain('orchestrator_verify'), { timeout: 10_000 })
})

it('sends the check decision at once and the follow-up decision only once the item is confirmed', { timeout: 30_000 }, async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('verify-early', '@bot 核验先行'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done.' })
  await h.runtime.idle()
  h.deliveries.mockClear()
  // 一次 pass：条目先要核，2 秒窗口不能把它提前说成「欠主会话一张单」。
  h.runtime.engine.reviewResult(ticket.id, true, undefined, tagged(['补一条回归测试']))
  h.runtime.engine.closeTicket(ticket.id)
  await vi.waitFor(() => expect(received(h.runtime.masterId).join('\n')).toContain('review 结了'), { timeout: 1500 })
  expect(received(h.runtime.masterId).join('\n')).not.toContain('orchestrator_followup')
  // 核成 confirmed 之后才发出建单决策。
  h.runtime.engine.verifyTicket(ticket.id, [{ items: ['补一条回归测试'], state: 'confirmed',
    facts: '断言 → file:prompts/review.md:1 → 成立', reason: '成立，进池。' }])
  await vi.waitFor(() => expect(received(h.runtime.masterId).join('\n')).toContain('orchestrator_followup'), { timeout: 8000 })
})
