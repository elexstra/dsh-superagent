/**
 * Swarm scheduling (architecture dossier §2.2, §3.1): the tick that reads the board, runs the pure scheduler and
 * carries out its actions, the hold checks, and the seat / review messages. Every trigger funnels into `swarmTick`.
 */

import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { BLOCKED_REVIEW_RESUBMIT_MS, HOLD_RECHECK_TIMER_SLICE_MS, judgeHold, key, latestAssignment, liveTicket, maintenanceTicket, releasedHold, ticketIdMatches, ticketStage, waitsForPerson, watchedTickets } from '../../core/index.ts'
import type { Ticket } from '../../core/index.ts'
import { approvalQueueText, boardSummary } from '../../app/swarm.ts'
import type { BoardState, SeatEvent, SeatView, TaskEvent, TaskView } from '../../swarm/board.ts'
import { settled } from '../../swarm/board.ts'
import type { ApprovalPacket } from '../../swarm/approval.ts'
import type { SchedulerAction, SchedulerState } from '../../swarm/scheduler.ts'
import { cardsOfSeat, DEFAULT_SCHEDULER_CONFIG, isolatedWorktreeSeats, reanchorScheduler, stepScheduler } from '../../swarm/scheduler.ts'
import { QUEUE_IDLE_REDRIVE_MS, SWARM_TICK_MS } from './constants.ts'
import { ExecutorCore, now } from './core.ts'
import { deliveryMode, reviewSessionId, workerSessionId } from './ids.ts'
/** Swarm-board scheduling, seat messaging and hold-wake handling for the DSH executor. */
export abstract class ExecutorSwarm extends ExecutorCore {
  /** blocked 僵死单自愈：上次重投 review_settled 的时间（ms），防重复风暴。 */
  private readonly blockedReviewResubmits = new Map<string, number>()
  /** blocked 僵死单 30min 复查定时器，不与 hold 的 swarmTimers 冲突。 */
  private readonly blockedReviewTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** Seats already re-prompted after an interrupted turn, per ticket / task / revision, so an abort storm cannot loop. */
  private readonly seatResumes = new Set<string>()
  /** 队列续接提示已入队的请求 id，避免每 2 秒的 pass 重复进入 ensureReview。 */
  private readonly queueDrives = new Set<string>()
  /** 暂停中的工单上次探测的调度状态，避免无意义地每 2 秒重跑一次 tick。 */
  private readonly queueProbes = new Map<string, string>()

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
      const holdAt = ticket.hold.at
      // 2026-12-27：hold 只能等前置工单；前置未全部结束时保持等待，由前置结案事件与 holdHealth 再解冻。
      const released = this.wakeHeld(ticket)
      if (!released) return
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
    // 隔离 worktree 时同一路径不构成实际冲突：按席位工作区判一次 config，子目录/共享工作区仍保持互斥。
    const isolated = isolatedWorktreeSeats(board.state.seatOrder.map(seatId => board.state.seats[seatId]!))
    const { state: next, actions } = stepScheduler(state, { now, board: board.state, activity: this.swarmLiveActivity(board.state, now, live),
      liveSeats: live, pendingClose: ticket.pendingClose !== undefined, authorizedAt: ticket.authorizedAt }, { ...DEFAULT_SCHEDULER_CONFIG, isolatedWorktrees: isolated })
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
      ...(seat.name ? { name: seat.name } : {}), model: seat.model, role: seat.role, workspace: seat.workspace, tools: seat.tools, state }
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
   * Whether the ticket's review layer still has a seat running: a Session below the review in the DSH parent chain (the
   * relation `Sessions.limitSubagent` uses to decorate a seat) that is `running` now. A running child whose seat event
   * has not reached the board yet still counts; the board's registered seats are read too, for a parent chain a reload
   * left unloaded. With the host table unreadable (`liveSessions` undefined) the board's `busy` is the fallback, as in
   * `swarmRunning`: unreadable is not "no seat is working". (2026-12-28，review-081e329e：席位还在跑时 review 可以结束
   * 本轮等完成通知，门槛不拿先到的通知打回它；最后一个席位收工时它不再为真，verdict 才欠。)
   */
  protected seatsActive(ticket: Ticket): boolean {
    const reviewId = reviewSessionId(ticket.id)
    const agents = this.host.context.agents as { list?: () => Iterable<Agent> }
    for (const agent of agents.list?.() ?? []) {
      if (agent.status !== 'running' || agent.id === reviewId) continue
      let parent = agent.session?.header?.parentSession
      for (let depth = 0; parent !== undefined && depth < 8; depth++) {
        if (parent === reviewId) return true
        parent = this.host.context.agents.get(parent as SessionId)?.session?.header?.parentSession
      }
    }
    const board = this.host.swarm.board(ticket.id).state
    const live = this.host.sessions.liveSessions(board.seatOrder)
    return live === undefined
      ? board.seatOrder.some(seatId => board.seats[seatId]?.state === 'busy')
      : board.seatOrder.some(seatId => live.has(seatId))
  }


  /**
   * After a reload: continue scheduling from the replayed board unless a hold or a person owns the next step.
   * A hold whose prerequisites already ended (or which is not a prerequisite hold) is released first (see `wakeHeld`).
   */
  protected async resumeSwarm(ticket: Ticket): Promise<void> {
    if (ticket.attention) return
    if (ticket.hold) {
      const holdAt = ticket.hold.at
      const released = this.wakeHeld(ticket)
      if (!released) return
      ticket = released
      void this.background(this.announceHoldWake(released, holdAt, released.holdReleases?.at(-1)?.why ?? ''))
    }
    // 重载前的静默不是这一实例判过的：持有窗口从重载时刻重新起算、旧提醒作废（retries 不动），再接着调度。
    this.host.swarm.save(ticket.id, reanchorScheduler(this.host.swarm.state(ticket.id), Date.now()))
    await this.swarmTick(ticket.id)
  }


  /**
   * Releases a hold that is no longer a valid wait (2026-12-27): a hold without a watched prerequisite, or one whose
   * every watched ticket has ended. The release is recorded on the ticket (`holdReleases`), so the same hold is released
   * once. A prerequisite-based release is never capped: the queue must be able to dispatch the waiting ticket.
   */
  protected wakeHeld(ticket: Ticket): Ticket | undefined {
    const hold = ticket.hold
    if (!hold || ticket.attention) return undefined
    const tickets = this.host.store.tickets.list()
    const verdict = judgeHold(ticket, { now: Date.now(),
      ended: id => { const watched = tickets.find(item => ticketIdMatches(id, item.id)); return watched ? watched.ended !== undefined : undefined } })
    if (verdict.state !== 'wake') return undefined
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
      this.host.sessions.relay(key('hold-wake', ticket.id, holdAt), `【hold 解冻】维修单 ${ticket.id} 的挂起已自动解除：${why || '前置工单已完成'}`)
      return
    }
    try {
      if (!this.host.context.agents.get(reviewSessionId(ticket.id) as SessionId)) await this.ensureReview(ticket)
      await this.promptReview(ticket, key('hold-wake', ticket.id, holdAt),
        `【hold 解冻·断点续接】工单 ${ticket.id} 的前置工单已全部结束（${why || '前置工单已完成'}）。\n`
        + '从断点续接，不要从头重做：先核对执行体与看板（list_agents，看板摘要随消息带来）：仍在跑的是真实工作，'
        + '不要重复派工，也不要停它们；按当前目标继续下一步。要重新等待，只能由 orchestrator 落 hold 并指明前置工单。')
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
   * Periodic hold floor run by the executor's pass: wake a hold whose prerequisites already ended, or that no longer
   * names prerequisites. This also covers maintenance tickets (which never enter runSwarmTick).
   */
  holdHealth(): void {
    if (this.host.closing() || this.host.paused()) return
    for (const ticket of this.host.store.tickets.open()) {
      if (!liveTicket(ticket) || !ticket.hold || ticket.attention) continue
      const holdAt = ticket.hold.at
      const released = this.wakeHeld(ticket)
      if (!released) continue
      void this.background(this.announceHoldWake(released, holdAt, released.holdReleases?.at(-1)?.why ?? ''))
      this.requestSwarmTick(ticket.id)
    }
  }

  /**
   * 队列保活（2026-12-27）：工单仍显示执行中（最新 Assignment 已 decided、review 已授权、无 hold/attention/预结案/待投递输入），
   * 但没有 review、席位或 worker 在跑时，补一条续接提示把 review 叫醒。蜂群里没有 worker 会话，review 自己的
   * `orchestrator_review_result(passed=false)` 或 authorize 指令不会自动投给任何人；它只回文字结束轮次后队列会永远空转。
   * 同一状态只投一次（request id 含 stepOf，投递层按 id 去重）；待批的暂停（有升级包）等人 / review 的批复，不硬唤醒。
   * 2026-12-31（stale-ticket 维修）：暂停中的工单没有待批升级包时，先让调度器按当前授权重跑一轮——晚于最后判决的新授权
   * 会解除残留暂停并重开唤醒窗口（stepScheduler）；那一轮跑完仍停在暂停，说明缺的是新计划或人的决定，按同一静默窗口
   * 把 review 叫醒写新授权或落 hold。探测按调度状态签名只跑一次，叫醒受静默窗口、claimReviewWake 与 stepOf 请求 id 约束，
   * 不重复轰炸。
   */
  protected queueHealth(): void {
    if (this.host.closing() || this.host.paused() || !this.swarm()) return
    const now = Date.now()
    for (const ticket of this.host.store.tickets.open()) {
      if (!liveTicket(ticket) || maintenanceTicket(ticket)) continue
      if (!ticket.authorizedAt || ticket.hold || ticket.attention || ticket.pendingClose || ticket.undelivered.length) continue
      const latest = latestAssignment(ticket)
      if (latest?.state !== 'ended' || latest.endedReason !== 'decided') continue
      if (ticketStage(ticket).stage !== 'working') continue
      if (now - Date.parse(ticket.updatedAt) < QUEUE_IDLE_REDRIVE_MS) continue
      // 同一静默窗口也从 review 自己的最近活动起算：刚结束一轮时由 reviewIdle 的 stamp 门槛当场处理，
      // 这里不叠加一条 message id 不同的队列续接。
      const lastActivity = this.swarmActivity.get(reviewSessionId(ticket.id))
      if (lastActivity !== undefined && now - lastActivity < QUEUE_IDLE_REDRIVE_MS) continue
      if (this.host.effects.pending('launch', latest.id) || this.host.effects.pending('delivery', ticket.id)) continue
      if (this.settling.has(ticket.id)) continue
      const executors = this.host.sessions.executorSessions(ticket.id)
      const live = this.host.sessions.liveSessions(executors)
      if (live === undefined || executors.some(id => live.has(id))) continue
      const scheduler = this.host.swarm.state(ticket.id)
      if (scheduler.paused) {
        // 待批升级包还没答复：等人 / review 的决定，不硬唤醒。
        if (scheduler.escalations.length) continue
        const probe = `${ticket.authorizedAt}:${scheduler.wakes}:${JSON.stringify(scheduler.retries)}:${scheduler.review?.at ?? ''}`
        if (this.queueProbes.get(ticket.id) !== probe) {
          this.queueProbes.set(ticket.id, probe)
          this.requestSwarmTick(ticket.id)
          continue
        }
        // 探测的调度轮次还没跑完就等它跑完，避免和它自己触发的复核请求双发。
        if (this.swarmTicks.has(ticket.id)) continue
        this.driveQueueHealth(ticket, scheduler, now, 'paused')
        continue
      }
      this.queueProbes.delete(ticket.id)
      if (now - (scheduler.review?.at ?? 0) < QUEUE_IDLE_REDRIVE_MS) continue
      this.driveQueueHealth(ticket, scheduler, now, 'stalled')
    }
  }

  /**
   * One queue-health wake for a ticket nothing works on (see `queueHealth`): the review layer is told whether the scheduler
   * merely stalled (`stalled`) or still holds a residual pause without an escalation packet (`paused`). Both kinds share
   * the silence window and the `reviewWakes` / message-id gates, so one step is woken once.
   */
  private driveQueueHealth(ticket: Ticket, scheduler: SchedulerState, now: number, kind: 'stalled' | 'paused'): void {
    if (!this.claimReviewWake(ticket.id, now, QUEUE_IDLE_REDRIVE_MS)) return
    const requestId = key(kind === 'paused' ? 'queue-stall-paused' : 'queue-stall', ticket.id, this.stepOf(ticket))
    if (this.queueDrives.has(requestId)) return
    this.queueDrives.add(requestId)
    const board = this.host.swarm.board(ticket.id)
    const silent = Math.round((now - Date.parse(ticket.updatedAt)) / 60_000)
    const state = kind === 'paused'
      ? `调度器仍停在暂停，且没有待批的升级包（wakes ${scheduler.wakes}，paused true）。`
      : '上一轮可能只回了文字，或把返工写成不会投递的指令。'
    const text = `【工单队列续接】工单 ${ticket.id} 在队列里仍标着「执行中」，但检查发现 review、席位与 worker 都没有在跑，也没有待投递输入（已静默 ${silent} 分钟）。${state}\n`
      + `复核状态：${ticket.reviewState?.state ?? '无'}；调度：wakes ${scheduler.wakes}，paused ${scheduler.paused}。\n\n`
      + `${boardSummary(board.state, { expand: true, scheduler })}\n\n`
      + '请立刻按实况推进，不要只回文字：\n'
      + (kind === 'paused'
        ? '- 要继续自动派发：用 orchestrator_authorize 写下新的计划或授权——晚于最后判决的新授权会解除残留暂停并重开唤醒窗口。\n'
        : '')
      + '- 仍有验收缺口：用 swarm_board add 建返工卡，或用 send_message 让原席位继续；蜂群里没有 worker 会话，orchestrator_review_result(passed=false) 写下的 instruction 不会自动投给谁。\n'
      + '- 卡片全部 done 且验收通过：调 orchestrator_review_result(passed=true) 交预结案（followups 一并列出）。\n'
      + '- 需要等前置工单或要人拍板：按现有规则交 orchestrator 落 hold 或提交 blocked（question + attention_check），不要只回文字。\n'
      + '只处理当前这一步。'
    void this.background((async () => {
      try {
        if (!this.host.context.agents.get(reviewSessionId(ticket.id) as SessionId)) await this.ensureReview(ticket)
        await this.promptReview(ticket, requestId, text)
      } catch (error) {
        this.queueDrives.delete(requestId)
        this.host.context.logger.warn('dsh-superagent: queue-stall re-drive of %s failed: %s', ticket.id, String(error))
      }
    })())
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
    this.reviewWakes.delete(ticketId)
    this.host.swarm.forget(ticketId)
  }


  protected stopSwarmAll(): void {
    for (const timer of this.swarmTimers.values()) clearTimeout(timer)
    this.swarmTimers.clear()
    for (const timer of this.blockedReviewTimers.values()) clearTimeout(timer)
    this.blockedReviewTimers.clear()
    this.blockedReviewResubmits.clear()
    this.reviewWakes.clear()
    this.host.swarm.forgetAll()
  }


  /** The silence threshold in minutes, for the reminder text; the value itself lives in the scheduler's defaults. */
  private stallMinutes(): number {
    return DEFAULT_SCHEDULER_CONFIG.silenceMs / 60_000
  }


  /**
   * Immediately continues an interrupted seat from its breakpoint (2026-12-27): the seat's turn ended aborted while a
   * task card is still `doing` under it, so the same Session is re-prompted instead of waiting out the stall window.
   * Runs at most once per task revision (`seatResumes`); the normal scheduler nudge / reclaim still owns later silence.
   */
  protected async resumeInterruptedSeat(ticketId: string, agent: Agent): Promise<void> {
    if (this.host.closing() || this.host.paused() || !this.swarm()) return
    const ticket = this.host.store.tickets.get(ticketId)
    if (!ticket || !liveTicket(ticket)) return
    const board = this.host.swarm.board(ticketId).state
    const task = cardsOfSeat(board, agent.id).find(card => card.state === 'doing')
    if (!task) return
    const keyOf = `${ticketId}:${task.taskId}:${task.rev}`
    if (this.seatResumes.has(keyOf)) return
    this.seatResumes.add(keyOf)
    this.swarmActivity.set(agent.id, Date.now())
    this.swarmActivity.set(task.taskId, Date.now())
    const delivered = await this.promptSeat(agent.id, key('swarm-nudge', ticketId, task.taskId, task.rev),
      `【断点续接】你上一轮被中断了，看板任务 ${task.taskId}「${task.title}」仍在你手上（doing）。`
      + '从断点继续，不要从头重做；完成后用 swarm_board done 并附证据，做不下去用 drop 写清 why。'
      + `工单目标：${ticket.mandate.scope}`)
    if (!delivered) {
      this.seatResumes.delete(keyOf)
      this.host.context.logger.warn('dsh-superagent: seat %s of %s could not be continued after an interrupted turn', agent.id, ticketId)
    }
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
