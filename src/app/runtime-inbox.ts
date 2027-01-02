/**
 * 主会话收件箱 / 决策投递状态机：把待递出的决策按窗口合批、按实态复核、按请求 id 去重。
 * 从 runtime.ts 提取（组合委托），行为与导出契约保持不变。
 */
import { key, unclaimedFollowups, unclaimedFollowupsOf, type Ticket } from '../core/index.ts'
import { batchNotice, closeRequestDecision, followupDecision, renderNotice, reviewBlockedDecision, reviewSettledDecision, verifyDecision } from './notices.ts'
import type { Engine } from '../core/engine.ts'
import type { Store } from './store.ts'
import { KV } from '../kv.ts'
import type { DeliveryPlace } from './delivery.ts'
import type { Sessions } from './sessions.ts'

const now = (): string => new Date().toISOString()

/** The inbox a delivery takes: fixed, or read from the Session's status when it leaves (see `deliveryMode`). */
export type InboxMode = 'queue' | 'steer' | (() => 'queue' | 'steer')
/** The inbox a delivery takes now: a fixed mode, or the one its source reads from the Session's status. */
export const inboxMode = (mode: InboxMode): 'queue' | 'steer' => typeof mode === 'function' ? mode() : mode

/** One delivery the main Session owes, rendered once and waiting for the batch it leaves in (see `InboxDelivery.deliver`). */
export interface InboxItem {
  id: string
  text: string
  /** A lone candidate card picks its inbox when it leaves; a batch always queues for the next one. */
  mode: InboxMode
  /** Whether this item's source reads `decisionDelivered` as its record (see `InboxDelivery.deliver`). */
  record: boolean
  /** The Eval a candidate card belongs to: its deadline starts when this message enters the main Session's history. */
  evalId?: string
  /** A step that leaves alone: it is never bundled with the decisions waiting beside it (see `InboxDelivery.takeBatch`). */
  solo?: boolean
  done: Promise<void>
  resolve: () => void
  reject: (error: unknown) => void
}

/** 主会话的收件箱最多等这么久（从第一条进箱起算，后来的并入、不重新计时）再一起递出；2026-12-02 主人定稿：多条评估完成的待决策在一轮里一起评估。 */
export const INBOX_WINDOW_MS = 2_000
/**
 * 一批最多几条、多少字节，两者取小：2026-12-02 只读查库 89 条 followup 决策实测，一条正文中位 664 字符 / 1186 字节、
 * p90 1074 / 2012、最大 1597 / 2908，5 条中位 3335 字符 / 5841 字节，正是一页 `orchestrator_read` 的规模（4000 字符），
 * 模型一次读得全；5 条最长的 6917 字符 / 12704 字节由 `INBOX_BYTES` 截到 2–3 条。上限不按窗口给：同一份日志里
 * orchestrator 的窗口是 1048576 token、最近一次请求占 435818（41.6%），按条数能装七十条——卡住的是一轮里逐条判断
 * 不漏条，不是窗口。
 */
export const INBOX_ITEMS = 5
export const INBOX_BYTES = 8_000
/**
 * 主会话决策的请求 id 前缀，形如 `<prefix><工单>:<状态时刻>`：这些 id 的条目在出门前按现成判据重算（见
 * `InboxDelivery.inboxDecision`），已不欠的当场截掉。其它投递（候选卡、回执）没有可复核的判据，原样送。
 */
export const DECISION_PREFIXES = ['close-request:', 'close-reminder:', 'review-blocked:', 'followups:', 'verify:'] as const

/** A decision an ended ticket still owes the main Session: its request id and value (see `followupDecision`, `verifyDecision`). */
export type StartupDecision = { id: string; value: Record<string, unknown> }

export interface InboxHost {
  readonly store: Store
  readonly sessions: Pick<Sessions, 'prompt' | 'promptedId' | 'holds' | 'locate'>
  readonly engine: Pick<Engine, 'candidateSent'>
  readonly logger: { warn: (msg: string, ...args: unknown[]) => void }
  readonly masterId: string
  closing(): boolean
  paused(): boolean
  track(work: Promise<unknown>): void
  mainTurn(): number | undefined
}

