/**
 * The assembled executor: the host-event subscriptions (`install`), the disposal, and the resume after a restart
 * or an in-process reload. Everything else is inherited from the layers in this directory.
 */

import type { SessionId } from '@deepseek-ai/dsh-session'
import { latestAssignment, liveTicket, maintenanceTicket, REASONS, runningAssignment, waitsForPerson } from '../../core/index.ts'
import type { Executor } from '../../core/index.ts'
import { KV } from '../../kv.ts'
import { agentsOf, cancelled } from '../background.ts'
import { watchForgeReviews } from '../forge-cr.ts'
import { now } from './core.ts'
import { reviewOfSession, ticketOfSession, workerSessionId } from './ids.ts'
import { ExecutorModel } from './model.ts'
import { interrupted } from './turns.ts'
import { STAMP_TOOLS } from './stamps.ts'
/**
 * Executes ticket assignments in persistent per-ticket DSH worker sessions and isolated workspace directories.
 * Queues launches and input deliveries through Effects, manages concurrency with WorkerSlots, listens for `agent/status`,
 * `agent/inbox/claimed`, `session/event` and `agent/error` events on the Cordis context, and reports status transitions back to Engine.
 * Runtime, Engine, worker tools, and management routes use this class to prepare, launch, deliver to, stop, and resume ticket assignments.
 */
