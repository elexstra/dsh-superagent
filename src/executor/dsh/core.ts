/**
 * The shared state and criteria every executor layer reads: the host, the worker-slot and retry records, the
 * review gate marks, and the step a ticket has reached. The layers below extend this one; only `DshExecutor`
 * (executor.ts) is constructed.
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { modelChain, pickModel, readCooldowns, routeLabel } from '../../app/model-chain.ts'
import { repinRoleModel } from '../../app/role-models.ts'
import { agentsOf } from '../background.ts'
import { latestAssignment, runningAssignment } from '../../core/index.ts'
import type { Assignment, Ticket } from '../../core/index.ts'
import { KV, type ExecutorGate, type ExecutorReview } from '../../kv.ts'
import { type ExecutorHost } from './host.ts'
import { reviewOfSession, ticketOfSession } from './ids.ts'

export const now = (): string => new Date().toISOString()

/** Shared executor state and host wiring for the DSH ticket executor. */
export abstract class ExecutorCore {
  protected readonly disposers: (() => void)[] = []

  /** Transient failure counts tried so far: keyed by `assignment.id` for worker turns and `launch:<assignment.id>` for launches. */
  protected readonly transient = new Map<string, number>()

  /** The last launch this instance re-armed per ticket, and when: the same pending Assignment is not re-queued on every pass. */
  protected readonly rearmed = new Map<string, { assignment: string; at: number }>()

  /** Assignment IDs currently waiting on a transient-failure backoff timer before resuming their worker turn. */
  protected readonly resuming = new Set<string>()

  /**
   * The looks at background work of workers that went idle, by ticket, which hold their slots; a look ends when its worker
   * runs again or its Assignment ends.
   */
  protected readonly settling = new Map<string, AbortController>()

  /** The stops of tickets' background work that run, by ticket, which a launch or a delivery of the ticket waits for. */
  protected readonly stopping = new Map<string, Promise<void>>()

  /** The jobs workers left to a person when they handed off, by ticket, and the collecting of their ends. */
  protected readonly left = new Map<string, { jobs: Set<string>; collect: AbortController }>()

  /** When a person's message typed into a worker's Session last started a turn, by ticket. */
  protected readonly personal = new Map<string, string>()

  /** The tools each Session called in its current turn whose result has not come back yet, by call id (see `stamped`). */
  protected readonly calls = new Map<string, Map<string, string>>()

  /** The tools each Session called in its current turn and got back without an error, which is its stamp (see `stamped`). */
  protected readonly turn = new Map<string, Set<string>>()

  /** The model each Session was last re-pinned to after a model failure, by Session id (see `advanceModel`). */
  protected readonly repinned = new Map<string, string>()

  /** How many review rounds of a ticket ended as turns do, which names a retry apart from the same attempt of an earlier round. */
  protected readonly rounds = new Map<string, number>()

  /** The timers of workers that go on after a passing failure, which dispose clears. */
  protected readonly timers = new Set<ReturnType<typeof setTimeout>>()

  /** 蜂群：每张工单下一次机械 tick 的定时器，以及串行化的 tick 链（同一张单的 tick 依次跑，不并发改看板）。 */
  protected readonly swarmTimers = new Map<string, ReturnType<typeof setTimeout>>()

  protected readonly swarmTicks = new Map<string, Promise<void>>()

  /** 各蜂群会话最近一次活动的时间，停滞判定读它，忙着的席位不会被误提醒。 */
  protected readonly swarmActivity = new Map<string, number>()

  /** 静默续接互斥：stallReview 与 queueHealth 共用，一个窗口内只让一条通道叫醒 review。 */
  protected readonly reviewWakes = new Map<string, number>()

  protected claimReviewWake(ticketId: string, now: number, windowMs: number): boolean {
    const last = this.reviewWakes.get(ticketId)
    if (last !== undefined && now - last < windowMs) return false
    this.reviewWakes.set(ticketId, now)
    return true
  }

  /** 看板变化通知的退订函数。 */
  protected disposeSwarm?: () => void

  /**
   * Whether a ticket's review layer dispatches through its own subagents instead of authorizing a worker Session
   * (2026-12-07 主人定案；开关见 `ExecutorConfigSchema.swarm`).
   */
  protected swarm(): boolean { return this.host.store.settings().executor.swarm }

  /**
   * Records a `failed` report on the ticket; the failure stays inside the ticket chain and is not relayed to the main
   * Session. `by` marks the review layer's own failure, which `raiseReview` does not feed back to that same Session.
   * `code` is the failure's stable class, which the count of repeated process errors aggregates by (see `processErrorCode`).
   */
  protected failed(ticketId: string, summary: string, by?: 'review', code?: string): void {
    this.host.store.atomic(() => {
      this.host.engine.report(ticketId, { state: 'failed', summary, ...(by ? { by } : {}), ...(code ? { code } : {}) })
    })
  }

  /** Runs background worker event handling and updates the `worker` health entry on failure or recovery. */
  protected background(work: Promise<void>): Promise<void> {
    const { health } = this.host
    return work.then(() => { if (health.get()?.state === 'error') health.set({ state: 'ready', detail: 'Worker events are handled', at: now() }) },
      (error: unknown) => {
        health.set({ state: 'error', detail: String(error), at: now() })
        // 后台错误不能只留在内存 health 里：写一条日志，被吞掉的终点才在宿主日志里可查（2026-12-21）。
        this.host.context.logger.warn('dsh-superagent: background work failed: %s', error instanceof Error ? error.stack ?? error.message : String(error))
      })
  }

