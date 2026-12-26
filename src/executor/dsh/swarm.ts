/**
 * Swarm scheduling (architecture dossier §2.2, §3.1): the tick that reads the board, runs the pure scheduler and
 * carries out its actions, the hold checks, and the seat / review messages. Every trigger funnels into `swarmTick`.
 */

import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { BLOCKED_REVIEW_RESUBMIT_MS, holdReleaseStreak, holdSilenceMs, HOLD_EXTERNAL_RECHECK_MAX_MS, HOLD_EXTERNAL_RECHECK_MS, HOLD_RECHECK_TIMER_SLICE_MS, HOLD_WAKE_LIMIT, HOLD_WORKER_STALE_MS, judgeHold, key, liveTicket, maintenanceTicket, releasedHold, ticketIdMatches, waitsForPerson, watchedTickets } from '../../core/index.ts'
import type { Ticket } from '../../core/index.ts'
import { approvalQueueText, boardSummary } from '../../app/swarm.ts'
import type { BoardState, SeatEvent, SeatView, TaskEvent, TaskView } from '../../swarm/board.ts'
import { settled } from '../../swarm/board.ts'
import type { ApprovalPacket } from '../../swarm/approval.ts'
import type { SchedulerAction, SchedulerState } from '../../swarm/scheduler.ts'
import { DEFAULT_SCHEDULER_CONFIG, reanchorScheduler, stepScheduler } from '../../swarm/scheduler.ts'
import { SWARM_TICK_MS } from './constants.ts'
import { ExecutorCore, now } from './core.ts'
import { deliveryMode, reviewSessionId, workerSessionId } from './ids.ts'
/** Swarm-board scheduling, seat messaging and hold-wake handling for the DSH executor. */
export abstract class ExecutorSwarm extends ExecutorCore {
  /** blocked 僵死单自愈：上次重投 review_settled 的时间（ms），防重复风暴。 */
  private readonly blockedReviewResubmits = new Map<string, number>()
  /** blocked 僵死单 30min 复查定时器，不与 hold 的 swarmTimers 冲突。 */
  private readonly blockedReviewTimers = new Map<string, ReturnType<typeof setTimeout>>()

  // ---- 蜂群宿主接线（架构卷宗 §2.2、§3.1）----
  //
  // 触发点：看板的任何追加（席位工具写入时经 `SwarmRuntime.listen`）、执行体完成通知、人的回答 / 输入投递、
  // review 轮次收尾，再加一个只在有活干时才挂的定时器（停滞判定需要时间流逝）。动作只由 `stepScheduler`
  // 的纯输出决定，宿主只负责执行并把结果写回看板：同一份看板与调度状态在任何时候重放都得到同一串动作。

  /**
   * 一步调度：读 KV 里的看板与调度状态、跑纯状态机、执行动作、存回状态。同一张工单的调用排成一条链，
   * 不并发改看板；重载后 `resume` 走同一个入口，所以「继续调度」与「实时调度」是同一段代码。
   */
  swarmTick(ticketId: string, now = Date.now()): Promise<void> {
    const previous = this.swarmTicks.get(ticketId)
    const chained = (previous ?? Promise.resolve()).catch(() => {}).then(() => this.runSwarmTick(ticketId, now))
    this.swarmTicks.set(ticketId, chained)
    const settle = (): void => { if (this.swarmTicks.get(ticketId) === chained) this.swarmTicks.delete(ticketId) }
    chained.then(settle, settle)
    return chained
  }


  /** 请求一轮调度：看板写了、通知到了、人答了，都从这里进来；tick 自身排队，不并发。 */
  protected requestSwarmTick(ticketId: string): void {
    if (!this.swarm() || this.host.closing()) return
    void this.background(this.swarmTick(ticketId))
  }


  /**
   * Wakes an idle review Session whose inbox still holds a relay. DSH queues a wake that arrives during a turn so the
   * running driver claims it at its next turn boundary; when that turn is then aborted (a reload's cancel, a stop), the
   * driver ends before claiming it and the message stays parked with nobody to wake it — e03feb1e's resume notice waited
   * nine minutes in the inbox until an unrelated escalation woke the review (2026-12-21). Re-following the first parked
   * relay removes and re-adds the same message and opens a turn, which claims the inbox again. Only relays (form
   * `relay` or none) wake: injected notices are meant to wait for the next wake and must not be turned into one.
   * @returns whether a parked relay was re-delivered to wake `agent`.
   */
  private wakeParkedReview(agent: Agent): boolean {
    if (agent.status !== 'idle') return false
    // 已经进过历史的消息不算在等（有的宿主让已认领的消息留着原处，只从历史里才看得出它被认领过）。
    const claimed = new Set(agent.session.snapshotEvents().flatMap(event => event.type === 'user/message' ? [event.data.id] : []))
    const parked = [...agent.inbox.nextTurn, ...agent.inbox.nextStep].find(message => {
      const source = message.source as { kind?: string; form?: string }
      return source.kind === 'dsh-superagent' && (source.form === undefined || source.form === 'relay') && !claimed.has(message.id)
    })
    if (!parked) return false
    if (!agent.inbox.remove(parked.id)) return false
    agent.followup(parked)
    return true
  }