/**
 * Replays what ended tickets still owe the main Session after a restart: the follow-ups no follow-up ticket has taken
 * up yet (the taken ones belong to the ticket that carries them, see `unclaimedFollowups`), and the ends whose
 * verification is still pending, each at most once however its earlier delivery ended (see `deliverDecision`).
 * One ticket scan feeds every ticket: scanning the table inside the loop made a start quadratic in tickets
 * (546 scans of 546 tickets, 58.9 s measured on the 2026-12-09 store).
 * `skip` names the tickets whose following items the main Session already read in a close request: their end's
 * follow-up and verification decisions are not re-sent (`close-request` itself stays `deliver`'s business).
 */
export function replayDecisions(store: Pick<Store, 'tickets'>, deliver: (kind: 'decision' | 'verification' | 'close', decision: StartupDecision) => void,
  skip?: (ticket: Ticket) => boolean): void {
  const records = store.tickets.list()
  // 一次全表扫描算出每张单未接手的条目：逐单调用 `unclaimedFollowups` 会让开场变成 O(n²)（见 `unclaimedFollowupsOf`）。
  const unclaimed = unclaimedFollowupsOf(records)
  for (const ticket of records) {
    const skipped = skip?.(ticket) ?? false
    const decision = followupDecision(ticket, unclaimed.get(ticket.id) ?? [], records)
    if (decision && !skipped) deliver('decision', decision)
    // 被链深闸住的那一层，重启后由下面的契约补报接手，不再是主会话的一条决策。
    // review 已结的一轮（交卷待关单或报阻）同样欠一条决策（2026-12-20）：重启后 orchestrator 仍要关单、退回或裁决。
    const settled = reviewSettledDecision(ticket)
    if (settled) deliver('close', settled)
    const verification = verifyDecision(ticket, records)
    if (verification && !skipped) deliver('verification', verification)
  }
}

/** Inbox/decision delivery state machine (composition delegate owned by Runtime). */
export class InboxDelivery {
  readonly inbox = new Map<string, InboxItem>()
  private inboxTimer?: ReturnType<typeof setTimeout>
  private flushing?: Promise<void>
  private sending: InboxItem[] = []

  constructor(private readonly host: InboxHost) {}

  /** Items currently being sent (for settle on shutdown). */
  sendingItems(): readonly InboxItem[] { return this.sending }

