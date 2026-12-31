/**
 * The executor model chain and failure recovery: transient retries with bounded full-jitter backoff for worker and review turns,
 * moving a Session down the chain, and the one failed report each failure ends with.
 */

import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { key, latestReport, liveTicket, processErrorCode, runningAssignment } from '../../core/index.ts'
import type { Assignment, Ticket } from '../../core/index.ts'
import type { RoleModel } from '../../policy.ts'
import { Later } from '../../app/effects.ts'
import { chainStatus, coolDown, hardModelFailure, isModelFailure, modelChain, MODEL_CHAIN_EXHAUSTED, pickModel, readCooldowns, routeLabel, type ModelEntryFailure } from '../../app/model-chain.ts'
import { agentsOf } from '../background.ts'
import { KV } from '../../kv.ts'
import type { Settings } from '../../policy.ts'
import { repinRoleModel } from '../../app/role-models.ts'
import { RETRY_AFTER_CAP_MS, SLOT_WAIT_MS, TRANSIENT_BACKOFF_MS, TRANSIENT_JITTER, TRANSIENT_TRIES } from './constants.ts'
import { malformed, retryAfterMs, transient } from './errors.ts'
import { reviewKey, reviewOfSession, reviewSessionId, ticketOfSession, workerSessionId } from './ids.ts'
import { ExecutorRounds } from './rounds.ts'
import { currentRoute } from './turns.ts'
/** What moving down the model chain did for one failed Session: switched, exhausted (with every reason), or no chain configured. */
type ModelAdvance = { kind: 'switched'; label: string } | { kind: 'exhausted'; chain: RoleModel[]; failures: ModelEntryFailure[] } | { kind: 'none' }

/**
 * The wait before a transient retry: the exponential window `baseMs * 2 ** (max(1, tries) - 1)` shrunk by a
 * uniform factor in [1 - TRANSIENT_JITTER, 1] (bounded full jitter), so workers and reviews that failed together
 * spread out instead of retrying at the same instant. `random` is injectable for deterministic tests; it defaults
 * to `Math.random`, and a value outside [0, 1] is clamped so the wait always stays inside the window.
 * `tries` below 1 counts as the first attempt. A provider's own Retry-After never passes through here: callers
 * keep it verbatim via `asked ??`.
 */
export function transientBackoffMs(baseMs: number, tries: number, random: () => number = Math.random): number {
  const cap = baseMs * 2 ** (Math.max(1, tries) - 1)
  const draw = Math.min(1, Math.max(0, random()))
  return Math.round(cap * (1 - TRANSIENT_JITTER * draw))
}

/** Model-fallback, agent-error and turn-recovery handling for the DSH executor. */
export abstract class ExecutorModel extends ExecutorRounds {
  /**
   * Checks whether `error` is a transient failure with retry attempts remaining under `key`, mutating `this.transient`:
   * increments the attempt counter and returns `true` when retrying, or deletes `key` from `this.transient` and returns `false` when non-transient or out of tries.
   */
  protected retries(key: string, error: unknown): boolean {
    const tries = this.transient.get(key) ?? 0
    if (!transient(error) || tries >= TRANSIENT_TRIES) { this.transient.delete(key); return false }
    this.transient.set(key, tries + 1)
    return true
  }

