/** 变更防回退与跨单事实（工单 2071a2083）：review 读得到历史工单/决策，候选卡看得到本线程之外的在办单。 */
import { afterEach, beforeEach, expect, it } from 'vitest'
import { REVIEW_TOOLS, reviewPrompt } from '../src/app/sessions.ts'
import type { Ticket } from '../src/core/index.ts'
import { CHAT, feishu, startRuntime, type Host } from './fixtures/host.ts'

it('tells the review layer to read past tickets before changing a gate, and gives it the tool', () => {
  const prompt = reviewPrompt({ id: 'tax', mandate: { scope: '（范围）' } } as Ticket)
  expect(prompt).toContain('orchestrator_review_history')
  expect(prompt).toContain('passed=false')
  expect(prompt).toContain('前单 id 与原文依据')
  // 「不直接读」与「历史只经工具读」必须同一句说完：一边禁读、一边又给读工具的两套说法不并存。
  expect(prompt).toContain('不直接读宿主日志/数据库文件')
  expect(prompt).toContain('历史只经 orchestrator_review_history 的只读窗口读')
  expect(prompt).not.toContain('不读宿主日志与数据库')
  expect(prompt).not.toContain('不要读宿主日志、数据库、其他工单或全局状态')
  expect(REVIEW_TOOLS.has('orchestrator_review_history')).toBe(true)
})

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })

/** 接受一张单并等它的 review 会话起来，返回工单 id。 */
async function accepted(text: string, name: string, message = feishu('1', text)) {
  h.runtime.receive(message)
  await h.runtime.idle()
  const routed = await h.route({ kind: 'accept', trigger_id: message.id, title: text.slice(0, 40), worktree_name: name, acknowledgement: '收到。', facts: '无事实断言（纯指令）' })
  await h.runtime.idle()
  return { id: (routed.ticket as { ticket_id: string }).ticket_id, message }
}

it('lets review read a past ticket and its decisions after that ticket ended', async () => {
  const older = await accepted('@bot 把关掉开办通知的规矩定下来', 'stop-start-notices')
  // 一张单收到的人消息记成 trigger 输入：review 读得到「哪句话让这张单动起来」，不只读到一句话的摘要。
  const follow = feishu('99', '@bot 前单补一句：规矩按我上面说的定')
  h.runtime.receive(follow)
  await h.runtime.idle()
  await h.runTool(`review-${older.id}`, 'orchestrator_route', { decisions: [{ kind: 'attach', ticket_id: older.id, trigger_id: follow.id }] })
  await h.runTool(`review-${older.id}`, 'orchestrator_review_result', { ticket_id: older.id, passed: true })
  h.runtime.engine.closeTicket(older.id)
  const current = await accepted('@bot 修一下回归', 'fix-regression')
  const found = await h.runTool(`review-${current.id}`, 'orchestrator_review_history', { query: '开办通知' }) as { items: { ticket_id: string }[] }
  expect(found.items.map(item => item.ticket_id)).toContain(older.id)
  const whole = await h.runTool(`review-${current.id}`, 'orchestrator_review_history', { ticket_id: older.id })
  expect(whole).toMatchObject({ ticket_id: older.id, ended: { reason: 'completed' } })
  // 那张单的 accept 决策读得到，连同决策依据与人的原话：review 据此判断本次改动会不会推翻前单定案。
  const facts = whole as { origin: { trigger_id: string; human: boolean; text: string }, decisions: { kind: string; trigger_ids: string[]; mandate?: { basis: unknown; actor: unknown } }[], inputs: { kind: string; text?: string; human?: boolean; trigger_id?: string }[] }
  expect(facts.origin.human).toBe(true)
  expect(facts.origin.text).toContain('开办通知')
  const accept = facts.decisions.find(decision => decision.kind === 'accept')!
  expect(accept.trigger_ids).toContain(older.message.id)
  expect(accept.mandate?.basis).toBeDefined()
  expect(accept.mandate?.actor).toBeDefined()
  const attached = facts.inputs.find(input => input.kind === 'trigger' && input.trigger_id === follow.id)!
  expect(attached).toMatchObject({ human: true })
  expect(attached.text).toContain('规矩按我上面说的定')
})

it('shows a pre-close\'s real source in the review history, not a guessed default', async () => {
  const older = await accepted('@bot 先交预结案', 'pending-close-source')
  await h.runTool(`review-${older.id}`, 'orchestrator_review_result', { ticket_id: older.id, passed: true })
  const current = await accepted('@bot 修一下回归', 'read-pending-close-source')
  const read = async () => await h.runTool(`review-${current.id}`, 'orchestrator_review_history', { ticket_id: older.id }) as { pending_close?: { by?: string } }
  // review 层交的卷：来源是 review。
  expect((await read()).pending_close?.by).toBe('review')
  // 主会话改交同一份内容：视图读的是记录里的来源，跟着变，不是沿用第一次的值，也不是缺省猜的 internal。
  h.runtime.engine.reviewResult(older.id, true, undefined, undefined, undefined, undefined, undefined, 'orchestrator')
  expect((await read()).pending_close?.by).toBe('orchestrator')
})

it('shows a candidate card the open tickets that live outside its own thread', async () => {
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, sources: { ...settings.sources,
    feishu: { enabled: true, config: { ...settings.sources.feishu!.config, chats: [{ chatId: CHAT, listen: 'all' }, { chatId: 'oc_other', listen: 'all' }] } } } })
  await accepted('@bot 修一下回归', 'fix-regression-one')
  h.runtime.receive(feishu('2', '@bot 再修另一处', { chat_id: 'oc_other' }))
  await h.runtime.idle()
  const card = h.relays(h.runtime.masterId).filter(item => item.kind === 'candidate').at(-1) as { open_tickets?: { title: string; ticket_id: string }[] }
  expect(card.open_tickets?.map(item => item.title)).toContain('@bot 修一下回归')
})

it('shows close-guard refusals as a read-only fact', async () => {
  const older = await accepted('@bot 触发关单门卫', 'guarded')
  const ticket = h.runtime.store.tickets.get(older.id)!
  ticket.closeGuard = [{ at: '2026-12-27T02:00:00.000Z', entry: 'review', blocking: 't-1(doing), seat-1(busy)', code: 'swarmNotSettled' }]
  h.runtime.store.tickets.save(ticket)
  const current = await accepted('@bot 看看门卫记录', 'read-guard')
  const whole = await h.runTool(`review-${current.id}`, 'orchestrator_review_history', { ticket_id: older.id }) as {
    close_guard_refusals?: { at: string; entry: string; blocking: string; code: string }[]
  }
  expect(whole.close_guard_refusals).toEqual([
    { at: '2026-12-27T02:00:00.000Z', entry: 'review', blocking: 't-1(doing), seat-1(busy)', code: 'swarmNotSettled' },
  ])
})
