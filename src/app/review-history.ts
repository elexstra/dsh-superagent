/**
 * review 层的只读事实源窗口（工单 2071a2083，2026-12-05）：查同类历史工单、它们的决策与输入，用来判断一次改动会不会
 * 削弱既有门禁或推翻前单的人类定案。
 *
 * 为什么不是把 `orchestrator_read` 整个给 review：review 的固定前缀上限只有 3800 字符 / 6400 字节
 * （`src/limits.ts` 的 `LIMITS.staticPrefix`，`tests/tax.spec.ts` 是唯一测量点），而 `orchestrator_read` 的资源说明
 * 就有几千字符。这里只给两个查询：一张工单的事实（scope、决策、输入的种类与原文），或按标题/范围子串在全部工单里找同类。
 * 只读：不写工单、不改状态，也不替 review 判断「削弱」——那是 review 的判断，这里只让事实可达。
 */
import { z } from 'zod'
import { reasonText, threadKey, type Ticket } from '../core/index.ts'
import { preview } from './cards.ts'
import type { Store } from './store.ts'

/** The slice of the store this read needs, so a test can pass a fake. */
export interface ReviewHistoryStore { tickets: Pick<Store['tickets'], 'get' | 'list'>; triggers: Pick<Store['triggers'], 'get'>; decisions: Pick<Store['decisions'], 'byThread'> }
export const ReviewHistorySchema = z.object({
  ticket_id: z.string().min(1).optional().describe('A ticket to read whole: its scope, its decisions on that conversation and its inputs.'),
  query: z.string().trim().min(1).optional().describe('Find tickets whose title or scope contains this text, such as the file or rule a change touches.'),
  offset: z.number().int().min(0).default(0).describe('Results to skip, for a query with more matches.'),
  limit: z.number().int().min(1).max(20).default(10).describe('How many matching tickets to return.'),
}).strict().refine(value => (value.ticket_id === undefined) !== (value.query === undefined),
  'Give ticket_id or query: one ticket whole, or tickets whose title or scope matches.')
export type ReviewHistoryArgs = z.infer<typeof ReviewHistorySchema>
/** A ticket's short line: what it was for and how it stands, with the scope a later change can be compared against. */
const line = (ticket: Ticket) => ({ ticket_id: ticket.id, title: ticket.title,
  state: ticket.revoked ? 'revoked' : ticket.ended ? ticket.ended.outcome : ticket.pendingClose ? 'pending_close' : 'open',
  ...(ticket.ended ? { ended: { at: ticket.ended.at, reason: ticket.ended.reason ?? ticket.ended.outcome } } : {}),
  // 2026-12-20：预结案也是 review 要读到的一手事实（摘要、拟结案结果、列出的 followup），不是「还在办」一句话。
  // 2026-12-24：来源（by：review / orchestrator / internal）一并给出：同一份预结案可能是 review 层交的，也可能是主会话
  // 或引擎内部调用交的，席位要据此判断该找谁，不能一律当成 review。
  ...(ticket.pendingClose ? { pending_close: { at: ticket.pendingClose.at, by: ticket.pendingClose.by, outcome: ticket.pendingClose.outcome,
    summary: preview(ticket.pendingClose.summary), followups: ticket.pendingClose.followups?.map(entry => entry.text) ?? [] } } : {}),
  ...(ticket.closeGuard?.length ? { close_guard_refusals: ticket.closeGuard.map(r => ({ at: r.at, entry: r.entry, blocking: preview(r.blocking), code: r.code })) } : {}),
  ...historical(ticket), scope: preview(ticket.mandate.scope), ...(ticket.execution?.directory ? { directory: ticket.execution.directory } : {}) })
/**
 * 注销单在 review 的只读窗口里降级为历史参考（2026-12-06 主人定案：注销后不再核对它的证据链）：标出注销的时间与理由，
 * 并写明它不再能当结论或证据。这句话只在这里出现——review 的固定前缀没有余量，reviewPrompt 只能引用这个窗口。
 */
const historical = (ticket: Ticket) => ticket.revoked ? { revoked: { at: ticket.revoked.at, reason: ticket.revoked.reason,
  ...(ticket.revoked.supersededBy ? { superseded_by: ticket.revoked.supersededBy } : {}) },
  note: 'Revoked by the orchestrator: a historical reference only. Never use its end, verdict or report in a pass or as its evidence.' } : {}
/**
 * Read one ticket's facts, or the tickets a query matches. A ticket carries the decisions of the conversation it started on
 * — the accept that opened it and whatever later routed work there — plus its inputs (their kinds and the words each one
 * carried), so a rule, gate or notice change that an earlier ticket settled is visible as a decision rather than a sentence
 * in a summary.
 */
export function reviewHistory(store: ReviewHistoryStore, args: ReviewHistoryArgs) {
  /** The words behind a trigger id: who wrote it and what it said, which is what review needs to read a past decision's basis. */
  const words = (id: string) => {
    const trigger = store.triggers.get(id)
    return trigger ? { human: trigger.human, text: preview(trigger.text) } : {}
  }
  if (args.ticket_id) {
    const ticket = store.tickets.get(args.ticket_id)
    if (!ticket) throw new Error('Unknown ticket')
    const origin = store.triggers.get(ticket.origin.triggerId)
    const thread = origin ? threadKey(origin.threads[0]!) : undefined
    const decisions = (thread ? store.decisions.byThread(thread) : []).slice(-20).reverse()
      .map(decision => ({ decision_id: decision.id, kind: decision.kind, strength: decision.strength, at: decision.at,
        trigger_ids: decision.triggerIds,
        ...(decision.mandate ? { mandate: { strength: decision.mandate.strength, basis: decision.mandate.basis,
          actor: decision.mandate.actor, scope: preview(decision.mandate.scope) } } : {}),
        reason: decision.reason.map(reasonText).join('; '), ...(decision.ticketId ? { ticket_id: decision.ticketId } : {}),
        ...(decision.ticketIds ? { ticket_ids: decision.ticketIds } : {}) }))
    return { ...line(ticket), strength: ticket.mandate.strength, scope_full: ticket.mandate.scope,
      origin: { trigger_id: ticket.origin.triggerId, ...words(ticket.origin.triggerId) },
      ...(ticket.ended ? { ended_by: ticket.ended.by } : {}), decisions,
      inputs: ticket.inputs.slice(-20).reverse().map(input => ({ id: input.id, kind: input.kind, at: input.at,
        ...(input.kind === 'trigger' ? { trigger_id: input.triggerId, ...words(input.triggerId) }
          : input.kind === 'resumed' || input.kind === 'authority' ? { trigger_id: input.triggerId } : {}),
        ...(input.kind === 'text' || input.kind === 'note' ? { preview: preview(input.text) } : {}),
        ...(input.kind === 'authority' ? { by: input.by, excerpt: input.excerpt } : {}) })) }
  }
  const query = args.query!.toLowerCase()
  const matches = store.tickets.list().filter(ticket => ticket.title.toLowerCase().includes(query) || ticket.mandate.scope.toLowerCase().includes(query))
  const page = matches.slice(args.offset, args.offset + args.limit)
  return { items: page.map(line), total: matches.length, next_offset: args.offset + page.length < matches.length ? args.offset + page.length : null }
}
