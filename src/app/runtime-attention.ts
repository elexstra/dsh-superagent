/**
 * Attention/reconcile, reply-binding, and air-ask guard for the main runtime.
 * Extracted from runtime.ts as a composition delegate (behavior unchanged).
 */
import { attentionMatter, contractOf, contractWake, followupTailMatter, staleContractStatus, type ContractMatter } from '../core/contracts.ts'
import { latestAssignment, maintenanceTicket, type Ticket, type Trigger } from '../core/index.ts'
import { key } from '../core/ids.ts'
import { endedWithoutReply, plain, textOf } from '../infra/session-message.ts'
import { KV } from '../kv.ts'
import type { Store } from './store.ts'
import type { Engine } from '../core/engine.ts'
import type { Effects } from './effects.ts'
import type { Sessions } from './sessions.ts'
import { workerSessionId } from '../executor/dsh.ts'
import type { AttentionReplyRef } from './tools/main.ts'

const now = (): string => new Date().toISOString()

export const MAINTENANCE_REPORT_NUDGE_MS = 30 * 60_000

/**
 * 主会话一轮里**成功**调用过这些工具，就算这一轮已经动过手（上报前厅、回执、派单、裁决），收尾再问一句也不算对空气喊话。
 * 只认成功的调用：失败的工具调用没有办成任何事（见 `correctAirAsk`）。只读工具（`orchestrator_read`、
 * `orchestrator_eval`、`orchestrator_review_history`）与纯记账 / 配置类工具（ticket note、status request、
 * settings / policy / prompts 保存）不在内：读了、记了却没办，仍然算没着落。
 */
export const ACTED_TOOLS = new Set(['dragon_report', 'orchestrator_reply', 'orchestrator_route', 'orchestrator_authorize', 'orchestrator_followup',
  'orchestrator_maintenance', 'orchestrator_maintenance_close', 'orchestrator_verify', 'orchestrator_revoke', 'orchestrator_rsi_review',
  'orchestrator_eval_decide', 'orchestrator_ticket_retry', 'orchestrator_ticket_interrupt', 'orchestrator_trigger_requeue',
  'orchestrator_thread_unsubscribe', 'swarm_decide', 'subagent'])
/**
 * 显性等回复的收尾句式（架构卷宗 §2.2）：说的是「等人点头」，不是陈述或提问事实。通配有界且不跨句号 / 换行，
 * 免得把一整篇报告算成一句等待。
 */
export const WAITING_FOR_REPLY = [/你说[^。\n]{0,30}我就/, /等你(?:拍板|确认|回复|决定|点头)/, /要不要[^。\n]{0,30}开[^。\n]{0,10}单/,
  /请确认后我再/, /(?:静候|恭候|期待)你的?(?:回复|指示|确认|拍板)/]
/** 补投的唯一纠偏提醒：说清没人会回，并只给两条出路（直接办 / `dragon_report`）。 */
export const AIR_ASK_REMINDER = '本轮你只在正文里等回复，但后台无人值守，没有人会回你。权限内可办的立刻调工具下放；超出权限或无法直接开单的立刻调 dragon_report 递交前厅。不要再问，直接办。'

/** 主会话的 orchestrator 工具参数里点名的工单，读不出就当作没有：只用于判定结果回来后复核哪张单的收件箱。 */
export function ticketIdOfToolArguments(args: string | undefined): string | undefined {
  if (!args) return undefined
  try {
    const parsed = JSON.parse(args) as { ticket_id?: unknown }
    return typeof parsed.ticket_id === 'string' && parsed.ticket_id ? parsed.ticket_id : undefined
  } catch { return undefined }
}

export interface AttentionHost {
  readonly store: Store
  readonly sessions: Pick<Sessions, 'prompt' | 'relay' | 'locate'>
  readonly engine: Pick<Engine, 'candidateSeen' | 'candidateLost' | 'reply'>
  readonly effects: Pick<Effects, 'pending' | 'enqueue'>
  readonly masterId: string
  readonly claimedCards: ReadonlySet<string>
  closing(): boolean
  loggerWarn(msg: string, ...args: unknown[]): void
  agent(sessionId: string): { session: { snapshotEvents(): readonly unknown[] }; status?: string } | undefined
  front(requestId: string, text: string): void
  sourceConfig(): { replySessionId?: string; addressed?: string; sessionIds?: { id?: string; owner?: unknown }[] } | undefined
}