  private async runSwarmTick(ticketId: string, now: number): Promise<void> {
    if (this.host.closing()) return
    let ticket = this.host.store.tickets.get(ticketId)
    if (!ticket || !liveTicket(ticket) || !this.swarm() || this.host.closing()) { this.stopSwarm(ticketId); return }
    // 维修单没有 review 层（2026-12-06 主人定案），也不走蜂群：它的看板记录只是旧版残留，别再为空板请复核。
    if (maintenanceTicket(ticket)) { this.stopSwarm(ticketId); return }
    // 已 hold / 在等人的工单：下一步由人或 review 的决定给出，宿主不推、不催、不回收；回答或新授权会再触发。
    // 2026-12-19（hold-wake）：先判这份 hold 是不是已经等不到了（执行体停了、前置单结了、wakeAt 过了），
    // 是就解除并续接；不是则给会自己到期的 hold 留一次周期检查，而不是永远不再看它。
    if (ticket.hold || ticket.attention) {
      if (!ticket.hold) {
        const timer = this.swarmTimers.get(ticketId)
        if (timer !== undefined) { clearTimeout(timer); this.swarmTimers.delete(ticketId) }
        return
      }
      if (ticket.hold.kind === 'waiting_external' && !ticket.attention) {
        const recheck = await this.maybeRecheckExternalHold(ticket)
        if (recheck !== 'skip') { this.scheduleHoldCheck(this.host.store.tickets.get(ticketId) ?? ticket); return }
      }
      const holdAt = ticket.hold.at
      const released = this.wakeHeld(ticket)
      if (!released) { this.scheduleHoldCheck(ticket); return }
      ticket = released
      void this.background(this.announceHoldWake(released, holdAt, released.holdReleases?.at(-1)?.why ?? ''))
    }
    // reviewState=blocked 且无 hold/attention 的僵死单：节流重投一次 review_settled 给 orchestrator。
    if (!ticket.hold && !ticket.attention) {
      this.maybeResubmitBlockedReview(ticket)
      if (this.host.store.tickets.get(ticketId)?.reviewState?.state === 'blocked') this.scheduleBlockedReviewCheck(ticket)
    }
    // 在等人的工单：下一步是人或 review 的决定，宿主不推也不催；新输入 / 新授权会再触发一次 tick。
    if (waitsForPerson(ticket)) { this.scheduleBlockedReviewCheck(ticket); return }
    // 2026-12-24（维修单 76cb7ae3，来源工单 3ad2c09d）：review 欠着一步却没人叫醒它——轮次以模型失败结束（历史末尾不是
    // aborted，也没有 parked relay），看板侧的复核请求又已问满次数——静默超过阈值就按续接的同一份实现再叫一次，节流由
    // 已投续接的时间自己给出（见 `stallReview`）。这里排在人的等待之后：等人的工单照旧不催。
    try { await this.stallReview(this.host.store.tickets.get(ticketId) ?? ticket) } catch (error) {
      this.host.context.logger.warn('dsh-superagent: the stall re-drive of %s failed: %s', ticketId, String(error))
    }
    // 收件箱里还压着该叫醒的投递、review 却已经空闲：这一轮的唤醒丢了（见 wakeParkedReview），先补一次再调度。
    // 待关单期间不补：预结案已交，被 park 的多半就是那条复核请求，再唤醒等于把旧请求推给已经交卷的 review。
    const reviewer = this.host.context.agents.get(reviewSessionId(ticketId) as SessionId)
    if (reviewer && !ticket.pendingClose) this.wakeParkedReview(reviewer)
    this.openSwarm(ticket)
    const board = this.host.swarm.board(ticketId)
    const state = this.host.swarm.state(ticketId)
    // 活会话集合一处读：停滞判定与席位对账都用它，不各自去问一遍。
    const live = this.host.sessions.liveSessions(board.state.seatOrder)
    const { state: next, actions } = stepScheduler(state, { now, board: board.state, activity: this.swarmLiveActivity(board.state, now, live),
      liveSeats: live, pendingClose: ticket.pendingClose !== undefined })
    // 每个 30 秒 tick 都保存一次会把同一份状态反复写库；只有真变了才落盘，重试窗口由下一次 tick 再判。
    if (JSON.stringify(next) !== JSON.stringify(state)) this.host.swarm.save(ticketId, next)
    for (const action of actions) {
      if (this.host.closing()) return
      await this.runSwarmAction(ticket, action)
    }
    this.scheduleSwarm(ticketId, next, board.state)
  }


