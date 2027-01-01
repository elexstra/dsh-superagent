/** Pure mappers from domain states (Tickets, Threads, Sources, Decisions) to UI status indicators. */
import type { DecisionRow, MaintenanceRsiBatch, MaintenanceSheet, SourceStatusRow, ThreadRow, TicketStage, TicketSummary } from './api.ts'
import type { DshSuperagentKey } from './locales.ts'
import { valueLabel, type T } from './text.ts'
import type { DotState, IconName, TagTone } from './controls.tsx'

export interface Mark { label: string; tone: TagTone; dot: DotState; icon: IconName }

/**
 * The stage mark of an inspection sheet: green when the round completed, warning or error when it dispatched
 * repairs (the probe health decides how loud), ongoing while it runs.
 */
export function sheetMark(t: T, sheet: Pick<MaintenanceSheet, 'status' | 'health'>): Mark {
  const status = sheet.status ?? 'completed'
  if (status === 'repair_dispatched') return { label: t('maintenanceSheetStatus.repair_dispatched'),
    tone: sheet.health === 'mismatch' ? 'danger' : 'warning', dot: sheet.health === 'mismatch' ? 'error' : 'warning', icon: 'alert' }
  if (status === 'running') return { label: t('maintenanceSheetStatus.running'), tone: 'info', dot: 'ongoing', icon: 'running' }
  return { label: t('maintenanceSheetStatus.completed'), tone: 'success', dot: 'done', icon: 'review' }
}
/** The stage mark of an RSI assessment: its state machine in the panel's tone vocabulary. */
export function assessmentMark(t: T, assessment: Pick<MaintenanceRsiBatch, 'status'>): Mark {
  switch (assessment.status) {
    case 'no_action': return { label: t('maintenanceBatchStatus.no_action'), tone: 'neutral', dot: 'idle', icon: 'inbox' }
    case 'pending_main_review': return { label: t('maintenanceBatchStatus.pending_main_review'), tone: 'warning', dot: 'verifying', icon: 'review' }
    case 'approved': return { label: t('maintenanceBatchStatus.approved'), tone: 'info', dot: 'ongoing', icon: 'decision' }
    case 'dispatched': return { label: t('maintenanceBatchStatus.dispatched'), tone: 'info', dot: 'ongoing', icon: 'pull' }
    case 'rejected': return { label: t('maintenanceBatchStatus.rejected'), tone: 'neutral', dot: 'idle', icon: 'dismiss' }
    // 过期不是裁决：中性色、时钟图标，与人的驳回（dismiss）分开。
    case 'obsolete': return { label: t('maintenanceBatchStatus.obsolete'), tone: 'neutral', dot: 'idle', icon: 'clock' }
    case 'verified_gain': return { label: t('maintenanceBatchStatus.verified_gain'), tone: 'success', dot: 'done', icon: 'review' }
    case 'verified_regress': return { label: t('maintenanceBatchStatus.verified_regress'), tone: 'danger', dot: 'error', icon: 'alert' }
    // 持平与不可比都是中性结案：一个测到了也没变，一个没有可比读数；都不是成功或退化。
    case 'verified_flat': return { label: t('maintenanceBatchStatus.verified_flat'), tone: 'neutral', dot: 'done', icon: 'review' }
    case 'verified_inconclusive': return { label: t('maintenanceBatchStatus.verified_inconclusive'), tone: 'neutral', dot: 'idle', icon: 'clock' }
    // 结案不是退化：提案被 dismissed 后，已写下的 verified_regress 不再成立（见 Rsi.reconcile）。
    case 'dismissed': return { label: t('maintenanceBatchStatus.dismissed'), tone: 'neutral', dot: 'idle', icon: 'dismiss' }
    // 撤回也不是退化：回退单结案后，退化结论被撤回，读数仍留在评估单上（见 Rsi.withdrawParent）。
    case 'withdrawn': return { label: t('maintenanceBatchStatus.withdrawn'), tone: 'neutral', dot: 'idle', icon: 'refresh' }
  }
}

