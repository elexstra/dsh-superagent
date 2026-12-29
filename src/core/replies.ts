/** The Engine's messages to Channels, each by the rule that allows it. */
import { key } from './ids.ts'
import { internalChannel, publicChannel } from './channels.ts'
import { UserError } from './errors.ts'
import { latestAssignment, liveTicket, person, ticketOutcome } from './model.ts'
import type { Attention, ChannelRef, Ticket, Trigger } from './model.ts'
import type { ReplyStatus } from './ports.ts'
import { EnginePart } from './part.ts'

/**
 * The outbox id of the ask a question is on: the first ask keeps the id earlier versions queued it under, and each re-ask
 * has its own, so the source conversation gets a new message instead of the duplicate the earlier ask already queued.
 */
const askId = (attention: Attention): string => {
  const count = attention.askCount ?? 1
  return count > 1 ? key('attention-reply', attention.id, String(count)) : key('attention-reply', attention.id)
}

/**
 * A message for a Channel, by purpose: an Executor's acknowledgement of a person's request it works on, the answer to a
 * person's question once the worker reported it, the result of a ticket that is `ready`, `completed`, `merged`, or `dropped`,
 * the ticket's current `question` for a person (`attention`), which only the review layer raises and the orchestrator may
 * only relay, or what a follow-up layer the chain depth keeps from opening says back to the conversation its chain started
 * in (`followup`, 2026-12-12 主人定稿第 6 条). When `ticketId` is omitted, the ticket that `triggerId` reached is used.
 */
export type ReplyRequest =
  | { purpose: 'acknowledgement'; ticketId: string; triggerId: string; text: string }
  | { purpose: 'answer' | 'result' | 'attention' | 'followup'; ticketId?: string; triggerId?: string; question?: string; text: string }
/** A queued message: its id, whether it went out, and whether an earlier request had queued it already. */
export interface Reply { id: string; status: ReplyStatus; reused: boolean; reason?: 'contractBusDuplicate' }

/**
 * Replies writes the Engine's messages to Channels through the Outbox port: an acknowledgement, the answer to a person's
 * question, a ticket's result, and its question for a person, each only when its rule allows it, under a deterministic id
 * that keeps each message from going out twice (idempotent); a re-ask is a new message and has an id of its own. The Engine
 * routes `reply` here; Tickets asks it for the acknowledgement an accept carries, and for what a question's ask holds in the
 * outbox as it re-asks or withdraws one.
 */