  // Map-like accessors for test/compat introspection (runtime.inbox used to be the Map).
  get size(): number { return this.inbox.size }
  has(id: string): boolean { return this.inbox.has(id) }
  get(id: string): InboxItem | undefined { return this.inbox.get(id) }
  keys(): IterableIterator<string> { return this.inbox.keys() }
  values(): IterableIterator<InboxItem> { return this.inbox.values() }
  entries(): IterableIterator<[string, InboxItem]> { return this.inbox.entries() }
  /** The once-per-state reminder of a pre-close the main Session has read but neither closed nor returned. */
  private closeReminder(ticket: Ticket, decision: StartupDecision): StartupDecision {
    return { id: `close-reminder:${ticket.id}:${ticket.pendingClose!.proposedAt}`, value: decision.value }
  }
  /**
   * The decision family and ticket an inbox id names (`<prefix><ticket>:<state at>`); `undefined` for any other
   * delivery (a candidate card, a receipt). One parse serves both the send-time re-check and the per-ticket sweep.
   */
  private decisionOf(id: string): { prefix: typeof DECISION_PREFIXES[number]; ticketId: string } | undefined {
    const prefix = DECISION_PREFIXES.find(item => id.startsWith(item))
    if (!prefix) return undefined
    const ticketId = id.slice(prefix.length, id.indexOf(':', prefix.length))
    return ticketId ? { prefix, ticketId } : undefined
  }
  /**
   * The decision a waiting delivery names, recomputed from the store as it is now: `null` when the id is not one of
   * `DECISION_PREFIXES` (a candidate card or a receipt is not re-checked), `undefined` when the decision is no longer
   * owed, and the fresh decision when it is. Each prefix uses the function that raised it
   * (`closeRequestDecision` / `reviewBlockedDecision` / `followupDecision` + `unclaimedFollowups` / `verifyDecision`):
   * there is no second rule for what an entry is worth.
   */
  private inboxDecision(id: string, records?: readonly Ticket[]): StartupDecision | undefined | null {
    // 关停途中库可能已经关了：把条目留给 `settleInbox` 去 reject，不在这里读库。
    if (this.host.closing()) return null
    const named = this.decisionOf(id)
    if (!named) return null
    const ticket = this.host.store.tickets.get(named.ticketId)
    // 单都不在了，就没有什么可决定的。
    if (!ticket) return undefined
    // 按前缀各用各的生成函数：close-request 与 review-blocked 可以在同一张单上并存
    // （提问分支与 reviewGateFailed 都不清 pendingClose），拿 reviewSettledDecision 一把判会把仍欠的那条截掉，
    // 而重放只重算 blocked，等于丢单。
    if (named.prefix === 'close-request:') return closeRequestDecision(ticket)
    if (named.prefix === 'review-blocked:') return reviewBlockedDecision(ticket)
    if (named.prefix === 'close-reminder:') {
      const pending = ticket.pendingClose
      if (!pending || ticket.ended || ticket.revoked) return undefined
      const decision = closeRequestDecision(ticket)
      return decision ? { id: `close-reminder:${ticket.id}:${pending.proposedAt}`, value: decision.value } : undefined
    }
    const all = records ?? this.host.store.tickets.list()
    return named.prefix === 'followups:'
      ? followupDecision(ticket, unclaimedFollowups(ticket, all), all)
      : verifyDecision(ticket, all)
  }
  /**
   * Whether this end's pre-close decision was recorded as delivered: its id is
   * `close-request:<ticket>:<pendingClose.proposedAt>`, and `Tickets.close` ends the ticket at `pendingClose.at`
   * (the two are written equal).
   */
  closeRequestRecorded(ticketId: string, at: string): boolean {
    return this.host.store.get(KV.runtime.decisionDelivered(`close-request:${ticketId}:${at}`)) !== undefined
  }
  /**
   * Whether this ticket's pre-close decision already reached the main Session before this end, judged within a known
   * open turn: a caller whose host reports no turn events (tests, or a host that never sends them) keeps the old
   * immediate delivery instead of being held on a round the runtime cannot judge (see `mainTurn`).
   */
  closeRequestDelivered(ticketId: string, endedAt: string): boolean {
    if (this.host.mainTurn() === undefined) return false
    return this.closeRequestRecorded(ticketId, endedAt)
  }
  /**
   * 出门前复核一条待发投递：已不欠的当场截掉（来源 resolve，什么都不发，也不为没发出去的东西写 `decisionDelivered`
   * 记录）。id 变了说明旧条目已被新的状态取代（预结案换了 proposedAt、followup 清单换了结束时刻、blocked 与待关单
   * 互换），同样丢掉：新条目由状态变化的那条投递路径（事件或 turn/end 兜底）重新送来，这里不改写它的身份。
   * 仍欠且 id 相同的按当前决策重渲染，等它的时候清单缩了也不会把旧清单发出去。
   * @returns 条目是否留在收件箱里。
   */
  private recheck(item: InboxItem, records?: readonly Ticket[]): boolean {
    const current = this.inboxDecision(item.id, records)
    if (current === null) return true
    if (!current || current.id !== item.id) { this.drop(item); return false }
    item.text = renderNotice(current.value)
    return true
  }
  /** 截掉一条待发投递，不发送、不记账：它有了结果，但什么都没有递出去。 */
  private drop(item: InboxItem): void {
    if (!this.inbox.delete(item.id)) return
    item.resolve()
  }
  /**
   * 复核待发投递，一张单的或全部的：这张单上一个动作已经办完的部分当场截掉，不等窗口（见 `recheck`）；
   * 仍欠的留着。正在发送的那批不碰：它已经在路上，截不掉。
   */
  recheckInbox(ticketId?: string): void {
    const sending = new Set(this.sending.map(item => item.id))
    // 一趟只读一次工单表：逐条调用判据时共用这份快照，不每条全表扫描。
    let records: Ticket[] | undefined
    for (const item of [...this.inbox.values()]) {
      if (sending.has(item.id)) continue
      if (ticketId !== undefined && this.decisionTicket(item.id) !== ticketId) continue
      records ??= this.host.store.tickets.list()
      this.recheck(item, records)
    }
  }
  /** The ticket a waiting decision names, from its request id; `undefined` for any other delivery. */
  private decisionTicket(id: string): string | undefined {
    return this.decisionOf(id)?.ticketId
  }
  /**
   * Hands one delivery to the main Session's inbox and resolves once a message carrying it went out. Deliveries leave in a
   * window that starts with the first one (`INBOX_WINDOW_MS`) and in batches of `INBOX_ITEMS` / `INBOX_BYTES`, so the
   * decisions an evaluation leaves pending are assessed in one turn instead of one turn each (2026-12-02 主人定稿).
   *
   * 批是投递形态，不是关系数据：一批只装「恰好一起到达的待办」，不改工单上的任何字段；多条需求并进一张工单是
   * `origin.links`（多单链接）管的事，这里绝不碰——把几条并成一件的活儿，留给拿到整批的那一轮主会话去判断。
   * 两条投递只有请求 id 相同才算同一条，这里不比较正文。
   *
   * `record` says who keeps the record of "this one went out": a decision's record is `decisionDelivered`, which is what
   * makes a restart skip it; a candidate card's is the `card` on its Eval (see `Evals.sent`), so the inbox must not write one
   * under its own name — that record would suppress the next card the same trigger deserves.
   */
  deliver(id: string, value: Record<string, unknown>, mode: InboxMode, record: boolean, solo = false, evalId?: string): Promise<void> {
    // A delivery already recorded is one this inbox does not owe, whichever start wrote the record.
    if (record && this.host.store.get(KV.runtime.decisionDelivered(id)) !== undefined) return Promise.resolve()
    const waiting = this.inbox.get(id)
    if (waiting) return waiting.done
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    this.inbox.set(id, { id, text: renderNotice(value), mode, record, ...(solo ? { solo } : {}), ...(evalId ? { evalId } : {}), done: promise, resolve, reject })
    // A `solo` step is one fixed step of every end, not one of the decisions a window gathers: it leaves as soon as no batch
    // is under way, never joining one. Only that item leaves, so the decisions beside it keep their window; it still leaves
    // alone, still waits while paused, and its failures are retried below.
    if (solo) this.host.track(this.flushSolo(id))
    else this.armInbox()
    return promise
  }
  /**
   * A `solo` step leaves at once, after a delivery already under way: it waits for that one rather than the window, so a
   * verification is never held two seconds behind a batch that started before it. Should a window start in between and take
   * its item with it, the window's own order applies instead (the item still leaves alone, see `takeBatch`).
   */
  private async flushSolo(id: string): Promise<void> {
    if (this.flushing) await this.flushing.catch(() => {})
    if (this.inbox.has(id)) await this.flushInbox(id)
  }
  /** Arms the batch window once, from the first waiting delivery: a later one joins it rather than postponing it. */
  private armInbox(): void {
    if (this.inboxTimer) return
    const timer = this.inboxTimer = setTimeout(() => { this.inboxTimer = undefined; this.host.track(this.flushInbox()) }, INBOX_WINDOW_MS)
    // A waiting batch must not hold the process open: each item's source keeps its own record for the next start.
    timer.unref()
  }
  /**
   * Delivers what the inbox holds, one batch at a time, until nothing is left. While processing is paused nothing leaves
   * the inbox — the pass that resumes processing delivers it (see `drainInbox`) — and a stop leaves the items to their
   * sources: an end replays at the next start and a candidate card keeps its `assessment` effect row.
   */
  private flushInbox(only?: string): Promise<void> {
    return this.flushing ??= this.sendBatches(only).finally(() => {
      this.flushing = undefined
      // 被拒收的那条留在箱里、窗口到点再单独试一次，不跟已经到过的那些捆在一起重投。
      if (this.inbox.size && !this.host.paused() && !this.host.closing()) this.armInbox()
    })
  }
  private async sendBatches(only?: string): Promise<void> {
    while (this.inbox.size && !this.host.paused() && !this.host.closing()) {
      const batch = this.sending = this.takeBatch(only)
      if (!batch.length) return
      const settled = await this.deliverBatch(batch)
      this.sending = []
      if (!settled) return
    }
  }
  /**
   * The oldest deliveries one message carries: `INBOX_ITEMS` at most, `INBOX_BYTES` of text at most, and one oversized one
   * alone. A `solo` step never joins a batch: with `only` it is that one item, and otherwise it is left for a later round of
   * the same flush, after the decisions around it went out in theirs.
   */
  private takeBatch(only?: string): InboxItem[] {
    // 出门前按实态复核（2026-12-22）：等窗口的这些条目可能已经被这一轮的别的动作办完了。
    if (only) {
      const item = this.inbox.get(only)
      if (item && !this.recheck(item)) return []
    } else this.recheckInbox()
    const items = [...this.inbox.values()].filter(item => !only || item.id === only)
    if (only) return items.filter(item => item.solo)
    const batch: InboxItem[] = []
    let bytes = 0
    for (const item of items) {
      if (item.solo) continue
      const size = Buffer.byteLength(item.text, 'utf8')
      if (batch.length >= INBOX_ITEMS) break
      if (batch.length && bytes + size > INBOX_BYTES) break
      bytes += size
      batch.push(item)
    }
    const solo = items.find(item => item.solo)
    return batch.length ? batch : solo ? [solo] : []
  }
  /**
   * Sends one batch as one message and records every delivery it carried. A lone delivery goes under its own request id
   * and mode, exactly as it did before batches existed. A message the Session refuses is retried item by item under each
   * item's own request id: one message carrying five decisions would otherwise sink four that would have arrived. The ones
   * that do arrive get their record; the refused one stays in the inbox and keeps none, so the next window sends it again
   * alone and never repeats the others.
   *
   * @returns whether every delivery of the batch settled; a held-back one stays in the inbox for the next window.
   */
  private async deliverBatch(batch: readonly InboxItem[]): Promise<boolean> {
    const id = batch.length === 1 ? batch[0]!.id : `batch:${key(...batch.map(item => item.id))}`
    const mode = batch.length === 1 ? inboxMode(batch[0]!.mode) : 'queue'
    // The card's Eval keeps its message id, so a step that takes it starts the deadline and a card that never arrives is recovered.
    const card = this.host.sessions.promptedId(id)
    for (const item of batch) if (item.evalId) this.host.engine.candidateSent(item.evalId, card)
    try {
      await this.host.sessions.prompt(this.host.masterId, id, batchNotice(batch.map(item => item.text)), mode)
    } catch (error) {
      // A send that stored the message and then failed leaves it in the history: `holds` says so, and recording the items
      // is what keeps a retry from saying the same thing twice.
      if (await this.host.sessions.holds(this.host.masterId, id).catch(() => false)) { this.record(batch); return true }
      this.host.logger.warn('dsh-superagent: delivering %d main-Session decision(s) as one message failed, sending them one by one: %s', batch.length, String(error))
      let settled = true
      for (const item of batch) if (!await this.deliverAlone(item)) settled = false
      return settled
    }
    this.record(batch)
    return true
  }
  /** Sends one delivery on its own, under the request id it carries in a batch too, and records it; `false` keeps it in the inbox. */
  private async deliverAlone(item: InboxItem): Promise<boolean> {
    if (item.evalId) this.host.engine.candidateSent(item.evalId, this.host.sessions.promptedId(item.id))
    try {
      await this.host.sessions.prompt(this.host.masterId, item.id, item.text, inboxMode(item.mode))
    } catch (error) {
      this.host.logger.warn('dsh-superagent: delivering the main-Session decision %s on its own failed, keeping it for the next window: %s', item.id, String(error))
      return false
    }
    this.record([item])
    return true
  }
  /** Records deliveries that went out and settles their sources: one record each, so a batch never marks a missed item as sent. */
  private record(items: readonly InboxItem[]): void {
    for (const item of items) {
      if (item.record) this.host.store.set(KV.runtime.decisionDelivered(item.id), now())
      this.inbox.delete(item.id)
      item.resolve()
    }
  }
  /** Delivers what waited while processing was paused, from the pass that resumes it: nothing else would wake the inbox. */
  drainInbox(): void {
    if (!this.inbox.size || this.host.paused() || this.inboxTimer || this.flushing) return
    this.host.track(this.flushInbox())
  }
  /** Settles what a stop left in the inbox or mid-send, so no source waits for a batch that will not go out; the sources retry at the next start. */
  settleInbox(): void {
    if (this.inboxTimer) { clearTimeout(this.inboxTimer); this.inboxTimer = undefined }
    const error = new Error('Orchestrator stopped before this delivery went out')
    for (const item of [...this.inbox.values(), ...this.sending]) item.reject(error)
    this.inbox.clear()
    this.sending = []
  }