  /**
   * Schedules a worker turn retry with bounded full-jitter exponential backoff after a transient provider or network error.
   * `asked` is the wait the provider itself named, which the retry keeps verbatim instead of a jittered local backoff.
   */
  private resumeAfter(ticketId: string, assignmentId: string, error: unknown, asked?: number): void {
    const tries = this.transient.get(assignmentId)!
    const text = `Your last turn failed for a passing reason (${String(error).slice(0, 200)}). Continue the assignment where it stopped.`
    this.resuming.add(assignmentId)
    const go = () => {
      if (this.host.closing()) return
      const ticket = this.host.store.tickets.get(ticketId)
      if (!ticket || !liveTicket(ticket) || runningAssignment(ticket)?.id !== assignmentId) { this.resuming.delete(assignmentId); return }
      // Wait while processing is paused or no wake slot is free.
      if (this.host.paused()) { this.after(SLOT_WAIT_MS, go); return }
      const sessionId = workerSessionId(ticketId)
      const waking = !this.running(ticket)
      try { if (waking) this.slots.reserve(ticketId, 'wake') } catch (failure) {
        if (!(failure instanceof Later)) throw failure
        this.after(SLOT_WAIT_MS, go); return
      }
      const sent = this.alignSessionRoute(sessionId).then(() => this.host.sessions.prompt(sessionId, `retry:${assignmentId}:${tries}`, text, 'queue'))
      void this.background(sent.finally(() => { if (waking) this.slots.free(ticketId); this.resuming.delete(assignmentId) })
        .catch(failure => { this.failed(ticketId, String(failure), undefined, processErrorCode(failure)) }))
    }
    this.after(asked ?? transientBackoffMs(TRANSIENT_BACKOFF_MS, tries), go)
  }

  /**
   * Checks whether a review turn's `error` is worth a resend under the ticket's key, mutating `this.transient`.
   * Reviews retry on the same passing failures as workers, plus malformed tool-call JSON: a format glitch a fresh
   * turn usually gets past, and a review has no Assignment to fall back to when it stalls.
   */
  private reviewRetries(ticketId: string, error: unknown): boolean {
    const key = reviewKey(ticketId)
    const tries = this.transient.get(key) ?? 0
    if (!(transient(error) || malformed(error)) || tries >= TRANSIENT_TRIES) { this.transient.delete(key); return false }
    this.transient.set(key, tries + 1)
    return true
  }

  /**
   * Schedules a review turn retry with bounded full-jitter exponential backoff; the review Session is re-prompted, not launched.
   * The request id carries the attempt, so each retry is a new delivery while a repeated attempt after a crash is not.
   * `asked` is the wait the provider itself named, which the retry keeps verbatim instead of a jittered local backoff.
   * `attempt` overrides the stored count: a switch to another model starts a fresh budget and resumes at once.
   */
  private reviewResume(ticketId: string, error: unknown, asked?: number, attempt = this.transient.get(reviewKey(ticketId)) ?? 1): void {
    const resumeKey = reviewKey(ticketId)
    const text = `Your last turn failed for a passing reason (${String(error).slice(0, 200)}). Continue the review where it stopped.`
    this.resuming.add(resumeKey)
    const go = () => {
      if (this.host.closing()) return
      const ticket = this.host.store.tickets.get(ticketId)
      if (!ticket || !liveTicket(ticket)) { this.resuming.delete(resumeKey); return }
      if (this.host.paused()) { this.after(SLOT_WAIT_MS, go); return }
      // The id names the attempt, the round and the step: a retry after a crash stays one delivery, while the same attempt
      // number of a later round, or of a step a new Input moved on, is a delivery of its own (2026-11-25).
      const id = key('review-retry', ticketId, String(this.rounds.get(ticketId) ?? 0), String(attempt), this.stepOf(ticket))
      const reviewId = reviewSessionId(ticketId)
      const sent = this.alignSessionRoute(reviewId).then(() => this.host.sessions.prompt(reviewId, id, text, 'queue'))
      void this.background(sent.finally(() => { this.resuming.delete(resumeKey) }).catch(failure => { this.failed(ticketId, String(failure), 'review', processErrorCode(failure)) }))
    }
    this.after(asked ?? transientBackoffMs(TRANSIENT_BACKOFF_MS, attempt), go)
  }

