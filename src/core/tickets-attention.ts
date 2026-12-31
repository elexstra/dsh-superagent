/**
 * The attention lifecycle for `Tickets`: a person's question on a ticket, its re-asks, its settlement and the legacy
 * cleanup, extracted from `tickets.ts` as a composition delegate (behavior unchanged).
 */
import { key } from './ids.ts'
import { UserError } from './errors.ts'
import { liveTicket } from './model.ts'
import type { Ticket } from './model.ts'
import type { DomainEvents, Repositories } from './ports.ts'
import type { Replies } from './replies.ts'

/**
 * How long a question for a person waits for an answer before review asks again: a full day from the last ask (not local
 * midnight), and then a day at a time while it stays unanswered (see `TicketAttention.attentionDue`).
 */
const ATTENTION_REASK_MS = 24 * 60 * 60 * 1000

/** What the attention lifecycle reads from and asks of its `Tickets` owner. */
export interface TicketAttentionHost {
  readonly repo: Repositories
  readonly replies: Replies
  now(): string
  require(ticketId: string): Ticket
  emit<K extends keyof DomainEvents>(type: K, data: DomainEvents[K]): void
}

/** The attention lifecycle of open tickets, owned by `Tickets`. */
export class TicketAttention {
  constructor(private readonly deps: TicketAttentionHost) {}

