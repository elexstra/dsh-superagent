/**
 * 主会话收到的每条正文都从 `renderNotice` 一处出去（2026-12-01 主人定稿）。这里锁住两件曾经复发的事：
 * 工单结束时 review 留下的 followups 是一句句式，不是 `JSON.stringify` 出来的对象（2026-11-21、2026-11-23 修过两次，
 * 2026-12-01 又以 `deliverDecision` 这条旁路复现）；正文里的 markdown 标记在这里统一剥一次，路径原样保留。
 */
import { expect, it } from 'vitest'
import { closeRequestDecision, eventNotice, followupDecision, renderNotice } from '../src/app/notices.ts'
import type { Ticket } from '../src/core/index.ts'

/** A ticket that ended with the given follow-ups listed, as the review pass left it; `origin` stays empty, so it is the chain's root. */
const ended = (followups: string[], tags?: { text: string; tags: string[] }[]): Ticket => ({ id: 'abc', title: '热重载恢复语义与 harness 论文落地后续',
  origin: {}, ended: { at: '2026-12-01T02:41:35.548Z', by: 'review', outcome: 'completed' }, followups,
  ...tags ? { followupTags: tags } : {} } as unknown as Ticket)

it('renders a follow-up decision as sentences: one line for the title, one per follow-up, no JSON, only real markers stripped', () => {
  const followups = ['2611.36802 **每 skill** 的版本化回归契约：位置与成本见前单 `C:\\plans\\PLAN.md` 第 4 条。',
    '## 2611.35443 台账依赖边', '2611.36377 多配置接口匹配实验']
  // 决策要收工单表才能算出链位置（`followupDecision` 的第三个参数）：这里就这一张单，它是链根。
  const ticket = ended(followups, [{ text: followups[0]!, tags: ['文档', '测试'] }])
  const decision = followupDecision(ticket, followups, [ticket])!
  const text = renderNotice(decision.value)
  // 不是 JSON：既没有对象的花括号，也没有 `{"kind"` 这样的片段。
  expect(text).not.toContain('{"kind"')
  expect(text).not.toContain('"followups"')
  expect(text.startsWith('{')).toBe(false)
  // 加粗标记被剥；其它原文符号（`##`、反引号）不是标记，逐字保留（2026-12-22 工单 d8e8a90f）。
  expect(text).not.toContain('**')
  expect(text).toContain('## 2611.35443 台账依赖边')
  expect(text).toContain('`C:\\plans\\PLAN.md`')
  // 标题一行、每条 followup 一行，编号在行首；行尾的方括号是它的标签（第 1、2 条），没有标签记录的旧条目读作 未分类。
  const lines = text.split('\n')
  expect(lines[0]).toBe('工单 abc 已结束：热重载恢复语义与 harness 论文落地后续')
  expect(lines.filter(line => /^\d+\. /.test(line))).toEqual([
    '1. 2611.36802 每 skill 的版本化回归契约：位置与成本见前单 `C:\\plans\\PLAN.md` 第 4 条。〔文档、测试〕',
    '2. ## 2611.35443 台账依赖边〔未分类〕',
    '3. 2611.36377 多配置接口匹配实验〔未分类〕',
  ])
  // 反斜杠的路径逐字保留，不转义、不剥。
  expect(text).toContain('C:\\plans\\PLAN.md')
  // 下一步是给主会话看的那一句话。
  expect(text).toContain('用 orchestrator_followup（ticket_id=abc）开新工单，followups 里点名这张单要接的那几条')
})

