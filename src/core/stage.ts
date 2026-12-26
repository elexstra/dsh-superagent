/** Ticket stage classification and retry eligibility (docs/003). */
import { latestAssignment, latestReport, maintenanceTicket, unclaimedFollowups, unjudgedFollowups, waitsForPerson, type HoldRelease, type Ticket } from './model.ts'

/**
 * High-level stage of a ticket: waiting on a person, actively working or queued, idle between turns, submitted for its
 * close (待关单) or ended. `ticketStage` answers this for an open ticket; the three ended states of the chain (2026-12-06
 * 主人定稿：工单监控补三态，让工单链条可溯源) come from `ticketStatus`: `followup` (completed, its follow-ups still wait for
 * a ticket or a decision), `verifying` (ended by its executor, the main Session's verification still pending) and
 * `maintenance` (a maintenance ticket, red once it is closed; while it runs it is an ordinary ticket and reads as working
 * — 2026-12-06 主人定案：维修单只有执行中与完成两态). `pending_close` (2026-12-20) is the review's pre-close waiting for
 * the orchestrator: still open, but with no work left to do.
 */
export type TicketStage = { stage: 'person'; action: 'delivery' | 'answer' | 'review' }
  | { stage: 'working'; action?: 'queued' } | { stage: 'idle'; action?: 'hold' } | { stage: 'pending_close' } | { stage: 'followup' }
  | { stage: 'verifying' } | { stage: 'maintenance' } | { stage: 'ended' }

/**
 * Whether the review layer's hold still covers the ticket's current step. `Ticket.hold` names the step it was decided on,
 * so a later report, Input or authorization moves the ticket on and is judged as before; one at the hold's own stamp is
 * covered (see `Ticket.hold` in model.ts). Exported for `Tickets.hold`, which keeps `sinceAt` across a still-covering
 * hold and starts it afresh once the ticket moved on (2026-12-20).
 */
export const holdCovers = (ticket: Pick<Ticket, 'hold' | 'authorizedAt' | 'inputs' | 'assignments'>): boolean => {
  const { hold } = ticket
  if (!hold) return false
  return [latestReport(ticket)?.at, ticket.authorizedAt, ...ticket.inputs.map(input => input.at)]
    .every(at => !at || at <= hold.at)
}

/** Classifies a ticket's stage; the rules follow the table in docs/003 in order, where the first matching row wins. */
export function ticketStage(ticket: Ticket): TicketStage {
  if (ticket.ended) return { stage: 'ended' }
  // 2026-12-20（工单 ba989c31）：review 交卷后只写预结案，关单权在 orchestrator。工单仍是 open，但没有活要干了：
  // 独立成一态，一眼区分「等关账」与「还在跑」；正式关单写 ended 后走上面那条。
  if (ticket.pendingClose) return { stage: 'pending_close' }
  // 维修单只有执行中与完成两态（2026-12-06 主人定案）：没有 review 层，report ready 等的是 orchestrator 核对后关闭，
  // 报告 blocked/failed 也不显示成等人。
  if (maintenanceTicket(ticket)) return { stage: 'working' }
  if (ticket.delivery) return { stage: 'person', action: 'delivery' }
  // Only a question the review layer raised puts a person in the loop (see `Replies`); a worker's own report never does.
  if (ticket.attention) return { stage: 'person', action: 'answer' }
  // orchestrator 用 hold 落下「继续等」的决定时工单是挂起，而不是排队或执行中（review 只把本轮标 blocked，不落 hold）；之后有东西推进它才回到下面的判据。
  if (holdCovers(ticket)) return { stage: 'idle', action: 'hold' }
  const assignment = latestAssignment(ticket)
  const report = assignment?.report?.state
  if (report === 'ready') return { stage: 'person', action: 'review' }
  // 2026-11-24 主人定稿：blocked/failed 报告先到 review，由它决定下一步，工单不再显示成等人。review 用
  // orchestrator_authorize 下发 instruction（或人自己回一条消息）之后 worker 又有活干，才回到 working。
  if ((report === 'blocked' || report === 'failed') && waitsForPerson(ticket)) return { stage: 'idle' }
  if (!assignment || assignment.state === 'pending') return { stage: 'working', action: 'queued' }
  // 2026-12-21：orchestrator 批复后折叠成「已决」的 Assignment 不是等待态，review 正按批复接着干。
  if (assignment.state === 'ended' && assignment.endedReason === 'decided') return { stage: 'working' }
  if (report === 'waiting' || assignment.state === 'ended') return { stage: 'idle' }
  return { stage: 'working' }
}

