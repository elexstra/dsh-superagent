/** Tickets: their lifecycle from an accept to their end, their Subscriptions and their Inputs. */
import { key } from './ids.ts'
import { UserError } from './errors.ts'
import { checkedAttention } from './attention.ts'
import { aggregateKeyOf, DEFAULT_FOLLOWUP_TAGS, FOLLOWUP_SOURCE_AGGREGATE_SIZE, FOLLOWUP_TAG_AGGREGATE_SIZE, followupChain, followupGroups,
  followupSourceGroups, HOLD_EXTERNAL_RECHECK_MS, latestAssignment, latestReport, liveMaintenance, liveTicket, MAINTENANCE_OCCURRENCES, maintenanceTicket, person, readUntil,
  runningAssignment, scopeItems, settled, threadKey, tookUp, UNTAGGED_FOLLOWUP, unclaimedFollowups, unjudgedFollowups, verdictOf, waitsForPerson } from './model.ts'
import { designProblem, factsProblem } from './verdicts.ts'
import { REASONS } from './reasons.ts'
import { anchorOf, authorityInput, humanClaim, type AnchorRequest } from './authority.ts'
import type { Assignment, ChannelRef, Evaluation, Follow, FollowupEntry, FollowupGroup, FollowupNeedsReply, FollowupPoolItem, FollowupSourceGroup,
  FollowupVerdict, FollowupVerdictInput, HoldRequest, MaintenanceProblem, Mandate, MandateBasis, PendingClose, PolicyEffect, ReopenReason, ThreadRef, Ticket, TicketEndBy, TicketInput,
  TicketOutcome, Trigger, TriggerDisposition } from './model.ts'
import type { AssessmentOutcome } from './ports.ts'
import { EnginePart, type EngineOptions } from './part.ts'
import { publicChannel } from './channels.ts'
import type { Replies } from './replies.ts'
import { canRetry, holdCovers, ticketIdMatches } from './stage.ts'
import { isTerminal, settled as boardSettled } from '../swarm/board.ts'

const sameChannel = (a: ChannelRef, b: ChannelRef): boolean => JSON.stringify(a) === JSON.stringify(b)
/** A list of follow-ups as the numbered lines an Input carries it in. */
const numberedList = (items: readonly string[]): string => items.map((text, index) => `${index + 1}. ${text}`).join('\n')
/** Whether an Input is a message no person wrote, such as CI's, a bot's, or the main Session's note; the owner Session's reply counts as a person's (`person`). */
export const automatic = (input: TicketInput | undefined): boolean => input?.kind === 'note' || (input?.kind === 'trigger' && !person(input))
/**
 * Whether a ticket's worker read a Trigger Input before `until`, its latest report or turn end: its Session took the message
 * into a step before then. One delivered before reads were recorded counts as read once it reached the worker by then.
 */
const readBefore = (input: Extract<TicketInput, { kind: 'trigger' }>, until: string): boolean => input.readAt === undefined
  ? (input.deliveredAt && input.deliveredAt > input.at ? input.deliveredAt : input.at) <= until : !!input.readAt && input.readAt < until
const STATUS_REQUEST = 'Report the current ticket status with orchestrator_report. This is a status-only request: do not resume implementation or perform external actions.'
/**
 * How long a question for a person waits for an answer before review asks again: a full day from the last ask (not local
 * midnight), and then a day at a time while it stays unanswered (see `Tickets.attentionDue`).
 */
const ATTENTION_REASK_MS = 24 * 60 * 60 * 1000
/**
 * 一条 followup 链允许自己往下走的层数，根算 0（见 `followupChain`），2026-12-12 主人定稿第 6 条：手工开单到了这一层
 * 之上就不再开单、也不留 hold——`createFollowup` 返回 `FollowupNeedsReply`，条目留在池里；这一层随即写成
 * `followup_tail` 契约、由契约总线直达前厅信箱（禁止再经 `orchestrator_reply` 向前厅发同一层纯文本）。理由不再能放行
 * 这一层（同一条定案
 * 把 reason 的自签拔掉）：链要继续只有两条不走这个工具的路——来源会话把信息变成 trigger 经 route accept 另开一张 root 层
 * 的新单，ask 的回复同样作为 trigger 回来。聚合单不受这里限制（第 5 条，见 `aggregateFollowups`）。
 */
const FOLLOWUP_CHAIN_DEPTH = 2
/**
 * 核查兜底的层数：一条链上的条目还没有一手来源（`unverified`）时，超过这个层数就直接按 `invalid` 落库，不再退回 review
 * 补证据。与 `FOLLOWUP_CHAIN_DEPTH` 分开：那个管「这一层开不开」，这里管「未核的条目还要不要退回去核」；绑在同一个数字
 * 上，调开单的层数会顺手改掉核验的行为。取 4，与开单闸放开前的上限一致：库里已有的第 5 层条目照旧落定。
 */
const FOLLOWUP_UNVERIFIED_DEPTH = 4
/** The maintenance worktree name's fixed first word, and the longest name the Executor's WorktreeNameSchema takes. */
const MAINTENANCE_WORKTREE = 'maintenance', WORKTREE_NAME_LIMIT = 32
/**
 * The worktree name a maintenance ticket's directory takes: `maintenance` plus the error class as up to three kebab words,
 * since the Executor validates a directory name as 1–4 short English words (at most 32 characters) and the class may
 * arrive in any script. A class that does not fit whole keeps its leading words and ends with a digest of the complete
 * code instead, so two classes that read alike (`session.*` all used to start `maintenance-maintenance-probe-session`)
 * still get different directories; the digest's six hex characters leave thirteen for those leading words.
 * 导出给 tests/maintenance.spec.ts 钉名字形状（同 STAMP_TOOLS 的先例）。
 */
export const maintenanceWorktree = (code: string): string => {
  const words = code.toLowerCase().replace(/[^a-z0-9]+/g, '-').split('-').filter(Boolean)
  // 名字本身已以 maintenance 开头，错误码的第一段再写一遍只是重复。
  if (words[0] === MAINTENANCE_WORKTREE) words.shift()
  const digest = key(code).slice(0, 6)
  if (!words.length) return [MAINTENANCE_WORKTREE, 'code', digest].join('-')
  const whole = [MAINTENANCE_WORKTREE, ...words.slice(0, 3)].join('-')
  if (words.length <= 3 && whole.length <= WORKTREE_NAME_LIMIT) return whole
  // 截断：前导词最多两个（加摘要仍不超过 WorktreeNameSchema 的四个词），最后一个词由完整 code 决定。
  const room = WORKTREE_NAME_LIMIT - MAINTENANCE_WORKTREE.length - 1 - 1 - digest.length
  const lead: string[] = []
  for (const word of words) {
    if (lead.length === 2 || [...lead, word].join('-').length > room) break
    lead.push(word)
  }
  if (!lead.length) lead.push(words[0]!.slice(0, room))
  return [MAINTENANCE_WORKTREE, ...lead, digest].join('-')
}

/**
 * Manages each ticket's lifecycle: creates the ticket for an accept decision with its Mandate, Subscriptions, and first
 * Assignment, binds and attaches Threads, adds Inputs, resumes, retries, restarts, and ends tickets, and drops Subscriptions.
 * Coordinates with Replies for the acknowledgement an accept carries and with Executor to start, deliver to, and stop assignments.
 * Intake, Evals, Assignments, and Engine delegate ticket and subscription mutations here.
 */
export class Tickets extends EnginePart {
  constructor(options: EngineOptions, private readonly replies: Replies) { super(options) }