export class DshExecutor extends ExecutorModel implements Executor {
  /** Subscribes to host `agent/status`, `agent/inbox/claimed`, `session/event` and `agent/error` events for worker sessions. Call once at startup. */
  install(): void {
    const ctx = this.host.context
    // 席位的每次看板写入都会通知调度器：这是 tick 的主触发点（其余是完成通知、人的回答与定时器）。
    this.disposeSwarm = this.host.swarm.listen(ticketId => { this.requestSwarmTick(ticketId) })
    this.disposers.push(ctx.on('agent/disposed', ({ agent }) => {
      this.swarmActivity.delete(agent.id); this.repinned.delete(agent.id)
      // 席位销毁是一次对账时机：名下没有 doing/need 卡的忙席位由调度器落回 idle（判据见 scheduler 的
      // `seatIdleReason`），否则它会永远 busy、永远卡住关单。
      const seatTicket = this.seatTicketOf(agent)
      if (seatTicket !== undefined) this.requestSwarmTick(seatTicket)
    }))
    this.disposers.push(watchForgeReviews({
      context: ctx, store: this.host.store, engine: this.host.engine, sessions: this.host.sessions, lifetime: this.host.lifetime,
      report: message => { this.host.health.set({ state: 'ready', detail: message, at: now() }) },
    }))
    this.disposers.push(ctx.on('agent/status', ({ agent, status }) => {
      // 蜂群：席位 / review 的任何状态变化都算一次活动，停滞判定不会把正在跑的席位当成静默。
      if (this.swarm()) this.swarmActivity.set(agent.id, Date.now())
      // A turn that starts ends the look at its worker's background work and the record of the last turn's tools; the
      // turn's own idle looks afresh.
      if (status === 'running') {
        this.settling.get(ticketOfSession(agent.id) ?? '')?.abort()
        if (this.ours(agent.id)) { this.calls.set(agent.id, new Map()); this.turn.set(agent.id, new Set()) }
        return
      }
      // The turn a stop of the worker's subagents woke and cancelled is no turn of the worker's.
      if (status !== 'idle' || cancelled.delete(agent) || this.host.closing()) return
      // A review layer's turn that ends owes the ticket the step it waits on, or the chain stops without anyone noticing.
      const reviewed = reviewOfSession(agent.id)
      if (reviewed !== undefined) {
        const review = this.host.store.tickets.get(reviewed)
        // review 的轮次收尾也是一个调度时机：它可能刚批复了审批包或放行了任务。
        this.requestSwarmTick(reviewed)
        if (review && liveTicket(review)) void this.background(this.reviewIdle(review, agent))
        return
      }
      const ticket = this.ticketOf(agent)
      const assignment = ticket && runningAssignment(ticket)
      if (ticket && assignment && liveTicket(ticket)) void this.background(this.workerIdle(ticket, assignment, agent))
      // 席位回合结束（正常收尾、被 interrupt_agent 强制中断、出错停下都走这条 idle）：对涉及工单对账一次，
      // 名下无卡的忙席位由同一个调度器判据落回 idle，不为每个席位另写一套。没有父会话的一定不是席位，
      // 跳过它，免得主会话每次收尾都去扫一遍在办工单。
      if (agent.session?.header?.parentSession !== undefined) {
        const seatTicket = this.seatTicketOf(agent)
        if (seatTicket !== undefined) {
          this.requestSwarmTick(seatTicket)
          // 2026-12-27（快速断点续接）：席位上一轮被中断且名下的 doing 卡还在，立即续接同一会话（每任务版本一次）。
          if (interrupted(agent)) void this.background(this.resumeInterruptedSeat(seatTicket, agent))
        }
      }
    }))
    // A person's message typed into a worker's Session, which the ticket does not record.
    this.disposers.push(ctx.on('agent/inbox/claimed', ({ agent, message }) => {
      const ticketId = ticketOfSession(agent.id)
      if (ticketId !== undefined && message.source.kind === 'user') this.personal.set(ticketId, now())
    }))
    // The Inputs a message of dsh-superagent's carries, which its worker reads once the Session took the message into its
    // history: a step that claimed it may be cancelled or fail before, which drops it.
    this.disposers.push(ctx.on('session/event', (session, event) => {
      // The tools a turn calls and the results that come back: only a call whose result arrived without an error stamps the
      // turn, so a call that failed, was refused or never returned leaves it with nothing (see `stamped`, 2026-11-24).
      if (event.type === 'tool/call') {
        if (!this.ours(session.id)) return
        if (this.swarm()) this.swarmActivity.set(session.id, Date.now())
        const pending = this.calls.get(session.id) ?? new Map<string, string>()
        pending.set(String(event.data.callId), event.data.name)
        this.calls.set(session.id, pending)
        return
      }
      if (event.type === 'tool/result') {
        if (!this.ours(session.id)) return
        const { message } = event.data, callId = String(message.source.callId)
        const name = this.calls.get(session.id)?.get(callId)
        this.calls.get(session.id)?.delete(callId)
        if (name === undefined || message.isError === true) return
        const called = this.turn.get(session.id) ?? new Set<string>()
        called.add(name)
        this.turn.set(session.id, called)
        // A review that acted on the person's answer has delivered it; one whose call failed has not.
        const reviewed = reviewOfSession(session.id)
        if (reviewed !== undefined && (STAMP_TOOLS.review as readonly string[]).includes(name)) {
          this.keepReviewDebt(reviewed, {})
          // 一次成功的 review 动作（结论、派席、授权）也是对熔断审批的答复：恢复派发并再调度一轮。
          this.swarmAfterReview(reviewed)
        }
        return
      }
      const ticketId = ticketOfSession(session.id) ?? reviewOfSession(session.id)
      if (event.type !== 'user/message' || ticketId === undefined || this.host.closing()) return
      const message = event.data
      // 执行体干完由宿主把完成通知送进 review 会话（source kind `subagent-settled`）：那是它该给结论的一步，工单里不记
      // 这一步（蜂群里普通工单没有报告），只在这里记下通知到了，`pendingReview` 据此判它欠一个 verdict。记录落在 Store，
      // 插件重载后 `resume()` 仍读得到（见 `ExecutorReview`）。
      // 这个 kind 不在本版 DSH 的消息来源联合类型里，宿主照旧把它当普通消息投进来，所以按字符串认。
      const source = String(message.source.kind)
      if (source === 'subagent-settled' && reviewOfSession(session.id) !== undefined) {
        // 迟到的通知不记：工单结束后 pendingReview 不再读这份欠步，写进去只是残留（见 `ExecutorReview`）。
        // 同一判断也管调度：结束的工单没有下一步可算。
        const ticket = this.host.store.tickets.get(ticketId)
        if (ticket && liveTicket(ticket)) {
          this.keepReviewDebt(ticketId, { ...this.reviewDebt(ticketId), settled: now() })
          // 执行体完成：看板可能刚推进，调度器据此重算（新任务可派、全完可请复核）。
          this.requestSwarmTick(ticketId)
        }
        return
      }
      if (source !== 'dsh-superagent') return
      void this.background(Promise.resolve().then(() => {
        const read = this.host.store.tickets.get(ticketId)?.inputs.filter(input => input.kind === 'trigger' && !input.readAt
          && this.host.sessions.promptedId(input.id) === message.id).map(input => input.id) ?? []
        if (read.length) this.host.engine.inputsRead(ticketId, read)
      }))
    }))
    this.disposers.push(ctx.on('agent/error', ({ agent, error }) => {
      if (this.host.closing()) return
      // 2026-11-16 主人：review 层与 worker 一样要能续接。worker 的 turn 失败有 `resumeAfter`，
      // review 此前没有注册任何重试（review-fc638 的 turn 10 停在 MALFORMED_RESPONSE 后无人接手）。
      // review 没有 Assignment 可重启，重试方式是往 review 会话重发一条续接提示；key 按 ticket 计数。
      // 2026-11-25：失败后的收尾也要有尽头——见 `reviewError`。
      const reviewTicketId = reviewOfSession(agent.id)
      if (reviewTicketId !== undefined) {
        void this.background(this.reviewError(reviewTicketId, agent, error))
        return
      }
      const ticket = this.ticketOf(agent)
      if (ticket) {
        const assignment = runningAssignment(ticket)
        if (!assignment || !liveTicket(ticket)) return
        void this.background(this.workerError(ticket, assignment, agent, error))
        return
      }
      // 席位（review 起的子代理）此前完全没人接管模型失败：认出它是本工单的席位后，换模型再唤起它续跑。
      const seatTicketId = this.seatTicketOf(agent)
      if (seatTicketId !== undefined) void this.background(this.seatError(seatTicketId, agent, error))
    }))
  }