/**
 * The status the panel shows for a ticket: its stage while it is open, and for an ended ticket which part of the chain it
 * is (2026-12-06 主人定稿；2026-12-07 改判据). A maintenance record is red 维修; a `completed` end whose review-listed
 * follow-ups still await the main Session's verdict (`unjudgedFollowups`, `Tickets.verify`) is 待核查; once judged, one whose
 * confirmed items no ticket has taken up yet (`unclaimedFollowups`) is 已完成 in green, back in the open list until they are
 * taken up or closed, and plain 已完成 in white after that. Every other end keeps the wording of its outcome.
 * The check is only owed by a `completed` end: a merged or closed pull request has its own outcome to report, and the pool
 * it would feed is one only a completed end reads (see `unclaimedFollowups`).
 */
export function ticketStatus(ticket: Ticket, tickets: readonly Ticket[]): TicketStage {
  const { ended } = ticket
  if (!ended) return ticketStage(ticket)
  // 维修单在办时是真在跑的工单，状态由 `ticketStage` 给成 working（两态里的执行中）；关闭后保留红色「维修」标记。
  // 旧的维护记录（`basis.source === 'maintenance'`）没有 execution，建单即结束，同样读红。
  if (maintenanceTicket(ticket) || ticket.mandate.basis.source === 'maintenance') return { stage: 'maintenance' }
  if (ended.outcome === 'completed' && unjudgedFollowups(ticket, tickets).length) return { stage: 'verifying' }
  if (ended.outcome === 'completed' && unclaimedFollowups(ticket, tickets).length) return { stage: 'followup' }
  return { stage: 'ended' }
}

/**
 * Whether a ticket in this status is listed under the panel's open list (在办): work still to be picked up and continued. A
 * completed ticket whose follow-ups no one has taken up yet is listed there too; one awaiting verification and a
 * maintenance record are ended records. `store.tickets.open()` stays the unfinished tickets alone, which is what the
 * executor's slots and counts mean.
 */
export function openStatus(status: TicketStage): boolean {
  return status.stage !== 'ended' && status.stage !== 'verifying' && status.stage !== 'maintenance'
}

/** True when an open ticket is stalled on a blocked/failed report nobody has yet answered (a person or its review layer), or has a failed input delivery. */
export function canRetry(ticket: Ticket): boolean {
  return !ticket.ended && (waitsForPerson(ticket) || !!ticket.delivery)
}

// ---- hold 自愈（2026-12-19，hold-wake）----
//
// The review layer's hold used to be a wall: after a reload every held ticket was skipped, so a hold waiting on
// executors that the reload had stopped (or on prerequisite tickets that had already ended) never woke again. These are
// the pure judgements shared by the executor that releases a hold, the inspection probe that reports one, and the
// repair bridge that thaws it; each caller only supplies what it can read.

