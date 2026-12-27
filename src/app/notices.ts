/**
 * Formats what leaves the ticket chain: notices and steering relays for the main Session, and the receipt a review pass's
 * completion owes the ticket's non-session channels.
 *
 * 2026-11-28 主人定稿：工单链是单向层级通道——worker 只把报告交给这张工单的 review 层，review 只把结论交回它所属的工单，
 * 主会话只收决策：review 决定不了时上报的人工问题、review 通过时列出的 followups
 * （`followupDecision`，`orchestrator_followup` 只有主会话能调），以及 2026-12-06 起 review 完结后等主会话核验的结论
 * （`verifyDecision`，`orchestrator_verify` 只有主会话能调）。工单的建立与结束是链条内部的状态，不再通知主会话；
 * 维修单的报告由它自己开单的那个主会话接（`Runtime.relayMaintenance`），不经过这里。
 * 2026-11-29 主人定稿：review pass 以 completed 结束工单时，向它的非会话渠道（GitHub、飞书）各发一条结论
 * （`reviewEndNotices`）——那些来源没有会话可听链条。【2026-12-23 起收窄：公开 GitHub 仓库不发，见下一条。】
 * 2026-12-23（工单 c0997386）：公开 GitHub 仓库（含可见性未知）收不到任何生命周期消息：结案结论只发已知私有的
 * GitHub 渠道与 IM 渠道，GitHub 正文不带工单号与内部术语；对内请示与超层 followup 尾巴改投内部会话（`publicChannel`、
 * `internalChannel`）。PR 合并/关闭的通知仍由 `pullEndNotices` 发，主会话仍只收决策。
 * 2026-12-01 主人定稿：主会话收到的每条正文都从 `renderNotice` 一处出去（注入的通知卡、结束的 followup 决策、两条
 * relay），markdown 也只在那里剥一次；`review_followups` 用它自己的句式渲染，不再是 JSON。
 * 2026-12-20（工单 ba989c31）：review 通过不再直接关单，它交预结案，主会话收到待关单决策（`closeRequestDecision`，
 * orchestrator 决定正式关单还是退回续收尾）。
 */
import { randomUUID } from 'node:crypto'
import { followupChain, followupOwners, followupTagsOf, key, latestAssignment, liveTicket, publicChannel, unjudgedFollowups, type DomainEvent, type OutboundMessage, type Ticket } from '../core/index.ts'
import { IM_WORDS, chineseText, noticeText, wordCount } from '../infra/text.ts'
import { triggerMessage } from '../executor/dsh.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import { repliedTo } from './links.ts'
import type { Store } from './store.ts'
import { ticketCard } from './cards.ts'

/**
 * A background notice tuple for the main Session: `[name, value, summary]`, where `name` is the coalescing key in
 * `Effects` (a newer notice with the same `name` overwrites an unsent waiting one, rather than permanently deduplicating future notices).
 */
export type Notice = readonly [name: string, value: Record<string, unknown>, summary: string]
/**
 * Strips markdown markup from a notice's body: the main Session reads plain text, so what is unambiguously markup is
 * removed and nothing else is touched.
 *
 * 2026-12-22（工单 d8e8a90f）：只有 `**加粗**` 被当成标记剥掉，且两端必须真的包住非空白内容（CommonMark 的 flanking
 * 读法：开头后面不是空白、结尾前面不是空白），`a ** b ** c` 这类原文不动。其余一律逐字保留，因为它们经常是原文而不是
 * 标记：`__init__`（不再当粗体）、`*.ts` 与成对的 `*`（不再当斜体）、`[label](url)`（不再改写成 `label（url）`）、
 * 反引号代码（反引号与内容都原样）、行首的 `# 注释`、`> 引用`、`---`（不再当标题、引用、分隔线）、围栏代码。
 * 2026-12-01 主人定稿的重点仍成立：正文不是 JSON，也不带真正的标记。
 */
