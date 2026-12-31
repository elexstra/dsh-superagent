/**
 * The closing half of `Tickets`: maintenance close, the review verdict and its pre-close, the close guard, formal close,
 * verification and revocation, extracted from `tickets.ts` as a composition delegate (behavior unchanged).
 */
import { UserError } from './errors.ts'
import { checkedAttention } from './attention.ts'
import { DEFAULT_FOLLOWUP_TAGS, followupChain, latestReport, liveTicket, maintenanceTicket, UNTAGGED_FOLLOWUP, verdictOf } from './model.ts'
import type { Follow, FollowupEntry, FollowupVerdict, FollowupVerdictInput, PendingClose, ReopenReason, Ticket, TicketEndBy, TicketOutcome } from './model.ts'
import { designProblem, factsProblem } from './verdicts.ts'
import { isTerminal, settled as boardSettled } from '../swarm/board.ts'
import type { AnchorRequest } from './authority.ts'
import type { EngineOptions } from './part.ts'
import type { DomainEvents, Repositories } from './ports.ts'
import type { Replies } from './replies.ts'

/**
 * 核查兜底的层数：一条链上的条目还没有一手来源（`unverified`）时，超过这个层数就直接按 `invalid` 落库，不再退回 review
 * 补证据。与 `FOLLOWUP_CHAIN_DEPTH` 分开：那个管「这一层开不开」，这里管「未核的条目还要不要退回去核」；绑在同一个数字
 * 上，调开单的层数会顺手改掉核验的行为。取 4，与开单闸放开前的上限一致：库里已有的第 5 层条目照旧落定。
 */
const FOLLOWUP_UNVERIFIED_DEPTH = 4

/** What the closing half reads from and asks of its `Tickets` owner. */
export interface TicketCloseHost {
  readonly repo: Repositories
  readonly options: EngineOptions
  readonly replies: Replies
  now(): string
  require(ticketId: string): Ticket
  emit<K extends keyof DomainEvents>(type: K, data: DomainEvents[K]): void
  followsDone(ticket: Ticket): Follow['closed']
  authorize(ticketId: string, instruction: string, request?: AnchorRequest, toReview?: boolean, reopenReason?: ReopenReason,
    internal?: boolean, by?: 'review' | 'orchestrator' | 'internal'): Ticket
  end(ticketId: string, by: TicketEndBy, outcome: TicketOutcome, at?: string, reason?: string): void
}

/** The review, close, verification and revocation lifecycle of a ticket, owned by `Tickets`. */
export class TicketClose {
  constructor(private readonly deps: TicketCloseHost) {}