  /** 执行一个调度动作：推送 / 提醒 / 回收 / 请复核 / 结案 / 升级，每条都把结果写回看板或投给该听的人。 */
  private async runSwarmAction(ticket: Ticket, action: SchedulerAction): Promise<void> {
    const board = this.host.swarm.board(ticket.id)
    switch (action.kind) {
      case 'push': {
        const task = board.state.tasks[action.taskId]
        if (!task) return
        const seat = board.state.seats[action.seatId]
        if (seat?.state === 'idle') this.appendSeat(ticket.id, seat, 'busy')
        const delivered = await this.promptSeat(action.seatId, key('swarm-push', ticket.id, action.taskId, task.rev, action.seatId),
          this.pushText(ticket, task, action.retry))
        // 席位 Session 已消失：刚落的 busy 立刻回滚。否则它等不到答复、也永远 busy，把工单锁在关单门口。
        if (!delivered) {
          const current = board.state.seats[action.seatId]
          if (current?.state === 'busy') {
            this.appendSeat(ticket.id, current, 'idle')
            this.host.context.logger.warn('dsh-superagent: seat %s of %s is unreachable; its pushed busy state was rolled back to idle', action.seatId, ticket.id)
          }
        }
        return
      }
      case 'seat-idle': {
        // 对账动作：席位没有活（或宿主会话已不在运行态）却还忙，由 host 落回 idle，并把理由写进事件流。
        const seat = board.state.seats[action.seatId]
        if (!seat || seat.state !== 'busy') return
        this.appendSeat(ticket.id, seat, 'idle')
        this.host.swarm.append(ticket.id, { ...this.host.swarm.stamp(ticket.id, 'host', 'say'), kind: 'say',
          text: `【自愈】席位 ${action.seatId} 回落 idle：${action.why}。` })
        this.host.context.logger.warn('dsh-superagent: seat %s of %s fell back to idle: %s', action.seatId, ticket.id, action.why)
        return
      }
      case 'nudge': {
        const task = board.state.tasks[action.taskId]
        if (!task) return
        await this.promptSeat(action.seatId, key('swarm-nudge', ticket.id, action.taskId, task.rev),
          `【宿主调度】续跑提醒：任务 ${task.taskId}「${task.title}」仍在你手上，看板已有 ${this.stallMinutes()} 分钟没有新的进展记录。\n`
          + '如果还在做：用 swarm_board step（写清结果与证据）推进一格；做完了用 done；做不下去用 drop 写清 why。\n'
          + `如果被卡住：用 swarm_peer 问相关席位，或用 swarm_ask 提交审批包。不要空等，也不要重复等同一答复。`)
        return
      }
      case 'reclaim': {
        const task = board.state.tasks[action.transition.taskId]
        if (!task) return
        const event: TaskEvent = { ...this.host.swarm.stamp(ticket.id, 'host', 'task'), kind: 'task', taskId: task.taskId,
          on: task.rev, state: 'open', who: 'host', why: action.transition.why }
        this.host.swarm.append(ticket.id, event)
        const seat = board.state.seats[action.seatId]
        if (seat) this.appendSeat(ticket.id, seat, 'idle')
        await this.promptSeat(action.seatId, key('swarm-reclaim', ticket.id, task.taskId, task.rev),
          `【宿主调度】任务 ${task.taskId}「${task.title}」因长时间无进展被回收，已回到 open 并释放写域。\n`
          + '不要再改它：你手上的写域已释放，等下一次推送或先做别的（看板摘要里可认领的任务）。')
        return
      }
      case 'request-review': {
        // 请求 id 带上这次请求的时刻：同一份看板的重问是一次新的投递，不能被上一次的 id 去重掉。
        const id = key('swarm-review', ticket.id, action.reason, board.state.head ?? action.tasks.join(','), String(action.at))
        // 选中的席位可能已经不在了（会话被删、重载后没恢复）：这时退回复核层自己只读复核，不能让请求悄悄落空。
        if (action.seatId && await this.promptSeat(action.seatId, id, this.reviewRequestText(ticket, false, action.reason))) return
        await this.promptReview(ticket, `${id}:review`, this.reviewRequestText(ticket, true, action.reason))
        return
      }
      case 'seal': {
        const finished = board.state.finished
        await this.promptReview(ticket, key('swarm-sealed', ticket.id, action.finished),
          `【宿主调度】蜂群看板已由交叉复核结案：${finished?.result ?? ''}\n证据：${finished?.evidence.join('；') || '（无）'}\n`
          + '请核对看板与交付物，然后给这张工单结论：通过用 orchestrator_review_result（passed=true 并附 followups），'
          + '不通过就写清缺口并让执行体返工。')
        return
      }
      case 'escalate': {
        const packet = action.packet
        if (!board.state.approvals.some(approval => approval.approvalId === packet.approvalId)) {
          this.host.swarm.append(ticket.id, { ...this.host.swarm.stamp(ticket.id, 'host', 'ask'), kind: 'ask', packet })
        }
        await this.promptReview(ticket, key('swarm-escalate', ticket.id, packet.approvalId), this.escalationText(packet, action.reason))
        // 交流层看到同一份队列（统一队列，不是第二条）：relay 是既有通知路径，主会话自己也持有 swarm_decide。
        this.host.sessions.relay(key('swarm-queue', ticket.id, packet.approvalId), approvalQueueText(this.host.swarm.board(ticket.id).state))
        return
      }
    }
  }


  /** Writes a seat event with a new state (busy when a task is pushed, idle when it finishes or is reclaimed). */
  private appendSeat(ticketId: string, seat: SeatView, state: SeatView['state']): void {
    const event: SeatEvent = { ...this.host.swarm.stamp(ticketId, seat.seatId, 'seat'), kind: 'seat', seatId: seat.seatId,
      model: seat.model, role: seat.role, workspace: seat.workspace, tools: seat.tools, state }
    this.host.swarm.append(ticketId, event)
  }