  /**
   * Handles a worker turn that died on `error`: a model failure that retrying cannot fix (or whose retry budget is
   * spent, or whose provider asked for a wait beyond the budget) moves the Session down the executor chain and resumes it;
   * otherwise the existing transient retry runs, and a spent budget writes the one failed report. An exhausted chain is
   * reported with every entry and reason.
   */
  protected async workerError(ticket: Ticket, assignment: Assignment, agent: Agent, error: unknown): Promise<void> {
    if (this.host.closing()) return
    const asked = retryAfterMs(error)
    const advance = isModelFailure(error) && (hardModelFailure(error) || (this.transient.get(assignment.id) ?? 0) >= TRANSIENT_TRIES || asked !== undefined && asked > RETRY_AFTER_CAP_MS)
      ? await this.advanceModel(agent, error) : undefined
    if (advance?.kind === 'switched') { this.transient.set(assignment.id, 1); this.resumeAfter(ticket.id, assignment.id, error, 0); return }
    if (advance?.kind === 'exhausted') { this.failed(ticket.id, `${String(error)}; ${this.chainFailure(ticket.id, agent, advance.chain, advance.failures)}`, undefined, MODEL_CHAIN_EXHAUSTED); return }
    // A provider that names a longer wait than the whole retry budget gets no retry at all: one failure, then stop.
    if (asked !== undefined && asked > RETRY_AFTER_CAP_MS) { this.failed(ticket.id, `${String(error)}; the provider asked to wait ${Math.round(asked / 1000)} s, beyond the retry budget`, undefined, processErrorCode(error)); return }
    if (this.retries(assignment.id, error)) { this.resumeAfter(ticket.id, assignment.id, error, asked); return }
    if (isModelFailure(error)) {
      const last = await this.advanceModel(agent, error)
      if (last.kind === 'switched') { this.transient.set(assignment.id, 1); this.resumeAfter(ticket.id, assignment.id, error, 0); return }
      if (last.kind === 'exhausted') { this.failed(ticket.id, `${String(error)}; ${this.chainFailure(ticket.id, agent, last.chain, last.failures)}`, undefined, MODEL_CHAIN_EXHAUSTED); return }
    }
    this.failed(ticket.id, String(error), undefined, processErrorCode(error))
  }

  /**
   * The swarm ticket a Session is a seat of, or undefined for every other Session. The parent chain is the existing
   * relation (a seat is started under a ticket's review layer, the same walk `Sessions.limitSubagent` does), and the
   * board's seat registry confirms it; a Session whose parent is no longer loaded after a reload is found on the board.
   */
  protected seatTicketOf(agent: Agent): string | undefined {
    let parent = agent.session?.header?.parentSession
    for (let depth = 0; parent !== undefined && depth < 8; depth++) {
      const ticketId = ticketOfSession(parent) ?? reviewOfSession(parent)
      if (ticketId !== undefined) return this.host.swarm.board(ticketId).state.seats[agent.id] ? ticketId : undefined
      parent = this.host.context.agents.get(parent as SessionId)?.session?.header?.parentSession
    }
    return this.host.store.tickets.open().find(ticket => this.host.swarm.board(ticket.id).state.seats[agent.id])?.id
  }

