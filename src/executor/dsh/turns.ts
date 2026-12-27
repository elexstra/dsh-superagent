/**
 * Turn bookkeeping read off a Session's durable history: interrupted turns, the open turn number, the route a
 * failure belongs to, and the continuation text a reload sends the review layer.
 */

import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { key, type Ticket } from '../../core/index.ts'
import { routeUnavailable } from '../../app/model-chain.ts'
/** A step a ticket's review layer owes: what `pendingReview` decides from the ticket, plus the continuation of a turn a reload cut off. */
export type ReviewStep = 'dispatch' | 'verdict' | 'answer' | 'continue'

/**
 * How many turns at the end of the Session's durable history ended aborted: a reload aborts the open turns it finds,
 * so each one is a continuation that was cut off. The resume request id carries this count, which is what lets a
 * later resume deliver again once an earlier continuation was interrupted (2026-12-19, ticket ca14ef43).
 */
export function abortedTurns(agent: Agent): number {
  const events = agent.session.snapshotEvents()
  let count = 0
  for (let index = events.length - 1; index !== -1; index--) {
    const event = events[index]!
    if (event.type !== 'turn/end') continue
    if ((event.data as { reason?: { kind?: string } } | undefined)?.reason?.kind !== 'aborted') break
    count++
  }
  return count
}

/**
 * Whether the Session's last turn was cut off instead of ending as turns do: a reload of dsh-superagent aborts the open
 * turns it finds. Reads the durable history, so it also holds for a turn aborted before this instance was loaded.
 */
export function interrupted(agent: Agent): boolean { return abortedTurns(agent) !== 0 }

/**
 * The turn number the Session's last `turn/start` opened, or 0 when its history holds none. Shutdown reads it to tell
 * the turn it found from a later one a reload resumed on the same Session.
 */
export function openTurn(agent: Agent): number {
  const events = agent.session.snapshotEvents()
  for (let index = events.length - 1; index !== -1; index--) {
    const event = events[index]!
    if (event.type !== 'turn/start') continue
    return (event.data as { turn?: number } | undefined)?.turn ?? 0
  }
  return 0
}

/**
 * The route a failure belongs to. A recorded selection only names it once a request has consumed it: until then it is
 * the next route to try, and cooling it would take down a model that never failed. So the last request's header comes
 * first, and the latest selection fills in only before any request. A model-switch failure is the exception: there the
 * selection is exactly the route that could not take effect (2026-12-23).
 */
export function currentRoute(agent: Agent, error: unknown): ModelSelection | undefined {
  const header = agent.session.requestHeader()?.config
  const events = agent.session.snapshotEvents()
  let selected: ModelSelection | undefined
  for (let index = events.length - 1; index !== -1; index--) {
    const event = events[index]!
    if (event.type === 'model/selection') { selected = event.data as ModelSelection; break }
  }
  return routeUnavailable(error) ? selected ?? header : header ?? selected
}

/**
 * The continuation message `resume` sends a review layer after a reload, per step it owes: what is left to do, and that
 * executors may still be running from before the reload, which it must neither dispatch again nor stop.
 */