  /** Unsubscribes from host agent events and clears any pending transient-retry timers. */
  dispose(): void {
    for (const dispose of this.disposers.splice(0)) dispose()
    this.disposeSwarm?.()
    this.disposeSwarm = undefined
    this.stopSwarmAll()
    this.swarmActivity.clear()
    this.reviewWakes.clear()
    for (const timer of this.timers) clearTimeout(timer)
    this.timers.clear()
  }

  /**
   * Reconciles running and pending assignments across open tickets after a host restart or an in-process reload of
   * dsh-superagent: a kept reload takes the running Assignments over (`adopt`); otherwise Engine hears of them as
   * interrupted, with the cause `interruptionCause` decides, and pending launches (which earlier versions may have kept
   * outside the effect queue) are re-queued, while failed launches (`waitsForPerson`) wait for a person's message or a
   * retry. In the swarm the review layer is the chain, so each open ticket's review is continued too (see `resumeReview`).
   */
  resume(): void {
    // 有后继的进程内重载要两条既有记录同时成立：卸载时保留了执行体（`KV.executor.kept`，`shutdown({ keepExecutors })`
    // 写，判据仍是 Runtime.keepingExecutors 一处），且宿主进程没换（`interruptionCause` 读到的 pluginReloaded）。
    // 单独哪条都不够：前者在宿主重启后是旧进程留下的记录，后者在首次升级后的第一个 apply 读不到身份记录。
    const cause = this.interruptionCause(), swarm = this.swarm()
    const kept = this.host.store.get(KV.executor.kept)
    if (kept !== undefined) this.host.store.delete(KV.executor.kept)
    const adopting = kept === process.pid && cause === 'pluginReloaded'
    // Launch pending tickets oldest first (in acceptance order).
    for (const ticket of this.host.store.tickets.open().sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
      const running = runningAssignment(ticket), latest = latestAssignment(ticket)
      if (running) {
        // 有后继的进程内重载：轮次、作业与子代理都还在跑，不取消、不停、不记中断，只接回本实例的内存监视。
        if (adopting) this.adopt(ticket, running)
        else {
          // A reload or a restart left DSH's Sessions, jobs and subagents running: they stop first. The inbox keeps an
          // Input that was handed over but not yet taken.
          agentsOf(this.host.context)?.get(workerSessionId(ticket.id) as SessionId)?.cancel({ kind: 'user' }, { keepInbox: true })
          // 蜂群：执行体挂在 review 名下，是真实工作；重载只收 worker 那一侧的背景工作，review 由 `resumeReview` 续接。
          this.stopWork(ticket.id, REASONS[cause], true, !swarm)
          this.host.engine.assignmentInterrupted(ticket.id, running.id, cause)
        }
      }
      else if (latest?.state === 'pending' && !waitsForPerson(ticket)) {
        this.start(ticket, latest)
        // A delivery effect is consumed even when it delivered nothing (the review had not authorized yet): a reload
        // re-queues the Inputs still waiting instead of leaving them undelivered for ever (2026-12-20, 4b76385c).
        if (swarm && ticket.undelivered.length && !ticket.hold && !ticket.attention) this.deliver(ticket, latest)
      }
      // 2026-12-21：蜂群里被 orchestrator 批复折叠成「已决」的 Assignment 不再等口子，重载只需把还欠的输入再交给 review。
      else if (swarm && latest?.state === 'ended' && latest.endedReason === 'decided' && ticket.undelivered.length && !waitsForPerson(ticket) && !ticket.hold && !ticket.attention) {
        this.deliver(ticket, latest)
      }
      // 蜂群模式下普通工单没有 worker 会话，链条停在 review 层：它欠着一步、或被重载打断了轮次时，由这里续上。
      if (swarm && !maintenanceTicket(ticket)) {
        // 热重载后从 KV 重放看板与调度器状态，接着调度；已 hold / 在等人的单不唤醒，由人的回答或新授权再触发。
        // 2026-12-27：hold 只等前置工单；前置单已全部结束或 hold 没指名前置单时先解除再续接（见 `wakeHeld`）。
        const holdAt = ticket.hold?.at
        const woken = this.wakeHeld(ticket)
        if (woken && holdAt) void this.background(this.announceHoldWake(woken, holdAt, woken.holdReleases?.at(-1)?.why ?? ''))
        const target = woken ?? ticket
        this.openSwarm(target)
        void this.background(this.resumeSwarm(target))
        void this.background(this.resumeReview(target))
      }
    }
  }
}