export function ticketMark(t: T, ticket: TicketStage & Pick<TicketSummary, 'ended'>): Mark {
  switch (ticket.stage) {
    case 'ended': return { label: valueLabel(t, 'outcome', ticket.ended?.outcome), tone: 'neutral', dot: 'idle', icon: 'stop' }
    // 2026-12-06 主人定稿的三态：已完成但 followup 还没人接手是绿色（了结后回落到上面那条白色「已完成」）；等主会话核验是紫色；
    // 维护记录是红色。文案与颜色都在这一处映射，行与详情头吃同一份（见 `ticketStatus`）。
    case 'followup': return { label: valueLabel(t, 'outcome', 'completed'), tone: 'success', dot: 'done', icon: 'decision' }
    case 'verifying': return { label: t('stage.verifying'), tone: 'neutral', dot: 'verifying', icon: 'review' }
    // 2026-12-20：review 已交卷、等 orchestrator 关单或退回的过渡态，与「工单真正结束」分开显示。
    case 'pending_close': return { label: t('stage.pending_close'), tone: 'warning', dot: 'verifying', icon: 'review' }
    case 'maintenance': return { label: t('stage.maintenance'), tone: 'danger', dot: 'maintenance', icon: 'settings' }
    case 'person': {
      const action = ticket.action
      // A blocked or failed report no longer has a stage of its own: the ticket is idle while its review layer decides
      // (see `ticketStage`), so only a question for a person, a delivery problem or a review verdict shows here.
      const icon: IconName = action === 'review' ? 'review' : action === 'delivery' ? 'inbox' : 'ask'
      return { label: t(`stage.${action}`), tone: 'warning', dot: 'warning', icon }
    }
    case 'working': return ticket.action === 'queued' ? { label: t('stage.queued'), tone: 'neutral', dot: 'idle', icon: 'queue' }
      : { label: t('stage.working'), tone: 'info', dot: 'ongoing', icon: 'running' }
    case 'idle': return ticket.action === 'hold' ? { label: t('stage.hold'), tone: 'neutral', dot: 'idle', icon: 'clock' }
      : { label: t('stage.idle'), tone: 'neutral', dot: 'idle', icon: 'clock' }
  }
}
export const reportDot = (report: string | undefined): DotState => report === 'failed' ? 'error'
  : report === 'blocked' || report === 'waiting' ? 'warning' : report === 'ready' ? 'done' : 'ongoing'

const THREAD_MARKS: Record<ThreadRow['stage'], Omit<Mark, 'label' | 'tone'> & { label: DshSuperagentKey }> = {
  error: { dot: 'error', icon: 'alert', label: 'threadPollFailed' },
  evaluating: { dot: 'ongoing', icon: 'running', label: 'threadEvaluating' },
  queued: { dot: 'warning', icon: 'queue', label: 'threadQueued' },
  subscribed: { dot: 'done', icon: 'inbox', label: 'threadSubscribed' },
  dormant: { dot: 'idle', icon: 'clock', label: 'threadDormantShort' },
  unsubscribed: { dot: 'idle', icon: 'hash', label: 'threadUnsubscribed' },
}
export function threadMark(t: T, thread: Pick<ThreadRow, 'stage' | 'pending'>): Omit<Mark, 'tone'> {
  const { dot, icon, label } = THREAD_MARKS[thread.stage]
  return { dot, icon, label: t(label, { count: thread.pending }) }
}

const SOURCE_MARKS: Record<SourceStatusRow['state'], { dot: DotState; label: DshSuperagentKey }> = {
  missing: { dot: 'idle', label: 'sourceNotInstalled' }, off: { dot: 'idle', label: 'sourceOff' },
  error: { dot: 'error', label: 'sourceState.error' }, setup: { dot: 'idle', label: 'sourceState.setup' },
  starting: { dot: 'ongoing', label: 'sourceState.ongoing' }, paused: { dot: 'warning', label: 'sourceState.warning' },
  ready: { dot: 'done', label: 'sourceState.done' },
}
export const sourceMark = (t: T, state: SourceStatusRow['state']) => ({ dot: SOURCE_MARKS[state].dot, label: t(SOURCE_MARKS[state].label) })

type Outcome = DecisionRow['outcome']
const DECISION_MARKS: Record<Outcome, Omit<Mark, 'label'>> = {
  accept: { dot: 'done', icon: 'decision', tone: 'success' }, reopen: { dot: 'done', icon: 'refresh', tone: 'success' },
  stop: { dot: 'idle', icon: 'stop', tone: 'danger' }, ignore: { dot: 'idle', icon: 'dismiss', tone: 'neutral' },
  unavailable: { dot: 'warning', icon: 'alert', tone: 'warning' }, wouldAccept: { dot: 'idle', icon: 'dismiss', tone: 'warning' },
}
/** Maps a Decision outcome to its visual mark, distinguishing `wouldAccept` (an ignore that observe mode would have accepted). */
export function decisionMark(t: T, outcome: Outcome): Mark {
  return { ...DECISION_MARKS[outcome], label: outcome === 'wouldAccept' ? t('wouldAccept') : valueLabel(t, 'decision', outcome) }
}