/** Silence after which a hold on internal work counts as abandoned: the executors are gone and nothing moved it. */
export const HOLD_WORKER_STALE_MS = 30 * 60_000
/** After `wakeAt`, the probe leaves this much grace before it calls a scheduled hold dead; the release itself waits none. */
export const HOLD_SCHEDULE_GRACE_MS = 30 * 60_000
/** An unstructured hold silent this long gets a warning, and after the stuck threshold it is a mismatch. */
export const HOLD_UNSTRUCTURED_WARN_MS = 6 * 60 * 60_000
export const HOLD_UNSTRUCTURED_STUCK_MS = 24 * 60 * 60_000
/** How many automatic releases in a row a ticket may take before the streak counts as stuck (the probe escalates it). */
export const HOLD_WAKE_LIMIT = 3
/** Two releases further apart than this are not one streak: the hold had time to be a different problem. */
export const HOLD_WAKE_WINDOW_MS = 30 * 60_000
/** Releases kept on a ticket; older ones are dropped so the record cannot grow without bound. */
export const HOLD_RELEASES_KEPT = 8

/** What one hold is judged to be. `wake` is a wait nothing can end any more, which the executor releases. */
export type HoldVerdict =
  | { state: 'none' }
  | { state: 'waiting'; why: string }
  | { state: 'wake'; kind: 'workers' | 'tickets' | 'schedule'; why: string; holdAt: string }
  | { state: 'warn'; why: string }
  | { state: 'stuck'; why: string }

/** Everything a judgement may read beyond the ticket itself; each caller supplies only what it can. */
export interface HoldJudgement {
  /** Wall clock in milliseconds. */
  now: number
  /** Live Session ids the host knows right now; absent when the caller cannot read the Session table. Read only together with `executorSessions`. */
  liveSessions?: ReadonlySet<string>
  /** The Sessions that count as this ticket's executors: its review chain, its worker, and the swarm's seats. */
  executorSessions?: readonly string[]
  /** Whether a ticket id names an ended ticket (`true`), an open one (`false`), or nothing this store knows (`undefined`). */
  ended?: (ticketId: string) => boolean | undefined
  /** Silence after which an internal wait counts as abandoned; `hold.staleAfterMs` and `HOLD_WORKER_STALE_MS` first. */
  workerStaleMs?: number
  /** Grace after `wakeAt`; the release uses 0, the probe `HOLD_SCHEDULE_GRACE_MS`. */
  scheduleGraceMs?: number
  unstructuredWarnMs?: number
  unstructuredStuckMs?: number
}

/**
 * A ticket id printed in an old reason: eight hex characters with at least one digit, or a whole 32-character id, of
 * which the first eight are the short form people write. The digit keeps an English word such as `deadbeef` from
 * reading as a ticket.
 */
const TICKET_ID_IN_TEXT = /\b(?=[0-9a-f]*\d)[0-9a-f]{8}(?:[0-9a-f]{24})?\b/gi
/** Whether `id` names `ticketId`: the same id, or the 8-character prefix an old reason printed. */
export const ticketIdMatches = (id: string, ticketId: string): boolean => id === ticketId || (id.length === 8 && ticketId.startsWith(id))
/** Words a reason uses when it waits on executors or seats, which a reload can stop. */
const WAITING_WORKERS_TEXT = /执行体|席位|子代理|子会话|worker|subagent|seat|executor/i
/** Words a reason uses when it declares an external wait, which this installation cannot end. */
const EXTERNAL_WAIT_TEXT = /外部|上游|宿主|窗口|计划|定时|备份|等人|等待人|人工|审批|部署|发布|恢复启动|external|schedule|backup|waiting for a person/i

const hours = (ms: number): string => (ms / 3_600_000).toFixed(1)
/**
 * The watched tickets of a hold: its structured `watchTickets`, or for an old record the 8-character ticket ids its
 * reason names. `from` says which, so a finding can be explicit about reading a legacy reason.
 */
export function watchedTickets(ticket: Pick<Ticket, 'id' | 'hold'>): { ids: string[]; from: 'field' | 'reason' } {
  const field = (ticket.hold?.watchTickets ?? []).map(id => id.trim()).filter(Boolean)
  if (field.length) return { ids: [...new Set(field)], from: 'field' }
  const words = (ticket.hold?.reason ?? '').match(TICKET_ID_IN_TEXT) ?? []
  return { ids: [...new Set(words.map(id => id.slice(0, 8).toLowerCase()))].filter(id => !ticketIdMatches(id, ticket.id)), from: 'reason' }
}