export function resumeText(step: ReviewStep, ticket: Ticket, why: 'reload' | 'stall' | 'interrupt' = 'reload', silenceMs = 0): string {
  // 周期性重叫不是重载：说清工单静默了多久，免得 review 以为宿主刚重启过。
  const common = why === 'stall'
    ? `工单 ${ticket.id} 已静默 ${Math.round(silenceMs / 60_000)} 分钟没有新进展（最后更新 ${ticket.updatedAt}），这一步还欠着。先用 list_agents 核对这张工单的执行体：`
      + '仍在跑的是真实工作，不要重复派工，也不要停它们；没活可干就用 orchestrator_review_result 标注这一轮的状态并说明。'
    : why === 'interrupt'
      ? '你上一轮被中断了，这一步还欠着：从断点续接，不要从头重做。先用 list_agents 核对这张工单的执行体：'
        + '仍在跑的是真实工作，不要重复派工，也不要停它们；没活可干就用 orchestrator_review_result 标注这一轮的状态并说明。'
      : '插件重载/宿主重启之后的续接：你上一轮被打断了，这一步还欠着。先用 list_agents 核对这张工单的执行体：'
      + '仍在跑的是真实工作，不要重复派工，也不要停它们；没活可干就用 orchestrator_review_result 标注这一轮的状态并说明。'
  if (step === 'dispatch') return `${common}\n工单 ${ticket.id} 还没有 authorize 派工：先读工单（mandate 与判据），用 orchestrator_authorize 把计划写清`
    + '（蜂群模式下它只把计划记进工单），再用 subagent 起执行体；席位带 dsh-superagent-swarm 技能，用 swarm_board 拆卡与认领，宿主调度器负责派发与回收。'
  if (step === 'verdict') return `${common}\n执行体的完成通知已经到你这里，先读它的报告再给结论：用 orchestrator_review_result`
    + '（passed=true 交预结案，由 orchestrator 正式关单；false 带退回说明），或 send_message 让它继续改。'
  if (step === 'answer') return `${common}\n人的回答到了：用 orchestrator_review_result 的 instruction 把回答落成执行体的一步，或 send_message 直接交给执行体。`
  return `${common}\n把没做完的那一步做完，再用工具给它一个结论。`
}

/** The request id `resumeReview` sends one step's next continuation under: the attempt number is part of it, so every attempt is a delivery of its own. */
export function resumeRequestId(ticketId: string, stepOf: string, step: ReviewStep, attempt: number): string {
  return key('review-resume', ticketId, stepOf, step, String(attempt))
}

/**
 * The message id one continuation attempt lands under: `Sessions.prompt` hashes the request id once more (`key(requestId)`
 * in `sessions/manager.ts`), and `AgentDelivery` deduplicates on that id, so an attempt is only recognized as delivered
 * through this same two-step derivation.
 */
export function resumeMessageId(ticketId: string, stepOf: string, step: ReviewStep, attempt: number): string {
  return `dsh-superagent:${key(resumeRequestId(ticketId, stepOf, step, attempt))}`
}

/**
 * How many continuations `resumeReview` already delivered to this Session for one step, and when the last one landed.
 * The ids are content hashes (`resumeRequestId`), so the count is read back by rebuilding them against the durable
 * history: attempt 0 first, and on until the first id the Session never received.
 *
 * The count, not the aborted-turn tally, is what keeps every later wake a delivery of its own. A turn that ended with a
 * model failure (429, the provider's plan exhausted) leaves no `aborted` at the end of the history, so the tally falls
 * back to zero and the next wake rebuilt the first id, which `AgentDelivery` then deduplicated away: the ticket stayed
 * silent through every later reload until a maintenance probe noticed (2026-12-24, ticket 3ad2c09d).
 */
export function resumeDeliveries(agent: Agent, ticketId: string, stepOf: string, step: ReviewStep): { count: number; lastAt?: number } {
  const landed = new Map<string, number>()
  for (const event of agent.session.snapshotEvents()) {
    if (event.type !== 'user/message') continue
    const id = (event.data as { id?: string } | undefined)?.id
    if (id !== undefined) landed.set(id, event.time ?? Date.now())
  }
  // 还在收件箱里等一轮的那一投也算投过：投递层同样按 message id 拒绝重发，而这条 parked 消息由蜂群 tick 的
  // `wakeParkedReview` 重新唤醒，不在这里再发一条。它的时间读不到，按「刚刚」计，免得周期重叫把它变成重复的一条。
  const waiting = new Set([...agent.inbox.nextTurn, ...agent.inbox.nextStep].map(message => String(message.id)))

  let count = 0, lastAt: number | undefined
  for (;;) {
    const id = resumeMessageId(ticketId, stepOf, step, count)
    const at = landed.get(id)
    if (at === undefined && !waiting.has(id)) break
    count++; lastAt = at ?? Date.now()
  }
  return { count, ...(lastAt === undefined ? {} : { lastAt }) }
}
