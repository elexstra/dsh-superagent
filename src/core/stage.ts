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

// ---- hold 判定与释放（2026-12-19，2026-12-27 收紧为前置工单依赖）----
//
// A hold now only waits for the prerequisite tickets it names (watchTickets): the executor releases it as soon as they
// all ended, and releases a hold that names none at all. These are the pure judgements shared by the executor that
// releases a hold, the inspection probe that reports one, and the repair bridge that thaws it.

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
 * Judges a hold that still covers its step (see `holdCovers`):
 * - a hold that names no ticket to wait for is not an allowed wait any more (2026-12-27): `wake` releases it;
 * - `wake` once every watched ticket ended (only the structured `watchTickets` field counts; a legacy reason's text
 *   never makes a hold wait, and ids from it — including dates like 20261226 — cannot pin a ticket);
 * - otherwise `waiting`.
 * A hold no later report, Input or authorization covers is `none`: it already moved on and is judged as before.
 */
export function judgeHold(ticket: Ticket, input: HoldJudgement): HoldVerdict {
  const hold = ticket.hold
  if (!hold || ticket.ended || !holdCovers(ticket)) return { state: 'none' }
  const holdAt = hold.at
  const watched = [...new Set((hold.watchTickets ?? []).map(id => id.trim()).filter(Boolean))]
  if (!watched.length) {
    return { state: 'wake', kind: 'tickets', why: 'hold 没有指名任何前置工单，无条件挂起已不允许', holdAt }
  }
  const open = watched.filter(id => input.ended?.(id) !== true)
  if (!open.length) return { state: 'wake', kind: 'tickets', why: `等待的前置工单 ${watched.join(', ')} 均已结束`, holdAt }
  return { state: 'waiting', why: `仍在等前置工单 ${open.join(', ')}` }
}