  /**
   * Handles a seat's turn that died on `error`. A seat is a subagent under the ticket's review layer, which nobody took
   * care of before: on a model failure the chain advances and the seat is woken through `deliverSeat` to continue; an
   * unreachable seat is logged, not swallowed, and an exhausted chain is reported on the ticket (and handed to review
   * when that report cannot be written). Other failures are the seat's own turn and the board's stall handling.
   */
  protected async seatError(ticketId: string, agent: Agent, error: unknown): Promise<void> {
    if (this.host.closing() || !isModelFailure(error)) return
    const advance = await this.advanceModel(agent, error)
    if (advance.kind === 'switched') {
      try {
        await this.host.sessions.deliverSeat(agent, key('seat-model-switch', agent.id, advance.label),
          `Your last turn failed on its model route (${String(error).slice(0, 200)}). The Executor re-pinned this Session to ${advance.label}, `
          + 'the next model of the executor chain. Continue the task you were on; the board and your tools are unchanged.')
      } catch (failure) {
        this.host.context.logger.warn('dsh-superagent: seat %s could not be woken after the model switch: %s', agent.id, String(failure))
      }
      return
    }
    if (advance.kind !== 'exhausted') return
    const detail = this.chainFailure(ticketId, agent, advance.chain, advance.failures)
    this.host.context.logger.warn('dsh-superagent: %s', detail)
    const ticket = this.host.store.tickets.get(ticketId)
    if (!ticket) return
    try { this.failed(ticketId, detail, undefined, MODEL_CHAIN_EXHAUSTED) }
    catch (failure) {
      // 报告落不下（没有活着的 Assignment）也不能让席位静默停住：把整条链交给 review，由它决定换执行体还是报 blocked。
      this.host.context.logger.warn('dsh-superagent: writing the exhausted-chain report of %s failed: %s', ticketId, String(failure))
      await this.promptReview(ticket, key('chain-exhausted', ticketId, agent.id, advance.failures.map(item => item.model).join(',')),
        `【模型链】${detail}\n请决定：给这个席位换模型续跑、换一个执行体，或把工单报告 blocked。`)
    }
  }

  /**
   * Handles a review turn that died on `error`: stops once the step it ends already carries the gate's failure, moves
   * the Session down the executor model chain when the failure is a model one, resends the turn while its retry budget
   * lasts, and otherwise writes the step's one `failed` report.
   *
   * 2026-11-25：这条链此前每失败一次就写一条 failed，failed 又被 `raiseReview` 当成 worker 的失败投回同一个 review
   * 会话，再空烧 15 秒/30 秒/60 秒三轮——14:36 到 14:38 的 turn 12–17 就是这么自己复燃的。
   */
  protected async reviewError(ticketId: string, agent: Agent, error: unknown): Promise<void> {
    const ticket = this.host.store.tickets.get(ticketId)
    if (!ticket || !liveTicket(ticket) || this.host.closing()) return
    // The gate already ended this step: no later turn of the same step chases the same failure (see `gaveUp`).
    if (this.gaveUp(ticket, agent.id)) return
    const asked = retryAfterMs(error)
    // 模型类失败先看能不能换模型：路由根本不可用、模型不存在、预算之类重试同一个模型也没用的错误当场换；
    // 429/超时/5xx 先用完重试预算，预算用完或提供方要求的等待超出预算时再换。换成功后从新模型续跑同一轮。
    const advance = isModelFailure(error)
      && (hardModelFailure(error) || (this.transient.get(reviewKey(ticketId)) ?? 0) >= TRANSIENT_TRIES || asked !== undefined && asked > RETRY_AFTER_CAP_MS)
      ? await this.advanceModel(agent, error) : undefined
    if (advance?.kind === 'switched') {
      await this.noteModelSwitch(reviewSessionId(ticketId), ticketId, advance.label, error)
      this.transient.delete(reviewKey(ticketId))
      this.reviewResume(ticketId, error, 0, 1)
      return
    }
    if (advance?.kind === 'exhausted') { this.reviewFailed(ticketId, agent.id, error, this.chainFailure(ticketId, agent, advance.chain, advance.failures)); return }
    // A provider that names a longer wait than the whole retry budget gets no retry at all: one failure, then stop.
    if (asked !== undefined && asked > RETRY_AFTER_CAP_MS) {
      this.reviewFailed(ticketId, agent.id, error, `the provider asked to wait ${Math.round(asked / 1000)} s, beyond the retry budget`)
      return
    }
    if (this.reviewRetries(ticketId, error)) { this.reviewResume(ticketId, error, asked); return }
    // The retry budget is spent: a model failure still gets one move down the chain before the step is given up.
    if (isModelFailure(error)) {
      const last = await this.advanceModel(agent, error)
      if (last.kind === 'switched') {
        await this.noteModelSwitch(reviewSessionId(ticketId), ticketId, last.label, error)
        this.transient.delete(reviewKey(ticketId))
        this.reviewResume(ticketId, error, 0, 1)
        return
      }
      if (last.kind === 'exhausted') { this.reviewFailed(ticketId, agent.id, error, this.chainFailure(ticketId, agent, last.chain, last.failures)); return }
    }
    this.reviewFailed(ticketId, agent.id, error)
  }

