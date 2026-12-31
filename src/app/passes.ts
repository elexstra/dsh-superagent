/** Coordinates periodic and on-demand orchestration passes that drive due effects and Engine evaluations. */
import type { Engine, ReceiveResult, Trigger } from '../core/index.ts'
import type { HealthEntry } from '../infra/health.ts'
import type { Effects } from './effects.ts'

export interface PassesHost {
  readonly engine: Pick<Engine, 'receive' | 'attach' | 'evaluateDue' | 'assignmentHealth' | 'attentionDue' | 'aggregateFollowups'>
  readonly effects: Pick<Effects, 'kick' | 'idle'>
  readonly health: HealthEntry
  readonly lifetime: AbortSignal
  /** Reconciles work whose delivery record may no longer match the main Session, such as candidate cards after a restart. */
  reconcile?(): Promise<void>
  /** Runs the periodic maintenance round when its interval elapsed (see `Maintenance.due`). */
  maintenance?(): Promise<void>
  /** Re-arms executor work whose queue entry was lost (see `DshExecutor.reconcile`). */
  reconcileExecutor?(): void
  configured(): boolean
  closing(): boolean
}

const now = (): string => new Date().toISOString()

/**
 * Schedules and serializes orchestration passes that kick due `Effects` and advance `Engine` evaluations.
 * `Runtime` manages its lifecycle, while sources, tools, `Settings`, and HTTP routes trigger immediate passes when new work arrives or state changes.
 * Updates the runtime `HealthEntry` when a pass fails and clears the error once a subsequent pass succeeds.
 */
export class Passes {
  private timer?: ReturnType<typeof setInterval>
  private stopped = false
  private pumping?: Promise<void>
  private pumpAgain?: Promise<void>
  constructor(private readonly host: PassesHost) {}
  start(): void { if (!this.stopped) this.timer = setInterval(() => { this.request() }, 2000) }
  stop(): Promise<unknown> {
    this.stopped = true
    clearInterval(this.timer)
    return Promise.allSettled([this.pumping, this.pumpAgain])
  }
  /**
   * Receives a Trigger through the Engine. With `attachTo`, the Trigger is also attached to that ticket in the same
   * call: the front hall's plain-text turn that answers the one open ticket carrying an attention reaches the
   * ticket's review layer as an Input, instead of queuing on its Thread for Eval. A ticket that can no longer take it
   * (stopped, ended or revoked meanwhile) leaves the Trigger where `receive` put it, queued for Eval as before.
   */
  receive(trigger: Trigger, attachTo?: string): ReceiveResult {
    if (this.host.closing()) throw new Error('Orchestrator is stopping')
    const result = this.host.engine.receive(trigger)
    if (attachTo !== undefined && result !== 'filtered') {
      try { this.host.engine.attach(attachTo, trigger.id) }
      catch { /* The ticket refused it; the Trigger stays queued for Eval. */ }
    }
    if (result === 'stored') this.request()
    return result
  }
  request(): void {
    const { health } = this.host
    this.pump().then(() => {
      if (health.get()?.state !== 'error' || this.host.lifetime.aborted) return
      health.set({ state: 'ready', detail: 'Orchestrator is ready', at: now() })
    }, (error: unknown) => { health.set({ state: 'error', detail: `A pass failed: ${String(error)}`, at: now() }) })
  }
  /** Wait until no pass or effect that can start now is running. */
  async idle(): Promise<void> {
    for (;;) {
      await Promise.allSettled([this.pumping, this.pumpAgain])
      await this.host.effects.idle()
      if (!this.pumping && !this.pumpAgain) return
    }
  }
  /** Run one pass, coalescing concurrent callers into a single follow-up pass. */
  async pump(): Promise<void> {
    // Do not assess, dispatch, or send while waiting for setup; queued work waits for the restart that completes setup.
    if (!this.host.configured() || this.host.closing()) return
    if (!this.pumping) return this.pumping = this.pumpOnce().finally(() => { this.pumping = undefined })
    const next = () => { this.pumpAgain = undefined; return this.pump() }
    return this.pumpAgain ??= this.pumping.then(next, next)
  }
  private async pumpOnce(): Promise<void> {
    this.host.effects.kick()
    // 复位器：队列里丢了的启动/投递在这里补回来（效果表按 kind+key 去重，已排队的不会重复）。
    this.host.reconcileExecutor?.()
    if (this.host.closing()) return
    // 2026-11-20：每轮检查 running assignment 是否已经卡死（worker 停摆但没人重启它，895f6283 卡了 4 天）。
    this.host.engine.assignmentHealth?.()
    if (this.host.closing()) return
    // 2026-11-27：人工提问一天没人回答就每天再问一次——不能以「已经问过」为由让工单无限期挂在等人那一步。
    this.host.engine.attentionDue?.()
    if (this.host.closing()) return
    // 2026-12-12 主人定稿第 3、7、9 条（2026-12-18 加了按来源）：同一来源判完的条目够一组就收成一张，某个标签的跨来源池
    // 攒够阈值也收成一张，直接下发。不满额什么也不开（没有兜底），同一组同时只有一张在办。满额优先于链深，聚合单不看
    // `FOLLOWUP_CHAIN_DEPTH`。
    this.host.engine.aggregateFollowups()
    if (this.host.closing()) return
    // While processing is paused, the Engine only records the pause on active Evals so they do not expire.
    this.host.engine.evaluateDue()
    if (this.host.closing()) return
    // After evaluating due Evals, so starting Evals keeps its place in the pass: an undelivered Eval never expires, and a
    // card that reached the main Session starts its deadline at that step's time (a pass or restart later), while one that
    // can never arrive is recovered instead of left undelivered forever.
    await this.host.reconcile?.()
    // After the pass settled the rest, the maintenance round inspects and repairs on its own interval (see `Maintenance.due`).
    await this.host.maintenance?.()
  }
}