  /** Sends one message to a seat of the ticket; false when its Session is gone (the scheduler then reclaims after the stall). */
  private async promptSeat(seatId: string, requestId: string, text: string): Promise<boolean> {
    const agent = this.host.context.agents.get(seatId as SessionId)
    if (!agent) return false
    // A seat is a subagent Session, which the Session controller refuses a plain prompt to: `deliverSeat`
    // takes subagent messaging for those and the ordinary prompt for any other Session.
    try {
      await this.alignSessionRoute(seatId)
      await this.host.sessions.deliverSeat(agent, requestId, text)
      return true
    } catch (error) {
      this.host.context.logger.warn('dsh-superagent: the swarm could not reach seat %s: %s', seatId, String(error))
      return false
    }
  }


  /** Sends one message to the ticket's review layer; false when its Session is gone. */
  protected async promptReview(ticket: Ticket, requestId: string, text: string): Promise<boolean> {
    const sessionId = reviewSessionId(ticket.id)
    const agent = this.host.context.agents.get(sessionId as SessionId)
    if (!agent) return false
    try {
      await this.alignSessionRoute(sessionId)
      await this.host.sessions.prompt(sessionId, requestId, text, deliveryMode(agent.status))
      return true
    } catch (error) {
      this.host.context.logger.warn('dsh-superagent: the swarm could not reach review %s: %s', ticket.id, String(error))
      return false
    }
  }


  /** The `open` event of a swarm ticket: its goal, directory and branch/worktree. Idempotent; only the earliest one counts. */
  protected openSwarm(ticket: Ticket): void {
    const board = this.host.swarm.board(ticket.id)
    if (board.state.open) return
    // 工单模型没有独立的判据字段：判据在 mandate.scope 与 review 的派发说明里，open 只登记目标与隔离边界。
    this.host.swarm.append(ticket.id, { ...this.host.swarm.stamp(ticket.id, 'host', 'open'), kind: 'open',
      goal: ticket.mandate.scope, criteria: [], ticketDir: ticket.execution?.directory ?? '',
      branch: ticket.forgeCr?.branch ?? '', worktree: ticket.execution?.name ?? '' })
  }


  /**
   * The activity the stall check reads: the in-memory tool / status events, plus every seat whose Session is alive
   * and running now. The second part is what a reload lost from memory but the host still knows: a seat in a
   * running turn is working, not silent, so it is not reclaimed; an idle or gone seat keeps the safety net.
   */
  private swarmLiveActivity(board: BoardState, now: number, live = this.host.sessions.liveSessions(board.seatOrder)): Record<string, number> {
    const activity: Record<string, number> = Object.fromEntries(this.swarmActivity)
    for (const seatId of board.seatOrder) {
      if (live?.has(seatId)) activity[seatId] = now
    }
    return activity
  }


  /**
   * After a reload: continue scheduling from the replayed board unless a hold or a person owns the next step.
   * A hold whose wait already ended is released first (see `wakeHeld`). waiting_external 到期则复查唤醒并续排，不释放。
   */
  protected async resumeSwarm(ticket: Ticket): Promise<void> {
    if (ticket.attention) return
    if (ticket.hold) {
      if (ticket.hold.kind === 'waiting_external') {
        const recheck = await this.maybeRecheckExternalHold(ticket)
        const latest = this.host.store.tickets.get(ticket.id) ?? ticket
        if (recheck !== 'skip') { this.scheduleHoldCheck(latest); return }
        // 并发改写：按最新状态决定是续排还是继续调度。
        ticket = latest
        if (ticket.hold) { this.scheduleHoldCheck(ticket); return }
      } else {
        const holdAt = ticket.hold.at
        const released = this.wakeHeld(ticket)
        if (!released) { this.scheduleHoldCheck(ticket); return }
        ticket = released
        void this.background(this.announceHoldWake(released, holdAt, released.holdReleases?.at(-1)?.why ?? ''))
      }
    }
    // 重载前的静默不是这一实例判过的：持有窗口从重载时刻重新起算、旧提醒作废（retries 不动），再接着调度。
    this.host.swarm.save(ticket.id, reanchorScheduler(this.host.swarm.state(ticket.id), Date.now()))
    await this.swarmTick(ticket.id)
  }