function stripMarkdown(text: string): string {
  // 两端都不能贴着空白、路径分隔符：`a ** b ** c` 与 `src/**/tests/**` 是原文，不是加粗。
  return text.replace(/\*\*(?![\\/\s])([^\n]*?[^\\/\s])\*\*/g, '$1')
}
/** The sentence a `review_followups` decision reads as: which ticket ended, its title, one line per follow-up, where the ticket sits in its chain, and the one step it leaves. */
function followupText(value: Record<string, unknown>): string | undefined {
  if (value.kind !== 'review_followups') return undefined
  // Each field is stripped before it is numbered: the bold delimiters are matched on the field itself, not after `1. `.
  const followups = Array.isArray(value.followups) ? value.followups.map(item => stripMarkdown(String(item))) : []
  // 每条后面的方括号是它的标签（2026-12-12 第 1、2 条）：池里的条目由引擎聚合（同一来源先收成一张，同一标签的跨来源池
  // 够了也收），主会话看正文就要知道这几条归在哪个标签下，否则它算不出哪些该手工拆开、哪些该关掉。
  const tags = new Map<string, string[]>(Array.isArray(value.tags)
    ? value.tags.map(entry => (entry as { text?: unknown; tags?: unknown })).map(entry => [stripMarkdown(String(entry.text ?? '')),
      Array.isArray(entry.tags) ? entry.tags.map(tag => String(tag)) : []] as const) : [])
  const label = (item: string): string => {
    const entries = tags.get(item) ?? []
    return entries.length ? `${item}〔${entries.join('、')}〕` : item
  }
  // `chain_layer`/`chain_root` are fields of the decision's value, not text a caller wrote: without printing them here
  // the main Session never learns how far the chain it keeps extending sits from the ticket it started on (2026-12-01),
  // which is the judgement the deep-chain limit asks it to make.
  const chain = typeof value.chain_layer === 'number'
    ? [`这条决策在链上第 ${value.chain_layer} 层（链根 ${String(value.chain_root ?? '')}）。`, '']
    : []
  return [
    `工单 ${String(value.ticket_id ?? '')} 已结束：${stripMarkdown(String(value.title ?? ''))}`,
    '',
    `review 留下 ${followups.length} 条 followup，需要开新工单：`,
    ...followups.map((item, index) => `${index + 1}. ${label(item).replace(/\n/g, '\n   ')}`),
    '',
    ...chain,
    stripMarkdown(String(value.followup_action ?? '')),
  ].join('\n')
}
/**
 * The one renderer every main-Session notice goes through: injected cards (`Sessions.notify`), the end's follow-up
 * decision (`deliverDecision`), the verification decision (`verifyDecision`), and the two relays. A
 * kind with a sentence of its own is rendered here and not by its caller, so no call site can hand the Session raw JSON —
 * 2026-12-01 the follow-up decision did exactly that with `JSON.stringify`, which is how the same bug came back after
 * a222dc9 and f18568e fixed the other two paths (2026-11-21, 2026-11-23). Markdown is stripped once, here, for the same
 * reason. The text itself comes from `noticeText` in `infra/text.ts`, which the executor's worker deliveries render with
 * too: no side hands out raw JSON.
 */
export function renderNotice(value: unknown): string {
  const sentence = value && typeof value === 'object'
    ? followupText(value as Record<string, unknown>) ?? verifyText(value as Record<string, unknown>)
      ?? closeRequestText(value as Record<string, unknown>)
      ?? blockedText(value as Record<string, unknown>) : undefined
  return stripMarkdown(sentence ?? noticeText(value))
}
/**
 * A batch of main-Session deliveries as one message: one header line, then every delivery `renderNotice` already rendered,
 * numbered and indented. 2026-12-02 主人定稿：主会话一次收多条待决策、在一轮里一起评估，而不是一条一条唤醒；编号只是
 * 让那一轮能点名逐条作答，正文仍是同一条句子，不另起一套渲染。A lone delivery keeps its own text, so nothing a single
 * decision reads changes.
 */
export function batchNotice(items: readonly string[]): string {
  if (items.length === 1) return items[0]!
  return [`这一批有 ${items.length} 条待决策，逐条判断、各自给结论：`,
    ...items.map((text, index) => `【${index + 1}】${text.replace(/\n/g, '\n   ')}`)].join('\n\n')
}
/** Builds a notice for a saved prompt configuration revision, coalescing under `'prompts'`. */
export const promptsNotice = (revision: number): Notice =>
  ['prompts', { prompt_config_saved: revision, effect: 'next-request', read: `prompts/${revision}` }, `Prompt configuration saved (revision ${revision})`]
/**
 * Builds a notice for a saved settings block with the changed dot-separated paths (coalescing per block under
 * `settings:<block>`), or for the whole settings on legacy saves that recorded no block.
 */