  /**
   * Writes the one `failed` report a review step gets, marked as the review layer's own so it is not fed back to the same
   * Session, and records that step so no later turn of it repeats the failure (see `gaveUp`).
   */
  private reviewFailed(ticketId: string, sessionId: string, error: unknown, note?: string): void {
    const repinned = this.repinned.get(sessionId)
    const details = [String(error), note, repinned ? `this review Session was re-pinned to ${repinned} before the retry` : undefined]
      .filter(Boolean).join('; ')
    const ticket = this.host.store.tickets.get(ticketId)
    if (ticket && !runningAssignment(ticket)) {
      // 蜂群里普通工单没有 running 的 Assignment：worker 式 failed 报告落不到活 Assignment 上（`Assignments.report` 抛
      // assignmentEnded），与 `missed()` 的门槛终局同一出口（reviewGateFailed + gate 记录），否则异常被 background() 吞掉、
      // 工单静默卡死（2026-12-26 维修 7e9a7600：blocked review authorize 后模型失败耗尽即触发）。
      this.host.store.atomic(() => {
        const written = this.host.engine.reviewGateFailed(ticketId, details)
        const at = written.reviewState?.at
        this.keepGate(sessionId, at !== undefined ? { gated: { at, step: this.stepOf(written) } } : {})
      })
      return
    }
    this.failed(ticketId, details, 'review', processErrorCode(error))
    const written = this.host.store.tickets.get(ticketId)
    // 蜂群里普通工单没有 running 的 Assignment，结论性报告读最新的那个（同 `gaveUp`）。
    const at = written && latestReport(written)?.at
    if (written && at !== undefined) this.keepGate(sessionId, { ...this.gate(sessionId), gated: { at, step: this.stepOf(written) } })
  }

  /**
   * Moves a Session down the executor model chain after a model failure: the route it was on cools down in the Store,
   * the next live entry is re-pinned on the same Session (its context stays), and the caller resumes the turn. The
   * `repinned` record keeps one switch per Session and step, so a step never hops the chain in a loop; a chain that is
   * all cooling reports every entry instead of falling back to the host's default model.
   */
  private async advanceModel(agent: Agent, error: unknown): Promise<ModelAdvance> {
    const chain = modelChain(this.host.store.settings().executor)
    if (chain.length === 0) return { kind: 'none' }
    const failed = currentRoute(agent, error)
    if (failed) coolDown(this.host.store, chain, routeLabel(failed), String(error))
    const pick = await pickModel(this.host.context, chain, this.host.store)
    if (!pick.selection) return { kind: 'exhausted', chain, failures: pick.failures }
    const label = routeLabel(pick.selection)
    if (this.repinned.get(agent.id) === label) return { kind: 'none' }
    try {
      const selected = await repinRoleModel(this.host.context, agent, { provider: pick.selection.provider, model: pick.selection.model,
        ...(pick.selection.reasoningEffort ? { reasoningEffort: String(pick.selection.reasoningEffort) } : {}) })
      this.repinned.set(agent.id, routeLabel(selected))
      return { kind: 'switched', label: routeLabel(selected) }
    } catch (failure) {
      // 钉不上就是这条链也走不通：把失败原样带回，由调用方写明确的报告，不静默。
      this.host.context.logger.warn('dsh-superagent: re-pinning %s to the next model of the chain failed: %s', agent.id, String(failure))
      return { kind: 'exhausted', chain, failures: [...pick.failures, { model: label, index: pick.index, reason: String(failure) }] }
    }
  }

