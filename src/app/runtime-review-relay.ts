/**
 * Review/maintenance relay: wake review sessions for worker reports and relay maintenance reports.
 * Extracted from runtime.ts as a composition delegate (behavior unchanged).
 */
import { maintenanceTicket, type Ticket } from '../core/index.ts'
import { reportBody } from './cards.ts'
import { deliveryMode, reviewSessionId } from '../executor/dsh.ts'
import type { Store } from './store.ts'
import type { Sessions } from './sessions.ts'
import type { Engine } from '../core/engine.ts'
import type { HealthEntry } from '../infra/health.ts'

export interface ReviewRelayHost {
  readonly store: Store
  readonly sessions: Pick<Sessions, 'ensure' | 'prompt' | 'putBack' | 'relay'>
  readonly engine: Pick<Engine, 'attention'>
  readonly machineStateDir: string
  readonly reviewHealth: Pick<HealthEntry, 'get' | 'set'>
  closing(): boolean
  track(work: Promise<unknown>): void
  agentStatus(sessionId: string): string | undefined
  loggerWarn(msg: string, ...args: unknown[]): void
}

/** Review/maintenance report relay collaborator owned by Runtime. */
export class ReviewRelay {
  constructor(private readonly host: ReviewRelayHost) {}

  /**
   * Asks a ticket's review Session to check a ready report, to decide how a blocked or failed one continues (2026-11-24
   * 主人定稿：遇阻不再把活推给主人，先由 review 判断能否自行解除), or to answer a worker's question (2026-11-16 主人定稿：
   * worker 的提问先由 review 决策，review 决定不了才用 review_result 的 question 上报人工). The request id carries the
   * assignment, the report state and the report time: a second report of the same assignment (the reviewer sent it back,
   * the worker redid the work) must wake the reviewer again, and a notice re-raised at startup is deduplicated when the
   * reviewer already has it. A maintenance ticket's report goes to the Session that opened it instead: no review layer
   * stands between an orchestrator and the repair of its own flow (2026-12-06 主人定案：维修工单由 orchestrator 派工与关闭).
   */
  raiseReview(ticketId: string, assignmentId: string, summary: string, at: string,
    kind: 'ready' | 'blocked' | 'failed' | 'question' = 'ready', by?: 'review'): void {
    const ticket = this.host.store.tickets.get(ticketId)
    // A ready report for a ticket that already ended is a stale event; it must not wake the review layer again.
    if (!ticket || ticket.ended) return
    const reported = ticket.assignments.find(item => item.id === assignmentId)?.report
    const body = kind === 'question' ? summary : reportBody(reported) || summary
    if (maintenanceTicket(ticket)) { this.relayMaintenance(ticket, assignmentId, kind, body, at); return }
    // 2026-11-25：review 自己的失败不再投回同一个 review 会话。此前它每失败一次就写一条 failed，failed 又被当成
    // worker 的失败投回去，于是同一个失败的 turn 自己复燃（14:36–14:38 的 turn 12–17 都烧在同一处 429 上）。
    if (by === 'review' && kind === 'failed') return
    // 每个工单一个 review 会话（与 worker 同绑定），它负责这张工单的链条，直到问题修复闭环。
    const reviewSession = reviewSessionId(ticket.id)
    const requestId = kind === 'question' ? `review-question:${ticket.id}:${assignmentId}:${at}`
      : kind === 'ready' ? `review:${ticket.id}:${assignmentId}:${at}` : `review:${ticket.id}:${assignmentId}:${kind}:${at}`
    // The wake's body is what the review layer can actually read: its tools hold no `orchestrator_read`, so the
    // command and its actual output go into the message itself (2026-12-01 复核退回的第 1 项).
    const message = kind === 'question'
      ? `工单 ${ticket.id} 的 worker 提问待你决断：${body}\n\n你是这张工单的 review 层，负责这张工单的链条直到问题修复闭环。先读工单与报告自己判断：能决定的就用 orchestrator_authorize（instruction 写清你的决定）把答案下发给 worker，或 orchestrator_route attach 追加需求；只有你决定不了、必须问人时，才调 orchestrator_review_result 的 question 参数上报人工：上报前用一手来源重核这个问题里的阻塞现在是否仍成立（重跑那次失败的探测、查同模型在办工单最近一次报告、查账号池现状），命令与实际输出带时间写进 attention_check，最后一行写 → 仍在 或 → 无阻塞；阻塞已解除不得提问，改用 instruction 让 worker 继续。人的回答会回到你这里，再由你落成 instruction 下发给 worker。`
      : kind === 'ready'
        ? `工单 ${ticket.id} 报 ready 待验收：${body}\n\n你是这张工单的 review 层，负责这张工单的链条直到问题修复闭环。核对交付物是否满足工单要求（mandate 与判据）。若修复未落实或未完成，派 worker 继续修复（orchestrator_authorize 复活工单，或 orchestrator_route attach 追加需求），直到问题真正修复；确认修复已落实后调 orchestrator_review_result 给出结论：passed=true 结束工单（关闭理由必须是「问题已修复」），false 带上退回说明。自有公开仓代码/文件变更未提交/未开 PR/未合并/未同步 main/未部署的，不得 passed；派工不得写「不需 PR/不合并/不部署」。`
        // 2026-11-24：遇阻报告也先到这里。能自愈的一律自己决定，别把它转成人的手工步骤。
        : `工单 ${ticket.id} 的 worker 报 ${kind}：${body}\n\n你是这张工单的 review 层，负责这张工单的链条直到问题修复闭环。${kind} 报告只到你这里，不生成人工问题：先读工单与报告判断能不能自行解除——换方法、缩范围、补前提、重派 worker、改用已有授权都算；能继续就用 orchestrator_authorize 把决定写成 instruction 下发给 worker。确实只有主人能决定时，先按一手来源重核这个阻塞现在是否仍成立（重跑那次失败的探测、查同模型在办工单最近一次报告、查账号池现状），命令与实际输出带时间写进 attention_check，最后一行写 → 仍在 或 → 无阻塞；阻塞已解除不得提问，改用 instruction 继续；阻塞仍在的，才用 orchestrator_review_result 的 question 上报人工，人的回答会回到你这里，再由你落成 instruction。`
    // The wake runs outside the effect queue, so `idle` tracks it (see `track`) and a test that waits for the runtime
    // to settle also waits for the reviewer to be ensured and woken, whatever the load.
    this.host.track(this.wakeReview(ticket, reviewSession, requestId, message)
      .catch(error => { if (!this.host.closing()) console.error('[superagent] review 会话准备异常', ticket.id, error) }))
  }
  /**
   * The report of a maintenance ticket, steered back to the Session that opened it (2026-12-06 主人定案：维修工单只有执行中
   * 与完成两态，由 orchestrator 自己派工、自己核对、自己关闭): the orchestrator re-runs the flow the error stopped and closes
   * the ticket with `orchestrator_maintenance_close`, or authorizes the next step; a repair report never waits behind a
   * review layer this ticket does not have.
   */
  private relayMaintenance(ticket: Ticket, assignmentId: string, kind: 'ready' | 'blocked' | 'failed' | 'question', body: string, at: string): void {
    const { problem, occurrences } = ticket.maintenance!
    // 报告时间戳进 requestId：同一个 assignment 下发回重修后还会再报一次 ready，键若不含 `at`，第二次就被投递层按
    // messageId 去重静默吞掉，orchestrator 永远等不到回音（2026-12-06 复核退回的硬缺陷）。
    const requestId = `maintenance:${ticket.id}:${assignmentId}:${kind}:${at}`
    const next = kind === 'ready'
      ? `先按一手来源重跑当初卡住的流程（命令与实际输出带时间）：修复成立就调 orchestrator_maintenance_close（ticket_id="${ticket.id}"，recheck 写重跑的命令与实际输出，或写清还有什么未核）；不成立就调 orchestrator_authorize 把要补的修法写成 instruction 继续派工。`
      : kind === 'question'
        ? `这是维修 agent 的问题：能决断就用 orchestrator_authorize 把答案写成 instruction 下发；确实只有主人能决定时，按你的裁决转给主人。`
        : `维修 agent 报 ${kind}：判断能否自行解除（换方法、补前提、重派），能继续就用 orchestrator_authorize 把决定写成 instruction；维修单没有 dropped 这一态，修复到 ready 再关闭。`
    this.host.sessions.relay(requestId, `维修单 ${ticket.id}（流程错误 ${problem.code}，同类错误 ${occurrences} 次）报告：\n\n${body}\n\n${next}`)
  }
  /**
   * The wake `raiseReview` starts: ensure the ticket's review Session and steer the request into it. The ticket may end
   * at any await in between — its review layer's own pass is what usually ends it — and a wake that reaches that point
   * afterwards must neither wake the ended ticket's Session nor leave it out of the archive its end made: the ended
   * check holds again after every await, `Sessions.ensure` and `Sessions.prompt` refuse an ended ticket before they
   * touch the archive, and whatever a late restore already unarchived goes back through `Sessions.putBack`, the one
   * place that undoes it (a second archive leaves it unharmed) (2026-11-29: a wake that resumed `review-<id>` after
   * the end left it unarchived, failing the follow-up tests under parallel load).
   *
   * The wake carries the report body (`cards.ts` 的 `reportBody`), not just its summary: the review layer reads the
   * command and its actual output in the message it receives, because no review tool exposes `orchestrator_read`.
   * 2026-12-01 复核退回：oracle 只写进 `ticket/<id>/result` 时 review 根本读不到，按报告核对就落空。
   */
  private async wakeReview(ticket: Ticket, reviewSession: string, requestId: string, message: string): Promise<void> {
    const ended = (): boolean => !!this.host.store.tickets.get(ticket.id)?.ended
    for (let attempt = 0; ; attempt++) {
      // 宿主关停后 store 已关闭，重试与兜底都无处落笔：直接退出，不制造 unhandled rejection。
      if (this.host.closing()) return
      // The ticket may have ended during the backoff of an earlier attempt.
      if (ended()) { await this.host.sessions.putBack(reviewSession); return }
      try {
        await this.host.sessions.ensure(reviewSession, this.host.machineStateDir, `review:${ticket.id}`, 'reviewer')
        if (ended()) { await this.host.sessions.putBack(reviewSession); return }
        // A running reviewer takes a steer: a queued prompt waits for its whole turn to end, so by the time it is
        // delivered the worker has already finished and the check is stale, while a steer reaches it at the next
        // step boundary and keeps the check inside the run it is meant to verify. An idle reviewer has no open Turn
        // to join, so it takes a followup, which certainly wakes it (`deliveryMode`).
        await this.host.sessions.prompt(reviewSession, requestId, message, deliveryMode(this.host.agentStatus(reviewSession) as never))
        if (ended()) { await this.host.sessions.putBack(reviewSession); return }
        if (this.host.reviewHealth.get()?.state === 'error') this.host.reviewHealth.set({ state: 'ready', detail: 'Every review layer started', at: new Date().toISOString() })
        return
      } catch (error) {
        if (this.host.closing()) return
        // A wake the end refused is not a review layer that failed to start: leave the end's archive as it is.
        if (ended()) { await this.host.sessions.putBack(reviewSession); return }
        // `threadClosed` no longer ends a ready ticket, so a review layer that never starts would leave the ticket
        // waiting forever: retry with backoff, then report the failure and ask a person instead of ending it here.
        if (attempt < 2) { await new Promise(resolve => setTimeout(resolve, 1000 * 2 ** attempt)); continue }
        const detail = error instanceof Error ? error.message : String(error)
        this.host.reviewHealth.set({ state: 'error', detail: `review 会话起不来：${detail}`, at: new Date().toISOString() })
        console.error('[superagent] review 会话准备失败，已转为人工待办', ticket.id, error)
        try { this.host.engine.attention(ticket.id, `review 层无法启动（${detail}），工单正等一条 review 结论`) }
        catch (inner) { if (!this.host.closing()) console.error('[superagent] review 兜底未写入工单', ticket.id, inner) }
        return
      }
    }
  }
}
