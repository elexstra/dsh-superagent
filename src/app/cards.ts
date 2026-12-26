/** Compact, bounded model-facing projections of triggers, tickets, threads, and decisions; full texts stay behind readable resources. */
import { latestReport, reasonText, takenUpBy, threadKey, ticketStage, type Assignment, type Decision, type Mandate, type Thread, type Ticket,
  type TicketInput, type Trigger, type TriggerDisposition } from '../core/index.ts'
import { pullOf } from '../sources/github-pull.ts'
import { batchLine, inputResource } from '../executor/dsh.ts'

/** Collapses whitespace and truncates text for display previews while keeping code, angle brackets, and links intact for model readers. */
export function preview(text: string): string { return text.replace(/\s+/g, ' ').slice(0, 160) }
export function triggerCard(trigger: Trigger, disposition?: TriggerDisposition) {
  return { trigger_id: trigger.id, source: trigger.source, ...(trigger.url ? { source_url: trigger.url } : {}), actor: trigger.actor.id, thread: threadKey(trigger.threads[0]!), human: trigger.human, at: trigger.at,
    preview: preview(trigger.text), chars: trigger.text.length, read: `trigger/${trigger.id}`,
    ...(typeof trigger.meta.noticeText === 'string' ? { notice: preview(trigger.meta.noticeText) } : {}),
    ...(disposition ? { disposition: { ...(disposition.filtered ? { filtered: reasonText(disposition.filtered) } : {}),
      ...(disposition.decisionId ? { decision_id: disposition.decisionId } : {}),
      delivered_to: disposition.fanout } } : {}) }
}
/** The states a ticket card shows: an open ticket's stage (docs/003), an ended ticket's outcome, and a revoked record. */
export const TICKET_STATES = ['person/delivery', 'person/answer', 'person/review', 'working', 'working/queued', 'idle',
  'pending_close', 'completed', 'merged', 'closed', 'dropped', 'stopped', 'revoked'] as const
export type TicketCardState = typeof TICKET_STATES[number]
/** The state a ticket is in, for a card or a list line: its stage while it is open, else how it ended, or that it was revoked. */
export function cardState(ticket: Ticket): TicketCardState {
  if (ticket.revoked) return 'revoked'
  if (ticket.ended) return ticket.ended.outcome
  const stage = ticketStage(ticket)
  if (stage.stage === 'person') return `person/${stage.action}`
  // 2026-12-20：review 交了预结案、等 orchestrator 裁决的单有自己的状态，不再混读成 working。
  if (stage.stage === 'pending_close') return 'pending_close'
  return stage.stage === 'idle' ? 'idle' : stage.stage === 'working' && stage.action ? 'working/queued' : 'working'
}
/**
 * The card a model reads for a ticket: its state, where it came from, and what it owes. `tickets`, when the caller has the
 * list, adds the tickets that took up this one's follow-ups (`takenUpBy`); without it the card names only what the ticket
 * itself records.
 */