it('renders a review\'s pre-close as the close request the main Session decides: summary, listed follow-ups and the one step', () => {
  const base = { id: 'abc', title: '关单权收回', origin: {}, assignments: [],
    pendingClose: { at: '2026-12-20T00:00:00Z', by: 'review', outcome: 'completed', summary: '交付完成',
      proposedAt: '2026-12-20T00:00:00Z', followups: [{ text: '补一条回归测试', tags: ['测试'] }] } }
  const ticket = base as unknown as Ticket
  const decision = closeRequestDecision(ticket)!
  expect(decision.id).toBe('close-request:abc:2026-12-20T00:00:00Z')
  expect(decision.value.by).toBe('review')
  const text = renderNotice(decision.value)
  expect(text).toContain('工单 abc 的 review 已交卷，待你正式关单（阶段 pending_close）：关单权收回')
  expect(text).toContain('拟结局：completed')
  expect(text).toContain('交付摘要：交付完成')
  expect(text).toContain('- 补一条回归测试')
  expect(text).toContain('orchestrator_verify（ticket_id=abc，close=true）')
  expect(text).toContain('orchestrator_authorize（ticket_id=abc，to_review=true')
  expect(text).not.toContain('{"kind"')
  // 非 review 来源不得说成 review 交卷：正文点名真实来源，来源一并进决策的 value。
  for (const [by, source] of [['orchestrator', 'orchestrator 主会话'], ['internal', '引擎内部调用']] as const) {
    const other = closeRequestDecision({ ...base, pendingClose: { ...base.pendingClose, by } } as unknown as Ticket)!
    expect(other.value.by).toBe(by)
    const otherText = renderNotice(other.value)
    expect(otherText).toContain('预结案由')
    expect(otherText).toContain(source)
    expect(otherText).toContain('待你正式关单')
    expect(otherText).not.toContain('review 已交卷')
  }
  // 旧记录没有 by：那时只有 review 层会交预结案，按 review 读。
  const legacy = closeRequestDecision({ ...base, pendingClose: { ...base.pendingClose, by: undefined } } as unknown as Ticket)!
  expect(renderNotice(legacy.value)).toContain('review 已交卷')
  // 已结束的单不再欠这条决策。
  expect(closeRequestDecision({ ...ticket, ended: { at: '', by: 'orchestrator', outcome: 'completed' } })).toBeUndefined()
})

it('keeps original symbols and strips only unambiguous bold markup', () => {
  // 代码标识符、glob、成对星号、链接、行内代码：都是原文，不是标记，逐字保留（2026-12-22 工单 d8e8a90f）。
  const original = '__init__ 与 *.ts 与 *a* 与 src/**/tests/** 与 [label](url) 与 `code`'
  expect(renderNotice({ text: original })).toBe(`text：${original}`)
  // 行首的标题/引用/分隔线/围栏也按原文留下：同一行文字既可能是 markdown，也可能是注释或引用，判不了就不剥。
  const block = '## 后续\n# 注释\n> 引用\n---\n```ts\nconst x = 1\n```'
  expect(renderNotice({ text: block })).toBe(`text：\n${block.split('\n').map(line => `  ${line}`).join('\n')}`)
  // 只有真加粗被剥：两端都包住非空白内容；夹在空格里的星号不是斜体，原样。
  expect(renderNotice({ text: '**每 skill** 与 a ** b ** c' })).toBe('text：每 skill 与 a ** b ** c')
  // 编号与工单编号不是标题标记：`#1234` 没有空格，原样留下。
  expect(renderNotice({ reason: '见 #1234 与 t1' })).toBe('reason：见 #1234 与 t1')
})

/** A `thread.unsubscribed` event an Executor emits when it drops a Thread's subscriptions, with its reason. */
const unsubscribed = (reason: string) => ({ type: 'thread.unsubscribed' as const, at: '2026-12-20T00:00:00Z',
  data: { threadKey: 'gh:pr-7', ticketId: 'abc', by: 'executor' as const, reason } })

it('sends no main-Session receipt when a Source drops a Thread\'s subscriptions as idle, but one for an executor\'s other reason', () => {
  // 自动清理没有人要动作：不发回执。
  expect(eventNotice(unsubscribed('idle'))).toBeUndefined()
  // 执行器因别的原因退订（markUnrelated 的 reason）仍照旧回执。
  const notice = eventNotice(unsubscribed('its PR'))!
  expect(notice[1]).toMatchObject({ thread_unrelated: { ticket_id: 'abc', thread: 'gh:pr-7', reason: 'its PR' } })
  expect(notice[2]).toBe('Ticket abc no longer follows thread gh:pr-7: its PR')
})