  /** The gate's record of `sessionId`, read back from the Store so a reload of dsh-superagent counts the same step on. */
  protected gate(sessionId: string): ExecutorGate { return this.host.store.get(KV.executor.gate(sessionId)) ?? {} }

  /** Replaces `sessionId`'s gate record; an empty one is deleted, since nothing of it is left to resume from. */
  protected keepGate(sessionId: string, record: ExecutorGate): void {
    if (record.misses || record.gated) this.host.store.set(KV.executor.gate(sessionId), record)
    else this.host.store.delete(KV.executor.gate(sessionId))
  }

  /** The review layer's pending marks of `ticketId`, read back from the Store so a reload of dsh-superagent keeps them. */
  protected reviewDebt(ticketId: string): ExecutorReview { return this.host.store.get(KV.executor.review(ticketId)) ?? {} }

  /** Replaces the review layer's pending marks; an empty record is deleted, since nothing of it is left to resume from. */
  protected keepReviewDebt(ticketId: string, record: ExecutorReview): void {
    if (record.settled || record.answer) this.host.store.set(KV.executor.review(ticketId), record)
    else this.host.store.delete(KV.executor.review(ticketId))
  }

  /** Whether a Session is one this Executor runs: a ticket's worker or its review layer. */
  protected ours(sessionId: string): boolean { return ticketOfSession(sessionId) !== undefined || reviewOfSession(sessionId) !== undefined }

  /** Names the step a ticket has reached, so a Session's bounce count starts over once a report, an Input, an authorization, the review layer's hold or an executor's completion notice moves it on. */
  protected stepOf(ticket: Ticket): string {
    const assignment = runningAssignment(ticket) ?? latestAssignment(ticket)
    // 蜂群里结论性的一步由执行体的完成通知划开：新的 `subagent-settled` 到了就是新的一步，门槛的失败不能替它免责。
    return [assignment?.id, assignment?.deliveredAt, assignment?.report?.at, ticket.authorizedAt, ticket.hold?.at, ticket.attention?.id, this.reviewDebt(ticket.id).settled].map(part => part ?? '').join('|')
  }

  /** The host services every layer shares; only the delivery layer's constructor runs the wiring. */
  constructor(protected readonly host: ExecutorHost) {}
  /** Implemented by the delivery layer: the review Session of a ticket, created in its directory when missing (see delivery.ts). */
  protected abstract ensureReview(ticket: Ticket): Promise<void>
  /** Implemented by the rounds layer: re-drives a review that owes a step but nothing wakes any more (see rounds.ts). */
  protected abstract stallReview(ticket: Ticket): Promise<void>
  /** Implemented by the rounds layer: what a worker turn that ended owes the ticket (see rounds.ts). */
  protected abstract workerIdle(ticket: Ticket, idle: Assignment, agent: Agent): Promise<void>
  /** Implemented by the model layer: whether a passing failure under `retryKey` still has attempts left (see model.ts). */
  protected abstract retries(retryKey: string, error: unknown): boolean
  /** The model route a Session is currently pinned to, by label, without judging a failure. */
  protected currentRouteLabel(agent: Agent): string | undefined {
    const events = agent.session.snapshotEvents()
    for (let index = events.length - 1; index !== -1; index--) {
      const event = events[index]!
      if (event.type === 'model/selection') {
        const data = event.data as { provider?: string; model?: string } | undefined
        if (data?.provider && data?.model) return routeLabel({ provider: data.provider, model: data.model })
      }
    }
    const header = agent.session.requestHeader()?.config
    return header?.provider && header?.model ? routeLabel(header) : undefined
  }

  /** 发消息前对齐：会话当前路由已冷却或已不在当前链里时，先切到新链首位活模型，避免拿坏路由空转。 */
  protected async alignSessionRoute(sessionId: string): Promise<void> {
    const agent = agentsOf(this.host.context)?.get(sessionId as SessionId)
    if (!agent) return
    const chain = modelChain(this.host.store.settings().executor)
    if (chain.length === 0) return
    const current = this.currentRouteLabel(agent)
    const allowed = new Set(chain.map(routeLabel))
    const cooldowns = readCooldowns(this.host.store, chain)
    if (current && allowed.has(current) && !cooldowns[current]) return
    const pick = await pickModel(this.host.context, chain, this.host.store)
    if (!pick.selection) return
    const target = { provider: pick.selection.provider, model: pick.selection.model,
      ...(pick.selection.reasoningEffort ? { reasoningEffort: String(pick.selection.reasoningEffort) } : {}) }
    const targetLabel = routeLabel(target)
    if (current === targetLabel) return
    try {
      const selected = await repinRoleModel(this.host.context, agent, target)
      this.repinned.set(sessionId, routeLabel(selected))
      this.host.context.logger.info('dsh-superagent: aligned %s from %s to %s before prompt', sessionId, current ?? '(none)', routeLabel(selected))
    } catch (error) {
      this.host.context.logger.warn('dsh-superagent: aligning %s before prompt failed: %s', sessionId, String(error))
    }
  }
}