  /**
   * Releases a hold whose wait can no longer end on its own (2026-12-19, hold-wake): its executors were stopped by a
   * reload or all ended, every watched ticket ended, or its wake time passed. The release is recorded on the ticket
   * (`holdReleases`), so the same hold is released once, and a ticket released `HOLD_WAKE_LIMIT` times in a row is left to
   * the maintenance probe instead of being woken in a storm.
   */
  protected wakeHeld(ticket: Ticket): Ticket | undefined {
    const hold = ticket.hold
    if (!hold || ticket.attention) return undefined
    const tickets = this.host.store.tickets.list()
    const executors = this.host.sessions.executorSessions(ticket.id)
    const live = this.host.sessions.liveSessions(executors)
    const verdict = judgeHold(ticket, { now: Date.now(), ...live ? { liveSessions: live } : {}, executorSessions: executors,
      ended: id => { const watched = tickets.find(item => ticketIdMatches(id, item.id)); return watched ? watched.ended !== undefined : undefined } })
    if (verdict.state !== 'wake') return undefined
    if (holdReleaseStreak(ticket) >= HOLD_WAKE_LIMIT) return undefined
    const at = now()
    const why = `hold（${hold.kind ?? '无结构 kind'}，at ${hold.at}）自动解除：${verdict.why}`
    let released: Ticket | undefined
    this.host.store.atomic(() => {
      const current = this.host.store.tickets.get(ticket.id)
      // 并发下别人可能已经推进或解除了这份 hold：只解读到的那一份。
      if (!current || current.ended || current.hold?.at !== hold.at) return
      const next = releasedHold(current, at, why)
      if (!next) return
      this.host.store.tickets.save(next)
      released = this.host.store.tickets.get(ticket.id)
    })
    return released
  }


  /**
   * Tells a ticket's review layer that its hold was released and why, once per hold: the request id carries the hold's
   * stamp, so a reload or a repeated tick sends no second message.
   */
  protected async announceHoldWake(ticket: Ticket, holdAt: string, why: string): Promise<void> {
    if (this.host.closing()) return
    // 维修单没有 review 层：解除通知交给开单的 orchestrator，不建 review 会话（2026-12-20，117f0b6b 实测出多余会话）。
    if (maintenanceTicket(ticket)) {
      this.host.sessions.relay(key('hold-wake', ticket.id, holdAt), `【hold 自愈】维修单 ${ticket.id} 的挂起已自动解除：${why || '等待对象已结束'}`)
      return
    }
    try {
      if (!this.host.context.agents.get(reviewSessionId(ticket.id) as SessionId)) await this.ensureReview(ticket)
      await this.promptReview(ticket, key('hold-wake', ticket.id, holdAt),
        `【hold 自愈】工单 ${ticket.id} 的挂起已自动解除：${why || '等待对象已结束'}\n`
        + '续接：先核对执行体与看板（list_agents，看板摘要随消息带来）：仍在跑的是真实工作，不要重复派工，也不要停它们；'
        + '没活可干就推进下一步；要重新等，用 orchestrator_review_result 标注 blocked，由 orchestrator 决定挂起'
        + '（waiting_workers / waiting_tickets / waiting_schedule / waiting_external）。')
    } catch (error) { this.host.context.logger.warn('dsh-superagent: announcing the hold release of %s failed: %s', ticket.id, String(error)) }
  }


  /**
   * 前置单结案直驱：扫描 waiting_tickets hold，watchTickets 命中已结束单时当场解冻唤醒。
   * 兼容旧 8 位单号与旧 reason 文本（watchedTickets 负责识别）。
   */
  wakeWaitingTickets(endedTicketId: string): void {
    if (this.host.closing()) return
    for (const ticket of this.host.store.tickets.list()) {
      if (!ticket.hold || ticket.ended || ticket.attention) continue
      const kind = ticket.hold.kind
      if (kind && kind !== 'waiting_tickets') continue
      const watched = watchedTickets(ticket)
      if (!watched.ids.some(id => ticketIdMatches(id, endedTicketId))) continue
      const holdAt = ticket.hold.at
      const released = this.wakeHeld(ticket)
      if (!released) continue
      void this.background(this.announceHoldWake(released, holdAt, released.holdReleases?.at(-1)?.why ?? ''))
      this.requestSwarmTick(ticket.id)
    }
  }

  /**
   * Periodic hold floor run by the executor's pass: wake a hold whose wait already ended, and re-check a due
   * waiting_external hold. This also covers maintenance tickets (which never enter runSwarmTick) and re-arms the
   * schedule after a hold's nextCheckAt / wakeAt was refreshed by the orchestrator (an old timer alone cannot).
   */
  holdHealth(): void {
    if (this.host.closing() || this.host.paused()) return
    for (const ticket of this.host.store.tickets.open()) {
      if (!liveTicket(ticket) || !ticket.hold || ticket.attention) continue
      if (ticket.hold.kind === 'waiting_external') {
        // A maintenance ticket has no review layer: its recheck must go to the orchestrator, never ensureReview.
        if (!maintenanceTicket(ticket)) void this.background(this.maybeRecheckExternalHold(ticket).then(() => undefined))
        continue
      }
      const holdAt = ticket.hold.at
      const released = this.wakeHeld(ticket)
      if (!released) continue
      void this.background(this.announceHoldWake(released, holdAt, released.holdReleases?.at(-1)?.why ?? ''))
      this.requestSwarmTick(ticket.id)
    }
  }

  /**
   * reviewState=blocked、无 hold、无 attention 的僵死单：静默 >= 30min 后节流重投一次 review_settled。
   */
  private maybeResubmitBlockedReview(ticket: Ticket): void {
    if (!liveTicket(ticket) || ticket.hold || ticket.attention) return
    const review = ticket.reviewState
    if (review?.state !== 'blocked') return
    const at = Date.parse(review.at)
    if (!Number.isFinite(at) || Date.now() - at < BLOCKED_REVIEW_RESUBMIT_MS) return
    const last = this.blockedReviewResubmits.get(ticket.id) ?? 0
    if (Date.now() - last < BLOCKED_REVIEW_RESUBMIT_MS) return
    const emitted = this.host.engine.resubmitReviewSettled(ticket.id)
    if (emitted) this.blockedReviewResubmits.set(ticket.id, Date.now())
  }