export function ticketCard(ticket: Ticket, tickets: readonly Ticket[] = []) {
  const ended = ticket.ended && { at: ticket.ended.at, by: ticket.ended.by, reason: ticket.ended.reason ?? ticket.ended.outcome }
  const { attention, origin } = ticket
  const linked = takenUpBy(ticket.id, tickets)
  return { ticket_id: ticket.id, title: ticket.title, state: cardState(ticket), strength: ticket.mandate.strength,
    ...(origin.followupOf ? { followup_of: origin.followupOf } : {}),
    ...(origin.links?.length ? { links: origin.links } : {}), ...(linked.length ? { taken_up_by: linked } : {}),
    ...(pullOf(ticket) ? { pr_number: pullOf(ticket) } : {}), ...(ended ? { ended } : {}),
    // 注销单只是历史参考：卡片上报出注销时间、理由与被哪张已核验通过的工单取代，让后来者不再拿它当证据（2026-12-06，见 `Tickets.revoke`）。
    ...(ticket.revoked ? { revoked: { at: ticket.revoked.at, reason: ticket.revoked.reason,
      ...(ticket.revoked.supersededBy ? { superseded_by: ticket.revoked.supersededBy } : {}) } } : {}),
    // 提问的实时核准记录随问题带出（2026-12-06，见 `Tickets.review` 与 `core/attention.ts`）。
    ...(attention ? { attention: { question: attention.question, ...attention.triggerId ? { trigger_id: attention.triggerId } : {},
      ...attention.check ? { check: attention.check, checked_at: attention.checkedAt } : {} } } : {}),
    ...(ticket.followups?.length ? { followups: ticket.followups } : {}),
    ...(ticket.followupClosures?.length ? { followups_closed: ticket.followupClosures.map(closure => ({ at: closure.at, reason: closure.reason, items: closure.items })) } : {}),
    preview: preview(latestReport(ticket)?.summary ?? ''), read: `ticket/${ticket.id}` }
}
/** Strips `policyVersion`, an internal hash that callers never query by. */
const mandateOf = ({ policyVersion: _version, ...mandate }: Mandate) => mandate
export const INPUTS = 10, ASSIGNMENTS = 3
const INPUT_TEXT = 80
/** Summarizes a ticket input inline for short text or as a resource reference, omitting decision IDs for worker Sessions. */
export function inputLine(ticket: Ticket, input: TicketInput, worker = false) {
  const read = { read: inputResource(ticket.id, input.id) }
  const names = input.kind === 'trigger' || input.kind === 'resumed' ? { trigger_id: input.triggerId }
    : input.kind === 'authority' ? { trigger_id: input.triggerId, by: input.by, ...read }
    : input.kind === 'reopen' && !worker ? { decision_id: input.decisionId }
    : input.kind !== 'text' ? read
    : input.text.length <= INPUT_TEXT ? { text: input.text }
    : { preview: preview(input.text).slice(0, INPUT_TEXT), chars: input.text.length, ...read }
  return { kind: input.kind, at: input.at, ...names, ...ticket.undelivered.includes(input.id) ? { undelivered: true } : {} }
}
export function assignmentLine(ticket: Ticket, item: Ticket['assignments'][number]) {
  return { id: item.id, state: item.state, at: item.createdAt, ...(item.endedReason ? { ended_reason: reasonText({ code: item.endedReason }) } : {}),
    ...(item.report ? { report: { state: item.report.state, at: item.report.at, preview: preview(item.report.summary).slice(0, 100),
      chars: item.report.summary.length, read: `ticket/${ticket.id}/report/${item.id}` } } : {}) }
}
/**
 * 报告的正文：摘要，之后附执行 oracle（真的跑过的命令与实际输出）或「没动代码或文件」的声明。
 * 两个出口共用这一份：ready/blocked/failed 唤醒 review 时，`Runtime.raiseReview` 把这段原文放进它收到的消息；
 * `orchestrator_read` 的 `ticket/<id>/result` 与 `ticket/<id>/report/<id>` 也用它。
 */
export function reportBody(report: Assignment['report']): string {
  if (!report) return ''
  const head = report.changedFiles === false ? `${report.summary}\n\n本次没动代码或文件（changed_files: false）。` : report.summary
  return report.verification ? `${head}\n\n## 执行 oracle\n命令：${report.verification.command}\n\n实际输出：\n${report.verification.output}` : head
}
export function newestPage<T, L>(items: readonly T[], offset: number, size: number, line: (item: T) => L, next: string) {
  const newest = items.slice().reverse()
  const more = offset + size < newest.length
  return { items: newest.slice(offset, offset + size).map(line), ...more ? { next_resource: next, next_offset: offset + size } : {} }
}
export interface TicketThread { thread: string; context?: true; bound?: true }
/** Projects a ticket with its linked triggers, threads, and first pages of assignments and inputs, omitting decision IDs for workers. */
export function ticketDetails(ticket: Ticket, threads: TicketThread[], batch: readonly Trigger[], worker = false, tickets: readonly Ticket[] = []) {
  // Drop card preview because the latest report's preview is already shown on the first assignment entry.
  const { preview: _preview, ...card } = ticketCard(ticket, tickets)
  // A follow-up ticket names its source ticket in the card's `followup_of`; `trigger_id` stays the conversation that ticket
  // belongs to, as it does for every ticket.
  return { ...card, trigger_id: ticket.origin.triggerId, ...batch.length ? { batch: batch.map(batchLine) } : {},
    ...worker ? {} : { decision_id: ticket.decisionId }, threads, directory: ticket.execution?.directory,
    scope: ticket.mandate.scope, requested_by: ticket.mandate.actor.id,
    assignments: newestPage(ticket.assignments, 0, ASSIGNMENTS, item => assignmentLine(ticket, item), `ticket/${ticket.id}/assignments`),
    inputs: newestPage(ticket.inputs, 0, INPUTS, input => inputLine(ticket, input, worker), `ticket/${ticket.id}/inputs`),
    assignment: `ticket/${ticket.id}/assignment`, result: `ticket/${ticket.id}/result`, transcript: `ticket/${ticket.id}/transcript` }
}