/** Attention/reconcile/reply-binding collaborator owned by Runtime. */
export class RuntimeAttention {
  private readonly maintenanceNudges = new Map<string, { key: string; at: number }>()

  constructor(private readonly host: AttentionHost) {}

  /**
   * 登记一件已结算的 attention 契约：它的询问已清，等这一轮结束时把前厅的最终 assistant 回复（非人回复）Trigger
   * 绑上去。不要求也不取本轮的人话；同一轮多件契约共享这一轮的同一条助手回复。
   */
  deferAttentionReply(binding: AttentionReplyRef): void {
    const keyName = KV.runtime.attentionReply(binding.sessionId, binding.turn)
    this.host.store.atomic(() => {
      const current = this.host.store.get(keyName)
      const bindings = current?.bindings ?? []
      if (bindings.some(item => item.contractId === binding.contractId)) return
      this.host.store.set(keyName, { sessionId: binding.sessionId, turn: binding.turn,
        bindings: [...bindings, { contractId: binding.contractId, ticketId: binding.ticketId, attentionId: binding.attentionId }] })
    })
  }
  /**
   * 回合结束时把该轮最后一条助手回复做成 Session 来源的 agent_reply Trigger（id=那条助手消息、human:false、
   * owner 会话才带 owner），落库并把它的 id 补回契约 resolution.replyTriggerId。人话与助手回复被合成一条人
   * Trigger 的那种记录不参与这里：绑的只是助手回复本身。回合以 blocked/aborted/error 收尾时没有可绑的最终回复，
   * 清掉待绑记录即可；没有待绑记录的回合不做事。
   */
  finishAttentionReplies(sessionId: string, turn: number | undefined, reason: unknown): void {
    if (typeof turn !== 'number') return
    const keyName = KV.runtime.attentionReply(sessionId, turn)
    const pending = this.host.store.get(keyName)
    if (!pending?.bindings.length) return
    this.host.store.delete(keyName)
    if (endedWithoutReply(reason)) return
    const reply = this.lastAssistantReply(sessionId, turn)
    if (!reply) {
      this.host.loggerWarn('dsh-superagent: no assistant reply found to bind %d attention contract(s) of %s turn %d',
        pending.bindings.length, sessionId, turn)
      return
    }
    const trigger = this.attentionReplyTrigger(sessionId, reply, pending.bindings.map(item => item.contractId))
    if (!this.host.store.triggers.get(trigger.id)) {
      // Let the Session Source's turn/end handler receive the same agent_reply first when it is going to: saving the
      // Trigger synchronously here would make its Intake.receive return duplicate and swallow that candidate. The
      // microtask saves it only when no Source handler stored it (structured turns and tests without a Session Source).
      queueMicrotask(() => {
        try { if (!this.host.closing() && !this.host.store.triggers.get(trigger.id)) this.host.store.triggers.save(trigger) }
        catch (error) { this.host.loggerWarn('dsh-superagent: saving attention reply Trigger failed: %s', String(error)) }
      })
    }
    for (const binding of pending.bindings) {
      const contract = this.host.store.contracts.get(binding.contractId)
      if (!contract || contract.status !== 'answered' || !contract.resolution) continue
      if (contract.resolution.replyTriggerId === trigger.id) continue
      try { this.host.store.contracts.update(contract.id, { resolution: { ...contract.resolution, replyTriggerId: trigger.id } }) }
      catch (error) { this.host.loggerWarn('dsh-superagent: binding reply %s to contract %s failed: %s', trigger.id, contract.id, String(error)) }
    }
  }
  /** The Session events of one open turn's last assistant message carrying text; the assistant reply, never a human message. */
  private lastAssistantReply(sessionId: string, turn: number): { id: string; text: string } | undefined {
    const agent = this.host.agent(sessionId)
    const events = (agent?.session.snapshotEvents() ?? []) as readonly { type?: string; data?: unknown }[]
    let current: number | undefined
    let reply: { id: string; text: string } | undefined
    for (const event of events) {
      const data = event.data as { turn?: number; message?: { id?: unknown; content?: unknown } } | undefined
      if (event.type === 'turn/start') { current = typeof data?.turn === 'number' ? data.turn : undefined; continue }
      if (event.type !== 'assistant/message') continue
      const messageTurn = typeof data?.turn === 'number' ? data.turn : current
      if (messageTurn !== turn) continue
      const id = data?.message?.id
      if (typeof id !== 'string') continue
      const text = textOf(data?.message?.content)
      if (text) reply = { id, text }
    }
    return reply
  }
  /** Same shape the Session Source would give the turn's agent reply Trigger, saved without routing a second candidate. */
  private attentionReplyTrigger(sessionId: string, reply: { id: string; text: string }, contractIds: string[]): Trigger {
    const config = this.host.sourceConfig()
    const target = config?.replySessionId || sessionId
    const owner = config?.sessionIds?.some(entry => entry?.id?.trim() === sessionId
      && (entry.owner === true || String(entry.owner).trim().toLowerCase() === 'true')) ?? false
    return { id: reply.id, source: 'session', threads: [{ source: 'session', id: sessionId }],
      actor: { source: 'session', id: '' }, human: false, ...(owner ? { owner: true as const } : {}),
      ...(config?.addressed === 'direct' ? { addressed: 'direct' as const } : {}), at: now(), text: plain(reply.text),
      channel: { source: 'session', thread: target, address: { sessionId: target } },
      meta: { sessionId, agent_reply: true, attentionContractIds: contractIds } }
  }
  /** 复制重载后补收在启动空窗里已经结束的待绑回合；仍在进行中的回合留给 turn/end 监听。 */
  recoverAttentionReplies(): void {
    for (const keyName of this.host.store.keys(KV.runtime.attentionReply)) {
      const pending = this.host.store.get(keyName)
      if (!pending) continue
      const agent = this.host.agent(pending.sessionId)
      const events = (agent?.session.snapshotEvents() ?? []) as readonly { type?: string; data?: unknown }[]
      const ended = events.find(event => event.type === 'turn/end'
        && (event.data as { turn?: number } | undefined)?.turn === pending.turn)
      if (!ended) continue
      const reason = (ended.data as { reason?: unknown } | undefined)?.reason
      try { this.finishAttentionReplies(pending.sessionId, pending.turn, reason) }
      catch (error) { this.host.loggerWarn('dsh-superagent: recovering attention reply binding failed: %s', String(error)) }
    }
  }
  /**
   * 回合末防空喊（架构卷宗 §2.2 的机械守卫）：后台调度无人值守，正文里的「你说开我就开」没有人会回答，问题就此沉底。
   * 这一轮既没有**成功**调用上行 / 派单工具（`ACTED_TOOLS`，失败的结果不算）、最后一条正文又在显性等回复
   * （`WAITING_FOR_REPLY`）时，补投一次纠偏提醒并记告警；同一轮最多一次（`corrected`，防死循环）。
   * 判据只用主会话自己的回合事件，由 `watchCards` 记下。
   */
  correctAirAsk(turn: { turn: number; acted: boolean; lastText: string; corrected: boolean }, sessionId: string): void {
    if (turn.corrected || turn.acted) return
    if (!WAITING_FOR_REPLY.some(pattern => pattern.test(turn.lastText))) return
    turn.corrected = true
    this.host.loggerWarn('dsh-superagent: the orchestrator ended turn %d asking for a reply nobody will send (no acting tool called): %s',
      turn.turn, turn.lastText.slice(0, 200))
    this.host.sessions.prompt(sessionId, `air-ask:${sessionId}:${turn.turn}`, AIR_ASK_REMINDER, 'queue')
      .catch(error => { this.host.loggerWarn('dsh-superagent: delivering the air-ask reminder failed: %s', String(error)) })
  }
  /**
   * Reconciles the Evals whose card went out but was never seen, at every start and every pass: a card already in the
   * main Session history counts as seen at that step's time (not at this pass or restart), one still waiting in the
   * inbox waits, and one in neither is recovered within `REQUEUES`. An Eval whose card was never sent keeps its
   * `assessment` effect; a missing one is enqueued again, as the schema migration once did for every such Eval.
   */
  async reconcileCandidates(): Promise<void> {
    if (this.host.closing()) return
    for (const thread of this.host.store.threads.active()) {
      const evaluation = thread.evaluating
      if (!evaluation || evaluation.delivered) continue
      if (evaluation.card === undefined) {
        if (!this.host.effects.pending('assessment', evaluation.id)) this.host.effects.enqueue('assessment', evaluation.id, { triggerId: evaluation.triggerIds[0]! })
        continue
      }
      // A card the inbox is sending or a claimed step may still take is not lost.
      if (this.host.claimedCards.has(evaluation.card) || this.host.effects.pending('assessment', evaluation.id)) continue
      const place = await this.host.sessions.locate(this.host.masterId, evaluation.card)
      if (place.where === 'history') this.host.engine.candidateSeen(evaluation.card, new Date(place.at).toISOString())
      // A hot reload forgets the claims made before it: a card of a step still running is then in neither place, and judging
      // it lost would requeue it while the same card is on its way into history. Decide it after the Session is idle.
      else if (place.where === 'none' && this.host.agent(this.host.masterId)?.status !== 'running') this.host.engine.candidateLost(evaluation.card)
    }
  }
  /**
   * Auto-consumes front-hall contracts whose source matter the ticket pipeline already handled: an attention
   * replaced by a newer question, a question cleared/ended without needing the front hall, or a follow-up tail whose
   * items were all taken up or closed. It never consumes a live matter; those still wait for the front hall.
   */
  reconcileContracts(): void {
    if (this.host.closing()) return
    const pending = this.host.store.contracts.pending()
    if (!pending.length) return
    const tickets = this.host.store.tickets.list()
    for (const contract of pending) {
      const ticket = contract.sourceTicketId ? tickets.find(item => item.id === contract.sourceTicketId) : undefined
      const status = staleContractStatus(contract, ticket, tickets)
      if (!status) continue
      try { this.host.store.contracts.update(contract.id, { status }) } catch (error) {
        // A concurrent reader/decision may already have settled or moved it; the next pass sees the fresh row.
        this.host.loggerWarn('dsh-superagent: settling stale contract %s failed: %s', contract.id, String(error))
      }
    }
  }

