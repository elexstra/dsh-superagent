/**
 * Follow-up ticket lifecycle for `Tickets`: creating, aggregating and closing the follow-up work a review lists outside
 * a ticket's mandate, extracted from `tickets.ts` as a composition delegate (behavior unchanged).
 */
import { key } from './ids.ts'
import { UserError } from './errors.ts'
import { aggregateKeyOf, FOLLOWUP_SOURCE_AGGREGATE_SIZE, FOLLOWUP_TAG_AGGREGATE_SIZE, followupChain, followupGroups, followupSourceGroups,
  latestReport, liveTicket, maintenanceTicket, scopeItems, tookUp, unclaimedFollowups, verdictOf } from './model.ts'
import { publicChannel } from './channels.ts'
import type { FollowupGroup, FollowupNeedsReply, FollowupSourceGroup, Mandate, MandateBasis, ReopenReason, Ticket, TicketInput } from './model.ts'
import type { AnchorRequest } from './authority.ts'
import type { EngineOptions } from './part.ts'
import type { DomainEvents, Policy, Repositories } from './ports.ts'

/** A list of follow-ups as the numbered lines an Input carries it in. */
const numberedList = (items: readonly string[]): string => items.map((text, index) => `${index + 1}. ${text}`).join('\n')
/**
 * 一条 followup 链允许自己往下走的层数，根算 0（见 `followupChain`），2026-12-12 主人定稿第 6 条：手工开单到了这一层
 * 之上就不再开单、也不留 hold——`createFollowup` 返回 `FollowupNeedsReply`，条目留在池里；这一层随即写成
 * `followup_tail` 契约、由契约总线直达前厅信箱（禁止再经 `orchestrator_reply` 向前厅发同一层纯文本）。理由不再能放行
 * 这一层（同一条定案
 * 把 reason 的自签拔掉）：链要继续只有两条不走这个工具的路——来源会话把信息变成 trigger 经 route accept 另开一张 root 层
 * 的新单，ask 的回复同样作为 trigger 回来。聚合单不受这里限制（第 5 条，见 `aggregateFollowups`）。
 */
const FOLLOWUP_CHAIN_DEPTH = 2

/** What the follow-up lifecycle reads from and asks of its `Tickets` owner. */
export interface TicketFollowupsHost {
  readonly repo: Repositories
  now(): string
  policy(): Policy
  require(ticketId: string): Ticket
  emit<K extends keyof DomainEvents>(type: K, data: DomainEvents[K]): void
  addInput(ticket: Ticket, input: TicketInput): void
  authorize(ticketId: string, instruction: string, request?: AnchorRequest, toReview?: boolean, reopenReason?: ReopenReason,
    internal?: boolean, by?: 'review' | 'orchestrator' | 'internal'): Ticket
  open(ticket: Ticket): Ticket
  /** `EngineOptions.prepareFollowup`: gives the follow-up its Execution beside the source ticket's directory. */
  prepareFollowup?: EngineOptions['prepareFollowup']
}

/**
 * The follow-up lifecycle: creates the ticket a review's outside-mandate items become, joins linked tails and
 * aggregates pools, and closes follow-ups without opening a ticket for them.
 */