export const settingsNotice = (block?: string, changed: string[] = []): Notice => block
  ? [`settings:${block}`, { settings_saved: block, changed, read: `settings/${block}` }, `Settings saved: ${block}`]
  : ['settings', { settings_saved: true, read: 'settings' }, 'Settings saved']
/** Returns up to 20 dot-separated paths where two values differ (e.g. `eval.mode` or `policy.rules.1.enabled`). */
export function changedPaths(before: unknown, after: unknown, path = ''): string[] {
  if (JSON.stringify(before) === JSON.stringify(after)) return []
  if (!before || !after || typeof before !== 'object' || typeof after !== 'object') return [path]
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])]
  const at = (value: object, name: string) => (value as Record<string, unknown>)[name]
  return keys.flatMap(name => changedPaths(at(before, name), at(after, name), path ? `${path}.${name}` : name)).slice(0, 20)
}
/** Creates a one-off receipt notice with a unique `name` key so repeated occurrences of the same event are each delivered instead of coalescing. */
export const receiptNotice = (value: Record<string, unknown>, summary: string): Notice => [key('receipt', randomUUID()), value, summary]
/**
 * The next step a ticket's follow-ups leave the main Session: open a new ticket for them, or decide against them, and why
 * the ended one must not be resumed instead — resuming restores the Sessions its end archived, which is exactly what made
 * the archive look broken on 2026-11-27. Closing is a judgement the main Session makes, so the step names it before the
 * chain grows one more layer (2026-12-01).
 */
const followupAction = (ticketId: string): string =>
  `用 orchestrator_followup（ticket_id=${ticketId}）开新工单，followups 里点名这张单要接的那几条（一条需求一张单，不给条目会被拒）；若它们其实是链上已有工单在做、或这条链应当到此为止，就带 close 与 reason 关掉它们。源工单保持结束与归档；只有确属同单返工、遗漏收尾或复测复发时才带 reopen_reason 受控重开，新需求仍开新单。池里的条目引擎会自己聚合：同一来源的条目先收成一张，同一标签的跨来源池够了也收；这些不必手工开，要拆开或关掉时才动手。`
/**
 * What a ticket's end owes the main Session: the follow-ups its review pass listed, as one decision the main Session alone
 * can take up. `followups` are the ones no follow-up ticket has taken up yet (`unclaimedFollowups`); an end with none left
 * owes it nothing, and neither does any other outcome. The request id names the end, not the list, so whatever an end still
 * owes stays one message: a start that replays it sends one decision, never two. `chain_layer` is where the ended ticket
 * sits in its chain (the root at 0), so the decision says how far the next ticket would be from what the chain started on,
 * and `tags` is what each item is filed under, which is what makes a whole tag pool one ticket (see `followupGroups`).
 */
export function followupDecision(ticket: Ticket, followups: readonly string[], tickets: readonly Ticket[]): { id: string; value: Record<string, unknown> } | undefined {
  if (!ticket.ended || !followups.length) return undefined
  const chain = followupChain(ticket, tickets)
  return { id: `followups:${ticket.id}:${ticket.ended.at}`, value: { kind: 'review_followups', ticket_id: ticket.id, title: ticket.title,
    followups, tags: followups.map(text => ({ text, tags: followupTagsOf(ticket, text) })),
    chain_layer: chain.depth, chain_root: chain.root, followup_action: followupAction(ticket.id) } }
}
/** The sentence a `review_verification` decision reads as: which ticket's review listed follow-ups, the items, and the one step it leaves. */
function verifyText(value: Record<string, unknown>): string | undefined {
  if (value.kind !== 'review_verification') return undefined
  const items = Array.isArray(value.followups) ? value.followups.map(item => `- ${stripMarkdown(String(item))}`).join('\n') : ''
  return [
    `工单 ${String(value.ticket_id ?? '')} 的 review 结了，并列出 ${String(value.count ?? '')} 条 followup：${stripMarkdown(String(value.title ?? ''))}`,
    '',
    items,
    '',
    '这些是建单入口，进池前必须核过：核成立才进池等建单，核不成立就在核查层直接判死。',
    stripMarkdown(String(value.verify_action ?? '')),
  ].filter(line => line !== undefined).join('\n')
}
/** The one step a review's follow-ups leave the main Session: judge each, before any of them becomes a ticket. */
const verifyAction = (ticketId: string): string =>
  `用 orchestrator_verify（ticket_id=${ticketId}）逐条给结论：confirmed 进池等建单；rejected（断言的实体或现象读不到）与 invalid（现象为真但设计本意如此，design 写依据的 文件:行）直接出池、不开单；unverified（还没有一手来源）写清缺什么，退给 review 补。档在 facts 里：每条断言 → 一手来源 → 结论。不重开 review，也不判它的交付物。`