  /**
   * Close a maintenance ticket once its repair holds (2026-12-06 主人定案：由 orchestrator 确认流程已维修完成后关闭):
   * `recheck` records what the orchestrator re-ran and saw, so the closure keeps its grounds. Only a repair the agent has
   * reported `ready` closes; a ticket that already ended returns as it is. `followups` records the out-of-scope gaps found
   * along the way, each with its tags: they merge into the ticket's follow-up list, which ordinary follow-up tickets then
   * take up (see `createFollowup`).
   * @throws UserError when the ticket is unknown, is not a maintenance ticket, its repair is not reported ready, or an
   * entry carries no tag, a tag outside the set, or the migration marker.
   */
  closeMaintenance(ticketId: string, recheck: string, followups?: readonly FollowupEntry[]): Ticket {
    const ticket = this.deps.require(ticketId)
    if (!maintenanceTicket(ticket)) throw new UserError('notMaintenance')
    if (ticket.ended) return ticket
    if (latestReport(ticket)?.state !== 'ready') throw new UserError('maintenanceRunning')
    const why = recheck.trim()
    if (!why) throw new UserError('maintenanceRecheck')
    // 关账时顺带记下的跨范围缺口先过标签闸：缺标签、不在集内、用了迁移标记，当场拒收，一个字也不落库。
    const entries = this.tagged(followups ?? [])
    const at = this.deps.now()
    ticket.maintenance = { ...ticket.maintenance!, closed: { at, recheck: why } }
    // 按 trim 后的原文去重合并：已有的条目与标签原样保留，同一条再写一次不覆盖它。
    if (entries.length) {
      ticket.followups = [...ticket.followups ?? []]
      ticket.followupTags = [...ticket.followupTags ?? []]
      for (const entry of entries) {
        if (!ticket.followups.some(text => text.trim() === entry.text)) ticket.followups.push(entry.text)
        if (!ticket.followupTags.some(item => item.text.trim() === entry.text)) ticket.followupTags.push(entry)
      }
    }
    ticket.updatedAt = at
    this.deps.repo.tickets.save(ticket)
    this.deps.end(ticketId, 'orchestrator', 'completed', at, '维修完成：流程修复并经发起方核对')
    return this.deps.require(ticketId)
  }
  /**
   * The review layer's verdict on a ready report: a pass submits the ticket's pre-close (2026-12-20：写 `pendingClose` 并发出
   * `ticket.close_requested`，工单不结束、会话不归档，等 orchestrator 正式关单或退回，见 `close`); a fail resumes it with
   * the reviewer's instruction as the worker's next Input. `followups` on a pass lists the work the review found outside
   * this ticket's mandate, each item with the tags it is filed under, which the ticket records for a follow-up to take up.
   * `question` asks a person instead and must carry `check`: the real-time re-check behind it (see `core/attention.ts`),
   * which rejects an empty check and one that ends in anything but `→ 仍在` or `→ 无阻塞`.
   * @throws UserError when an item carries no tag, one of its tags is outside the tag set, or it uses the migration marker.
   */
  review(ticketId: string, passed: boolean, instruction?: string, followups?: readonly FollowupEntry[], question?: string,
    check?: string, request?: AnchorRequest, by: 'review' | 'orchestrator' | 'internal' = 'internal'): Ticket {
    const ticket = this.deps.require(ticketId)
    if (!liveTicket(ticket)) return ticket
    // 2026-12-06 主人定案（工单 53888c1c）：提问必须带提问时刻的实时核准记录，已失效的阻塞不得递交人工。
    // 校验只此一处，工具 schema 用同一判据早退；已结束的工单本来就不收这个问题，按上面的空操作处理。
    const checked = checkedAttention(check, question)
    // 2026-12-20（工单 ba989c31，主人硬需求）：review 不再替订单决定「转等人工」或中断。遇到无法自解的阻塞或需拍板
    // 的事项，它只标注本轮 review 为 blocked（附一手核实依据）并发事件给 orchestrator；是否转人工、挂起或中断由
    // orchestrator 独占裁决。此前这里直接写 ticket.attention，把整张订单锁进等人状态。
    if (question) {
      // A new blocked question with different wording supersedes the old attention; withdraw it so it can neither
      // stay mounted after the issue is resolved nor hide the new question behind an old one.
      if (ticket.attention && ticket.attention.question.trim() !== question.trim()) {
        const stale = ticket.attention
        delete ticket.attention
        this.deps.replies.withdrawAttention(stale)
        ticket.updatedAt = this.deps.now()
      }
      const at = this.deps.now()
      ticket.reviewState = { state: 'blocked', at, summary: question, ...(checked ? { check: checked } : {}) }
      ticket.updatedAt = at
      this.deps.repo.tickets.save(ticket)
      this.deps.emit('ticket.review_settled', { ticketId, review: 'blocked', summary: question })
      return this.deps.require(ticketId)
    }
    // review 接手即接管注意力：旧的 worker 级 attention 不再有效，它还没发出去的提问也从 outbox 撤回。
    if (ticket.attention) {
      const stale = ticket.attention
      delete ticket.attention
      this.deps.replies.withdrawAttention(stale)
      ticket.updatedAt = this.deps.now()
      this.deps.repo.tickets.save(ticket)
    }
    if (passed) {
      this.assertSwarmSettled(ticketId)
      const outcome = !ticket.follows?.length ? 'completed' : this.deps.followsDone(ticket)?.outcome ?? 'completed'
      if (followups?.length) {
        // 维修单没有 review 层（执行器不为它建 review 会话），review 本不会在维修单上跑；这道守卫是防御，
        // 挡住绕过执行器直接调 core 的调用，不往维修单上写 follow-up 条目。
        if (maintenanceTicket(ticket)) throw new UserError('followupSourceMaintenance')
        // 1、2 条先过闸：缺标签、不在集内、用了迁移标记，都在这里当场拒收，条目一个字也不落库。
        const entries = this.tagged(followups)
        ticket.followups = entries.map(entry => entry.text)
        ticket.followupTags = entries
      }
      // 2026-12-20（工单 ba989c31）：关单权收回 orchestrator。review 通过只提交预结案：工单不写 ended、会话不归档、
      // 最终结案通知也不外发；orchestrator 收到 ticket.review_settled 后正式关单（`close`）或退回续收尾。
      const at = this.deps.now()
      const pending: PendingClose = { at, by, outcome, summary: latestReport(ticket)?.summary?.trim() || ticket.title,
        ...(ticket.followupTags?.length ? { followups: ticket.followupTags } : {}), proposedAt: at }
      // 同一份预结案再交一次不换身份：决策 id 由 proposedAt 组成（notices.ts 的 close-request:<工单>:<proposedAt>），
      // 换掉它，投递层按 messageId 的去重就失效，主会话收到两条一模一样的「review 已交卷」。
      // 2026-12-20 实测：维修单 92dcbc85 与 6827eb25 各交卷两次（门槛打回后 review 又戳一次），通知也各两条。
      // 内容真的变了（结局、摘要、followups 或来源）才算新的预结案，那条决策本来就该重新送达。
      // 来源（by）也算内容：同一份结局从 review 层改成 orchestrator 主会话提交，通知的措辞与接手人都变了，必须重发。
      // 口径：by 缺失的旧记录按 'internal' 归一（与 review 的缺省值一致）；不归一的话 undefined 与 'internal' 永远不相等，
      // 同一份预结案每交一次卷都被当成新的，通知反复重发。
      const closeBy = (by: PendingClose['by'] | undefined) => by ?? 'internal'
      const same = ticket.pendingClose !== undefined
        && closeBy(ticket.pendingClose.by) === closeBy(pending.by)
        && ticket.pendingClose.outcome === pending.outcome
        && ticket.pendingClose.summary === pending.summary
        && JSON.stringify(ticket.pendingClose.followups ?? []) === JSON.stringify(pending.followups ?? [])
      if (same) return this.deps.require(ticketId)
      ticket.pendingClose = pending
      ticket.reviewState = { state: 'completed', at, summary: pending.summary }
      ticket.updatedAt = at
      this.deps.repo.tickets.save(ticket)
      this.deps.emit('ticket.review_settled', { ticketId, review: 'completed', outcome: pending.outcome, summary: pending.summary })
    } else {
      // 退回 worker 继续：review 状态记 reworking，订单本身的生命周期状态不动（不 hold、不中断）。
      ticket.reviewState = { state: 'reworking', at: this.deps.now() }
      this.deps.repo.tickets.save(ticket)
      this.deps.authorize(ticketId, instruction ?? '', request, false, undefined, false, by)
    }
    return this.deps.require(ticketId)
  }
  /**
   * The stamp gate's own last word: a review ended `STAMP_LIMIT` turns without a successful stamp, so nothing waits on it
   * any more. Recorded at ticket level rather than as a worker-style report: in the swarm a review often works on an
   * Assignment that already ended, where `Assignments.report` refuses the report, and a review's own failed report is not
   * relayed to anyone anyway. `blocked` is the state a review records when it cannot decide, so the orchestrator receives
   * the same `ticket.review_settled` decision and decides what happens next.
   */
  reviewGateFailed(ticketId: string, summary: string): Ticket {
    const ticket = this.deps.require(ticketId)
    if (!liveTicket(ticket)) return ticket
    const at = this.deps.now()
    ticket.reviewState = { state: 'blocked', at, summary }
    ticket.updatedAt = at
    this.deps.repo.tickets.save(ticket)
    this.deps.emit('ticket.review_settled', { ticketId, review: 'blocked', summary })
    return this.deps.require(ticketId)
  }
  /**
   * 关单门卫（2026-12-23，工单 2d820e5a）：预结案（`review` 通过）与正式关单（`close`）共用这一条判据。看板还有没做完
   * 的活（`settled` 为假：有卡不是 done/retired，或有卡停在 need）或还有席位正忙时拒收；没有看板、空看板与已结案
   * 的看板放行，普通工单不受影响。事故：05e9bfab 在子卡 doing、席位 busy 时被关成 completed（已 revoked）。
   * 这里只做检查并抛错；拒收记录由 engine 层在 atomic 回滚之后落盘（见 `recordCloseGuardRefusal`），避免记录随回滚丢失。
   * @throws UserError 看板未收束（`swarmNotSettled`），值里点名阻塞的任务卡与席位。
   */
  private assertSwarmSettled(ticketId: string): void {
    const board = this.deps.options.swarmBoard?.(ticketId)
    if (!board || board.finished) return
    const cards = board.taskOrder.flatMap(id => {
      const task = board.tasks[id]
      return task && (!isTerminal(task) || board.unresolvedNeeds.includes(id)) ? [`${task.taskId}(${task.state})`] : []
    })
    const seats = board.seatOrder.filter(id => board.seats[id]?.state === 'busy').map(id => `${id}(busy)`)
    // 卡与席位是两条独立判据：没有卡也没有忙席位（含真正空的看板）才放行，不能因为卡都做完了就忽略还在跑的席位。
    if (!cards.length && !seats.length) return
    // 终态与 need 的口径只认 board.ts 的 `settled`，这里不另写一份。
    if (boardSettled(board) && !seats.length) return
    throw new UserError('swarmNotSettled', { blocking: [...cards, ...seats].join(', ') })
  }