export class Replies extends EnginePart {
  /**
   * Queue a message for the Channel its purpose names: an acknowledgement or an answer goes where that person's message was
   * written, attention where the message that raised the question was (or to the ticket's starting conversation), and a
   * result to the conversation where the ticket started (`result` is allowed only for a ticket in `ready`, `completed`,
   * `merged`, or `dropped`). Attention carries only the ticket's stored question, which review raised. Each message is queued
   * at most once (idempotent). An acknowledgement, even one already queued, records that the ticket's worker took the message up.
   * @throws UserError when the ticket or trigger is unknown or the purpose's rule refuses it, such as attention for a ticket
   * whose review asked no question, or a result of a ticket that is not ready, completed, merged, or dropped.
   */
  reply(request: ReplyRequest): Reply {
    return request.purpose === 'acknowledgement' ? this.acknowledge(request) : this.answer(request)
  }
  /**
   * Queue the acknowledgement an accept carries where the message that started the ticket was written, if it has a Channel
   * and a person wrote it (the owner Session's reply counts: `person`). It reports that the chain opened, which is lifecycle status (`lifecycle`), not an answer — and so
   * does the worker's own acknowledgement of the same request (`acknowledge`): a conversation the person reads the chain in
   * gets the decisions, not the chain's start or end (2026-12-05). A public GitHub conversation gets no acknowledgement:
   * it is a receipt of the workflow's own start, and the repository's audience is not part of it (`publicChannel`).
   */
  acknowledgeAccepted(ticketId: string, trigger: Trigger, text: string): void {
    if (trigger.channel && person(trigger) && !publicChannel(trigger.channel)) this.options.outbox.send({ id: key('ack', trigger.id), channel: trigger.channel, text, kind: 'acknowledgement', purpose: 'acknowledgement', ticketId, lifecycle: true })
  }
  /** Withdraw the ask a ticket's question for a person is on from the outbox, unless it went out already. */
  withdrawAttention(attention: Attention): void { this.options.outbox.withdraw(askId(attention)) }
  /** Whether the question's latest ask still waits in the outbox: asking again before it goes out would queue a duplicate. */
  attentionPending(attention: Attention): boolean { return this.options.outbox.status(askId(attention)) === 'pending' }
  private acknowledge(request: Extract<ReplyRequest, { purpose: 'acknowledgement' }>): Reply {
    const ticket = this.require(request.ticketId)
    if (!liveTicket(ticket)) throw new UserError('ackEnded')
    const trigger = this.repo.triggers.get(request.triggerId)
    if (!trigger) throw new UserError('unknownTrigger')
    // Context-only threads are read-only and cannot receive acknowledgements.
    if (!this.reaches(ticket, trigger, false)) throw new UserError('notReached')
    if (!trigger.channel) throw new UserError('ackNoChannel')
    const id = key('ack', trigger.id)
    const existing = this.options.outbox.status(id)
    if (!existing && !person(trigger)) throw new UserError('ackNotPerson')
    // Preserve the automatic or first queued acknowledgement. The worker's report that the chain opened is lifecycle status
    // like the automatic one, so a main conversation gets neither and a Source's own conversation still gets both (see Outbox).
    // A public GitHub conversation gets neither: the receipt stays unsent, the message is still taken up below, and the
    // returned status is `dropped` rather than undefined (no receipt will ever exist for it).
    if (!existing && !publicChannel(trigger.channel)) this.options.outbox.send({ id, channel: trigger.channel, text: request.text, kind: 'acknowledgement', purpose: 'acknowledgement', ticketId: ticket.id, lifecycle: true })
    this.takeUp(ticket.id, trigger.id)
    // 源头丢弃的回执（目标是主会话，Outbox 没入队，也没有 receipt）如果报 pending，工具就会永远等一条不会发生的投递；
    // 报 dropped 才是它的实际结局，任何路径都不再有 undefined（2026-12-02 的 lossless 问题与 12-05 的丢弃走这一处）。
    return { id, status: this.options.outbox.status(id) ?? 'dropped', reused: existing !== undefined }
  }
  private answer(request: Exclude<ReplyRequest, { purpose: 'acknowledgement' }>): Reply {
    const trigger = request.triggerId ? this.repo.triggers.get(request.triggerId) : undefined
    if (request.triggerId && !trigger) throw new UserError('unknownTrigger')
    const ticket = request.ticketId ? this.require(request.ticketId)
      : trigger ? this.repo.tickets.list().find(item => this.reaches(item, trigger)) : undefined
    if (request.purpose === 'result') {
      const outcome = ticket && ticketOutcome(ticket)
      const reported = !!ticket && liveTicket(ticket) && latestAssignment(ticket)?.report?.state === 'ready'
      const ready = outcome === 'merged' || outcome === 'completed' || outcome === 'dropped' || reported
      if (!ticket || !ready) throw new UserError('notReady')
    }
    const attention = request.purpose === 'attention' ? ticket?.attention : undefined
    // 2026-11-24 主人定稿：只有 review 能上报人工问题，orchestrator 只能逐字转达。工单没有当前 attention 就没有可发的
    // 问题——决定权留在 review，这里不替它编一个问题；有问题时也须逐字一致，免得人照着改过的措辞作答。
    if (request.purpose === 'attention' && (!attention || attention.question !== request.question)) {
      throw new UserError('notAttention')
    }
    if (request.purpose === 'answer' && !(trigger && person(trigger))) throw new UserError('notQuestion')
    // 2026-12-12 主人定稿第 6 条：被链深闸住的普通 follow-up 不开单，主会话用它把话发回这条链最初的 trigger 所在会话。
    // 门禁写死为「工单已结束 且 这一层被闸住」：`Tickets.createFollowup` 命中闸门时把 `followupNeedsReply` 记在源单上，
    // 没有这条记录的工单没有可发回的层，别的用途也不假借这条路。
    // 2026-12-24（工单 3ad2c09d）：这一层已写成 `followup_tail` 契约由契约总线直达前厅信箱；目标若是前厅主会话且契约在，
    // 下面那道硬闸直接落 `dropped`/`contractBusDuplicate`，只有非前厅的来源会话（飞书、独立会话）才从这里发出去。
    if (request.purpose === 'followup' && (!ticket?.ended || !ticket.followupNeedsReply)) throw new UserError('followupReplyUngated')
    const id = attention ? askId(attention) : key('reply', trigger?.id ?? ticket?.id ?? '', request.text)
    const existing = this.options.outbox.status(id)
    const ready = !ticket || !trigger || ticket.answers?.includes(trigger.id)
    if (request.purpose === 'answer' && !ready && !existing) throw new UserError('noAnswer')
    const asker = attention?.triggerId ? this.repo.triggers.get(attention.triggerId) : undefined
    // 来源会话是这条链最初的 trigger 所在会话：`source` 按 `origin.triggerId` 取记录，而 follow-up 工单的 `origin.triggerId`
    // 是建单时从源单继承下来的（`Tickets.openFollowup`），所以链上每一张单都指回同一个起点，聚合单也一样。
    const channel = request.purpose === 'answer' ? trigger!.channel
      // 对内请示（attention）与超层尾巴（followup）不得落到公开 GitHub：链根来自公开仓库时，`asker.channel` 与
      // `sourceChannel` 都指回那个公开会话，这里改投内部会话（工单自己的 session 渠道，否则主会话），见 `internalChannel`。
      // 契约来源的工单 `channels` 为空、来源 trigger 也没有 channel，同样经 `internalChannel` 回落到主会话。
      // 回答人的问题（answer）不在此列：它回到人问的地方。
      : request.purpose === 'followup' ? internalChannel(ticket && this.sourceChannel(ticket), ticket, this.options.mainChannel?.())
      : internalChannel(asker?.channel ?? (ticket ? this.sourceChannel(ticket) : undefined), ticket, this.options.mainChannel?.())
    if (!channel) throw new UserError('noChannel')
    // followup_tail and attention are surfaced to the front hall through the contract bus. Re-sending the same plain
    // text to a front main session duplicates it; gate on an existing contract (any status). A later fresh attention on
    // the same ticket has a new attention id, so it is not masked by an older contract. Non-front channels still
    // receive the plain-text reply.
    if (ticket && (request.purpose === 'followup' || request.purpose === 'attention')
      && this.frontContractDuplicate(ticket.id, channel, request.purpose, attention?.id)) {
      return { id, status: 'dropped', reused: existing !== undefined, reason: 'contractBusDuplicate' }
    }
    // 结案的 `result` 回执报的是这条链的终点，不是回答人的问题：它和开单回执一样是链条状态（`lifecycle`），目标是主会话时
    // 由 Outbox 在源头丢弃；`answer` 不带这个标记，照旧送达（2026-12-05）。
    this.options.outbox.send({ id, channel, text: request.text, kind: 'reply', purpose: request.purpose, ...ticket ? { ticketId: ticket.id } : {},
      ...attention ? { attentionId: attention.id } : {},
      ...request.purpose === 'result' ? { lifecycle: true } : {} })
    if (request.purpose === 'answer' && ticket && trigger && ticket.answers?.includes(trigger.id)) {
      ticket.answers = ticket.answers.filter(item => item !== trigger.id)
      this.repo.tickets.save(ticket)
    }
    // 源头丢弃的消息没有 receipt（见 Outbox.send）：`answer` 与前厅外的 `attention` 正常入队，报 `pending`；`result` 的目标是主会话时
    // 就是这种丢弃，报 `dropped` 才是它的实际结局，工具也不会等一条不会发生的投递。
    return { id, status: this.options.outbox.status(id) ?? (request.purpose === 'result' ? 'dropped' : 'pending'), reused: existing !== undefined }
  }
  /** Whether this reply would duplicate a contract the front main session already has on the bus. */
  private frontContractDuplicate(ticketId: string, channel: ChannelRef, purpose: 'followup' | 'attention', attentionId?: string): boolean {
    if (channel.source !== 'session') return false
    const session = channel.address.sessionId
    if (session === undefined) return false
    if (!this.options.mainConversations().has(session)) return false
    if (purpose === 'followup') return this.options.hasContract?.(ticketId, 'followup_tail') ?? false
    return !!attentionId && (this.options.hasContract?.(ticketId, 'attention', attentionId) ?? false)
  }
  /** The conversation a ticket started in: its origin Trigger's Channel, else its first Channel. */
  private sourceChannel(ticket: Ticket): ChannelRef | undefined { return this.source(ticket)?.channel ?? ticket.channels[0] }
}