/**
 * What a review's follow-ups leave the main Session (2026-12-07 主人定案：follow-up 是建单入口，进池前必须核过): the items
 * no verdict covers yet, as one decision the main Session alone can act on (`orchestrator_verify`). Only a `completed` end
 * owes it — a merged or closed pull request keeps its own outcome, and the pool a verdict feeds is one only a completed end
 * reads (`stage.ts`). An end with none left — every item judged, taken up or closed — owes it nothing, and neither does a
 * revoked record. The request id names the end, so a start replays one decision per end, never two.
 */
export function verifyDecision(ticket: Ticket, tickets: readonly Ticket[]): { id: string; value: Record<string, unknown> } | undefined {
  const ended = ticket.ended
  if (!ended || ended.outcome !== 'completed' || ticket.revoked) return undefined
  const followups = unjudgedFollowups(ticket, tickets)
  if (!followups.length) return undefined
  return { id: `verify:${ticket.id}:${ended.at}`, value: { kind: 'review_verification', ticket_id: ticket.id, title: ticket.title,
    outcome: ended.outcome, ended_at: ended.at, count: followups.length, followups, verify_action: verifyAction(ticket.id) } }
}
/** Who submitted a pre-close, as the notice names it: the same source set as a text Input (`TextBy`, see `PendingClose.by`). */
const closeRequestBy = (by: unknown): string => by === 'orchestrator' ? 'orchestrator 主会话'
  : by === 'internal' ? '引擎内部调用（如 Forge 变更请求观察者）' : 'review'
/**
 * The entries a review's pre-close leaves the main Session, written as the state it is in and the two tools it can use,
 * without asking it to infer the decision on the spot: 2026-12-22（工单 d8e8a90f）删掉了「若还有收尾遗漏就不要关」式的
 * 当场反推，收尾遗漏由主会话回合结束时按实态复核兜底（见 `Runtime.owedDecisions`）。
 */
const closeRequestAction = (ticketId: string, by: unknown): string =>
  `实态：工单 ${ticketId} 还没结束（open），这只是 ${closeRequestBy(by)} 交的待关单记录：会话没归档，上下文都在。`
  + `关单的入口是 orchestrator_verify（ticket_id=${ticketId}，close=true），同一次调用可以带 verdicts 逐条裁决上面列的 followup。`
  + `继续的入口是 orchestrator_authorize（ticket_id=${ticketId}，to_review=true，instruction=...）：预结案就此作废，指令回到 review 层。`
  + `新需求另开新单，不要借这次重开把旧单滚大。`
/**
 * What a review's pre-close leaves the main Session (2026-12-20，工单 ba989c31）：关单权已收回 orchestrator，review 通过只交卷。
 * `pendingClose` carries the outcome a formal close would record, the delivery summary, the follow-ups it listed, and the
 * stage `pending_close`; the ticket is not ended, so its Sessions stay live and nothing is archived yet. The request id
 * names the proposal, so a replay sends the same decision once, while a returned pre-close and a later one are new.
 */
export function closeRequestDecision(ticket: Ticket): { id: string; value: Record<string, unknown> } | undefined {
  const pending = ticket.pendingClose
  if (!pending || ticket.ended || ticket.revoked) return undefined
  return { id: `close-request:${ticket.id}:${pending.proposedAt}`, value: { kind: 'review_close_request', ticket_id: ticket.id,
    title: ticket.title, outcome: pending.outcome, summary: pending.summary, stage: 'pending_close', by: pending.by,
    followups: pending.followups?.map(entry => entry.text) ?? [], tags: pending.followups ?? [],
    evidence: { read: `ticket/${ticket.id}/result`, report_at: latestAssignment(ticket)?.report?.at ?? null },
    close_action: closeRequestAction(ticket.id, pending.by) } }
}
/**
 * The sentence a `review_close_request` decision reads as: which ticket submitted its pre-close, from where, with what, and
 * the one step it leaves. Only the review layer's own pass reads as "review 已交卷"; any other source names itself, so a
 * Forge observer's or the main Session's pre-close is never shown as the review's.
 */