  /**
   * waitsForPerson 为真时也排下一次 blocked 复查，避免僵死 blocked 单在无人触发 tick 时永远不被重投。
   * 30min timer，不与 hold 的 swarmTimers 冲突。
   */
  private scheduleBlockedReviewCheck(ticket: Ticket): void {
    if (!liveTicket(ticket) || ticket.hold || ticket.attention || ticket.reviewState?.state !== 'blocked') return
    const at = Date.parse(ticket.reviewState.at)
    const since = Number.isFinite(at) ? Date.now() - at : BLOCKED_REVIEW_RESUBMIT_MS
    const sinceResubmit = Date.now() - (this.blockedReviewResubmits.get(ticket.id) ?? 0)
    const delay = Math.max(1_000, Math.min(BLOCKED_REVIEW_RESUBMIT_MS - since, BLOCKED_REVIEW_RESUBMIT_MS - sinceResubmit))
    const slice = Math.min(delay, HOLD_RECHECK_TIMER_SLICE_MS)
    const pending = this.blockedReviewTimers.get(ticket.id)
    if (pending !== undefined) clearTimeout(pending)
    const timer = setTimeout(() => { this.blockedReviewTimers.delete(ticket.id); this.requestSwarmTick(ticket.id) }, slice)
    timer.unref?.()
    this.blockedReviewTimers.set(ticket.id, timer)
  }

  /**
   * waiting_external 到期复查：只唤醒 review 做一手只读复查，不释放 hold。未满足时原地续排（指数退避封顶 24h）。
   * @returns `rechecked` 已触发复查并续排；`waiting` 未到期；`skip` 非 external / 不适用 / 已被并发改写。
   */
  private async maybeRecheckExternalHold(ticket: Ticket): Promise<'rechecked' | 'waiting' | 'skip'> {
    const hold = ticket.hold
    if (!hold || hold.kind !== 'waiting_external' || ticket.attention) return 'skip'
    const nextAt = hold.nextCheckAt ? Date.parse(hold.nextCheckAt) : NaN
    const base = Date.parse(hold.lastCheckedAt ?? hold.at)
    const every = hold.recheckEveryMs ?? HOLD_EXTERNAL_RECHECK_MS
    const dueMs = Number.isFinite(nextAt) ? nextAt : (Number.isFinite(base) ? base + every : 0)
    if (dueMs > Date.now()) return 'waiting'
    // 到期：先 bump（atomic）再通知 review。即使通知失败，下次 tick 也按新的 nextCheckAt 排期，不会风暴重发。
    const at = now()
    const nextEvery = Math.min((hold.recheckEveryMs ?? HOLD_EXTERNAL_RECHECK_MS) * 2, HOLD_EXTERNAL_RECHECK_MAX_MS)
    const nextCheckAt = new Date(Date.parse(at) + nextEvery).toISOString()
    let bumped = false
    this.host.store.atomic(() => {
      const current = this.host.store.tickets.get(ticket.id)
      if (!current || current.ended || current.hold?.at !== hold.at || current.hold.kind !== 'waiting_external') return
      // 只刷新复查排期字段；不改 at/sinceAt/reason/kind/watchTickets/wakeAt/staleAfterMs。
      current.hold = { ...current.hold, lastCheckedAt: at, recheckEveryMs: nextEvery, nextCheckAt }
      current.updatedAt = at
      this.host.store.tickets.save(current)
      bumped = true
    })
    if (!bumped) return 'skip'
    const keyDue = Number.isFinite(dueMs) && dueMs > 0 ? dueMs : Date.parse(at)
    try {
      if (!this.host.context.agents.get(reviewSessionId(ticket.id) as SessionId)) await this.ensureReview(ticket)
      await this.promptReview(ticket, key('hold-recheck', ticket.id, hold.at, String(keyDue)),
        `【hold 外部等待复查】工单 ${ticket.id} 的外部等待已到复查点（hold at ${hold.at}，本次排期 ${new Date(keyDue).toISOString()}）。\n`
        + `等待原因：${hold.reason}\n`
        + '请先做一手只读复查：条件已满足就用 orchestrator_authorize 写明下一步恢复执行（会解除 hold）；需要结单按既有流程。'
        + '若未满足，不要调用 orchestrator_review_result 或 orchestrator_authorize，也不要重挂/修改 hold；hold 保持不动，'
        + '本轮直接结束即可，调度器已续排下一次复查；不要打扰前厅/主人，不要重复派工。')
    } catch (error) { this.host.context.logger.warn('dsh-superagent: the external-hold recheck prompt for %s failed: %s', ticket.id, String(error)) }
    return 'rechecked'
  }