  /**
   * Create the ticket an accept decided, under `mandate`, with the Channels and Threads of the Eval's Triggers, its first
   * Assignment, and the acknowledgement the accept carries, and queue its launch. Its origin is the admissible Trigger that
   * gave the Eval its strength, or the Eval's last Trigger for an Eval recorded before `primary` existed; a maintenance
   * ticket carries the error Trigger `createMaintenance` stored for it.
   */
  create(id: string, decisionId: string, mandate: Mandate, evaluation: Pick<Evaluation, 'triggerIds' | 'primary'>,
    outcome: Extract<AssessmentOutcome, { kind: 'accept' }>, at: string): void {
    const { triggerIds } = evaluation
    // Fall back to the last trigger for Evals recorded before `primary` existed.
    const primary = evaluation.primary ? this.repo.triggers.get(evaluation.primary) : triggerIds.length ? this.repo.triggers.get(triggerIds.at(-1)!) : undefined
    const origin = { triggerId: primary?.id ?? triggerIds[0] ?? 'maintenance', triggerIds }
    let ticket: Ticket = { id, title: outcome.title, decisionId, mandate, channels: [], assignments: [], inputs: [], undelivered: [],
      createdAt: at, updatedAt: at, origin }
    for (const triggerId of triggerIds) {
      const channel = this.repo.triggers.get(triggerId)?.channel
      if (channel && !ticket.channels.some(item => sameChannel(item, channel))) ticket.channels.push(channel)
    }
    // An Execution says where a worker works: a started ticket gets one, which is also where a follow-up would sit.
    ticket = this.options.prepareTicket?.(ticket, outcome) ?? ticket
    // 这条消息回的是哪句话，也交给 worker：人说「按你说的做」时，「你说的」是上面那条 agent 回复，
    // worker 读不到它，就只能照自己的理解做——交流错层就出在这里。来源自己说它回的是哪条（session 的 reply id、
    // 飞书消息的 parent id），见 `replied`。
    const parent = primary ? this.replied(primary) : undefined
    if (parent?.text) {
      const input: TicketInput = { id: key('input', id, 'reply', parent.id), kind: 'text', text: `It replies to this message:\n${parent.text}`, at, by: 'internal' }
      ticket.inputs.push(input)
      ticket.undelivered = [input.id]
    }
    this.open(ticket, () => {
      for (const triggerId of triggerIds) for (const ref of this.repo.triggers.get(triggerId)?.threads ?? []) this.subscribe(id, ref)
      if (outcome.acknowledgement && primary) this.replies.acknowledgeAccepted(id, primary, outcome.acknowledgement)
    })
  }
  /**
   * Open the one kind of ticket the orchestrator opens for itself (2026-12-06 主人定案：维修工单的唯一用途): a ticket for
   * `problem`, a class of runtime process errors that stopped it working `occurrences` times, at least
   * `MAINTENANCE_OCCURRENCES` — fewer is an occasional anomaly, not a broken flow. It starts at once for the repair agent
   * that handles it outside the ordinary worker/review flow, and the orchestrator closes it with `closeMaintenance` once
   * the repair holds, so it has two states only, running and completed. One class has one ticket at a time: a repeat while
   * that ticket is still running returns it instead of opening a second one.
   * @throws UserError when `occurrences` is below the threshold.
   */
  createMaintenance(problem: MaintenanceProblem, occurrences: number): Ticket {
    if (occurrences < MAINTENANCE_OCCURRENCES) throw new UserError('maintenanceOccurrences', { limit: String(MAINTENANCE_OCCURRENCES) })
    const at = this.now()
    // 同一类错误只兑现一张正在跑的单（重试、同一轮里多调一次都算）；修完关单后再犯才是新的一轮，另开一张。
    const running = liveMaintenance(this.repo.tickets.list(), problem.code)
    if (running) return running
    const id = key('ticket', 'maintenance', problem.code, at)
    const decisionId = key('decision', 'maintenance', id)
    // 主人原话「以该错误为 trigger 创建维护工单」：这条错误本身入库成一条真 Trigger（source=maintenance、不是人发的、
    // 没有 IM channel），工单的 origin 与启动派工都指向它，完整错误详情留在这条记录里，可经 orchestrator_read 回查。
    const triggerId = key('trigger', 'maintenance', problem.code, at)
    const trigger: Trigger = {
      id: triggerId,
      source: 'maintenance',
      threads: [],
      actor: { source: 'maintenance', id: 'ops' },
      human: false,
      at,
      text: `流程错误 ${problem.code}（同类已发生 ${occurrences} 次）：${problem.detail}`,
      meta: { kind: 'maintenance', ticket: id, error_code: problem.code, occurrences, error_detail: problem.detail },
    }
    this.repo.triggers.save(trigger)
    const mandate: Mandate = {
      strength: 'explicit',
      policyVersion: this.policy().version,
      // 没有来源、也没有人的批准：唯一依据是这条流程错误本身（`Policy.revalidate` 认 `via`）。
      basis: { via: 'maintenance' },
      actor: { source: 'maintenance', id: 'ops' },
      scope: `维修：${problem.detail}`,
    }
    this.create(id, decisionId, mandate, { triggerIds: [triggerId], primary: triggerId },
      { kind: 'accept', title: `维修：${problem.detail.slice(0, 80)}`, scope: mandate.scope, reason: 'orchestrator 的维修单：同类流程错误',
        name: maintenanceWorktree(problem.code), workspace: 'maintenance' }, at)
    // `create` 已开单并排队派工，派工的 launch 在下一个效果窗口才读工单，这里紧接着把维修字段落库。
    const ticket = this.require(id)
    ticket.maintenance = { problem, occurrences, at }
    this.repo.tickets.save(ticket)
    return this.require(id)
  }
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
    const ticket = this.require(ticketId)
    if (!maintenanceTicket(ticket)) throw new UserError('notMaintenance')
    if (ticket.ended) return ticket
    if (latestReport(ticket)?.state !== 'ready') throw new UserError('maintenanceRunning')
    const why = recheck.trim()
    if (!why) throw new UserError('maintenanceRecheck')
    // 关账时顺带记下的跨范围缺口先过标签闸：缺标签、不在集内、用了迁移标记，当场拒收，一个字也不落库。
    const entries = this.tagged(followups ?? [])
    const at = this.now()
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
    this.repo.tickets.save(ticket)
    this.end(ticketId, 'orchestrator', 'completed', at, '维修完成：流程修复并经发起方核对')
    return this.require(ticketId)
  }
  /**
   * Open a new ticket for the work a ticket's review listed outside its mandate when it passed, leaving the source ticket
   * ended: taking that work up by resuming the source (`authorize` does) would undo its end, including the archived
   * Sessions it shed from the sidebar. The new ticket works under the source's Mandate scoped to the follow-ups, keeps
   * its Channels, and gets its own Assignment, a directory beside the source's, and the follow-ups as its first Input.
   * `links` joins the tails of several finished tickets in that one ticket (2026-12-01): each linked ticket lends the
   * follow-ups no ticket has taken up yet (see `unclaimedFollowups`), the new ticket names them in `origin.links` beside
   * the `followupOf` source, its first Input lists each one's entries word for word, and its layer counts from the deepest
   * of them, so joining chains is no way around `FOLLOWUP_CHAIN_DEPTH`.
   * A second call for the same source and follow-ups returns the ticket the first opened. Items the source's own
   * follow-up ticket already carries go to that ticket instead of a second one while it can take them up — it is still
   * open, or it completed and its Mandate still holds — and one that cannot, a ticket a person stopped or one whose Mandate
   * the Policy no longer holds, lends its end and its last report to the new ticket so it goes on from there (see
   * `followupTarget` and `takeUpFollowup`); linked tails go wherever the source's items go, so one call never splits the
   * same work over two tickets.
   * The chain's depth bounds it: past `FOLLOWUP_CHAIN_DEPTH` nothing is opened, and the call answers with a
   * `FollowupNeedsReply` instead — the items stay in the pool, and no reason opens the layer (2026-12-12 主人定稿第 6 条;
   * the ways a chain does go on do not come through here at all, see `FOLLOWUP_CHAIN_DEPTH`). `title` names the new ticket;
   * the words this layer carries are its items.
   * @throws UserError when the source ticket is unknown, neither it nor any linked ticket has follow-ups left to take up
   * (or the call names none), it is still open, it has no Execution (a maintenance ticket among them), or a linked ticket
   * is unknown, is still open, or is a maintenance ticket without an Execution.
   */
  createFollowup(sourceId: string, followups: readonly string[], title?: string, links?: readonly string[]): Ticket | FollowupNeedsReply {
    const source = this.require(sourceId)
    // 手工开单必须点名条目，不给就报错：整池收成一张是引擎的路（2026-12-07 主人裁定；2026-12-12 第 3 条与
    // 2026-12-18 的来源聚合只推翻「引擎也不得整池收进一张单」这一半，见 `aggregateFollowups`）。
    const recorded = followups.map(text => text.trim()).filter(Boolean)
    if (!recorded.length) throw new UserError('noFollowupNames')
    // 核查判死的条目不能再开单（2026-12-07）：池里只留 confirmed，工具传进来的子集也照这条闸走。
    for (const item of recorded) {
      const verdict = verdictOf(source, item)
      if (verdict && verdict.state !== 'confirmed') throw new UserError('followupNotConfirmed', { item: item.slice(0, 120) })
    }
    // 链接来的源单只交还没被任何单接手的尾巴：被别的单接走的、被主会话关掉的，都不再是它的尾巴（`unclaimedFollowups`）。
    // 链接里的自己不算一次并单：主会话把三张单一起交上来时不必先从里面挑出那一个来源。
    const all = this.repo.tickets.list()
    const linked = [...new Set(links ?? [])].filter(id => id !== sourceId).map(id => this.require(id))
    for (const ticket of linked) {
      if (liveTicket(ticket)) throw new UserError('followupSourceOpen')
      // 并进来的维修单与主来源同一道门：没有执行目录的历史老单不接手（在办单已由上一行拒收）。
      if (maintenanceTicket(ticket) && !ticket.execution) throw new UserError('followupSourceMaintenance')
    }
    const tails = linked.map(ticket => ({ ticket, items: unclaimedFollowups(ticket, all) })).filter(tail => tail.items.length)
    // 重试认得出同一张：id 只由调用给出的东西决定（来源、条目、链接的单），不随尾巴此刻被接走多少而变。
    const id = key('ticket', 'followup', sourceId, ...recorded, ...linked.map(ticket => `link:${ticket.id}`))
    const existing = this.repo.tickets.get(id)
    if (existing) return existing
    // 条目录入即照用：点名的就是这张单要接的活，判死的、被接走的不在这里过滤（闸在上面）。来源这一侧没有尾巴时，
    // 并进来的源单仍可以带活，所以两者都空才算无可开。
    const items = recorded
    if (!items.length && !tails.length) throw new UserError('noFollowups')
    // Nothing is created before these hold: a live ticket still owns its follow-ups, and a source without an Execution has
    // nowhere to put the follow-up ticket (a maintenance ticket among them, see `closeMaintenance`).
    if (liveTicket(source)) throw new UserError('followupSourceOpen')
    if (!source.execution) throw new UserError('followupSourceMaintenance')
    const at = this.now()
    const blocks = [{ id: sourceId, items }, ...tails.map(tail => ({ id: tail.ticket.id, items: tail.items }))]
    const carried = [...new Set(blocks.flatMap(block => block.items))]
    // 同一来源只跑一张子单：review 常把同一段文字列两次、或换个顺序再列一次，逐字相同的 id 认不出来，于是两张单并行
    // 去抢同一行。历史子单里只要 scope 有本次任一条目（trim 后相等），这次就不是新活，而是那张单的续做；两张都算同一
    // 问题时，能续做的那张优先于只作上下文的——只并「同一段文字被列两次」，不按主题相似度并，那会把两件不同的活并成一张。
    const { resume, context } = this.followupTarget(sourceId, items)
    if (resume) return this.takeUpFollowup(resume, blocks, at)
    // 链已到上限（第 6 条）：不开、不抛错、也不留 hold。条目原样留在池里，这张源单记下这一层；这一层随即写成
    // `followup_tail` 契约、由契约总线直达前厅信箱（禁止再经 `orchestrator_reply` 向前厅发同一层纯文本）；`reason` 不再能放行。
    // 续做已有的那张不加层，所以这个门槛只在真开新的一层时生效。并进来的每张源单也算层数：只按 `followupOf` 那条路算，
    // 并一次就把链重置回根部，网状便成了绕过层数门槛的后门。
    const depth = 1 + Math.max(...[source, ...tails.map(tail => tail.ticket)].map(ticket => followupChain(ticket, all).depth))
    if (depth > FOLLOWUP_CHAIN_DEPTH) {
      source.followupNeedsReply = { at, depth, limit: FOLLOWUP_CHAIN_DEPTH, items: carried }
      source.updatedAt = at
      this.repo.tickets.save(source)
      this.emit('followup.needsReply', { ticketId: sourceId })
      return { needsReply: true, depth, limit: FOLLOWUP_CHAIN_DEPTH, items: carried }
    }
    return this.openFollowup(source, blocks, at, { ...title === undefined ? {} : { title }, ...context ? { context } : {} })
  }
  /**
   * 把池里的 follow-up 收成聚合单（2026-12-12 主人定稿第 3、5、7、9 条；2026-12-18 加了按来源那一套）。先按来源：
   * 同一张来源单有 `FOLLOWUP_SOURCE_AGGREGATE_SIZE` 条以上已判 confirmed、未被接手的条目时，开一张单把它们整套接走。
   * 再按标签：某个标签的跨来源池攒够 `FOLLOWUP_TAG_AGGREGATE_SIZE` 条时同样开一张，接走该标签全部未接手条目。
   * 两套都只读 `aggregatablePool` 这一个池视图（来源还有未判条目、或最后一次写还没过 `FOLLOWUP_AGGREGATE_SETTLE_MS`
   * 时整张等着），时间只用引擎的 `this.now()`，每开一张都重新读池，所以同一条目不会被两张单接走。满额优先于链深：
   * 这里不看 `FOLLOWUP_CHAIN_DEPTH`，所以聚合单可以突破两代。不满额什么也不开——没有兜底，只等凑满、手工开单或
   * `closeFollowups` 关掉。同一组同时只有一张在办，它结束之后池里再满一次才开下一张。
   * @returns the tickets it opened, in the order the pools reached their thresholds.
   */
  aggregateFollowups(): Ticket[] {
    const opened: Ticket[] = [], skipped = new Set<string>()
    for (;;) {
      const all = this.repo.tickets.list()
      const now = this.now()
      const inHand = new Set(all.filter(liveTicket).flatMap(ticket => {
        const key = aggregateKeyOf(ticket)
        return key ? [key] : []
      }))
      const source = followupSourceGroups(all, now).find(group => group.items.length >= FOLLOWUP_SOURCE_AGGREGATE_SIZE
        && !skipped.has(`source:${group.ticketId}`) && !inHand.has(`source:${group.ticketId}`))
      if (source) {
        const ticket = this.aggregateSource(source, all)
        if (ticket) opened.push(ticket)
        // 该来源没有能承接的工单（例如它没有执行目录）：跳过它，别让这一轮永远转下去，条目留在池里。
        else skipped.add(`source:${source.ticketId}`)
        continue
      }
      const group = followupGroups(all, now).find(item => item.items.length >= FOLLOWUP_TAG_AGGREGATE_SIZE
        && !skipped.has(`tag:${item.tag}`) && !inHand.has(`tag:${item.tag}`))
      if (!group) return opened
      const ticket = this.aggregate(group, all)
      if (ticket) opened.push(ticket)
      else skipped.add(`tag:${group.tag}`)
    }
  }
  /** The aggregate ticket for one source's whole `group`, or undefined when that source cannot carry a follow-up. */
  private aggregateSource(group: FollowupSourceGroup, all: readonly Ticket[]): Ticket | undefined {
    const source = all.find(ticket => ticket.id === group.ticketId)
    if (!source || liveTicket(source) || !source.execution) return undefined
    return this.openFollowup(source, [{ id: source.id, items: group.items.map(item => item.text) }], this.now(),
      { aggregate: { source: source.id }, title: `聚合单：${source.title}` })
  }
  /**
   * The aggregate ticket for one tag's `group`, or undefined when no ticket behind it can carry a follow-up: the entries are
   * filed under the tag across sources, so the primary is the one with most entries (the smaller id on a tie) and the rest
   * join it through `links`.
   */
  private aggregate(group: FollowupGroup, all: readonly Ticket[]): Ticket | undefined {
    const sources = [...new Set(group.items.map(item => item.ticketId))]
      .flatMap(id => all.find(ticket => ticket.id === id) ?? [])
      .filter(ticket => !liveTicket(ticket) && !!ticket.execution)
      .sort((a, b) => group.items.filter(item => item.ticketId === b.id).length - group.items.filter(item => item.ticketId === a.id).length
        || a.id.localeCompare(b.id))
    const primary = sources[0]
    if (!primary) return undefined
    const blocks = [primary.id, ...new Set(group.items.map(item => item.ticketId))].map(id =>
      ({ id, items: group.items.filter(item => item.ticketId === id).map(item => item.text) }))
    return this.openFollowup(primary, blocks, this.now(), { aggregate: { tag: group.tag }, title: `${group.tag} 聚合单` })
  }
  /**
   * Build and open the ticket `blocks` list: its Mandate is the source's, scoped to the items, its origin names the source
   * (`followupOf`) and the tickets whose tails it joined (`links`), and its first Input lists each block's entries. `context`
   * is a ticket that only lends where it left off, and `aggregate` marks this ticket as the one carrying a whole pool: one
   * tag across sources, or one source's (2026-12-12 第 3 条；2026-12-18). A ticket the same call opened before is returned
   * instead of opening a second one.
   */
  private openFollowup(source: Ticket, blocks: readonly { id: string; items: readonly string[] }[], at: string,
    extra: { title?: string; context?: Ticket; aggregate?: { tag: string } | { source: string } }): Ticket {
    const sourceId = source.id
    const items = blocks[0]!.items
    const tails = blocks.slice(1)
    const carried = [...new Set(blocks.flatMap(block => block.items))]
    // 重试认得出同一张：id 只由调用给出的东西决定（来源、条目、链接的单），不随尾巴此刻被接走多少而变。
    const id = key('ticket', 'followup', sourceId, ...items, ...tails.map(tail => `link:${tail.id}`))
    const existing = this.repo.tickets.get(id)
    if (existing) return existing
    const scope = carried.join('\n')
    // The source's acceptance carries over: this ticket is the work its review listed, not a new request on its Thread.
    // Only the admission facts this variant declares — the receiving scope `source`/`scope`/`row` plus `sender`/`rules`;
    // the source variant's own fields (`authority`, `observation`, `cell`, `addressed`) do not belong to it.
    const { source: from, scope: received, row, sender, rules } = source.mandate.basis
    const basis: MandateBasis = { via: 'review-followup', ...from === undefined ? {} : { source: from },
      ...received === undefined ? {} : { scope: received }, ...row === undefined ? {} : { row },
      ...sender === undefined ? {} : { sender }, ...rules === undefined ? {} : { rules } }
    const mandate: Mandate = { ...source.mandate, scope, basis }
    let ticket: Ticket = { id, title: (extra.title?.trim() || carried[0]!.replace(/\s+/g, ' ')).slice(0, 200),
      // Deterministic like the id: a retried call finds the same decision rather than a second one.
      // 公开 GitHub 外发通道不继承：子单是这条链内部的一层，不是那个公开会话的一部分（见 `publicChannel`）。
      decisionId: key('decision', 'followup', id), mandate, channels: source.channels.filter(channel => !publicChannel(channel)),
      assignments: [], inputs: [], undelivered: [], createdAt: at, updatedAt: at,
      // The source's own Trigger names the conversation and the execution environment the follow-up belongs to; this
      // ticket was not accepted from it (no Trigger started it), so it is not part of its batch. `followupOf` records the
      // ticket whose review listed this work, which its PR notices and cards name; `links` the tickets whose tails it
      // joined, which their cards and this one name in turn; `aggregate` which tag pool it took up whole.
      origin: { triggerId: source.origin.triggerId, triggerIds: [], followupOf: sourceId,
        ...tails.length ? { links: tails.map(tail => tail.id) } : {}, ...extra.aggregate ? { aggregate: extra.aggregate } : {} } }
    ticket = this.options.prepareFollowup?.(ticket, source) ?? ticket
    // 关过的条目再开：工单正文写明上次为什么没开，别让这次看起来像从未决定过。
    const closed = this.closedBefore(source, items)
    const input: TicketInput = { id: key('input', id, 'followup', sourceId), kind: 'text', at, by: 'internal',
      // 只作上下文的那张续不了：人叫停的收回了授权（`wake`、`authorize` 都拒它），mandate 过不了 Policy 的授权已失效。
      // 新单接着它做到的那一步做，正文写明它停在哪、到哪一步。聚合单开头写明它接的是哪一组池、池里为什么攒到这一步。
      text: extra.aggregate
        ? 'tag' in extra.aggregate
          ? `This ticket takes up the whole pool filed under the tag ${extra.aggregate.tag}: ${carried.length} entries no ticket carried, `
            + `which reached the ${FOLLOWUP_TAG_AGGREGATE_SIZE} that makes one ticket take them all up.\n${this.listed(blocks)}${closed}`
          : `This ticket takes up the whole pool ticket ${sourceId} left: ${carried.length} entries no ticket carried, all of them judged, `
            + `which makes one ticket take them all up.\n${this.listed(blocks)}${closed}`
        : extra.context
          ? `This ticket takes up what ticket ${sourceId} listed as follow-ups outside its mandate, on work ticket ${extra.context.id} carried and can no longer take up itself:\n${tails.length ? this.listed(blocks) : numberedList(items)}\n\n${this.leftOff(extra.context)}${closed}`
          : `This ticket takes up ${this.tookUp(blocks)}${closed}` }
    ticket.inputs.push(input)
    ticket.undelivered.push(input.id)
    return this.open(ticket)
  }
  /**
   * Close the follow-ups a ticket's review listed without opening a ticket for them: the chain ends where it is instead of
   * one layer further. The decision is recorded on the source ticket, which keeps its end and its archive, and
   * `unclaimedFollowups` then stops owing them to the main Session, so a restart replays no decision about them.
   * Nothing is dropped: they stay on the ticket with the reason given in place of the work, its card shows the closure, and
   * a later `createFollowup` still opens them and says what that earlier decision was.
   * @throws UserError when the ticket is unknown, records no follow-up (or the call names none), is still open, or gives no reason.
   */
  closeFollowups(sourceId: string, followups?: readonly string[], reason?: string): Ticket {
    const source = this.require(sourceId)
    const items = (followups?.length ? followups : source.followups ?? []).map(text => text.trim()).filter(Boolean)
    if (!items.length) throw new UserError('noFollowups')
    const why = reason?.trim() ?? ''
    if (!why) throw new UserError('followupCloseReason')
    if (liveTicket(source)) throw new UserError('followupSourceOpen')
    const closed = new Set((source.followupClosures ?? []).flatMap(closure => closure.items))
    const added = items.filter(text => !closed.has(text))
    if (!added.length) return source
    const at = this.now()
    source.followupClosures = [...source.followupClosures ?? [], { at, reason: why, items: added }]
    source.updatedAt = at
    this.repo.tickets.save(source)
    return this.require(sourceId)
  }
  /** 新单正文的第一句：一条尾巴时沿用原来那句，并了几张单时说明接住的是几条尾巴，条目按来源分块列在后面。 */
  private tookUp(blocks: readonly { id: string; items: readonly string[] }[]): string {
    return blocks.length === 1
      ? `what ticket ${blocks[0]!.id} listed as follow-ups outside its mandate:\n${numberedList(blocks[0]!.items)}`
      : `the tails several finished tickets left:\n${this.listed(blocks)}`
  }
  /** 条目按来源分块、逐条原文编号：一张单并住几张单的尾巴时，worker 看得出哪条来自哪张单。 */
  private listed(blocks: readonly { id: string; items: readonly string[] }[]): string {
    return blocks.filter(block => block.items.length)
      .map(block => `ticket ${block.id} listed as follow-ups outside its mandate:\n${numberedList(block.items)}`).join('\n\n')
  }
  /** 其中上次被关掉过的条目，连同当时的理由：再开一次是把那个决定翻过来，得让这张单知道。 */
  private closedBefore(source: Ticket, items: readonly string[]): string {
    const closures = (source.followupClosures ?? []).filter(closure => closure.items.some(text => items.includes(text)))
    if (!closures.length) return ''
    return `\n\nAn earlier decision closed part of this work:\n${closures.map(closure => `- ${closure.reason}`).join('\n')}`
  }
  /**
   * The ticket a source already opened for any of `items`, whose scope carries one of them word for word, split by what this
   * call can do with it. A ticket that linked the source with others carries that source's item just as its own follow-up
   * ticket does (`tookUp`), so joining chains does not open a second ticket on the same line. `resume` is the ticket the
   * items are taken up on: a live one, else one that ended completed and
   * whose Mandate still passes the current Policy — the same requirement `authorize` holds an ended ticket to — the latest
   * among equals, so the newest wording wins. `context` is one that only lends where it left off: a ticket a person stopped,
   * whose stop withdrew what it was authorized to do, or one completed whose Mandate the Policy no longer holds. Being able
   * to take the items up outranks how a ticket ended: a completed sibling that still holds is the better place for the same
   * work than a new ticket beside a stopped one.
   */
  private followupTarget(sourceId: string, items: readonly string[]): { resume?: Ticket; context?: Ticket } {
    const matches = this.repo.tickets.list().filter(ticket => tookUp(ticket, sourceId)
      && items.some(text => scopeItems(ticket.mandate.scope).includes(text)))
    const newest = (kept: readonly Ticket[]): Ticket | undefined => [...kept]
      .sort((a, b) => (b.ended?.at ?? b.createdAt).localeCompare(a.ended?.at ?? a.createdAt))[0]
    const live = newest(matches.filter(liveTicket))
    if (live) return { resume: live }
    // 跨来源同题（工单 2071a2083）：不同线程各报一次同一件事时，review 列出的条目会逐字相同。同一段话已有在办工单在做，
    // 并进那张单而不是按来源另开一张——多单同修一个毛病的另一条路，判据与同源那条一样是逐字相等，不做相似度猜测。
    const elsewhere = newest(this.repo.tickets.open().filter(ticket => !tookUp(ticket, sourceId)
      && items.some(text => scopeItems(ticket.mandate.scope).includes(text))))
    if (elsewhere) return { resume: elsewhere }
    const policy = this.policy()
    const resume = newest(matches.filter(ticket => ticket.ended?.outcome === 'completed' && policy.revalidate(ticket.mandate)))
    if (resume) return { resume }
    const context = newest(matches.filter(ticket => ticket.ended?.by === 'human' && ticket.ended.outcome === 'stopped'))
      ?? newest(matches.filter(ticket => ticket.ended?.outcome === 'completed'))
    return context ? { context } : {}
  }
  /**
   * Take `blocks` up on the ticket the source already opened for the same problem: a live one takes them as a further
   * Input; one that ended resumes on them through `authorize`, which is what continuing it means — its worker Session comes
   * back with the work it did. Both widen its scope to these items first, or the worker's Mandate would not cover them.
   * `blocks` is the source's items and the tails of the tickets this call links, so a joined call hands the one ticket all
   * of them rather than opening a second ticket beside it and splitting the same work.
   */
  private takeUpFollowup(target: Ticket, blocks: readonly { id: string; items: readonly string[] }[], at: string): Ticket {
    const items = [...new Set(blocks.flatMap(block => block.items))]
    // 授权范围也得跟着并：并入的条目若不在 scope 里，worker 拿到的授权就不含这些活。按 trim 后相等去重，分隔符同 `scope`。
    const carried = scopeItems(target.mandate.scope)
    const added = items.filter(text => !carried.includes(text))
    // 并进来的尾巴也记成来源：不记的话，被并的那张单查不到自己的尾巴被谁接走（`takenUpBy` 读 `origin.links`）。
    const joined = [...new Set(blocks.slice(1).map(block => block.id))]
    const links = [...new Set([...target.origin.links ?? [], ...joined])]
    const widened = added.length > 0 || links.length !== (target.origin.links?.length ?? 0)
    if (added.length) target.mandate.scope = [...carried, ...added].join('\n')
    if (links.length) target.origin.links = links
    // 先存，两个分支都从头再读这张单：`addInput` 撞到同 id 时直接返回、`authorize` 另读一份。
    if (widened) this.repo.tickets.save(target)
    if (liveTicket(target)) {
      this.addInput(target, { id: key('input', target.id, 'followup', ...blocks.map(block => block.id), ...items), kind: 'text', at, by: 'internal',
        text: `This ticket also takes up ${this.tookUp(blocks)}` })
      return this.require(target.id)
    }
    // 工单已结束，`addInput` 只把它记成未投递的一条，不会重新唤起它（`addInput` 到非在办单为止，`wake` 只认人的消息）：
    // 续做要走 `authorize`，它清掉等待、建新 Assignment 并启动 worker，正文也随那条 instruction 一起投出去。
    return this.authorize(target.id, blocks.length === 1
      ? `This ticket takes up again what ticket ${blocks[0]!.id} listed as follow-ups outside its mandate,`
        + ` and goes on with the work it already began on them:\n${numberedList(blocks[0]!.items)}\n\n${this.leftOff(target)}`
      : `This ticket takes up again the tails several finished tickets left, and goes on with the work it already began`
        + ` on them:\n${this.listed(blocks)}\n\n${this.leftOff(target)}`, undefined, false, undefined, true)
  }
  /** Where a ticket on the same items left off: how it ended, why, and what its worker last reported. */
  private leftOff(ticket: Ticket): string {
    const ended = ticket.ended!
    const why = ended.reason && ended.reason !== ended.outcome ? ` (${ended.reason})` : ''
    const summary = latestReport(ticket)?.summary
    return `It ended as ${ended.outcome}${why} at ${ended.at}.${summary ? ` Its last report: ${summary}` : ''}`
  }
  /**
   * Subscribes an open ticket to `thread` and records it in `ticket.follows` (`own` when opened by the ticket).
   * @throws UserError when the ticket is unknown or has ended.
   */
  bind(ticketId: string, thread: ThreadRef, own: boolean): Ticket {
    if (!liveTicket(this.require(ticketId))) throw new UserError('ticketEnded')
    this.subscribe(ticketId, thread)
    const ticket = this.require(ticketId)
    const followed = threadKey(thread)
    const follow = ticket.follows?.find(item => item.thread === followed)
    // Re-binding a thread reopens it if previously closed; `own` remains true once set.
    if (follow) { follow.own ||= own; delete follow.closed } else ticket.follows = [...ticket.follows ?? [], { thread: followed, own }]
    ticket.updatedAt = this.now()
    this.repo.tickets.save(ticket)
    return ticket
  }
  /**
   * Record that a Thread open tickets follow closed. A ticket done with its Threads (see `followsDone`) ends here only while
   * its work has finished (see `unfinished`); one whose latest report is ready waits for the review layer's pass, which ends
   * it as the closed Threads did.
   */
  threadClosed(thread: ThreadRef, outcome: 'merged' | 'closed', at: string): void {
    const closed = threadKey(thread)
    for (const ticket of this.repo.tickets.open()) {
      const follow = ticket.follows?.find(item => item.thread === closed && !item.closed)
      if (!follow) continue
      follow.closed = { at, outcome }
      this.repo.tickets.save(ticket)
      // 2026-12-20：review 已交预结案的单只由 orchestrator 关（`close`），Thread 的结局先记着，不在这里抢先结束它。
      if (ticket.pendingClose) continue
      const done = this.followsDone(ticket)
      if (!done || this.unfinished(ticket, at)) continue
      this.end(ticket.id, 'executor', done.outcome, done.at)
    }
  }
  /**
   * A review layer that cannot be reached asks a person instead: the ticket carries the question until a review pass or a
   * person ends it, so work waiting for a verdict never stalls silently.
   * 不受取证的提问门（`checkedAttention`）限制：这里没有 review 在场可核准，问题本身说的是「review 会话起不来」这一
   * 刚刚发生的当前事实，不是从旧报告搬来的阻塞判断，所以没有 `check` 可写（2026-12-06 工单 53888c1c 的例外）。
   */
  askPerson(ticketId: string, question: string): void {
    const ticket = this.repo.tickets.get(ticketId)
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
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket)) throw new UserError('ticketEnded')
    if (ticket.attention) return ticket
    const state = ticket.reviewState
    const question = state?.state === 'blocked' ? state.summary?.trim() : undefined
    if (!question) throw new UserError('notBlocked')
    this.raise(ticket, question, state?.check ? { text: state.check, at: state.at } : undefined)
    return this.require(ticketId)
  }
  /** Record a question for a person on its ticket and announce it: the one place attention is written. */
  private raise(ticket: Ticket, question: string, check?: { text: string; at: string }): void {
    const at = this.now()
    ticket.attention = { id: key('attention', ticket.id, question, at), question, askedAt: at, lastAskedAt: at, askCount: 1,
      ...check ? { check: check.text, checkedAt: check.at } : {} }
    ticket.updatedAt = at
    this.repo.tickets.save(ticket)
    this.emit('ticket.attention', { ticketId: ticket.id, question, at })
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
    const now = this.now()
    for (const ticket of this.repo.tickets.open()) {
      const question = ticket.attention
      if (!question) continue
      const asked = this.asked(ticket)
      // An older record names no times, or ones that do not parse: write the times it is read as once, so a time read as
      // "now" does not become now again on every pass and the next ask can fall due a day later.
      if (question.askedAt !== asked.askedAt || question.lastAskedAt !== asked.lastAskedAt || question.askCount !== asked.askCount) {
        ticket.attention = { ...question, askedAt: asked.askedAt, lastAskedAt: asked.lastAskedAt, askCount: asked.askCount }
        this.repo.tickets.save(ticket)
      }
      if (Date.parse(now) - Date.parse(asked.lastAskedAt) < ATTENTION_REASK_MS) continue
      // The person has not received even the last ask yet: asking again would queue a second copy of the same question.
      if (this.replies.attentionPending(question)) continue
      // A person's message came after that ask; review has it and may turn it into the answer, so asking again is premature.
      if (this.answeredSince(ticket, asked.lastAskedAt)) continue
      ticket.attention = { ...question, askedAt: asked.askedAt, lastAskedAt: now, askCount: asked.askCount + 1 }
      ticket.updatedAt = now
      this.repo.tickets.save(ticket)
      this.emit('ticket.attention', { ticketId: ticket.id, question: question.question, at: now, ask: asked.askCount + 1 })
    }
  }
  /**
   * A question's first and latest ask time and its count. A record written before those fields existed falls back to when
   * the ticket last changed, and a time that does not parse is read as now, so no old record makes the question due on
   * every pass.
   */
  private asked(ticket: Ticket): { askedAt: string; lastAskedAt: string; askCount: number } {
    const question = ticket.attention!
    const now = this.now()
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
   * How a ticket that follows Threads is done with them: once no Thread it opened (`own`) is still open, or, when it opened none,
   * once every one it follows closed. It ends as the latest close among those Threads did; undefined while it is not done.
   */
  followsDone(ticket: Ticket): Follow['closed'] {
    const follows = ticket.follows ?? []
    const own = follows.filter(item => item.own)
    const counted = own.length ? own : follows
    if (!counted.length || counted.some(item => !item.closed)) return undefined
    return counted.map(item => item.closed!).sort((a, b) => a.at.localeCompare(b.at)).at(-1)
  }
  /**
   * The Trigger to attach to a ticket, once the ticket may take it.
   * @throws UserError when the trigger or ticket is unknown, a ticket's worker still decides the trigger, a person stopped the ticket, or an ended ticket's Mandate no longer revalidates.
   */
  attachable(ticketId: string, triggerId: string): Trigger {
    const trigger = this.repo.triggers.get(triggerId)
    if (!trigger) throw new UserError('unknownTrigger')
    // A follow-up that reached a ticket goes elsewhere only once the workers that decide it hand it back.
    this.leftToWorkers(trigger)
    const current = this.require(ticketId)
    if (current.ended?.by === 'human') throw new UserError('ticketStopped')
    if (current.revoked) throw new UserError('ticketRevoked')
    if (!liveTicket(current) && !this.policy().revalidate(current.mandate)) throw new UserError('mandateRevoked')
    return trigger
  }
  /**
   * Subscribe a ticket to an attached Trigger's Threads and add the Trigger as an Input, with its note. The ticket's worker
   * then decides it, as it decides a message that reached the ticket on its own Thread; a worker that does not hold the
   * message as its ticket's takes it as a new Input, which wakes an ended ticket as any attached message does.
   */
  attach(ticketId: string, trigger: Trigger, note?: string): void {
    for (const ref of trigger.threads) this.subscribe(ticketId, ref)
    // A person's sending it to Eval, which routed it here, is over, and so is the ticket's reading it for context only.
    const current: TriggerDisposition = this.repo.triggers.disposition(trigger.id) ?? { fanout: [], at: this.now() }
    const { context, requeued, ...disposition } = current
    const followed = context?.filter(id => id !== ticketId)
    this.repo.triggers.saveDisposition(trigger.id, { ...disposition, fanout: [...new Set([...disposition.fanout, ticketId])],
      ...followed?.length ? { context: followed } : {} })
    const ticket = this.require(ticketId)
    const id = key('input', ticketId, 'trigger', trigger.id)
    const existing = ticket.inputs.find(input => input.id === id)
    const at = this.now()
    const input = (inputId: string): TicketInput => ({ id: inputId, kind: 'trigger', triggerId: trigger.id, at, ...(note ? { note } : {}),
      ...trigger.human ? { human: true } : {}, ...trigger.owner ? { owner: true } : {} })
    if (existing?.kind !== 'trigger') this.addInput(ticket, input(id))
    else if (note && ticket.undelivered.includes(id)) { existing.note = note; ticket.updatedAt = at; this.repo.tickets.save(ticket) }
    // A person sent it to Eval, or the ticket let it go before its worker took it up, read it for context only, or ended after
    // its worker had it, so the worker gets it again.
    else if (requeued || !current.fanout.includes(ticketId) || context?.includes(ticketId) || !liveTicket(ticket)) {
      this.addInput(ticket, input(key('input', ticketId, 'trigger', trigger.id, 'attached', at)))
    }
    // The worker has the message already, so the note comes with it again.
    else if (note) this.addInput(ticket, input(key('input', ticketId, 'trigger', trigger.id, 'note', note)))
    // 同样把「这条消息回的是哪一句」交给 worker，已开的工单也读得到「你说的」。父消息就是工单来源时 worker 早已读过，
    // 不再重复投。
    const parent = this.replied(trigger)
    if (parent?.text && parent.id !== ticket.origin.triggerId) this.addInput(ticket, { id: key('input', ticketId, 'reply', parent.id), kind: 'text', by: 'internal',
      text: `It replies to this message:\n${parent.text}`, at })
  }
  /**
   * Ask a running worker whose latest report is `waiting` for a status report; leaves any other ticket alone.
   * @returns whether the status request input was queued.
   * @throws UserError when the ticket is unknown.
   */
  requestStatus(ticketId: string): boolean {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket) || runningAssignment(ticket)?.report?.state !== 'waiting') return false
    this.addInput(ticket, { id: `status:${ticketId}:${ticket.updatedAt}`, kind: 'text', text: STATUS_REQUEST, at: this.now(), by: 'internal' })
    return true
  }
  /**
   * Stops a ticket on behalf of a human, ending any active assignments.
   * @throws UserError when the ticket is unknown.
   */
  stop(ticketId: string, reason?: string): Ticket {
    this.end(ticketId, 'human', 'stopped', this.now(), reason)
    return this.require(ticketId)
  }
  /**
   * Ends the stalled assignment of a retryable open ticket (`failed`, `blocked`, or failed input delivery) and starts a new one.
   * @throws UserError when the ticket is unknown or not retryable.
   */
  retry(ticketId: string): Ticket {
    const ticket = this.require(ticketId)
    const latest = latestAssignment(ticket)
    if (!canRetry(ticket) || !latest) throw new UserError('notRetryable')
    this.endAssignment(ticket, latest, 'retried')
    this.requeueUntaken(ticket, latest)
    const assignment = this.newAssignment(ticket)
    ticket.updatedAt = this.now()
    this.repo.tickets.save(ticket)
    this.options.executor.stop(ticket, latest, 'retried')
    this.options.executor.start(ticket, assignment)
    return ticket
  }
  /**
   * Ends the latest unfinished Assignment of an open ticket without ending the ticket (2026-12-21): the worker or review
   * turn and its subagents and background jobs stop, the Trigger Inputs it never took up go back to `undelivered`, and the
   * ticket stays open for the next authorization. A person's stop is never overridden: an ended ticket, one a person
   * stopped included, is refused as ended.
   * @throws UserError when the ticket is unknown, has ended, or has no unfinished Assignment.
   */
  interrupt(ticketId: string, reason?: string): Ticket {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket)) throw new UserError('ticketEnded')
    const latest = latestAssignment(ticket)
    if (!latest || latest.state === 'ended') throw new UserError('notInterruptible')
    const note = reason?.trim() || REASONS.interrupted
    this.endAssignment(ticket, latest, 'interrupted', note)
    this.requeueUntaken(ticket, latest)
    ticket.updatedAt = this.now()
    this.repo.tickets.save(ticket)
    this.options.executor.stop(ticket, latest, note)
    return this.require(ticketId)
  }
  /**
   * Drops a ticket's Subscription to a Thread its worker found unrelated, and hands back, with `reason`, the person's messages there that the ticket decides.
   * @throws UserError when the ticket is unknown, or `thread` is an origin thread, a bound `follows` thread, or not subscribed.
   */
  markUnrelated(ticketId: string, thread: string, reason: string): void {
    const ticket = this.require(ticketId)
    if (this.source(ticket)?.threads.some(ref => threadKey(ref) === thread)) throw new UserError('sourceThread')
    if (ticket.follows?.some(item => item.thread === thread)) throw new UserError('followedThread')
    if (!this.repo.threads.get(thread)?.subscriptions.includes(ticketId)) throw new UserError('notFollowing')
    this.dropSubscriptions(thread, 'executor', ticketId, reason)
    // Its worker found the Thread is not its ticket's: it hands back, with its reason, the person's messages there it decides.
    for (const trigger of this.triggersOf(ticket)) {
      if (trigger.threads.some(ref => threadKey(ref) === thread) && this.owners(trigger).includes(ticketId)) this.handBack(ticketId, trigger, reason)
    }
  }
  /**
   * Tell each open ticket a Policy change bears on how it does, oldest first, so their deliveries queue in the order they
   * were accepted; the others are left alone.
   */
  policyChanged(from: string, to: string, effects: ReadonlyMap<string, PolicyEffect>): void {
    const at = this.now()
    // Iterate tickets oldest first so deliveries queue in acceptance order.
    for (const ticket of this.repo.tickets.open().sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
      const effect = effects.get(ticket.id)
      // Include `at` in the input key so repeated transitions between the same policy versions still record a new input.
      if (effect) this.addInput(ticket, { id: key('input', ticket.id, 'policy', from, to, at), kind: 'policy-changed', from, to, at, effect })
    }
  }
  /**
   * Drop a Thread's Subscriptions, every ticket's or only `ticketId`'s, and say so; false when none dropped. A ticket that
   * followed the Thread follows it no more, so its close no longer ends the ticket. Each ticket keeps deciding the messages
   * it received from the Thread; one that read it for context no longer does.
   */
  dropSubscriptions(thread: string, by: 'person' | 'executor', ticketId?: string, reason?: string): boolean {
    const current = this.repo.threads.get(thread)
    const tickets = current?.subscriptions.filter(id => ticketId === undefined || id === ticketId) ?? []
    if (!current || !tickets.length) return false
    current.subscriptions = current.subscriptions.filter(id => !tickets.includes(id))
    // A ticket dropped from the Thread reads it for context no more.
    if (current.context?.some(id => tickets.includes(id))) current.context = current.context.filter(id => !tickets.includes(id))
    this.repo.threads.save(current)
    for (const id of tickets) {
      const ticket = this.repo.tickets.get(id)
      if (!ticket?.follows?.some(item => item.thread === thread)) continue
      const { follows: before, ...rest } = ticket
      const follows = before.filter(item => item.thread !== thread)
      this.repo.tickets.save(follows.length ? { ...rest, follows } : rest)
    }
    for (const id of tickets) this.emit('thread.unsubscribed', { threadKey: current.key, ticketId: id, by, ...(reason ? { reason } : {}) })
    return true
  }
  /**
   * Add an Input once (idempotently) and ask the Executor to deliver it, or to launch again a pending Assignment whose launch
   * failed once no person is waited for: a Policy change alone does not launch it again.
   */
  addInput(ticket: Ticket, input: TicketInput): void {
    if (ticket.inputs.some(existing => existing.id === input.id)) return
    ticket.inputs.push(input); ticket.updatedAt = this.now()
    // Hold back automated inputs while the worker is waiting on a person.
    const held = liveTicket(ticket) && automatic(input) && waitsForPerson(ticket)
    const latest = latestAssignment(ticket)
    // 2026-12-23（维修单 6d1fda14）：review 写过本轮状态（reworking / blocked / completed）后，它自己写下的 text
    // instruction 不再排进投递队列。蜂群里普通工单的输入都投给 review 层，不管最新 Assignment 是 running、pending
    // 还是 ended（decided / interrupted / completed），投回去都只让它自问自答一步（2026-12-23T05:05Z 实测）。
    // 首轮例外：没有 reviewState 时，review 的 authorize 指令是它领取工作的入口，必须投递（tests/review-gate-ended.spec.ts）。
    // 它仍作为工单记录留在 `inputs` 里；不留在 undelivered，是因为之后任何一次投递都会把它冲回 review；orchestrator
    // 的批复照旧投递（2026-12-21 的原意）。
    const selfInstruction = this.policy().swarm && input.kind === 'text' && input.by === 'review' && ticket.reviewState !== undefined
    if (!held && !selfInstruction) ticket.undelivered.push(input.id)
    this.repo.tickets.save(ticket)
    if (!liveTicket(ticket) || held) return
    const running = runningAssignment(ticket)
    // 2026-12-07 蜂群：review 层自己派发执行体时没有 worker 会话可投，输入直接交给 Executor 送到 review（见 `DshExecutor.deliverQueued`）。
    if (running) this.options.executor.deliver(ticket, running)
    else if (latest?.state === 'pending' && !waitsForPerson(ticket)) {
      if (this.policy().swarm) this.options.executor.deliver(ticket, latest)
      else this.options.executor.start(ticket, latest)
    }
    // 2026-12-21：蜂群里 orchestrator 批复后折叠成「已决」的 Assignment 仍是这条链的记录，新输入照样投给 review。
    // 2026-12-23：review 自己的 instruction 不排进队列（`selfInstruction`），这里投的是 orchestrator 的批复与其他输入。
    else if (this.policy().swarm && latest?.state === 'ended' && latest.endedReason === 'decided' && !waitsForPerson(ticket)) {
      this.options.executor.deliver(ticket, latest)
    }
  }
  /**
   * Resume an ended ticket under its unchanged Mandate when a person's message on one of its Threads waits for it: no Eval
   * and no Decision, since nothing new is authorized. One whose Mandate the current Policy no longer holds stays ended and
   * takes nothing (see `refuse`). While processing is paused the message waits, and the first pass after the pause resumes
   * the ticket under the Policy then. Reads the ticket afresh, so it is idempotent and leaves an already-resumed ticket alone.
   */
  wake(ticketId: string): void {
    const ticket = this.repo.tickets.get(ticketId)
    if (!ticket || liveTicket(ticket) || ticket.ended?.by === 'human' || ticket.revoked || !ticket.undelivered.length) return
    const policy = this.policy()
    if (policy.paused) return
    if (!policy.revalidate(ticket.mandate)) { this.refuse(ticket); return }
    // Only a person's message resumes an ended ticket — the owner Session's reply counts as one (`person`); bot/CI triggers
    // wait alongside inputs from before the ticket ended.
    const first = ticket.undelivered.map(id => ticket.inputs.find(input => input.id === id)).find(input => input?.kind === 'trigger' && (input.human || input.owner))
    if (first?.kind !== 'trigger') return
    const at = this.now()
    delete ticket.ended; ticket.updatedAt = at
    const assignment = this.newAssignment(ticket)
    // Prepend the resumed marker so it is delivered ahead of the waiting messages.
    const resumed: TicketInput = { id: key('input', ticket.id, 'resumed', first.triggerId), kind: 'resumed', triggerId: first.triggerId, at }
    ticket.inputs.push(resumed); ticket.undelivered.unshift(resumed.id)
    this.repo.tickets.save(ticket)
    this.options.executor.start(ticket, assignment)
    this.emit('ticket.resumed', { ticketId, triggerId: first.triggerId })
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
    const ticket = this.require(ticketId)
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
        this.replies.withdrawAttention(stale)
        ticket.updatedAt = this.now()
      }
      const at = this.now()
      ticket.reviewState = { state: 'blocked', at, summary: question, ...(checked ? { check: checked } : {}) }
      ticket.updatedAt = at
      this.repo.tickets.save(ticket)
      this.emit('ticket.review_settled', { ticketId, review: 'blocked', summary: question })
      return this.require(ticketId)
    }
    // review 接手即接管注意力：旧的 worker 级 attention 不再有效，它还没发出去的提问也从 outbox 撤回。
    if (ticket.attention) {
      const stale = ticket.attention
      delete ticket.attention
      this.replies.withdrawAttention(stale)
      ticket.updatedAt = this.now()
      this.repo.tickets.save(ticket)
    }
    if (passed) {
      this.assertSwarmSettled(ticketId)
      const outcome = !ticket.follows?.length ? 'completed' : this.followsDone(ticket)?.outcome ?? 'completed'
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
      const at = this.now()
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
      if (same) return this.require(ticketId)
      ticket.pendingClose = pending
      ticket.reviewState = { state: 'completed', at, summary: pending.summary }
      ticket.updatedAt = at
      this.repo.tickets.save(ticket)
      this.emit('ticket.review_settled', { ticketId, review: 'completed', outcome: pending.outcome, summary: pending.summary })
    } else {
      // 退回 worker 继续：review 状态记 reworking，订单本身的生命周期状态不动（不 hold、不中断）。
      ticket.reviewState = { state: 'reworking', at: this.now() }
      this.repo.tickets.save(ticket)
      this.authorize(ticketId, instruction ?? '', request, false, undefined, false, by)
    }
    return this.require(ticketId)
  }
  /**
   * The stamp gate's own last word: a review ended `STAMP_LIMIT` turns without a successful stamp, so nothing waits on it
   * any more. Recorded at ticket level rather than as a worker-style report: in the swarm a review often works on an
   * Assignment that already ended, where `Assignments.report` refuses the report, and a review's own failed report is not
   * relayed to anyone anyway. `blocked` is the state a review records when it cannot decide, so the orchestrator receives
   * the same `ticket.review_settled` decision and decides what happens next.
   */
  reviewGateFailed(ticketId: string, summary: string): Ticket {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket)) return ticket
    const at = this.now()
    ticket.reviewState = { state: 'blocked', at, summary }
    ticket.updatedAt = at
    this.repo.tickets.save(ticket)
    this.emit('ticket.review_settled', { ticketId, review: 'blocked', summary })
    return this.require(ticketId)
  }
  /**
   * 关单门卫（2026-12-23，工单 2d820e5a）：预结案（`review` 通过）与正式关单（`close`）共用这一条判据。看板还有没做完
   * 的活（`settled` 为假：有卡不是 done/retired，或有卡停在 need）或还有席位正忙时拒收；没有看板、空看板与已结案
   * 的看板放行，普通工单不受影响。事故：05e9bfab 在子卡 doing、席位 busy 时被关成 completed（已 revoked）。
   * 这里只做检查并抛错；拒收记录由 engine 层在 atomic 回滚之后落盘（见 `recordCloseGuardRefusal`），避免记录随回滚丢失。
   * @throws UserError 看板未收束（`swarmNotSettled`），值里点名阻塞的任务卡与席位。
   */
  private assertSwarmSettled(ticketId: string): void {
    const board = this.options.swarmBoard?.(ticketId)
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
    this.repo.atomic(() => {
      const ticket = this.require(ticketId)
      const at = this.now()
      ticket.closeGuard = [...(ticket.closeGuard ?? []), { at, entry, blocking, code: 'swarmNotSettled' as const }].slice(-5)
      this.repo.tickets.save(ticket)
    })
  }

  /**
   * The orchestrator's formal close of a review's pre-close (2026-12-20，工单 ba989c31）：只有这里才真正 `end` 工单、外发
   * 最终结案通知并触发会话归档。`outcome` 缺省用预结案记下的结局，`reason` 缺省不写（摘要留在预结案的记录里）。工单已结束则原样返回；
   * 没有预结案、或已注销的单拒绝（review 尚未交卷时没有可关的东西）。
   * @throws UserError 工单不存在、没有预结案，或已注销。
   */
  close(ticketId: string, outcome?: TicketOutcome, reason?: string): Ticket {
    const ticket = this.require(ticketId)
    if (ticket.revoked) throw new UserError('ticketRevoked')
    const pending = ticket.pendingClose
    if (!pending) {
      if (ticket.ended) return ticket
      throw new UserError('notPendingClose')
    }
    this.assertSwarmSettled(ticketId)
    const summary = reason?.trim()
    delete ticket.pendingClose
    this.repo.tickets.save(ticket)
    this.end(ticketId, 'orchestrator', outcome ?? pending.outcome, pending.at, summary)
    // 最终结案通知只随正式关单外发：review 交卷时它既不发，也不归档（见 `review`）。
    for (const message of this.options.reviewEndNotices?.(this.require(ticketId)) ?? []) this.options.outbox.send(message)
    return this.require(ticketId)
  }
  /**
   * 每条 follow-up 归档用的标签（2026-12-12 主人定稿第 1、2、10 条）：每条至少一个；每个标签必须正是设置里那份标签集
   * 中的一个，逐字相等（不做大小写折叠，也不按近似合并）；`未分类` 是迁移标记，新条目不许用。空白的条目直接丢掉，
   * 与 `followups` 里那一行逐字对得上才成条目。
   * @throws UserError 条目没有标签（`followupTagMissing`）、标签不在集内（`followupTagUnknown`，并把当前集合回给调用方）、
   * 或者用了迁移标记（`followupTagReserved`）。
   */
  private tagged(followups: readonly FollowupEntry[]): FollowupEntry[] {
    const set = this.options.followupTags?.() ?? DEFAULT_FOLLOWUP_TAGS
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
    const ticket = this.require(ticketId)
    // 2026-12-20：预结案的单也欠这步核验——orchestrator 在正式关单前逐条裁决 followups（见 `PendingClose`）。
    if (!ticket.ended && !ticket.pendingClose) throw new UserError('notVerifiable')
    const at = this.now()
    const known = new Set((ticket.followups ?? []).map(text => text.trim()))
    const all = this.repo.tickets.list()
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
    this.repo.tickets.save(ticket)
    this.emit('ticket.verified', { ticketId })
    return this.require(ticketId)
  }
  /**
   * 注销一张已结束的工单（2026-12-06 主人定案：注销过期或与新通过工单矛盾的旧工单）：保留全部流程记录，不再核对它的
   * 证据链，降级为历史参考记录。人停止的工单不可注销（那是人的决定，不是过期）；仍在办的工单没有完结可注销。
   * `supersededBy` 是与新单矛盾时的对手：那张单必须已结束且核验通过，否则这次注销没有成立的依据；重复调用返回原记录。
   * 注销清掉还在等的核验请求：记录不再欠这一步。
   * @throws UserError 工单不存在、尚未结束、由人结束、reason 为空，或 `supersededBy` 未通过核验。
   */
  revoke(ticketId: string, reason: string, supersededBy?: string): Ticket {
    const ticket = this.require(ticketId)
    if (ticket.revoked) return ticket
    const why = reason.trim()
    if (!why) throw new UserError('revokeReason')
    if (!ticket.ended) throw new UserError('revokeOpen')
    if (ticket.ended.by === 'human') throw new UserError('revokeStopped')
    if (supersededBy) {
      const newer = this.repo.tickets.get(supersededBy)
      if (!newer) throw new UserError('unknownTicket')
      if (supersededBy === ticketId) throw new UserError('revokeSuperseder')
      if (!newer.ended || newer.verification?.state === 'rejected') throw new UserError('revokeSuperseder')
    }
    const at = this.now()
    ticket.revoked = { at, reason: why, ...(supersededBy ? { supersededBy } : {}) }
    if (ticket.verification?.state === 'pending') delete ticket.verification
    ticket.updatedAt = at
    this.repo.tickets.save(ticket)
    this.emit('ticket.revoked', { ticketId })
    return this.require(ticketId)
  }
  /**
   * Validates the ticket's current attention and clears it when its contract settles. The contract's reply Trigger is
   * the front hall's non-human assistant reply, bound by the Runtime at the end of the turn; no human message is needed
   * to consume the question. A mismatch is refused so a stale contract never clears a newer question.
   */
  settleAttention(ticketId: string, attentionId: string): Ticket {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket)) throw new UserError('ticketEnded')
    const attention = ticket.attention
    if (!attention || attention.id !== attentionId) throw new UserError('notAttention')
    delete ticket.attention
    this.replies.withdrawAttention(attention)
    ticket.updatedAt = this.now()
    this.repo.tickets.save(ticket)
    return this.require(ticketId)
  }
  /**
   * Clear a legacy attention that a later blocked review round already superseded: the review recorded its blocked
   * state after the question was asked, and its question differs (a re-report of the same question keeps the live
   * attention). Withdraw the stale ask, leave updatedAt alone since no work happened, and return the cleared ticket
   * ids. Idempotent: a cleared attention is never seen again.
   */
  settleStaleAttention(): string[] {
    const cleared: string[] = []
    for (const ticket of this.repo.tickets.open()) {
      const attention = ticket.attention
      const blocked = ticket.reviewState?.state === 'blocked' ? ticket.reviewState : undefined
      if (!attention || !attention.askedAt || !blocked) continue
      const blockedAt = Date.parse(blocked.at)
      const askedAt = Date.parse(attention.askedAt)
      if (!Number.isFinite(blockedAt) || !Number.isFinite(askedAt) || blockedAt <= askedAt) continue
      if ((blocked.summary ?? '').trim() === attention.question.trim()) continue
      delete ticket.attention
      this.replies.withdrawAttention(attention)
      this.repo.tickets.save(ticket)
      cleared.push(ticket.id)
    }
    return cleared
  }
  /**
   * Resume an ended ticket on a delegated authorization, with `instruction` as the Input the next Assignment works from. A
   * delegate's approval is spoken, never a person's message, so it cannot reach the ticket through `wake`; this is the way
   * it arrives. A ticket still open takes the instruction as an Input instead, and one a person stopped takes nothing.
   * `toReview` marks the instruction as the review layer's to read first (a failed check that still owes a source sends its
   * fix that way), so the Executor hands it to the review Session rather than the worker (see `TicketInput`). On a ticket
   * whose review submitted a pre-close it also withdraws that pre-close (2026-12-20)：退回续收尾，工单不归档。
   * Reopening an ended ticket needs `reopenReason` (收尾遗漏 / 验收返工 / 复测复发), counts on `Ticket.reopen`, and emits
   * `ticket.resumed` so the runtime restores the archived Sessions and the swarm scheduling.
   * @throws UserError when the ticket is unknown, a person stopped it, it was revoked, a reopen names no reason, or a
   * reason is given for a ticket that has not ended.
   */
  authorize(ticketId: string, instruction: string, request?: AnchorRequest, toReview = false, reopenReason?: ReopenReason,
    internal = false, by: 'review' | 'orchestrator' | 'internal' = 'internal'): Ticket {
    const ticket = this.require(ticketId)
    if (ticket.ended?.by === 'human' && ticket.ended.outcome === 'stopped') throw new UserError('ticketStopped')
    // 注销是终态：那张单只是历史参考，重新开工要另开一张（见 `revoke`）。
    if (ticket.revoked) throw new UserError('ticketRevoked')
    // 人令溯源（工单 2071a2083）：指令若把人抬出来当依据（人已确认/批准/授权，或人要求/让我/要/需要/决定/交代），就必须带一条人的原话锚点。没有锚点的声称不落成
    // worker 的下一步；有锚点就把来源（哪条 trigger、原话摘录、谁转述）写进 Input，worker 与 review 都读得到依据。
    if (humanClaim(instruction) && !request) throw new UserError('authorityAnchor')
    const anchor = request ? anchorOf(ticket, this.repo.triggers.get(request.triggerId), request.by,
      key => this.repo.threads.get(key)) : undefined
    const at = this.now()
    // Recorded before either branch saves the ticket: `startReview` only lets a queued launch through once this is set.
    ticket.authorizedAt = at
    const { id, repeated } = this.authorization(ticket, instruction, at)
    const anchored = anchor ? authorityInput(ticket.id, anchor, at) : undefined
    if (liveTicket(ticket)) {
      // 重开原因只属于一次真正的重开：在办的单给它是误用，不当成静默忽略。
      if (reopenReason) throw new UserError('reopenLive')
      // 2026-12-20：任何授权都是新的一步，待关单的预结案不再描述这张单，退回续收尾时就此作废。
      // toReview 的指令还要送回 review 层（orchestrator 的退回路径），工单从未结束，也就没有归档可恢复。
      if (ticket.pendingClose) {
        delete ticket.pendingClose
        ticket.updatedAt = at
        this.repo.tickets.save(ticket)
      }
      // 授权就是恢复执行：旧 hold 到此为止，下一次挂起重新起算 sinceAt（2026-12-20）。
      if (ticket.hold) {
        delete ticket.hold
        ticket.updatedAt = at
        this.repo.tickets.save(ticket)
      }
      // A person's answer, or a review's continuation, supersedes the current question. Clear the old attention here:
      // leaving it mounted used to hide the next blocked question and keep a resolved question on the board forever.
      if (ticket.attention) {
        const stale = ticket.attention
        delete ticket.attention
        this.replies.withdrawAttention(stale)
        ticket.updatedAt = at
        this.repo.tickets.save(ticket)
      }
      // 2026-12-26（维修单 7e9a7600）：orchestrator / internal 授权是新的一步，旧 reviewState（尤其 gate-blocked / review-blocked）
      // 到此为止，不能留在工单上让 review 看起来仍 blocked。review 自己的 authorize（by=review）不清：selfInstruction 守卫
      // 依赖 reviewState 非空来阻止 swarm 里 review 指令自投回 review 会话（tests/swarm-review.spec.ts:196-208）。
      if (ticket.reviewState && by !== 'review') {
        delete ticket.reviewState
        ticket.updatedAt = at
        this.repo.tickets.save(ticket)
      }
      // 2026-12-21（主人口径）：orchestrator 批复（这条授权）之后，上一段的等待态到此已决——pending 的 Assignment
      // 一并折叠成历史，不再按「排队等口子」显示或拦路；再次激活（新的授权 / 输入 / 重开）由那条路自己建新的记录。
      const waiting = this.policy().swarm ? ticket.assignments.filter(assignment => assignment.state === 'pending') : []
      if (waiting.length) {
        for (const assignment of waiting) { assignment.state = 'ended'; assignment.endedAt = at; assignment.endedReason = 'decided' }
        ticket.updatedAt = at
        this.repo.tickets.save(ticket)
      }
      // 2026-12-21：中断结束的那段 Assignment 是历史，工单仍开着：授权是下一段工作，给它一个新的 Assignment 接住
      // 这条指令。interrupted 不是 `decided`，`addInput` 不会把它投给任何人，指令会永远留在 undelivered。
      const interrupted = latestAssignment(ticket)
      if (interrupted?.state === 'ended' && interrupted.endedReason === 'interrupted') {
        const assignment = this.newAssignment(ticket)
        ticket.updatedAt = at
        this.repo.tickets.save(ticket)
        // 同一句授权还在等投递时 `addInput` 不重复记录、也不投递：这一段工作由这里接手（与它的 pending 分支同一做法）。
        if (repeated) {
          if (this.policy().swarm) this.options.executor.deliver(ticket, assignment)
          else this.options.executor.start(ticket, assignment)
        }
      }
      // 上一条 authorize 还在等投递：同一句再调用一次是重试，不新增记录（见 `authorization`）。
      if (!repeated) {
        if (anchored) this.addInput(ticket, anchored)
        this.addInput(ticket, { id, kind: 'text', text: instruction, at, by, ...(toReview ? { toReview: true } : {}) })
      }
      return this.require(ticketId)
    }
    // A resumed ticket works under the Policy as it is now, as `wake` requires.
    if (!this.policy().revalidate(ticket.mandate)) throw new UserError('mandateRevoked')
    // 重开必须有明确原因（2026-12-20）：没有原因就不是「同一张单继续」，而是新需求，应当另开新单。
    // `internal` 是引擎自己的续做（follow-up 并单），不是一次重开：它不记原因与次数，护栏只管外部重开入口。
    if (!reopenReason && !internal) throw new UserError('reopenReason')
    // 次数护栏：超过 REOPEN_LIMIT 不再拦（工具答复会告警），但记录必须留全，让人看到这张单被重开了几次。
    if (reopenReason) ticket.reopen = { count: (ticket.reopen?.count ?? 0) + 1, at, reason: reopenReason }
    delete ticket.ended
    ticket.undelivered = []
    // 重开就是恢复执行：旧 hold 到此为止（2026-12-20）。
    delete ticket.hold
    ticket.updatedAt = at
    const assignment = this.newAssignment(ticket)
    // 同一句已记过（worker 读过它、工单又结束了）：这次是再授权，把那条 Input 再投一次，记录不重复。
    const known = ticket.inputs.find(item => item.id === id)
    const input: TicketInput = known ?? { id, kind: 'text', text: instruction, at, by }
    if (toReview && input.kind === 'text') input.toReview = true
    // 锚点排在指令之前：worker 先读到授权来源，再读被授权的下一步。
    if (anchored && !ticket.inputs.some(item => item.id === anchored.id)) { ticket.inputs.push(anchored); ticket.undelivered.push(anchored.id) }
    if (!known) ticket.inputs.push(input)
    ticket.undelivered.push(input.id)
    this.repo.tickets.save(ticket)
    this.options.executor.start(ticket, assignment)
    // 复活必须补发 resumed（2026-12-20）：runtime 据此 restoreTicket 恢复归档会话，蜂群据此重建看板与调度。
    // 此前只有 `wake` 发，authorize 复活了单却不通知，归档会话与蜂群状态都停在旧处。
    this.emit('ticket.resumed', { ticketId, ...(reopenReason ? { reopened: { reason: reopenReason, count: ticket.reopen!.count } } : {}) })
    return this.require(ticketId)
  }
  /**
   * The Input id authorizing `instruction` takes, and whether it repeats an authorization still waiting for delivery. The
   * id names the instruction alone, so a call retried before the worker took the last one adds nothing (`repeated`). Once
   * the worker took it, the same words authorize again — a review may fail a ticket on the same words twice — under an id
   * of their own.
   */
  private authorization(ticket: Ticket, instruction: string, at: string): { id: string; repeated: boolean } {
    const text = instruction.trim()
    const id = key('input', ticket.id, 'authorize', text)
    if (!ticket.inputs.some(input => input.id === id)) return { id, repeated: false }
    return ticket.undelivered.includes(id) ? { id, repeated: true } : { id: key('input', ticket.id, 'authorize', text, at), repeated: false }
  }
  /** The Triggers of a ticket's trigger Inputs, or of those of them whose Input ids are `ids`. */
  private triggersOf(ticket: Ticket, ids?: readonly string[]): Trigger[] {
    return ticket.inputs.flatMap(input => input.kind === 'trigger' && (!ids || ids.includes(input.id))
      ? this.repo.triggers.get(input.triggerId) ?? [] : [])
  }
  /**
   * Whether a ticket's worker took a person's message up, by acknowledging or answering it. A message acknowledged before
   * acknowledgements were recorded on it has only the acknowledgement's message in the outbox.
   */
  private takenUp(ticket: Ticket, trigger: Trigger): boolean {
    const acked = this.repo.triggers.disposition(trigger.id)?.acked
    return acked ? acked.includes(ticket.id) : this.options.outbox.status(key('ack', trigger.id)) !== undefined
  }
  /** The person's messages among a ticket's Inputs `ids` that it decides and its worker did not take up. */
  private untaken(ticket: Ticket, ids: readonly string[]): Trigger[] {
    return this.triggersOf(ticket, ids).filter(trigger => this.owners(trigger).includes(ticket.id) && !this.takenUp(ticket, trigger))
  }
  /**
   * A ticket that ended, or cannot resume, lets go of the messages its worker never received, `waiting`, and of the person's
   * messages it decided but may not have taken up, `left`: it no longer counts as having reached them, and each of `left`
   * that no other ticket decides goes to Eval, as a person's message that reached no ticket does, unless a ticket took it
   * up, a Decision settled it, or it is the message a stop ended this ticket on.
   */
  private letGo(ticketId: string, waiting: readonly Trigger[], left: readonly Trigger[]): void {
    for (const trigger of [...waiting, ...left]) {
      const disposition = this.repo.triggers.disposition(trigger.id)
      if (disposition?.fanout.includes(ticketId)) {
        this.repo.triggers.saveDisposition(trigger.id, { ...disposition, fanout: disposition.fanout.filter(id => id !== ticketId) })
      }
    }
    for (const trigger of left) {
      const disposition = this.repo.triggers.disposition(trigger.id)
      const decision = disposition?.decisionId ? this.repo.decisions.get(disposition.decisionId) : undefined
      // The main Session that stopped this ticket on the message decides the rest of it itself, unless a ticket handed it back.
      const stopped = decision?.kind === 'stop' && decision.ticketId === ticketId && !disposition?.handbacks?.length
      const decided = !!decision && (settled(decision) || stopped)
      if (!this.owners(trigger).length && !disposition?.acked?.length && !decided) this.queueForEval(trigger)
    }
  }
  /** An ended ticket that cannot resume takes none of the messages that waited for it (see `letGo`). */
  private refuse(ticket: Ticket): void {
    const waiting = this.triggersOf(ticket, ticket.undelivered), left = this.untaken(ticket, ticket.undelivered)
    ticket.undelivered = []
    this.repo.tickets.save(ticket)
    this.letGo(ticket.id, waiting, left)
  }
  /** Replace a ticket's running Assignment with a new one that receives `note` first, and queue it for launch. */
  restart(ticket: Ticket, running: Assignment, reason: string, note: string): void {
    this.endAssignment(ticket, running, reason)
    this.requeueUntaken(ticket, running)
    const assignment = this.newAssignment(ticket)
    const at = this.now()
    const input: TicketInput = { id: key('input', ticket.id, 'restart', assignment.id), kind: 'text', text: note, at, by: 'internal' }
    ticket.inputs.push(input); ticket.undelivered.push(input.id); ticket.updatedAt = at
    this.repo.tickets.save(ticket)
    this.options.executor.start(ticket, assignment)
  }
  /**
   * Put back, ahead of what waits, the Trigger Inputs delivered to `replaced` that no step of its worker took: a cancel may
   * have dropped them, or a step that claimed them was cut off, and the new Assignment's launch takes a copy still waiting
   * in the Session out, so its delivery is the only one. An earlier end let go of what earlier Assignments left.
   */
  private requeueUntaken(ticket: Ticket, replaced: Assignment): void {
    const untaken = ticket.inputs.filter(input => input.kind === 'trigger' && input.readAt === null && input.deliveredTo === replaced.id
      && !ticket.undelivered.includes(input.id))
    ticket.undelivered.unshift(...untaken.map(input => input.id))
  }
  /**
   * End a ticket with its outcome. `at` records when the ending fact happened, such as a PR merge, and `reason` says
   * why in words, by default the outcome. The ticket lets go (see `letGo`) of the messages its worker never received, and of
   * the person's messages it decides that its worker did not read before its latest report or turn end, the report that
   * ends the ticket included (see `readBefore`), and neither acknowledged, answered nor handed back: one may have come while
   * the worker wrote the report that ends the ticket, or after its turn ended, and either way it can no longer hand it back.
   */
  end(ticketId: string, by: TicketEndBy, outcome: TicketOutcome, at = this.now(), reason?: string): void {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket)) return
    const stopping = ticket.assignments.filter(assignment => assignment.state !== 'ended')
    const why = reason && reason !== outcome ? { reason } : {}
    const until = readUntil(ticket)
    const waiting = this.triggersOf(ticket, ticket.undelivered)
    const left = this.untaken(ticket, ticket.inputs.flatMap(input => input.kind === 'trigger'
      && (!readBefore(input, until) || ticket.undelivered.includes(input.id)) ? [input.id] : []))
    // An end dated earlier, such as a PR's merge, does not move the ticket's last change back.
    ticket.ended = { at, by, outcome, ...why }; ticket.undelivered = []; ticket.updatedAt = this.now()
    // 预结案随结束一起了结：正式关单读完了它的结局与摘要，人工停止也不再留着待关单的记录。
    delete ticket.pendingClose
    delete ticket.attention; delete ticket.delivery
    // The Assignments the end stops end with it; the ticket's end says why.
    for (const assignment of stopping) { assignment.state = 'ended'; assignment.endedAt = at }
    this.repo.tickets.save(ticket)
    this.letGo(ticketId, waiting, left)
    this.emit('ticket.ended', { ticketId, by, outcome, ...why, ...ticket.followups?.length ? { followups: ticket.followups } : {} })
    for (const assignment of stopping) this.options.executor.stop(ticket, assignment, reason ?? outcome)
  }
  /**
   * Whether a ticket's work has not finished at a close at `at`: its worker took up a person's message the ticket decides and
   * has not reported other than progress, or ended a turn, since its Session took that message into a step, or its latest
   * report is ready and the ticket still waits for the review layer's pass, or work resumed after the close, whose Assignment
   * started after it, likewise waits for that pass; a Policy change asks for no work.
   */
  private unfinished(ticket: Ticket, at: string): boolean {
    const until = readUntil(ticket, false)
    const taken = this.triggersOf(ticket, ticket.inputs.flatMap(input => input.kind === 'trigger' && !readBefore(input, until) ? [input.id] : []))
      .some(trigger => this.owners(trigger).includes(ticket.id) && this.takenUp(ticket, trigger))
    const latest = latestAssignment(ticket)
    // A ready report ends only through the review layer's pass (`Tickets.review` ends the ticket there, as `followsDone`
    // says); a fail delivers the reviewer's instruction as an Input, which keeps the ticket unfinished by itself.
    return taken || latest?.report?.state === 'ready' || Date.parse(latest?.createdAt ?? '') > Date.parse(at)
  }
  /** The Trigger the message replies to, by its Source: a Session's reply id or a Lark message's parent id. */
  private replied(trigger: Trigger): Trigger | undefined {
    return this.options.repliesTo?.(trigger)
      ?? (typeof trigger.meta.replyTo === 'string' ? this.repo.triggers.get(trigger.meta.replyTo) : undefined)
  }
  /**
   * Save a new ticket with its first Assignment and start it, emitting `ticket.created`: the one path an accept, a
   * maintenance ticket, and a review follow-up all take, so a further kind cannot drift from the others. `beforeStart` runs
   * once the ticket is stored and before its worker is launched, for what an accept carries.
   */
  private open(ticket: Ticket, beforeStart?: () => void): Ticket {
    const assignment = this.newAssignment(ticket)
    this.repo.tickets.save(ticket)
    beforeStart?.()
    this.options.executor.start(this.require(ticket.id), assignment)
    this.emit('ticket.created', { ticketId: ticket.id, decisionId: ticket.decisionId, strength: ticket.mandate.strength })
    return this.require(ticket.id)
  }
  /** Add a pending Assignment; a failed delivery to the one before it no longer concerns the ticket. */
  private newAssignment(ticket: Ticket): Assignment {
    const assignment: Assignment = { id: key('assignment', ticket.id, String(ticket.assignments.length)), state: 'pending', createdAt: this.now() }
    ticket.assignments.push(assignment)
    delete ticket.delivery
    return assignment
  }
  private endAssignment(ticket: Ticket, assignment: Assignment, reason: string, note?: string): void {
    assignment.state = 'ended'; assignment.endedAt = this.now(); assignment.endedReason = reason
    if (note) assignment.endedNote = note
    this.emit('assignment.ended', { ticketId: ticket.id, assignmentId: assignment.id, reason })
  }
  /**
   * Give an open ticket's Executor a fact as a note Input, such as what another ticket found; it grants nothing (see `TicketInput`).
   * @throws UserError when the ticket is unknown or has ended.
   */
  note(ticketId: string, text: string): Ticket {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket)) throw new UserError('ticketEnded')
    const at = this.now()
    this.addInput(ticket, { id: key('input', ticketId, 'note', at, text), kind: 'note', text, at })
    return this.require(ticketId)
  }
  /**
   * Record the orchestrator's decision that an open ticket waits for prerequisite tickets (`orchestrator_authorize` with
   * `hold`, 2026-12-09; rewritten 2026-12-27). A hold only ever waits for live tickets: `watchTickets` is required,
   * names other tickets that have not ended, and ending all of them activates this ticket. Unconditional holds (no
   * prerequisite) and the old worker / schedule / external waits are refused. Nothing is delivered to the worker, no
   * Assignment starts and `authorizedAt` stays, so the report the decision answered needs no verdict (see
   * `DshExecutor.pendingReview`). The review layer cannot call this (see `orchestrator_authorize`).
   * `sinceAt` is the start of the continuous stretch and is kept while the same step is still covered.
   * @throws UserError when the ticket is unknown or has ended, the request is unconditional, or a watched ticket is
   * unknown, this ticket itself, or already ended.
   */
  hold(ticketId: string, reason: string, request: HoldRequest = {}): Ticket {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket)) throw new UserError('ticketEnded')
    if (request.kind !== undefined && request.kind !== 'waiting_tickets') throw new UserError('holdPrerequisite')
    const ids = [...new Set((request.watchTickets ?? []).map(id => id.trim()).filter(Boolean))]
    if (!ids.length) throw new UserError('holdPrerequisite')
    const all = this.repo.tickets.list()
    const watchTickets = ids.map(id => {
      const watched = all.find(item => ticketIdMatches(id, item.id))
      if (!watched) throw new UserError('unknownTicket')
      if (watched.id === ticketId) throw new UserError('holdSelf', { ticket: id })
      if (watched.ended) throw new UserError('holdWatchEnded', { ticket: watched.id })
      return watched.id
    })
    const at = this.now()
    // 2026-12-20：sinceAt 是首次连续进入 hold 的起点。旧 hold 仍覆盖当前这一步时沿用（刷新 / 续写不重置）；
    // 被新报告、Input 或授权推进过（等于已恢复执行），或根本没有旧 hold 时，从这一刻重新起算。
    const sinceAt = ticket.hold && holdCovers(ticket) ? ticket.hold.sinceAt ?? ticket.hold.at : at
    ticket.hold = { at, sinceAt, reason, kind: 'waiting_tickets', watchTickets: [...new Set(watchTickets)] }
    ticket.updatedAt = at
    this.repo.tickets.save(ticket)
    return this.require(ticketId)
  }
  /**
   * Re-emit the blocked review verdict for a ticket that is stuck (blocked, no hold, no attention): the orchestrator's
   * intake may have missed the original `ticket.review_settled`, so this gives it one more decision to act on. Idempotent
   * in effect only by the caller's throttle; it does not change state.
   * @returns whether the event was emitted.
   */
  resubmitReviewSettled(ticketId: string): boolean {
    const ticket = this.repo.tickets.get(ticketId)
    if (!ticket || !liveTicket(ticket) || ticket.hold || ticket.attention || ticket.reviewState?.state !== 'blocked') return false
    // A fresh resubmit time makes a fresh decision id / message id: the previous decision's delivery record and DSH's
    // message history would otherwise swallow every later retry of the same unchanged blocked round.
    ticket.reviewState = { ...ticket.reviewState, resubmitAt: this.now() }
    this.repo.tickets.save(ticket)
    this.emit('ticket.review_settled', { ticketId, review: 'blocked', summary: ticket.reviewState.summary ?? ticket.title })
    return true
  }
  /**
   * Subscribe an open ticket to a Thread its Executor found related, for context: see `Thread.context`.
   * @returns false when the ticket follows the Thread already.
   * @throws UserError when the ticket is unknown or has ended.
   */
  followForContext(ticketId: string, ref: ThreadRef): boolean {
    if (!liveTicket(this.require(ticketId))) throw new UserError('ticketEnded')
    if (this.thread(ref).subscriptions.includes(ticketId)) return false
    this.subscribe(ticketId, ref)
    const thread = this.thread(ref)
    thread.context = [...thread.context ?? [], ticketId]
    this.repo.threads.save(thread)
    return true
  }
  /** Subscribe a ticket to a Thread; later Triggers on it reach the ticket as Inputs, as the ticket's own once it was for context. */
  private subscribe(ticketId: string, ref: ThreadRef): void {
    const thread = this.thread(ref)
    if (!thread.subscriptions.includes(ticketId)) { thread.subscriptions.push(ticketId); this.emit('thread.subscribed', { threadKey: thread.key, ticketId }) }
    if (thread.context?.includes(ticketId)) thread.context = thread.context.filter(id => id !== ticketId)
    this.repo.threads.save(thread)
  }
}