/** How long the ticket's step has been silent: since the later of its last write and the hold's own stamp. */
export function holdSilenceMs(ticket: Pick<Ticket, 'updatedAt' | 'hold'>, now: number): number {
  const stamps = [Date.parse(ticket.updatedAt), ticket.hold ? Date.parse(ticket.hold.at) : NaN].filter(Number.isFinite)
  if (!stamps.length) return 0
  return Math.max(0, now - Math.max(...stamps))
}

/**
 * Ends a hold and records the release on the ticket, or returns undefined when the same hold was already released.
 * Idempotent by `hold.at`, which the release names, so a reload or a repeated probe cannot release one hold twice.
 */
export function releasedHold(ticket: Ticket, at: string, why: string): Ticket | undefined {
  const hold = ticket.hold
  if (!hold) return undefined
  const releases = ticket.holdReleases ?? []
  if (releases.some(release => release.holdAt === hold.at)) return undefined
  const release: HoldRelease = { at, holdAt: hold.at, ...(hold.kind ? { kind: hold.kind } : {}), why }
  const next: Ticket = { ...ticket, updatedAt: at, holdReleases: [...releases, release].slice(-HOLD_RELEASES_KEPT) }
  delete next.hold
  return next
}

/**
 * How many automatic releases in a row this ticket took: consecutive entries closer than `windowMs`, newest back.
 * This is the cool-down and the cap at once: a ticket released `HOLD_WAKE_LIMIT` times in a row is not woken again,
 * and a release far from the previous ones starts a fresh streak.
 */
export function holdReleaseStreak(ticket: Pick<Ticket, 'holdReleases'>, windowMs = HOLD_WAKE_WINDOW_MS): number {
  const releases = ticket.holdReleases ?? []
  let streak = 0
  for (let index = releases.length - 1; index >= 0; index--) {
    const next = releases[index + 1]
    if (next && !(Date.parse(next.at) - Date.parse(releases[index]!.at) <= windowMs)) break
    streak += 1
  }
  return streak
}

/**
 * Whether a ticket's executors count as alive: a running executor Session when the caller can read both the live
 * Sessions and the ticket's executor list, else an open assignment. The live set alone decides nothing about a ticket
 * whose executors are unknown: with no list it would read as "no executor alive" and thaw a hold that may be working.
 */
function liveExecutors(ticket: Ticket, input: HoldJudgement): boolean {
  const executors = input.executorSessions
  if (input.liveSessions && executors?.length) return executors.some(id => input.liveSessions!.has(id))
  return ticket.assignments.some(assignment => assignment.state === 'running' || assignment.state === 'pending')
}

/**
 * Judges a hold that still covers its step (see `holdCovers`):
 * - `waiting_external`, or an old reason declaring an external wait, is a legitimate wait (`waiting`);
 * - `waiting_schedule` wakes once `wakeAt` plus the grace passed, and warns when it has no readable `wakeAt`;
 * - `waiting_tickets` wakes once every watched ticket ended (structured, or read from an old reason's ticket ids);
 * - `waiting_workers` (or an old reason about executors) wakes when no executor Session is alive and it has been silent
 *   for `staleAfterMs` (30 minutes by default); given only `liveSessions` without the ticket's executor list it keeps the
 *   assignment inference, so an unreadable Session table never thaws a hold by itself;
 * - a hold with no structure warns after 6 hours and is a mismatch after 24, unless its reason declares an external wait.
 * A hold no later report, Input or authorization covers is `none`: it already moved on and is judged as before.
 */