  /**
   * Delivers a ticket end's follow-up decision to the main Session, and records the delivery under its request id so no
   * later start sends it again.
   *
   * The record is what a restart can rely on: a decision the main Session already received leaves nothing in its inbox
   * or history once a cancel dropped it, which is exactly the case `AgentDelivery.holds` cannot recognize — a start then
   * took it for a decision never delivered and sent it again (2026-11-30: 108 canceled decisions piled up in the main
   * Session's `next-turn` queue, 110 sent on 11-29 and 109 on 11-30, each start adding one per ended ticket). The
   * record is written after the delivery resolves: a crash before it leaves either the message in the inbox, which
   * `holds` deduplicates, or no message at all, which is what the replay is for.
   *
   * 2026-12-02：决策不再各自一条消息递出——它进收件箱，等窗口里的同伴一起走（见 `deliver`）；凭据由 `record` 按条写。
   */
  deliverDecision(decision: { id: string; value: Record<string, unknown> }): void {
    if (this.host.store.get(KV.runtime.decisionDelivered(decision.id)) !== undefined) return
    this.host.track(this.deliver(decision.id, decision.value, 'queue', true)
      .catch(error => { this.host.logger.warn('dsh-superagent: delivering the follow-up decision %s failed: %s', decision.id, String(error)) }))
  }
  /**
   * 核验决策（2026-12-06 主人定案：review 已完结的工单返回时主会话必须核验）不并进收件箱的批：它是每条完结固定的一步，
   * 不与同窗口的 followup 决策争批位。它仍走收件箱这条路，因此与 followup 决策同享暂停与失败重试：暂停时留在箱里、
   * 由恢复的那一趟补发；被拒收后留在箱里，窗口到点单独再试（见 `takeBatch` 的 `solo`）。请求 id 与凭据按条记，重启由
   * `initialize` 重放仍 pending 的核验。
   */
  deliverVerification(decision: { id: string; value: Record<string, unknown> }): void {
    this.deliverSolo(decision, 'verification')
  }
  /**
   * review 已结的一轮（2026-12-20）：交卷待关单的，orchestrator 决定正式关单还是退回；报阻的，由它决定继续、挂起、
   * 转人工或关单。与核验同一条 solo 投递路径，重启由 `replayDecisions` 重放。
   */
  deliverSettled(decision: { id: string; value: Record<string, unknown> }): void {
    this.deliverSolo(decision, 'review settled')
  }
  /** One fixed step of a ticket's lifecycle, delivered alone rather than batched with the decisions of a window. */
  private deliverSolo(decision: { id: string; value: Record<string, unknown> }, what: string): void {
    this.host.track(this.deliver(decision.id, decision.value, 'queue', true, true)
      .catch(error => { this.host.logger.warn('dsh-superagent: delivering the %s decision %s failed: %s', what, decision.id, String(error)) }))
  }
  /**
   * 回合收尾兜底（2026-12-22）：主会话一轮结束时按实态复核一次。
   * - 已结束的单：close-request 曾经送达过的不再重发同一批余项的 followups/verify——那些条目已逐条列在
   *   close-request 正文里，主会话可以带 verdicts 裁决或另调 orchestrator_followup；没送达过 close-request 的结束
   *   （PR merged、执行体自己结束等）照旧送核验。
   * - 仍在待关单的单：close-request 没送达就送它；已送达而这一轮既没关也没退的，只再提醒一次 close-request 本身
   *   （`close-reminder:<工单>:<预结案时刻>`，同一状态一次），不生成 followups/verify 对。
   * 每条用自己的请求 id，它带着算出它的状态时刻：同一欠项同一状态只补一次，状态变了才有新身份。
   * @param turnEndAt 触发本次收尾的 turn/end 时间（ms）：只把“在这之前已消费进历史”的 close-request 视为已读未处理，
   *   排除 turn/end 异步窗口里被新一轮刚取走并消费的 close-request。
   */
  async owedDecisions(turnEndAt: number): Promise<void> {
    if (this.host.closing() || this.host.paused()) return
    replayDecisions(this.host.store, (kind, decision) => {
      // 已在箱里等窗口的那条不再跟踪一次：窗口到点时它自己会走（出门前仍会复核）。
      if (this.inbox.has(decision.id)) return
      if (kind === 'decision') this.deliverDecision(decision)
      else if (kind === 'verification') this.deliverVerification(decision)
      else this.deliverSettled(decision)
    }, ticket => ticket.ended !== undefined && this.closeRequestDelivered(ticket.id, ticket.ended.at))
    // 待关单且原决策已送达：提醒一次它本身，不再重复余项。
    for (const ticket of this.host.store.tickets.list()) {
      if (ticket.ended || ticket.revoked || !ticket.pendingClose) continue
      const decision = closeRequestDecision(ticket)
      if (!decision) continue
      // 原决策还在箱里或从未送达：上面那条重放就是它的投递，这里不抢。
      if (this.inbox.has(decision.id) || !this.closeRequestRecorded(ticket.id, ticket.pendingClose.proposedAt)) continue
      const reminder = this.closeReminder(ticket, decision)
      if (this.inbox.has(reminder.id) || this.host.store.get(KV.runtime.decisionDelivered(reminder.id)) !== undefined) continue
      // 只有原 close-request 已被主会话消费进历史，且消费发生在本次 turn/end 之前，才算“已读未处理”。
      // locate 用 message id（dsh-superagent:<requestId>）；at <= turnEndAt 排除新一轮刚取走的 close-request。
      const promptedId = this.host.sessions.promptedId(decision.id)
      const place: DeliveryPlace = await this.host.sessions.locate(this.host.masterId, promptedId)
      if (place.where !== 'history' || place.at > turnEndAt) continue
      // locate 之后可能跨过一整个 turn：重读库并再次确认原 close-request 仍是“本轮之前已消费”。
      const fresh = this.host.store.tickets.get(ticket.id)
      if (!fresh || fresh.ended || fresh.revoked || !fresh.pendingClose) continue
      if (fresh.pendingClose.proposedAt !== ticket.pendingClose.proposedAt) continue
      const freshDecision = closeRequestDecision(fresh)
      if (!freshDecision || freshDecision.id !== decision.id) continue
      if (this.inbox.has(reminder.id) || this.host.store.get(KV.runtime.decisionDelivered(reminder.id)) !== undefined) continue
      const placeAfter: DeliveryPlace = await this.host.sessions.locate(this.host.masterId, promptedId)
      if (placeAfter.where !== 'history' || placeAfter.at > turnEndAt) continue
      this.deliverSettled(reminder)
    }
  }
}