  /**
   * Reminds the orchestrator about an open maintenance ticket whose latest report is ready but which was never
   * closed (a steered turn or a lost relay left it silent). The normal maintenance report path still carries the
   * full body; this is only the periodic floor, at most once per nudge window.
   */
  reconcileMaintenanceReports(): void {
    if (this.host.closing()) return
    const nowMs = Date.now()
    for (const ticket of this.host.store.tickets.list()) {
      if (!maintenanceTicket(ticket) || ticket.ended || ticket.revoked || ticket.hold || ticket.attention) continue
      const assignment = latestAssignment(ticket)
      const report = assignment?.report
      if (!assignment || !report) continue
      const reportAt = Date.parse(report.at)
      if (!Number.isFinite(reportAt) || nowMs - reportAt < MAINTENANCE_REPORT_NUDGE_MS) continue
      const reportKey = `${assignment.id}:${report.state}:${report.at}`
      const last = this.maintenanceNudges.get(ticket.id)
      if (last?.key === reportKey && nowMs - last.at < MAINTENANCE_REPORT_NUDGE_MS) continue
      const window = String(Math.floor(nowMs / MAINTENANCE_REPORT_NUDGE_MS))
      if (report.state === 'ready') {
        this.maintenanceNudges.set(ticket.id, { key: reportKey, at: nowMs })
        this.host.sessions.relay(key('maintenance-nudge', ticket.id, reportKey, window),
          `【维修单续办】维修单 ${ticket.id} 的 worker 已报 ready（assignment ${assignment.id}，${report.at}），但工单仍未关闭。\n`
          + `报告摘要：${report.summary.slice(0, 1500)}\n`
          + '请按维护流程复核并调用 orchestrator_maintenance_close（带重跑命令与实际输出）关单，或用 orchestrator_authorize 继续派工；不要只结束本轮。')
      } else if ((report.state === 'blocked' || report.state === 'failed')
        && assignment.state === 'running' && ticket.undelivered.length === 0
        && this.host.agent(workerSessionId(ticket.id))?.status !== 'running') {
        // 2026-12-27（维修单 6ae40692）：worker 报 blocked/failed 后工单归 orchestrator 裁决；它可能把工单挂在
        // 前置工单的 hold 上，而前置结案解除 hold 后没有任何输入会再叫醒 worker，orchestrator 又误以为它会自己复测。
        // 在这里补一条待指令提醒，逼它 authorize 下一步或按 ready 报告关单，不再让维修单在队列里空转。
        const release = ticket.holdReleases?.at(-1)
        this.maintenanceNudges.set(ticket.id, { key: reportKey, at: nowMs })
        this.host.sessions.relay(key('maintenance-wait', ticket.id, reportKey, release?.at ?? '', window),
          `【维修单待指令】维修单 ${ticket.id} 的 worker 已报 ${report.state} 后停住（assignment ${assignment.id}，${report.at}），`
          + `当前无 hold、无待投递输入，worker 也不在运行${release ? `；上次 hold 已于 ${release.at} 自动解除` : ''}。它不会自己复测或交 ready。\n`
          + `报告摘要：${report.summary.slice(0, 1500)}\n`
          + '请裁决：要它继续就用 orchestrator_authorize 把下一步写成 instruction（例如按一手来源重跑探针并报 ready）；'
          + '只有最新报告是 ready 后才能用 orchestrator_maintenance_close 关单，确需人拍板的按既有提问流程上报。')
      }
    }
  }