export class TicketFollowups {
  constructor(private readonly deps: TicketFollowupsHost) {}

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
    const source = this.deps.require(sourceId)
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
    const all = this.deps.repo.tickets.list()
    const linked = [...new Set(links ?? [])].filter(id => id !== sourceId).map(id => this.deps.require(id))
    for (const ticket of linked) {
      if (liveTicket(ticket)) throw new UserError('followupSourceOpen')
      // 并进来的维修单与主来源同一道门：没有执行目录的历史老单不接手（在办单已由上一行拒收）。
      if (maintenanceTicket(ticket) && !ticket.execution) throw new UserError('followupSourceMaintenance')
    }
    const tails = linked.map(ticket => ({ ticket, items: unclaimedFollowups(ticket, all) })).filter(tail => tail.items.length)
    // 重试认得出同一张：id 只由调用给出的东西决定（来源、条目、链接的单），不随尾巴此刻被接走多少而变。
    const id = key('ticket', 'followup', sourceId, ...recorded, ...linked.map(ticket => `link:${ticket.id}`))
    const existing = this.deps.repo.tickets.get(id)
    if (existing) return existing
    // 条目录入即照用：点名的就是这张单要接的活，判死的、被接走的不在这里过滤（闸在上面）。来源这一侧没有尾巴时，
    // 并进来的源单仍可以带活，所以两者都空才算无可开。
    const items = recorded
    if (!items.length && !tails.length) throw new UserError('noFollowups')
    // Nothing is created before these hold: a live ticket still owns its follow-ups, and a source without an Execution has
    // nowhere to put the follow-up ticket (a maintenance ticket among them, see `closeMaintenance`).
    if (liveTicket(source)) throw new UserError('followupSourceOpen')
    if (!source.execution) throw new UserError('followupSourceMaintenance')
    const at = this.deps.now()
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
      this.deps.repo.tickets.save(source)
      this.deps.emit('followup.needsReply', { ticketId: sourceId })
      return { needsReply: true, depth, limit: FOLLOWUP_CHAIN_DEPTH, items: carried }
    }
    return this.openFollowup(source, blocks, at, { ...title === undefined ? {} : { title }, ...context ? { context } : {} })
  }
  /**
   * 把池里的 follow-up 收成聚合单（2026-12-12 主人定稿第 3、5、7、9 条；2026-12-18 加了按来源那一套）。先按来源：
   * 同一张来源单有 `FOLLOWUP_SOURCE_AGGREGATE_SIZE` 条以上已判 confirmed、未被接手的条目时，开一张单把它们整套接走。
   * 再按标签：某个标签的跨来源池攒够 `FOLLOWUP_TAG_AGGREGATE_SIZE` 条时同样开一张，接走该标签全部未接手条目。
   * 两套都只读 `aggregatablePool` 这一个池视图（来源还有未判条目、或最后一次写还没过 `FOLLOWUP_AGGREGATE_SETTLE_MS`
   * 时整张等着），时间只用引擎的 `this.deps.now()`，每开一张都重新读池，所以同一条目不会被两张单接走。满额优先于链深：
   * 这里不看 `FOLLOWUP_CHAIN_DEPTH`，所以聚合单可以突破两代。不满额什么也不开——没有兜底，只等凑满、手工开单或
   * `closeFollowups` 关掉。同一组同时只有一张在办，它结束之后池里再满一次才开下一张。
   * @returns the tickets it opened, in the order the pools reached their thresholds.
   */
  aggregateFollowups(): Ticket[] {
    const opened: Ticket[] = [], skipped = new Set<string>()
    for (;;) {
      const all = this.deps.repo.tickets.list()
      const now = this.deps.now()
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
    return this.openFollowup(source, [{ id: source.id, items: group.items.map(item => item.text) }], this.deps.now(),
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
    return this.openFollowup(primary, blocks, this.deps.now(), { aggregate: { tag: group.tag }, title: `${group.tag} 聚合单` })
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
    const existing = this.deps.repo.tickets.get(id)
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
    ticket = this.deps.prepareFollowup?.(ticket, source) ?? ticket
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
    return this.deps.open(ticket)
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
    const source = this.deps.require(sourceId)
    const items = (followups?.length ? followups : source.followups ?? []).map(text => text.trim()).filter(Boolean)
    if (!items.length) throw new UserError('noFollowups')
    const why = reason?.trim() ?? ''
    if (!why) throw new UserError('followupCloseReason')
    if (liveTicket(source)) throw new UserError('followupSourceOpen')
    const closed = new Set((source.followupClosures ?? []).flatMap(closure => closure.items))
    const added = items.filter(text => !closed.has(text))
    if (!added.length) return source
    const at = this.deps.now()
    source.followupClosures = [...source.followupClosures ?? [], { at, reason: why, items: added }]
    source.updatedAt = at
    this.deps.repo.tickets.save(source)
    return this.deps.require(sourceId)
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
    const matches = this.deps.repo.tickets.list().filter(ticket => tookUp(ticket, sourceId)
      && items.some(text => scopeItems(ticket.mandate.scope).includes(text)))
    const newest = (kept: readonly Ticket[]): Ticket | undefined => [...kept]
      .sort((a, b) => (b.ended?.at ?? b.createdAt).localeCompare(a.ended?.at ?? a.createdAt))[0]
    const live = newest(matches.filter(liveTicket))
    if (live) return { resume: live }
    // 跨来源同题（工单 2071a2083）：不同线程各报一次同一件事时，review 列出的条目会逐字相同。同一段话已有在办工单在做，
    // 并进那张单而不是按来源另开一张——多单同修一个毛病的另一条路，判据与同源那条一样是逐字相等，不做相似度猜测。
    const elsewhere = newest(this.deps.repo.tickets.open().filter(ticket => !tookUp(ticket, sourceId)
      && items.some(text => scopeItems(ticket.mandate.scope).includes(text))))
    if (elsewhere) return { resume: elsewhere }
    const policy = this.deps.policy()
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
    if (widened) this.deps.repo.tickets.save(target)
    if (liveTicket(target)) {
      this.deps.addInput(target, { id: key('input', target.id, 'followup', ...blocks.map(block => block.id), ...items), kind: 'text', at, by: 'internal',
        text: `This ticket also takes up ${this.tookUp(blocks)}` })
      return this.deps.require(target.id)
    }
    // 工单已结束，`addInput` 只把它记成未投递的一条，不会重新唤起它（`addInput` 到非在办单为止，`wake` 只认人的消息）：
    // 续做要走 `authorize`，它清掉等待、建新 Assignment 并启动 worker，正文也随那条 instruction 一起投出去。
    return this.deps.authorize(target.id, blocks.length === 1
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
}