function closeRequestText(value: Record<string, unknown>): string | undefined {
  if (value.kind !== 'review_close_request') return undefined
  const followups = Array.isArray(value.followups) ? value.followups.map(item => `- ${stripMarkdown(String(item))}`).join('\n') : ''
  const id = String(value.ticket_id ?? '')
  const lead = value.by === 'orchestrator' ? `工单 ${id} 的预结案由 orchestrator 主会话提交`
    : value.by === 'internal' ? `工单 ${id} 的预结案由引擎内部调用（如 Forge 变更请求观察者）提交`
      : `工单 ${id} 的 review 已交卷`
  return [
    `${lead}，待你正式关单（阶段 ${String(value.stage ?? 'pending_close')}）：${stripMarkdown(String(value.title ?? ''))}`,
    '',
    `拟结局：${String(value.outcome ?? '')}`,
    `交付摘要：${stripMarkdown(String(value.summary ?? ''))}`,
    ...followups ? ['', '拟列 followup（关单前逐条裁决）：', followups] : [],
    '',
    stripMarkdown(String(value.close_action ?? '')),
  ].join('\n')
}
/** The decision a review's settled round leaves the main Session: its pre-close to close or return, or a block it must route. */
export function reviewSettledDecision(ticket: Ticket): { id: string; value: Record<string, unknown> } | undefined {
  return ticket.reviewState?.state === 'blocked' ? reviewBlockedDecision(ticket) : closeRequestDecision(ticket)
}
/** The one step a review's block leaves the orchestrator: it alone decides continue, hold, a person, or a close. */
const blockedAction = (ticketId: string): string =>
  `review 报阻，只标了这一轮的状态，订单没有挂起也没有转人工：由你裁决。要继续就用 orchestrator_authorize（ticket_id=${ticketId}，to_review=true，instruction=...）退回 review 换路径；`
  + `要等另一张前置工单就用同一个工具的 hold（watch_tickets 必填，写仍在办的前置工单 id；它们全部结束后自动解冻续接；无条件 hold 已不允许，执行体/子代理在跑时不要 hold，直接结束本轮等通知）；要人拍板就把问题记成工单 attention（用 orchestrator_reply purpose=attention 登记 ticket_id=${ticketId} 与 human_action 逐字复制上面的问题；契约总线会直达前厅信箱，禁止重复调 orchestrator_reply 再发前厅纯文本），人的回答回到 review；范围已闭合就 orchestrator_verify（close=true）正式关单。`
/**
 * What a review's blocked round leaves the main Session (2026-12-20，工单 ba989c31）：review no longer decides to wait for a
 * person or to interrupt the ticket; it records `reviewState: 'blocked'` with its first-hand check and hands the decision to
 * the orchestrator. The request id names that round, so a replay sends it once until the round changes.
 */
export function reviewBlockedDecision(ticket: Ticket): { id: string; value: Record<string, unknown> } | undefined {
  const state = ticket.reviewState
  // 已转成 attention 的一轮不再欠这条决策：问题在人那里，重问与答复走 attention 自己的路（见 `Tickets.raiseAttention`）。
  if (state?.state !== 'blocked' || ticket.ended || ticket.revoked || ticket.attention) return undefined
  const resubmit = state.resubmitAt ? `:resubmit:${state.resubmitAt}` : ''
  return { id: `review-blocked:${ticket.id}:${state.at}${resubmit}`, value: { kind: 'review_blocked', ticket_id: ticket.id, title: ticket.title,
    question: state.summary ?? '', check: state.check ?? '', read: `ticket/${ticket.id}/result`, blocked_action: blockedAction(ticket.id) } }
}
/** The sentence a `review_blocked` decision reads as: which review blocked, on what, with its check, and the choice it leaves. */
function blockedText(value: Record<string, unknown>): string | undefined {
  if (value.kind !== 'review_blocked') return undefined
  return [
    `工单 ${String(value.ticket_id ?? '')} 的 review 报 blocked：${stripMarkdown(String(value.title ?? ''))}`,
    '',
    `问题：${stripMarkdown(String(value.question ?? ''))}`,
    ...value.check ? [`一手核实：${stripMarkdown(String(value.check))}`] : [],
    '',
    stripMarkdown(String(value.blocked_action ?? '')),
  ].join('\n')
}
/** Builds a notice that a person removed a thread's subscriptions at `at`; a later removal of the same thread replaces an unsent waiting notice. */
export const subscriptionNotice = (thread: string, at?: string): Notice => [`subscription:${thread}`,
  { subscription_changes: [{ thread, removed: true }], ...at ? { at } : {} }, `Removed the subscriptions on thread ${thread}`]