export function judgeHold(ticket: Ticket, input: HoldJudgement): HoldVerdict {
  const hold = ticket.hold
  if (!hold || ticket.ended || !holdCovers(ticket)) return { state: 'none' }
  const silence = holdSilenceMs(ticket, input.now), holdAt = hold.at
  // waiting_external 的周期复查由 executor 的 scheduleHoldCheck/runSwarmTick 负责（到点唤醒 review 复查、续排 nextCheckAt），
  // 不是“等待已结束”——judgeHold 永远不把它判成 wake。
  if (hold.kind === 'waiting_external') return { state: 'waiting', why: 'hold 声明等待外部事件（waiting_external）' }
  if (hold.kind === 'waiting_schedule') {
    const wakeAt = hold.wakeAt === undefined ? NaN : Date.parse(hold.wakeAt)
    if (!Number.isFinite(wakeAt)) return { state: 'warn', why: 'hold 声明 waiting_schedule 但没有可解析的 wakeAt' }
    const grace = input.scheduleGraceMs ?? 0
    if (input.now < wakeAt + grace) return { state: 'waiting', why: `等待计划窗口 ${hold.wakeAt}` }
    return { state: 'wake', kind: 'schedule', why: `wakeAt ${hold.wakeAt} 已到期 ${hours(input.now - wakeAt)}h 未唤醒`, holdAt }
  }
  if (hold.kind === 'waiting_tickets') {
    const watched = watchedTickets(ticket)
    if (!watched.ids.length) return { state: 'warn', why: 'hold 声明 waiting_tickets 但没有 watchTickets，reason 里也认不出 8 位单号' }
    const open = watched.ids.filter(id => input.ended?.(id) !== true)
    if (!open.length) return { state: 'wake', kind: 'tickets', why: `等待的前置单 ${watched.ids.join(', ')} 均已结束`, holdAt }
    return { state: 'waiting', why: `仍在等前置单 ${open.join(', ')}` }
  }
  if (hold.kind === 'waiting_workers' || (!hold.kind && WAITING_WORKERS_TEXT.test(hold.reason))) {
    if (liveExecutors(ticket, input)) return { state: 'waiting', why: '关联执行体/席位仍在跑' }
    const threshold = hold.staleAfterMs ?? input.workerStaleMs ?? HOLD_WORKER_STALE_MS
    if (silence < threshold) return { state: 'waiting', why: `无活执行体，静默 ${hours(silence)}h 未达阈值 ${hours(threshold)}h` }
    return { state: 'wake', kind: 'workers', why: `等执行体但无活执行体/活席位，静默 ${hours(silence)}h ≥ ${hours(threshold)}h`, holdAt }
  }
  if (!hold.kind) {
    const watched = watchedTickets(ticket)
    if (watched.from === 'reason' && watched.ids.length) {
      const open = watched.ids.filter(id => input.ended?.(id) !== true)
      if (!open.length) return { state: 'wake', kind: 'tickets', why: `旧 hold 的 reason 点名前置单 ${watched.ids.join(', ')}，均已结束`, holdAt }
      return { state: 'waiting', why: `旧 hold 仍在等前置单 ${open.join(', ')}` }
    }
    if (EXTERNAL_WAIT_TEXT.test(hold.reason)) return { state: 'waiting', why: 'reason 声明外部等待' }
    if (silence >= (input.unstructuredStuckMs ?? HOLD_UNSTRUCTURED_STUCK_MS)) {
      return { state: 'stuck', why: `无结构 hold 静默 ${hours(silence)}h ≥ ${hours(input.unstructuredStuckMs ?? HOLD_UNSTRUCTURED_STUCK_MS)}h 且未声明外部等待` }
    }
    if (silence >= (input.unstructuredWarnMs ?? HOLD_UNSTRUCTURED_WARN_MS)) {
      return { state: 'warn', why: `无结构 hold 静默 ${hours(silence)}h ≥ ${hours(input.unstructuredWarnMs ?? HOLD_UNSTRUCTURED_WARN_MS)}h，未声明外部等待，请复核` }
    }
    return { state: 'waiting', why: '无结构 hold，静默尚短' }
  }
  return { state: 'waiting', why: `hold 声明 ${hold.kind}` }
}