  /**
   * Keeps one check alive for a hold that may end by itself (a wake time, watched tickets, executors going quiet), so a
   * ticket nobody writes to is still re-judged: the event path stays first, this is the periodic floor.
   * waiting_external 不释放 hold，但也要周期复查：nextCheckAt 到点唤醒 review 复查，未满足再由 review 续挂并退避。
   * 所有定时器统一 6h 分片，避免 Node.js 32 位 setTimeout 溢出（超 ~24.8 天会立即误触发）。
   */
  private scheduleHoldCheck(ticket: Ticket): void {
    const hold = ticket.hold
    if (!hold) return
    let delay: number
    if (hold.kind === 'waiting_external') {
      const nextAt = hold.nextCheckAt ? Date.parse(hold.nextCheckAt) : NaN
      if (Number.isFinite(nextAt)) {
        delay = nextAt - Date.now()
      } else {
        // 缺失 nextCheckAt 的旧 hold：按 lastCheckedAt/at + recheckEveryMs 推算；算不出就视为立即到期。
        const base = Date.parse(hold.lastCheckedAt ?? hold.at)
        const every = hold.recheckEveryMs ?? HOLD_EXTERNAL_RECHECK_MS
        delay = Number.isFinite(base) ? base + every - Date.now() : 1_000
      }
    } else {
      const silence = holdSilenceMs(ticket, Date.now())
      const wakeAt = hold.kind === 'waiting_schedule' && hold.wakeAt ? Date.parse(hold.wakeAt) : NaN
      // 至少隔一分钟：达到解冻上限的 hold 不会被这里带成每轮立即重排的死循环。
      delay = Number.isFinite(wakeAt) ? Math.max(1_000, wakeAt - Date.now())
        : hold.kind === 'waiting_tickets' ? HOLD_WORKER_STALE_MS
          : Math.max(60_000, (hold.staleAfterMs ?? HOLD_WORKER_STALE_MS) - silence)
    }
    const slice = Math.min(Math.max(1_000, delay), HOLD_RECHECK_TIMER_SLICE_MS)
    const pending = this.swarmTimers.get(ticket.id)
    if (pending !== undefined) clearTimeout(pending)
    const timer = setTimeout(() => { this.swarmTimers.delete(ticket.id); this.requestSwarmTick(ticket.id) }, slice)
    timer.unref?.()
    this.swarmTimers.set(ticket.id, timer)
  }


  /**
   * After a review stamping call: a passing verdict records the board's closing event, and every call is a chance to
   * re-run the scheduler.
   *
   * Verdicts on approval packets are not inferred here any more. DSH's tool events carry the tool name but not its
   * arguments (`session/event` `tool/call` data is `{ name, callId, turn, step }`), so this layer could not tell
   * approved from rejected from revise: it used to take any successful stamping call as the answer. The approver now
   * calls `swarm_decide`, whose own execution writes the verdict, the held task and the scheduler state (see
   * `SwarmRuntime.decide`); this handler only asks for the next tick, since a review pass is a pre-close now (2026-12-20)
   * and the board's closing record is written when the orchestrator formally closes the ticket (see `closed`).
   */
  protected swarmAfterReview(ticketId: string): void {
    this.requestSwarmTick(ticketId)
  }


  /**
   * Records the board's closing event when the ticket formally ended with a completed or merged outcome and every task
   * was done: the independent cross-check varies (a verifier seat seals through its tool; a single-seat ticket lets
   * review itself pass), and the board should end with one record either way. A rejected verdict ends nothing and
   * writes nothing.
   */
  protected finishSwarm(ticketId: string): void {
    const ticket = this.host.store.tickets.get(ticketId)
    const outcome = ticket?.ended?.outcome
    if (!ticket?.ended || (outcome !== 'completed' && outcome !== 'merged')) return
    const board = this.host.swarm.board(ticketId)
    if (board.state.finished) return
    if (!settled(board.state)) return
    this.host.swarm.append(ticketId, { ...this.host.swarm.stamp(ticketId, 'host', 'finished'), kind: 'finished',
      through: board.state.head ?? '', result: `review 通过（${outcome}）`, evidence: [`ticket:${ticketId}`] })
  }


  /**
   * Keeps one unref'd timer per unfinished ticket; the timer is the scheduler's clock for stall detection and for the
   * review retry window. An unheld, un-attended ticket with no live tasks still needs it: an empty or deadlocked board
   * is exactly the case where review must be asked again after `reviewRetryMs`.
   */
  private scheduleSwarm(ticketId: string, state: SchedulerState, board: BoardState): void {
    const pending = this.swarmTimers.get(ticketId)
    if (pending !== undefined) { clearTimeout(pending); this.swarmTimers.delete(ticketId) }
    if (state.paused || board.finished) return
    const timer = setTimeout(() => {
      this.swarmTimers.delete(ticketId)
      this.requestSwarmTick(ticketId)
    }, SWARM_TICK_MS)
    timer.unref?.()
    this.swarmTimers.set(ticketId, timer)
  }