  /**
   * 记录一次关单门卫拒收（2026-12-27，工单 a18b06dd/cd9ef8c3）：由 engine 在 review/close 的 atomic 回滚之后调用，
   * 独立提交，保证拒收事实不随失败事务丢失；只保留最近 5 条。放行路径不调用。
   */
  recordCloseGuardRefusal(ticketId: string, entry: 'review' | 'close', blocking: string): void {
    this.deps.repo.atomic(() => {
      const ticket = this.deps.require(ticketId)
      const at = this.deps.now()
      ticket.closeGuard = [...(ticket.closeGuard ?? []), { at, entry, blocking, code: 'swarmNotSettled' as const }].slice(-5)
      this.deps.repo.tickets.save(ticket)
    })
  }

  /**
   * The orchestrator's formal close of a review's pre-close (2026-12-20，工单 ba989c31）：只有这里才真正 `end` 工单、外发
   * 最终结案通知并触发会话归档。`outcome` 缺省用预结案记下的结局，`reason` 缺省不写（摘要留在预结案的记录里）。工单已结束则原样返回；
   * 没有预结案、或已注销的单拒绝（review 尚未交卷时没有可关的东西）。
   * @throws UserError 工单不存在、没有预结案，或已注销。
   */
  close(ticketId: string, outcome?: TicketOutcome, reason?: string): Ticket {
    const ticket = this.deps.require(ticketId)
    if (ticket.revoked) throw new UserError('ticketRevoked')
    const pending = ticket.pendingClose
    if (!pending) {
      if (ticket.ended) return ticket
      throw new UserError('notPendingClose')
    }
    this.assertSwarmSettled(ticketId)
    const summary = reason?.trim()
    delete ticket.pendingClose
    this.deps.repo.tickets.save(ticket)
    this.deps.end(ticketId, 'orchestrator', outcome ?? pending.outcome, pending.at, summary)
    // 最终结案通知只随正式关单外发：review 交卷时它既不发，也不归档（见 `review`）。
    for (const message of this.deps.options.reviewEndNotices?.(this.deps.require(ticketId)) ?? []) this.deps.options.outbox.send(message)
    return this.deps.require(ticketId)
  }
  /**
   * 每条 follow-up 归档用的标签（2026-12-12 主人定稿第 1、2、10 条）：每条至少一个；每个标签必须正是设置里那份标签集
   * 中的一个，逐字相等（不做大小写折叠，也不按近似合并）；`未分类` 是迁移标记，新条目不许用。空白的条目直接丢掉，
   * 与 `followups` 里那一行逐字对得上才成条目。
   * @throws UserError 条目没有标签（`followupTagMissing`）、标签不在集内（`followupTagUnknown`，并把当前集合回给调用方）、
   * 或者用了迁移标记（`followupTagReserved`）。
   */
  private tagged(followups: readonly FollowupEntry[]): FollowupEntry[] {
    const set = this.deps.options.followupTags?.() ?? DEFAULT_FOLLOWUP_TAGS
    return followups.flatMap(entry => {
      const text = entry.text.trim()
      if (!text) return []
      const tags = [...new Set(entry.tags.map(tag => tag.trim()).filter(Boolean))]
      if (!tags.length) throw new UserError('followupTagMissing', { item: text.slice(0, 120) })
      for (const tag of tags) {
        if (tag === UNTAGGED_FOLLOWUP) throw new UserError('followupTagReserved', { marker: tag, tags: set.join('、'), item: text.slice(0, 120) })
        if (!set.includes(tag)) throw new UserError('followupTagUnknown', { tag, tags: set.join('、') })
      }
      return [{ text, tags }]
    })
  }
  /**
   * 主会话对一张单所列 follow-up 的核查（2026-12-07 主人定案：orchestrator 负责单据层面的调度而不负责工作，follow-up
   * 是建单入口，所以每条 follow-up 进池前必须核过）。四个结论各管一件事：`confirmed` 进池等建单；`rejected`（断言点名的
   * 实体或现象读不到）、`invalid`（现象为真但是设计本意，`design` 必须指出依据的路径与行）、`unverified`（还没有一手
   * 来源）都不进池，条目留在源单上可复核。链已到 `FOLLOWUP_UNVERIFIED_DEPTH` 时 `unverified` 不再退给 review：退回
   * 只会多开一层，于是直接按 `invalid` 落库，理由里写明层数。
   * 不判 review 的结论、不重开 review：核的是建单需求，不是交付物。同一张单可以分批核，已终判的条目不能再判。
   * @throws UserError 工单不存在、尚未结束、所报条目不属于这张单的 follow-up、条目已终判，或 facts/design 缺依据。
   */
  verify(ticketId: string, verdicts: readonly FollowupVerdictInput[]): Ticket {
    const ticket = this.deps.require(ticketId)
    // 2026-12-20：预结案的单也欠这步核验——orchestrator 在正式关单前逐条裁决 followups（见 `PendingClose`）。
    if (!ticket.ended && !ticket.pendingClose) throw new UserError('notVerifiable')
    const at = this.deps.now()
    const known = new Set((ticket.followups ?? []).map(text => text.trim()))
    const all = this.deps.repo.tickets.list()
    const depth = followupChain(ticket, all).depth + 1
    const recorded: FollowupVerdict[] = []
    for (const verdict of verdicts) {
      const items = [...new Set(verdict.items.map(text => text.trim()).filter(Boolean))]
      if (!items.length) throw new UserError('noFollowups')
      for (const item of items) {
        if (!known.has(item)) throw new UserError('followupUnknown', { item: item.slice(0, 120) })
        if (verdictOf(ticket, item)) throw new UserError('verificationSettled')
      }
      const facts = factsProblem(verdict.facts)
      if (facts) throw new UserError('verdictFacts', { why: facts })
      let state = verdict.state
      let reason = verdict.reason.trim()
      if (state === 'invalid') {
        const design = verdict.design ? designProblem(verdict.design) : 'An invalid demand needs the design ground it contradicts: `path:line` and the words read there'
        if (design) throw new UserError('verdictDesign', { why: design })
      }
      // 未核不再退：链已满层时退回去只是多开一层，按无效落库并把层数写进理由（主人定的「unverified 超层数直接杀」）。
      // 层数用核查自己的上限（`FOLLOWUP_UNVERIFIED_DEPTH`），不跟开单闸走：开单闸只到两代以后，新链根本到不了这里，
      // 这条兜底只对库里已有的旧记录生效。
      if (state === 'unverified' && depth > FOLLOWUP_UNVERIFIED_DEPTH) {
        state = 'invalid'
        reason = `${reason}（链已到第 ${depth} 层，未核的不再退回 review）`
      }
      recorded.push({ at, state, facts: verdict.facts.trim(), reason,
        ...verdict.design?.trim() ? { design: verdict.design.trim() } : {}, items })
    }
    ticket.followupVerdicts = [...ticket.followupVerdicts ?? [], ...recorded]
    ticket.updatedAt = at
    this.deps.repo.tickets.save(ticket)
    this.deps.emit('ticket.verified', { ticketId })
    return this.deps.require(ticketId)
  }
  /**
   * 注销一张已结束的工单（2026-12-06 主人定案：注销过期或与新通过工单矛盾的旧工单）：保留全部流程记录，不再核对它的
   * 证据链，降级为历史参考记录。人停止的工单不可注销（那是人的决定，不是过期）；仍在办的工单没有完结可注销。
   * `supersededBy` 是与新单矛盾时的对手：那张单必须已结束且核验通过，否则这次注销没有成立的依据；重复调用返回原记录。
   * 注销清掉还在等的核验请求：记录不再欠这一步。
   * @throws UserError 工单不存在、尚未结束、由人结束、reason 为空，或 `supersededBy` 未通过核验。
   */
  revoke(ticketId: string, reason: string, supersededBy?: string): Ticket {
    const ticket = this.deps.require(ticketId)
    if (ticket.revoked) return ticket
    const why = reason.trim()
    if (!why) throw new UserError('revokeReason')
    if (!ticket.ended) throw new UserError('revokeOpen')
    if (ticket.ended.by === 'human') throw new UserError('revokeStopped')
    if (supersededBy) {
      const newer = this.deps.repo.tickets.get(supersededBy)
      if (!newer) throw new UserError('unknownTicket')
      if (supersededBy === ticketId) throw new UserError('revokeSuperseder')
      if (!newer.ended || newer.verification?.state === 'rejected') throw new UserError('revokeSuperseder')
    }
    const at = this.deps.now()
    ticket.revoked = { at, reason: why, ...(supersededBy ? { supersededBy } : {}) }
    if (ticket.verification?.state === 'pending') delete ticket.verification
    ticket.updatedAt = at
    this.deps.repo.tickets.save(ticket)
    this.deps.emit('ticket.revoked', { ticketId })
    return this.deps.require(ticketId)
  }
}