  private attentionAskId(attention: { id: string; askCount?: number }): string {
    const count = attention.askCount ?? 1
    return count > 1 ? key('attention-reply', attention.id, String(count)) : key('attention-reply', attention.id)
  }

  /**
   * Delivers the plain-text ask for a ticket's current attention to non-front channels once: the receipt under the
   * ask's deterministic id gates repeats, and the front-hall contract bus is the only front-hall path (Replies/Outbox
   * drop a front-hall duplicate when that attention's contract already exists). The ask is the question itself.
   */
  deliverAttentionAsk(ticket: Ticket): void {
    const attention = ticket.attention
    if (!attention) return
    const id = this.attentionAskId(attention)
    if (this.host.store.receipts.get(id)) return
    try {
      this.host.engine.reply({ purpose: 'attention', ticketId: ticket.id, question: attention.question, text: attention.question })
    } catch (error) {
      this.host.loggerWarn('dsh-superagent: delivering attention ask for %s failed: %s', ticket.id, String(error))
    }
  }

  /** Re-delivers any open ticket attention whose ask has no receipt yet (startup/reconcile 补投). */
  reconcileAttentionAsks(): void {
    for (const ticket of this.host.store.tickets.open()) this.deliverAttentionAsk(ticket)
  }

  /**
   * Writes one front-hall matter into the contract ledger and wakes the front hall once with its minimal signature
   * (阶段三): the contract is the one record the front hall reads with `dragon_inbox`, replacing the separate text
   * relays. A repeated dedupe key writes nothing and wakes nobody again.
   */
  reportMatter(matter: ContractMatter): void {
    const saved = this.host.store.contracts.save(contractOf(matter, new Date().toISOString()))
    if (saved.created) this.host.front(`contract:${saved.contract.id}`, contractWake(saved.contract))
  }
}