  /**
   * A review layer that cannot be reached asks a person instead: the ticket carries the question until a review pass or a
   * person ends it, so work waiting for a verdict never stalls silently.
   * 不受取证的提问门（`checkedAttention`）限制：这里没有 review 在场可核准，问题本身说的是「review 会话起不来」这一
   * 刚刚发生的当前事实，不是从旧报告搬来的阻塞判断，所以没有 `check` 可写（2026-12-06 工单 53888c1c 的例外）。
   */
  askPerson(ticketId: string, question: string): void {
    const ticket = this.deps.repo.tickets.get(ticketId)
    if (!ticket || ticket.ended || ticket.attention) return
    this.raise(ticket, question)
  }
  /**
   * The orchestrator decides that a person must answer the question a review's blocked round recorded (2026-12-21): the
   * question becomes the ticket's attention, word for word and with the check review did, so the person's answer returns to
   * review (see `ReviewState`). An attention already raised stays: one ticket asks one person one question at a time.
   * @throws UserError when the ticket is unknown, has ended, or carries no blocked review question.
   */
  raiseAttention(ticketId: string): Ticket {
    const ticket = this.deps.require(ticketId)
    if (!liveTicket(ticket)) throw new UserError('ticketEnded')
    if (ticket.attention) return ticket
    const state = ticket.reviewState
    const question = state?.state === 'blocked' ? state.summary?.trim() : undefined
    if (!question) throw new UserError('notBlocked')
    this.raise(ticket, question, state?.check ? { text: state.check, at: state.at } : undefined)
    return this.deps.require(ticketId)
  }
  /** Record a question for a person on its ticket and announce it: the one place attention is written. */
  private raise(ticket: Ticket, question: string, check?: { text: string; at: string }): void {
    const at = this.deps.now()
    ticket.attention = { id: key('attention', ticket.id, question, at), question, askedAt: at, lastAskedAt: at, askCount: 1,
      ...check ? { check: check.text, checkedAt: check.at } : {} }
    ticket.updatedAt = at
    this.deps.repo.tickets.save(ticket)
    this.deps.emit('ticket.attention', { ticketId: ticket.id, question, at })
  }
  /**
   * Ask an open ticket's unanswered question again once a full day passed since it last went out (see `ATTENTION_REASK_MS`):
   * a person may have missed the first delivery or been away, and a ticket that waits for an answer must not wait forever.
   * At most one re-ask per ticket and pass, the next a day later; the stored times decide after a restart, so a stop of
   * several days asks once rather than once per missed day. A question whose reply still waits in the outbox, or one a
   * person's message already answered while review has not read it, is not asked again. A question review replaced or
   * cleared, and one whose ticket ended or stopped, is gone from the ticket and is not asked again.
   */
  attentionDue(): void {
    const now = this.deps.now()
    for (const ticket of this.deps.repo.tickets.open()) {
      const question = ticket.attention
      if (!question) continue
      const asked = this.asked(ticket)
      // An older record names no times, or ones that do not parse: write the times it is read as once, so a time read as
      // "now" does not become now again on every pass and the next ask can fall due a day later.
      if (question.askedAt !== asked.askedAt || question.lastAskedAt !== asked.lastAskedAt || question.askCount !== asked.askCount) {
        ticket.attention = { ...question, askedAt: asked.askedAt, lastAskedAt: asked.lastAskedAt, askCount: asked.askCount }
        this.deps.repo.tickets.save(ticket)
      }
      if (Date.parse(now) - Date.parse(asked.lastAskedAt) < ATTENTION_REASK_MS) continue
      // The person has not received even the last ask yet: asking again would queue a second copy of the same question.
      if (this.deps.replies.attentionPending(question)) continue
      // A person's message came after that ask; review has it and may turn it into the answer, so asking again is premature.
      if (this.answeredSince(ticket, asked.lastAskedAt)) continue
      ticket.attention = { ...question, askedAt: asked.askedAt, lastAskedAt: now, askCount: asked.askCount + 1 }
      ticket.updatedAt = now
      this.deps.repo.tickets.save(ticket)
      this.deps.emit('ticket.attention', { ticketId: ticket.id, question: question.question, at: now, ask: asked.askCount + 1 })
    }
  }
  /**
   * A question's first and latest ask time and its count. A record written before those fields existed falls back to when
   * the ticket last changed, and a time that does not parse is read as now, so no old record makes the question due on
   * every pass.
   */
  private asked(ticket: Ticket): { askedAt: string; lastAskedAt: string; askCount: number } {
    const question = ticket.attention!
    const now = this.deps.now()
    const time = (value: string | undefined, fallback: string): string => value === undefined ? fallback
      : Number.isFinite(Date.parse(value)) ? value : now
    const askedAt = time(question.askedAt, time(ticket.updatedAt, now))
    const count = question.askCount
    return { askedAt, lastAskedAt: time(question.lastAskedAt, askedAt),
      askCount: count !== undefined && Number.isInteger(count) && count > 0 ? count : 1 }
  }
  /**
   * Whether a person's message reached the ticket after `at`: review has it and may turn it into the answer to the open
   * question, so the question is not asked again until review has read it.
   */
  private answeredSince(ticket: Ticket, at: string): boolean {
    const since = Date.parse(at)
    return ticket.inputs.some(input => input.kind === 'trigger' && (input.human || input.owner) && !input.context && Date.parse(input.at) > since)
  }
  /**
   * Validates the ticket's current attention and clears it when its contract settles. The contract's reply Trigger is
   * the front hall's non-human assistant reply, bound by the Runtime at the end of the turn; no human message is needed
   * to consume the question. A mismatch is refused so a stale contract never clears a newer question.
   */
  settleAttention(ticketId: string, attentionId: string): Ticket {
    const ticket = this.deps.require(ticketId)
    if (!liveTicket(ticket)) throw new UserError('ticketEnded')
    const attention = ticket.attention
    if (!attention || attention.id !== attentionId) throw new UserError('notAttention')
    delete ticket.attention
    this.deps.replies.withdrawAttention(attention)
    ticket.updatedAt = this.deps.now()
    this.deps.repo.tickets.save(ticket)
    return this.deps.require(ticketId)
  }
  /**
   * Clear a legacy attention that a later blocked review round already superseded: the review recorded its blocked
   * state after the question was asked, and its question differs (a re-report of the same question keeps the live
   * attention). Withdraw the stale ask, leave updatedAt alone since no work happened, and return the cleared ticket
   * ids. Idempotent: a cleared attention is never seen again.
   */
  settleStaleAttention(): string[] {
    const cleared: string[] = []
    for (const ticket of this.deps.repo.tickets.open()) {
      const attention = ticket.attention
      const blocked = ticket.reviewState?.state === 'blocked' ? ticket.reviewState : undefined
      if (!attention || !attention.askedAt || !blocked) continue
      const blockedAt = Date.parse(blocked.at)
      const askedAt = Date.parse(attention.askedAt)
      if (!Number.isFinite(blockedAt) || !Number.isFinite(askedAt) || blockedAt <= askedAt) continue
      if ((blocked.summary ?? '').trim() === attention.question.trim()) continue
      delete ticket.attention
      this.deps.replies.withdrawAttention(attention)
      this.deps.repo.tickets.save(ticket)
      cleared.push(ticket.id)
    }
    return cleared
  }
  /**
   * Re-emit the blocked review verdict for a ticket that is stuck (blocked, no hold, no attention): the orchestrator's
   * intake may have missed the original `ticket.review_settled`, so this gives it one more decision to act on. Idempotent
   * in effect only by the caller's throttle; it does not change state.
   * @returns whether the event was emitted.
   */
  resubmitReviewSettled(ticketId: string): boolean {
    const ticket = this.deps.repo.tickets.get(ticketId)
    if (!ticket || !liveTicket(ticket) || ticket.hold || ticket.attention || ticket.reviewState?.state !== 'blocked') return false
    // A fresh resubmit time makes a fresh decision id / message id: the previous decision's delivery record and DSH's
    // message history would otherwise swallow every later retry of the same unchanged blocked round.
    ticket.reviewState = { ...ticket.reviewState, resubmitAt: this.deps.now() }
    this.deps.repo.tickets.save(ticket)
    this.deps.emit('ticket.review_settled', { ticketId, review: 'blocked', summary: ticket.reviewState.summary ?? ticket.title })
    return true
  }
}