  /** The one-line detail an exhausted chain leaves in a failed report: the whole chain, every reason, and the Session. */
  private chainFailure(ticketId: string, agent: Agent, chain: readonly RoleModel[], failures: readonly ModelEntryFailure[]): string {
    return `the executor model chain is exhausted（执行器模型兜底链已全部不可用）, ticket ${ticketId}, session ${agent.id}: ${chainStatus(chain, failures)}`
  }

  /** Tells a review Session, without waking it, which model the chain moved it to; best effort, as the old re-pin note was. */
  private async noteModelSwitch(sessionId: string, ticketId: string, label: string, error: unknown): Promise<void> {
    try {
      await this.host.sessions.prompt(sessionId, `review-repin:${ticketId}:${label}`,
        `This turn failed on its model route (${String(error).slice(0, 200)}). The Executor re-pinned this Session to ${label}, `
        + 'the next model of the executor chain, before retrying.',
        { inject: 'The review Session was re-pinned to the next model of the chain' })
    } catch (failure) {
      this.host.context.logger.warn('dsh-superagent: noting the model switch of review %s failed: %s', ticketId, String(failure))
    }
  }


  /**
   * executor.model / modelFallbacks 保存后：清空冷却并把在途活会话（review/worker/seat）里仍钉着已不在新链中的模型
   * 的会话原地重钉到新链首位活模型。只改会话的下一步路由，不改全局默认，不碰上下文。冷却属于旧链语境，一并清空。
   */
  async onExecutorChainChanged(previous: Settings, next: Settings): Promise<void> {
    const prev = modelChain(previous.executor)
    const chain = modelChain(next.executor)
    if (JSON.stringify(prev.map(route => `${routeLabel(route)}#${route.reasoningEffort ?? ''}`))
      === JSON.stringify(chain.map(route => `${routeLabel(route)}#${route.reasoningEffort ?? ''}`))) return
    this.host.store.set(KV.executor.cooldowns, { chain: '', entries: {} })
    // 旧链留下的“已经换过一次”记录会挡住 advanceModel 的下一次移动；链变了就让它重新起算。
    this.repinned.clear()
    if (chain.length === 0) return
    const pick = await pickModel(this.host.context, chain, this.host.store)
    if (!pick.selection) return
    const target = { provider: pick.selection.provider, model: pick.selection.model,
      ...(pick.selection.reasoningEffort ? { reasoningEffort: String(pick.selection.reasoningEffort) } : {}) }
    const targetLabel = routeLabel(target)
    const allowed = new Set(chain.map(routeLabel))
    const seen = new Set<string>()
    const repin = async (sessionId: string) => {
      if (!sessionId || seen.has(sessionId)) return
      seen.add(sessionId)
      const agent = agentsOf(this.host.context)?.get(sessionId as SessionId)
      if (!agent) return
      const current = this.currentRouteLabel(agent)
      if (!current || allowed.has(current)) return
      try {
        const selected = await repinRoleModel(this.host.context, agent, target)
        this.repinned.set(sessionId, routeLabel(selected))
        this.host.context.logger.info('dsh-superagent: re-pinned %s from %s to %s after executor chain change', sessionId, current, routeLabel(selected))
      } catch (error) {
        this.host.context.logger.warn('dsh-superagent: re-pinning %s after executor chain change failed: %s', sessionId, String(error))
      }
    }
    for (const ticket of this.host.store.tickets.open()) {
      await repin(reviewSessionId(ticket.id))
      await repin(workerSessionId(ticket.id))
      for (const seatId of this.host.swarm.board(ticket.id).state.seatOrder) await repin(seatId)
    }
  }

  /** Schedules `then` to run after `ms` milliseconds unless `dispose()` is called first. */
  private after(ms: number, then: () => void): void {
    const timer = setTimeout(() => { this.timers.delete(timer); then() }, ms)
    timer.unref?.()
    this.timers.add(timer)
  }
}