export function threadCard(thread: Thread, label: string) {
  return { thread: thread.key, label, source: thread.ref.source, tickets: thread.subscriptions,
    ...(thread.evaluating ? { evaluating: { since: thread.evaluating.startedAt, deadline: thread.evaluating.deadline } } : {}),
    pending: thread.pending.length,
    ...(thread.meta.pollError ? { error: preview(String(thread.meta.pollError)) } : {}), ...(thread.meta.url ? { url: thread.meta.url } : {}),
    read: `thread/${thread.key}` }
}
export function decisionCard(decision: Decision) {
  return { decision_id: decision.id, kind: decision.kind, reason: reasonText(decision.reason), strength: decision.strength,
    thread: decision.threadKey,
    trigger_ids: decision.triggerIds, ...(decision.ticketId ? { ticket_id: decision.ticketId } : {}),
    ...(decision.ticketIds?.length ? { ticket_ids: decision.ticketIds } : {}), at: decision.at,
    read: `decision/${decision.id}` }
}
export function decisionDetails(decision: Decision) {
  return { ...decisionCard(decision), ...(decision.mandate ? { mandate: mandateOf(decision.mandate) } : {}),
    ...(decision.audit ? { audit: decision.audit } : {}) }
}
/** Slices text by UTF-16 code units so concatenated pages reconstruct the exact string. */
export function textPage(resource: string, text: string, offset: number, limit: number) {
  const end = Math.min(text.length, offset + limit)
  return { resource, offset, total_chars: text.length, next_offset: end < text.length ? end : null, text: text.slice(offset, end) }
}
export function relatedTickets(tickets: readonly Ticket[]) {
  const order = [...tickets].sort((a, b) => Number(!a.ended) === Number(!b.ended) ? b.createdAt.localeCompare(a.createdAt) : a.ended ? 1 : -1)
  return { related_tickets: order.slice(0, 8).map(ticket => ticketCard(ticket, tickets)), tickets_total: tickets.length }
}
/** 一张候选卡/一次评估里最多列多少张不在本线程的在办工单：够看出「这件事有没有人正在做」，又不把卡片撑成一页清单。 */
export const OPEN_TICKETS = 20
/**
 * 全库在办工单里不在 `known`（本线程工单）的那些，给候选卡与评估上下文（工单 2071a2083）：多单同修一个毛病，一半是
 * 主会话只看得见本线程。这里给 id、标题、状态、scope 预览与执行目录，主会话据此 attach 到在办单，而不是另开一张；
 * 硬碰撞（同 worktree 名、逐字同 scope、同文件集合、换措辞的同一件事）由 `Evals.accept` 拒绝，这里只负责让事实可见。
 */
export function openTicketLines(open: readonly Ticket[], known: readonly Ticket[]) {
  const seen = new Set(known.map(ticket => ticket.id))
  const others = open.filter(ticket => !seen.has(ticket.id))
  if (!others.length) return {}
  const newest = [...others].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  return { open_tickets_total: others.length, open_tickets: newest.slice(0, OPEN_TICKETS).map(ticket => ({ ticket_id: ticket.id, title: ticket.title,
    state: cardState(ticket), scope: preview(ticket.mandate.scope), ...(ticket.execution?.directory ? { directory: ticket.execution.directory } : {}) })),
  // 同一件事已有在办单时的做法：并进那张单，不另开第二张（工单 2071a2083）。放在字段上，不进 next_action 那句话。
  open_tickets_note: 'Same work as an open ticket: attach the message there with orchestrator_route instead of accepting a second ticket.' }
}