  /** Drops one ticket's timer and in-memory projection; the KV records stay for a resume or an audit. */
  protected stopSwarm(ticketId: string): void {
    const timer = this.swarmTimers.get(ticketId)
    if (timer !== undefined) clearTimeout(timer)
    this.swarmTimers.delete(ticketId)
    const blocked = this.blockedReviewTimers.get(ticketId)
    if (blocked !== undefined) clearTimeout(blocked)
    this.blockedReviewTimers.delete(ticketId)
    this.blockedReviewResubmits.delete(ticketId)
    // The activity map is keyed by Session id; the ticket's own Sessions and its registered seats are all it can hold.
    for (const id of [workerSessionId(ticketId), reviewSessionId(ticketId), ...this.host.swarm.board(ticketId).state.seatOrder]) this.swarmActivity.delete(id)
    this.host.swarm.forget(ticketId)
  }


  protected stopSwarmAll(): void {
    for (const timer of this.swarmTimers.values()) clearTimeout(timer)
    this.swarmTimers.clear()
    for (const timer of this.blockedReviewTimers.values()) clearTimeout(timer)
    this.blockedReviewTimers.clear()
    this.blockedReviewResubmits.clear()
    this.host.swarm.forgetAll()
  }


  /** The silence threshold in minutes, for the reminder text; the value itself lives in the scheduler's defaults. */
  private stallMinutes(): number {
    return DEFAULT_SCHEDULER_CONFIG.silenceMs / 60_000
  }


  /** The message that hands one task to a seat. */
  private pushText(ticket: Ticket, task: TaskView, retry: boolean): string {
    const needs = task.needs.length ? `依赖（已满足）：${task.needs.join(', ')}` : '依赖：无'
    const domain = task.writePaths.length ? `写域：${task.writePaths.join(', ')}（与别人重叠时先问，不要硬写）` : '写域：无'
    return `【宿主调度】把看板任务 ${task.taskId}「${task.title}」交给你${retry ? '（重试）' : ''}。\n${needs}\n${domain}\n`
      + `要求：${task.details || '按工单与看板摘要推进'}\n工单目标：${ticket.mandate.scope}\n`
      + '先读 dsh-superagent-swarm 技能；用 swarm_board take ' + task.taskId + ' 认领，推进用 step，完成用 done（带 evidence 与 made），做不下去用 drop 写清 why。'
  }


  /** The message that asks review to unblock or cross-check the board, by a non-authoring seat or by review itself (single-seat fallback). */
  private reviewRequestText(ticket: Ticket, independent: boolean, reason: 'crosscheck' | 'deadlock' | 'empty'): string {
    const board = this.host.swarm.board(ticket.id)
    const heading = reason === 'deadlock'
      ? '【宿主调度】看板死锁：剩下的任务谁也推不动（依赖指向不存在或成环、没有可用席位、或都停在 need）'
      : reason === 'empty' ? '【宿主调度】看板还没有任务卡：这几轮没有可派发的工作' : independent
        ? '【宿主调度】交叉复核（单席退化：由你只读复核）'
        : '【宿主调度】交叉复核：看板任务已全部完成'
    const ask = reason === 'crosscheck'
      ? (independent
        ? '逐条核对 evidence 与 made 是一手证据、与工单判据一致。通过：用 orchestrator_review_result 给结论；'
          + '不通过：用 send_message 把缺口写成执行体的一步（席位才有看板工具，不要让它改别人的任务卡）。'
        : '逐条核对 evidence 与 made 是一手证据、与工单判据一致。通过：用 swarm_board seal 写结案（result 写结论，evidence 写你核过的命令与文件）；'
          + '不通过：用 swarm_board add 加返工卡（details 写缺口），不要直接改别人的任务卡。')
      : reason === 'empty'
        ? '请按工单判据把工作拆成任务卡：用 subagent 起席位，让席位用 swarm_board add 拆卡（needs 只写已存在的任务 id）；'
          + '或者你自己先做起一个执行体，把任务登记到看板。'
        : '请修看板再推进：把 needs 改成真实存在的任务 id、拆开成环的依赖、给 need 的任务批复或改派；'
          + '没有可用席位就补一个，然后让调度器继续派发。不要停在文字说明上。'
    return `${heading}\n${boardSummary(board.state, { expand: true, scheduler: this.host.swarm.state(ticket.id) })}\n\n${ask}`
  }


  /** The message that hands a circuit-breaker packet to review. */
  private escalationText(packet: ApprovalPacket, reason: 'wake-budget' | 'retry-cap'): string {
    return `【宿主调度】调度器熔断升级（${reason === 'wake-budget' ? '单内唤醒预算触顶' : '任务失败 / 回收次数触顶'}），自动派发已暂停。\n`
      + `审批包 ${packet.approvalId}（tier ${packet.tier}，任务 ${packet.taskId || '无'}）：${packet.action}\n风险：${packet.risk}\n证据：\n${packet.evidence}\n`
      + `选项：${packet.options.map(option => `${option.id}. ${option.label}`).join('；')}\n`
      + `请批复：用 swarm_decide 给 approval_id=${packet.approvalId}、verdict（approved 继续 / rejected 停 / revise 换方案）与 constraints。`
      + 'approved 会重开唤醒窗口并给触顶任务加一窗重试；rejected / revise 保持暂停，等新计划。'
      + '需要人拍板时按你的提问流程上报（owner 级红线必须由人给）。'
  }
}