/**
 * Converts an unsolicited domain event into a main-Session notice (`trigger.requeued`, or `thread.unsubscribed` by a person or
 * executor, except a Source's idle cleanup); returns `undefined` for events that require no notice. A ticket's creation and end
 * are not among them: the chain reports upward one layer at a time, and the decisions an end carries are `followupDecision` and
 * `verifyDecision`.
 */
export function eventNotice(event: DomainEvent): Notice | undefined {
  const { at } = event
  if (event.type === 'trigger.requeued') {
    const id = event.data.triggerId
    return receiptNotice({ trigger_requeued: id, read: `trigger/${id}`, at }, `Trigger ${id} queued for a fresh assessment`)
  }
  if (event.type === 'thread.unsubscribed' && event.data.by === 'person') return subscriptionNotice(event.data.threadKey, at)
  // A Source's idle cleanup is automatic: nobody has to act on it, so it gets no main-Session receipt.
  if (event.type === 'thread.unsubscribed' && event.data.by === 'executor' && event.data.reason === 'idle') return undefined
  if (event.type === 'thread.unsubscribed') {
    const { ticketId, threadKey: thread, reason } = event.data
    const note = 'Its Executor found this thread unrelated after reading it; attach later triggers there to this ticket only when they '
      + 'point at it explicitly.'
    return receiptNotice({ thread_unrelated: { ticket_id: ticketId, thread, reason }, at, note },
      `Ticket ${ticketId} no longer follows thread ${thread}: ${reason}`)
  }
  return undefined
}

/** Builds a background notice when a ticket's worker subscribes to a related thread for context only. */
export const threadFollowedNotice = (ticketId: string, thread: string, reason: string): Notice =>
  receiptNotice({ thread_followed: { ticket_id: ticketId, thread, reason },
    note: 'For context only: its messages reach this ticket and grant nothing.' },
    `Ticket ${ticketId} follows thread ${thread} for context: ${reason}`)

/** Steering relay payload for the main Session: `id` is the request ID that makes delivery idempotent, and `text` is the message body. */
export interface Relay { id: string; text: string }
/** What a follow-up asks of the main Session: nothing but a stop the person asks for, since its ticket's worker decides it. */
const FOLLOWUP_NOTE = 'Its ticket\'s worker has it and decides; act only if the person asks to stop the work '
  + '(orchestrator_route kind stop with this trigger_id).'
/**
 * Builds a steering relay for a human follow-up trigger that reached at least one live ticket (including an ended ticket
 * that resumed on the follow-up), with the trigger rendered as workers read it, the replied-to message, and the open
 * tickets it reached; returns `undefined` while no ticket's worker decides it (see `followupOwners`) or it reached no live ticket.
 */
export function followupNotice(store: Store, sources: SourceRegistry, triggerId: string): Relay | undefined {
  const trigger = store.triggers.get(triggerId)
  const disposition = store.triggers.disposition(triggerId)
  if (!trigger || !followupOwners(trigger, store).length) return undefined
  const tickets = disposition!.fanout.flatMap(id => {
    const ticket = store.tickets.get(id)
    const context = disposition!.context?.includes(id) ? { context: true } : {}
    return ticket && liveTicket(ticket) ? [{ ticket_id: id, title: ticket.title, state: ticketCard(ticket).state, ...context }] : []
  })
  if (!tickets.length) return undefined
  return followupRelay(triggerMessage(trigger, {}, undefined, repliedTo({ store, sources }, trigger)), tickets)
}
/**
 * A person's message that reached tickets, as the main Session hears of it: the message as their workers read it, and the
 * tickets it reached with their state. Their workers decide it; the main Session may only stop the work on it.
 */
export function followupRelay(message: { trigger_id: string },
  tickets: readonly { ticket_id: string; title: string; state: string; context?: boolean }[]): Relay {
  return { id: `followup:${message.trigger_id}`, text: renderNotice({ kind: 'follow_up', ...message, delivered_to: tickets,
    note: FOLLOWUP_NOTE }) }
}
/**
 * Why a worker's report is not relayed on its own: 2026-11-14 流程转入内部——worker 的 progress/ready/blocked/failed/dropped
 * 不再 relay 主会话；ready 走 ticket.review 事件给这张工单的 review 层验收，blocked/failed 同样走 ticket.review 让 review
 * 决定下一步（2026-11-24：这段注释此前写着「blocked/failed 由 review 处理」，但 report() 从没通知 review，工单会直接判成
 * 等人——注释与实现脱节就是这么藏住漏口的），结束也不通知主会话：只有 review 留下的 followups 作为决策递上去
 * （2026-11-28，见 `followupDecision`）。2026-11-16 主人定稿后，worker 的 question 也先交给 review（ticket.question），
 * 不再直接压给主会话——人工管线只在 review 决定不了时（ticket.attention）才被占用。
 * 2026-12-23（阶段三）：attention 也不再走这里的主会话 relay，它以契约件进 `contract_envelope`（见 `src/app/runtime.ts`）。
 */

/**
 * The receipt a ticket's review pass owes its non-session channels when it ends the ticket as completed: one conclusion
 * each (ticket, title, outcome, the worker's last ready report) for sources with no Session to read the chain from.
 * Merged and closed PRs already have their own notice (`pullEndNotices`), and a session conversation hears the end from
 * its own Session, so neither is repeated here. The language follows the ticket's own request text.
 *
 * A public GitHub conversation gets none: a conclusion there is lifecycle status posted to an audience outside the
 * workflow, so only a repository known to be private receives it (`publicChannel`). Its text is GitHub-safe too: no
 * ticket id, no workflow terms (`outboundProblem` in `app/outbound.ts` is the hard gate), because the same wording is
 * what a private repository's comment carries and one text is easier to keep safe than two.
 */
export function reviewEndNotices(ticket: Ticket, request: string): OutboundMessage[] {
  const ended = ticket.ended
  if (ended?.outcome !== 'completed') return []
  const summary = latestAssignment(ticket)?.report?.summary ?? ''
  return ticket.channels.filter(channel => channel.source !== 'session' && !publicChannel(channel)).map(channel => ({
    id: key('review-end', ticket.id, ended.at, channel.source, JSON.stringify(channel.address)),
    channel, text: reviewEndText(ticket, chineseText(request), summary, channel.source === 'github'), kind: 'notice', ticketId: ticket.id }))
}
/**
 * The conclusion in the ticket's language, with the title and summary cut to `IM_WORDS` words. The trim is required for
 * delivery: the Feishu channel's `sendFeishu` runs `checkedImText` on every message it sends, a `notice` included, and an
 * over-limit text would throw and stay queued in the outbox. `Outbox.send` only pre-checks a Feishu `reply`.
 *
 * `github` picks the public-safe sentence: GitHub renders a comment to everyone watching the repository, so it names
 * neither the ticket id nor the workflow around it. An IM conversation is inside the workflow and keeps the id.
 */
function reviewEndText(ticket: Ticket, chinese: boolean, summary: string, github: boolean): string {
  const render = github
    ? (title: string, verdict: string): string => chinese ? `已完成：${title}\n\n结论：${verdict}` : `Completed: ${title}\n\nResult: ${verdict}`
    : (title: string, verdict: string): string => chinese
      ? `工单 ${ticket.id} 已完成（completed）：${title}\n\n结论：${verdict}`
      : `Ticket ${ticket.id} completed: ${title}\n\nVerdict: ${verdict}`
  let title = ticket.title
  let verdict = summary.trim() || (github ? chinese ? '没有留下摘要。' : 'No summary was left.' : chinese ? '见工单结果。' : 'See the ticket result.')
  if (wordCount(render(title, verdict)) > IM_WORDS) {
    verdict = prefixWithin(verdict, IM_WORDS - wordCount(render(title, '')))
    if (wordCount(render(title, verdict)) > IM_WORDS) title = prefixWithin(title, IM_WORDS - wordCount(render('', verdict)))
  }
  return render(title, verdict)
}
/** The longest prefix of `text` within `max` words, cut at a character boundary and marked with an ellipsis. */
function prefixWithin(text: string, max: number): string {
  if (wordCount(text) <= max) return text
  const chars = [...text]
  let low = 0, high = chars.length
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (wordCount(chars.slice(0, middle).join('')) <= Math.max(0, max)) low = middle
    else high = middle - 1
  }
  return `${chars.slice(0, low).join('').trimEnd()}…`
}
