/**
 * Maintenance page: the health header and actions, the inspection sheet flow, the RSI assessment board
 * with its front-hall review, the unified detail pages of both records, and the maintenance Ticket list.
 *
 * Both record lists reuse the Ticket line skeleton (`dt-row dt-link dt-ticket` with a stage mark, a readable title that
 * opens the detail, one compact meta line and the action slot), and both details follow the Ticket page skeleton
 * (`PageHead`, the `dt-status-line`, and standard Sections with KeyValues and Ticket lines). Everything a record
 * carries beyond that - probe findings, stall handling, repair links, source sheet indexes, per-path proposals,
 * review actions and posterior metrics - lives in its detail page, never in the list.
 */
import { useEffect, useState, type ReactNode } from 'react'
import { usePoll, type MaintenanceBatchPath, type MaintenanceFinding,
  type MaintenanceProposal, type MaintenanceProposalStatus, type MaintenanceRsiBatch, type MaintenanceSeverity,
  type MaintenanceSheet, type MaintenanceTelemetry, type MaintenanceTicketRow, type MaintenanceView } from './api.ts'
import { Button, Icon, InfoTip, Input, Switch, Tag, type DotState, type TagTone } from './controls.tsx'
import { assessmentMark, sheetMark } from './marks.ts'
import { useAction, usePanel } from './provider.tsx'
import { MAINTENANCE_TABS, type MaintenanceTab } from './route.ts'
import { TicketLine } from './rows.tsx'
import { valueLabel, when, type T } from './text.ts'
import { ClampText, Hint, KeyValues, LabelValue, LoadMore, LoadState, PageHead, Section, StageMark, When } from './widgets.tsx'

const SEVERITY_TONE: Record<MaintenanceSeverity, TagTone> = { ok: 'success', warn: 'warning', mismatch: 'danger' }
/**
 * Presentation order only, most serious first for the ascending sort below. The server's single severity order is
 * `SEVERITY_RANK` in `src/maintenance/summary.ts` (worst last, for keeping the worst of several); this is not a third
 * definition - `tests/panel-maintenance.spec.tsx` asserts the rendered order agrees with the server's rank.
 */
const SEVERITY_DISPLAY_ORDER: Record<MaintenanceSeverity, number> = { mismatch: 0, warn: 1, ok: 2 }
const STATUS_TONE: Record<MaintenanceProposalStatus, TagTone> = { draft: 'outline', sent: 'info', accepted: 'info',
  verified_gain: 'success', verified_regress: 'danger', verified_flat: 'neutral', verified_inconclusive: 'neutral', dismissed: 'neutral' }
/** Terminal proposal states: the case is closed and neither the dispatch nor the dismiss action is offered. */
const SETTLED_PROPOSAL: ReadonlySet<MaintenanceProposalStatus> = new Set(['verified_gain', 'verified_regress',
  'verified_flat', 'verified_inconclusive', 'dismissed'])
/** Assessment states still in flight: everything else (quiet windows, verdicts, closures) is settled history. */
const ACTIVE_ASSESSMENT: ReadonlySet<MaintenanceRsiBatch['status']> = new Set(['pending_main_review', 'approved', 'dispatched'])
/**
 * 四主轴的展示顺序，与服务端 `MAINTENANCE_AXES` 同序（面板测试断言两者一致）。这里只是展示顺序，指标所属维度与
 * 分组仍只读服务端投影（`telemetry.dimensions` 与 `data.axes`），客户端不另建第二份分组表。
 */
const AXIS_ORDER = ['anti_bloat', 'perf_cost', 'flow_waste', 'external_conversion'] as const
type AxisKey = typeof AXIS_ORDER[number]
type AxisView = NonNullable<MaintenanceView['axes']>[number]
type ComponentsView = NonNullable<MaintenanceView['components']>
type SurfaceView = NonNullable<MaintenanceView['surface']>
/** 契约信箱的投影类型直接从视图契约推出，面板不另立一套定义。 */
type ContractInboxView = NonNullable<MaintenanceView['contracts']>
type ContractGroupView = ContractInboxView['groups'][number]
type ContractEnvelopeView = ContractGroupView['items'][number]
type ContractResolutionView = NonNullable<ContractEnvelopeView['resolution']>
const CONTRACT_STATUS_TONE: Record<ContractGroupView['status'], TagTone> = { open: 'info', awaiting_owner: 'warning',
  answered: 'success', expired: 'neutral', superseded: 'quiet' }
const CONTRACT_KIND_TONE: Record<ContractEnvelopeView['kind'], TagTone> = { attention: 'warning', followup_tail: 'neutral',
  new_ticket_proposal: 'info', rsi_review: 'outline', notice: 'quiet' }
const CONTRACT_VERDICT_TONE: Record<ContractResolutionView['verdict'], TagTone> = { approve: 'success', reject: 'danger',
  open_ticket: 'info', authorize_ticket: 'info', hold: 'warning', defer: 'neutral', close: 'neutral' }

/** `mm:ss` left of a countdown; an overdue deadline reads `00:00`, never a negative time. */
export function countdown(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`
}
/** A sheet duration: milliseconds under a second, one decimal of seconds under a minute, then minutes and seconds. */
export function duration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`
  return `${Math.floor(ms / 60_000)} m ${String(Math.round((ms % 60_000) / 1000)).padStart(2, '0')} s`
}
/** Re-renders once a second while a countdown is on screen; without one the page's poll repaints it anyway. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [active])
  return now
}

/** The `run`/`busy` pair `useAction` returns, as the page passes it down. */
interface Action { run: () => Promise<boolean>; busy: boolean }

function SeverityTag({ severity }: { severity: MaintenanceSeverity }) {
  const { t } = usePanel()
  return <Tag tone={SEVERITY_TONE[severity]}>{t(`maintenanceHealth.${severity}`)}</Tag>
}

/** The readable title of a sheet: the round's time, never the raw `insp-...` machine id. */
export function sheetTitle(t: T, sheet: Pick<MaintenanceSheet, 'startedAt'>): string {
  return t('maintenanceSheetTitle', { time: when(sheet.startedAt, t('lang')) })
}
/** The readable title of an assessment: how many paths it proposes, that it was a quiet window, or that it expired. */
export function assessmentTitle(t: T, assessment: Pick<MaintenanceRsiBatch, 'status' | 'paths'>): string {
  if (assessment.status === 'obsolete') return t('maintenanceAssessmentTitleObsolete')
  return assessment.status === 'no_action' || !assessment.paths.length ? t('maintenanceAssessmentTitleQuiet')
    : t('maintenanceAssessmentTitle', { count: assessment.paths.length })
}
/** A path as a sheet or an assessment carries it: the merged form adds the hit count, the sheets and the trend. */
type PathLike = MaintenanceBatchPath | MaintenanceSheet['optimizationPaths'][number]
const TREND_KEY = { rising: 'maintenanceTrend.rising', flat: 'maintenanceTrend.flat', falling: 'maintenanceTrend.falling' } as const
const pathRows = (t: T, path: PathLike): [string, ReactNode][] => [
  [t('maintenancePathArea'), path.area],
  [t('maintenancePathSymptom'), path.symptom],
  [t('maintenancePathSuggested'), <span className="dt-mono">{path.suggestedPath}</span>],
  [t('maintenancePathEvidence'), <ClampText text={path.evidence} />],
]

function HealthHead({ inspection, inspect, evaluate }: {
  inspection: MaintenanceView['inspection']; inspect: Action; evaluate: Action
}) {
  const { t } = usePanel()
  const mark = inspection.health === 'ok' ? { dot: 'done' as DotState, label: t('maintenanceHealth.ok') }
    : inspection.health === 'warn' ? { dot: 'warning' as DotState, label: t('maintenanceHealth.warn') }
      : { dot: 'error' as DotState, label: t('maintenanceHealth.mismatch') }
  return <>
    <div className="dt-status-head">
      <h2 className="dt-status-title">{t('maintenanceHealth')}<InfoTip text={t('maintenanceIntro')} /></h2>
      <div className="dt-actions">
        <Button variant="outline" size="sm" className={inspect.busy ? 'dt-btn-busy' : undefined} icon={<Icon name="refresh" size={14} />}
          disabled={inspect.busy} aria-busy={inspect.busy} onClick={() => { void inspect.run() }}>{t('maintenanceInspectNow')}</Button>
        <Button variant="outline" size="sm" className={evaluate.busy ? 'dt-btn-busy' : undefined} icon={<Icon name="running" size={14} />}
          disabled={evaluate.busy} aria-busy={evaluate.busy} onClick={() => { void evaluate.run() }}>{t('maintenanceEvaluate')}</Button>
      </div>
    </div>
    <div className="dt-row-meta dt-status-line">
      <StageMark state={mark.dot} icon="review" label={mark.label} />
      <LabelValue label={t('maintenanceLastInspection')}
        value={inspection.at ? <When at={inspection.at} /> : t('maintenanceNever')} />
      <LabelValue label={t('maintenanceNextInspection')}
        value={inspection.nextAt ? <When at={inspection.nextAt} /> : t('maintenanceUnscheduled')} />
    </div>
  </>
}

function CycleHead({ cycle }: { cycle: MaintenanceView['cycle'] }) {
  const { t } = usePanel()
  const next = cycle?.nextRunAt
  const merge = cycle?.nextMergeAt
  const now = useNow(Boolean(next) || Boolean(merge))
  return <div className="dt-cycle-head dt-row-meta">
    <LabelValue label={t('maintenanceCycleCountdown')} value={next
      ? <span className="dt-mono">{countdown(Date.parse(next) - now)}</span> : t('maintenanceUnscheduled')} />
    <LabelValue label={t('maintenanceCyclePending')} value={cycle && cycle.batchSize > 0
      ? `${cycle.pending} / ${cycle.batchSize}` : t('maintenanceUnscheduled')} />
    <LabelValue label={t('maintenanceCycleArchived')} value={String(cycle?.archived ?? 0)} />
    <LabelValue label={t('maintenanceCycleNextMerge')} value={merge
      ? <span className="dt-mono">{countdown(Date.parse(merge) - now)}</span> : t('maintenanceUnscheduled')} />
    <LabelValue label={t('maintenanceCycleActiveBatch')} value={cycle?.pendingReviewId
      ?? cycle?.activeBatchId ?? t('empty')} />
  </div>
}

/** The probe findings table: one row per finding with its evidence and the repair ticket its code is linked to. */
function ProbeTable({ findings, tickets }: { findings: MaintenanceFinding[]; tickets: MaintenanceTicketRow[] }) {
  const { t, navigate } = usePanel()
  // Most serious first; the sort is stable, so probes of one severity keep the inspector's order.
  const sorted = [...findings].sort((a, b) => SEVERITY_DISPLAY_ORDER[a.severity] - SEVERITY_DISPLAY_ORDER[b.severity])
  // A repair ticket is opened with the finding's own code (`Ticket.maintenance.problem.code`), the one link from a
  // probe to its repair; a finding without one has no ticket to open.
  const repairOf = (finding: MaintenanceFinding) => tickets.find(ticket => ticket.maintenance?.problem.code === finding.code)
  return <Section title={t('maintenanceProbes')} count={findings.length}>
    {sorted.length ? <table className="dt-table">
      <thead><tr>
        <th>{t('maintenanceProbe')}</th><th>{t('maintenanceCategory')}</th><th>{t('maintenanceSeverity')}</th>
        <th>{t('maintenanceSummary')}</th><th>{t('maintenanceEvidence')}</th><th>{t('maintenanceProbeTicket')}</th>
      </tr></thead>
      <tbody>{sorted.map(finding => {
        const repair = repairOf(finding)
        return <tr key={`${finding.probeId}:${finding.fingerprint}`}>
          <td className="dt-mono">{finding.probeId}</td>
          <td>{valueLabel(t, 'probeCategory', finding.category)}</td>
          <td><SeverityTag severity={finding.severity} /></td>
          <td>{finding.summary}</td>
          <td><ClampText text={finding.evidence} /></td>
          <td>{repair ? <button type="button" className="dt-textlink dt-mono" onClick={() => navigate({ page: 'maintenance',
            id: repair.id })}>{repair.id}</button> : <span className="dt-hint">{t('empty')}</span>}</td>
        </tr>
      })}</tbody>
    </table> : <Hint>{t('maintenanceProbesEmpty')}</Hint>}
  </Section>
}

/** One projected fast round, derived from the view contract so the client keeps no second definition of it. */
type FastRound = NonNullable<MaintenanceView['fastRounds']>[number]

/**
 * The fast channel's projection: each event-driven round with its trigger reasons, the problems it saw and the repair
 * actions it took. A fast round stores no inspection sheet and no metric row, so this list is the only place the
 * panel shows it; the record itself is bounded on the server (20 rounds, 7 days).
 */
function FastRounds({ rounds }: { rounds: FastRound[] }) {
  const { t } = usePanel()
  // The record is stored oldest first; the panel reads newest first like every other flow on the page.
  const newest = [...rounds].reverse()
  return <Section title={t('maintenanceFastRounds')} count={rounds.length} hint={t('maintenanceFastRoundsHint')}>
    {newest.length ? <ul className="dt-list">{newest.map((round, index) => <li key={`${round.at}:${index}`} className="dt-row">
      <div className="dt-row-main">
        <div className="dt-row-title">
          <span className="dt-card-title">{t('maintenanceFastRoundTitle')}</span>
          <When at={round.at} />
          {round.reasons.map(reason => <Tag key={reason} tone="quiet">{reason}</Tag>)}
        </div>
        <div className="dt-row-meta">
          <LabelValue label={t('maintenanceFastRoundFindings')}
            value={t('maintenanceFastRoundFindingCount', { count: round.findings.length })} />
          {round.findingsMore > 0 && <Tag tone="quiet">{t('maintenanceFastRoundMore', { more: round.findingsMore })}</Tag>}
          <LabelValue label={t('maintenanceFastRoundRepair')} value={t('maintenanceFastRoundRepairLine', {
            requested: round.repair.requested, woken: round.repair.woken, closed: round.repair.closed, recheck: round.repair.recheck })} />
        </div>
        {round.findings.length > 0 && <ul className="dt-plain-list">{round.findings.map(item =>
          <li key={item.fingerprint}><SeverityTag severity={item.severity} /> <span className="dt-mono">{item.code} · {item.fingerprint}</span></li>)}</ul>}
      </div>
    </li>)}</ul> : <Hint>{t('maintenanceFastRoundsEmpty')}</Hint>}
  </Section>
}

const SHEET_PAGE = 5
const ASSESSMENT_PAGE = 5

/**
 * One inspection sheet as a Ticket row: the same `dt-row dt-link dt-ticket` skeleton, the stage mark of its terminal
 * state on the left, and three compact lines - the readable title opening the detail, the meta line, and the actions.
 */
function SheetLine({ sheet }: { sheet: MaintenanceSheet }) {
  const { t, navigate } = usePanel()
  const mark = sheetMark(t, sheet)
  const status = sheet.status ?? 'completed'
  return <li className="dt-row dt-link dt-ticket" data-state={mark.dot}>
    <div className="dt-ticket-stage"><StageMark state={mark.dot} icon={mark.icon} label={mark.label} /></div>
    <div className="dt-ticket-body">
      <div className="dt-row-title"><button type="button" className="dt-open" onClick={() => navigate({ page: 'maintenance',
        id: sheet.sheetId })}>{sheetTitle(t, sheet)}</button></div>
      <div className="dt-row-meta dt-ticket-meta">
        <Tag tone={mark.tone}>{t(`maintenanceSheetStatus.${status}`)}</Tag>
        <span className="dt-mono">{sheet.sheetId}</span>
        <LabelValue label={t('maintenanceSheetDuration')} value={duration(sheet.durationMs)} />
        <LabelValue label={t('maintenanceSheetPaths')} value={String(sheet.optimizationPaths.length)} />
        <When at={sheet.finishedAt} />
      </div>
      <div className="dt-ticket-actions" />
    </div>
  </li>
}

/** One RSI assessment as a Ticket row, with the same three-line skeleton as a sheet. */
function AssessmentLine({ assessment }: { assessment: MaintenanceRsiBatch }) {
  const { t, navigate } = usePanel()
  const mark = assessmentMark(t, assessment)
  // Its ticket already completed, but the observation window is still running: the row says so instead of reading as done.
  const observing = assessment.status === 'dispatched' && assessment.ticketOutcome === 'completed'
  return <li className="dt-row dt-link dt-ticket" data-state={mark.dot}>
    <div className="dt-ticket-stage"><StageMark state={mark.dot} icon={mark.icon} label={mark.label} /></div>
    <div className="dt-ticket-body">
      <div className="dt-row-title"><button type="button" className="dt-open" onClick={() => navigate({ page: 'maintenance',
        id: assessment.batchId })}>{assessmentTitle(t, assessment)}</button></div>
      <div className="dt-row-meta dt-ticket-meta">
        <Tag tone={mark.tone}>{t(`maintenanceBatchStatus.${assessment.status}`)}</Tag>
        <span className="dt-mono">{assessment.batchId}</span>
        <LabelValue label={t('maintenanceBatchSources')} value={String(assessment.sheetIds.length)} />
        <span>{assessment.expectedDelta}</span>
        <When at={assessment.at} />
      </div>
      {observing && <ObservingNote since={assessment.appliedAt} until={assessment.windowEnd} />}
      <div className="dt-ticket-actions" />
    </div>
  </li>
}

/** The observing state of an item whose ticket completed while its observation window is still open. */
function ObservingNote({ since, until }: { since?: string; until?: string }) {
  const { t } = usePanel()
  return <div className="dt-row-meta">
    <Tag tone="info">{t('maintenanceObserving')}</Tag>
    {until && <Tag tone="quiet" title={until}>{t('maintenanceObservingUntil', { until: when(until, t('lang')) })}</Tag>}
    {since && <Tag tone="quiet" title={since}>{t('maintenanceObservingSince', { since: when(since, t('lang')) })}</Tag>}
  </div>
}

/** The sheet flow: Ticket-skeleton rows, five at a time. */
function SheetFlow({ sheets }: { sheets: MaintenanceSheet[] }) {
  const { t } = usePanel()
  const [shown, setShown] = useState(SHEET_PAGE)
  return <Section title={t('maintenanceSheets')} count={sheets.length} hint={t('maintenanceSheetsHint')}>
    {sheets.length ? <ul className="dt-list">{sheets.slice(0, shown).map(sheet => <SheetLine key={sheet.sheetId} sheet={sheet} />)}</ul>
      : <Hint>{t('maintenanceSheetsEmpty')}</Hint>}
    {sheets.length > shown && <LoadMore onMore={() => setShown(shown + SHEET_PAGE)} />}
  </Section>
}

/** The assessment board: active and observing rows first (five at a time), settled history folded behind a button. */
function Assessments({ assessments }: { assessments: MaintenanceRsiBatch[] }) {
  const { t } = usePanel()
  const [shown, setShown] = useState(ASSESSMENT_PAGE)
  const [historyOpen, setHistoryOpen] = useState(false)
  const active = assessments.filter(assessment => ACTIVE_ASSESSMENT.has(assessment.status))
  const history = assessments.filter(assessment => !ACTIVE_ASSESSMENT.has(assessment.status))
  return <Section title={t('maintenanceRsiBatches')} count={assessments.length} hint={t('maintenanceRsiBatchesHint')}>
    {!assessments.length && <Hint>{t('maintenanceRsiBatchesEmpty')}</Hint>}
    {active.length > 0 && <>
      <Hint>{t('maintenanceActiveGroup')}</Hint>
      <ul className="dt-list">{active.slice(0, shown).map(assessment =>
        <AssessmentLine key={assessment.batchId} assessment={assessment} />)}</ul>
      {active.length > shown && <LoadMore onMore={() => setShown(shown + ASSESSMENT_PAGE)} />}
    </>}
    {history.length > 0 && <>
      <Button variant="ghost" size="sm" aria-expanded={historyOpen} onClick={() => setHistoryOpen(!historyOpen)}>
        {historyOpen ? t('maintenanceHistoryHide') : t('maintenanceHistoryShow', { count: history.length })}
      </Button>
      {historyOpen && <ul className="dt-list">{history.map(assessment =>
        <AssessmentLine key={assessment.batchId} assessment={assessment} />)}</ul>}
    </>}
  </Section>
}

/** One linked repair ticket: its Ticket row when the maintenance page carries it, its id as a link otherwise. */
function RepairLink({ id, tickets }: { id: string; tickets: MaintenanceTicketRow[] }) {
  const { t, navigate } = usePanel()
  const row = tickets.find(ticket => ticket.id === id)
  if (row) return <TicketLine ticket={row} openPage="maintenance" />
  return <li className="dt-row"><div className="dt-row-main"><div className="dt-row-title">
    <button type="button" className="dt-open dt-mono" onClick={() => navigate({ page: 'maintenance', id })}>{id}</button>
  </div></div></li>
}

/** Path cards of a sheet or assessment: each path's fingerprint, hit count and full evidence. */
function PathList({ paths, total, select }: { paths: PathLike[]; total: number; select?: {
  chosen: string[]; toggle: (fingerprint: string) => void
} }) {
  const { t } = usePanel()
  return <ul className="dt-list">{paths.map(path => <li key={path.fingerprint} className="dt-row">
    <div className="dt-row-main">
      <div className="dt-row-title">
        {select && <Switch checked={select.chosen.includes(path.fingerprint)} onChange={() => select.toggle(path.fingerprint)}
          label={path.fingerprint} />}
        <SeverityTag severity={path.severity} />
        <span className="dt-mono">{path.fingerprint}</span>
        {'occurrences' in path && <Tag tone="neutral">{t('maintenanceBatchOccurrences', { occurrences: path.occurrences ?? 0,
          total })}</Tag>}
        {'trend' in path && path.trend && <Tag tone="quiet">{t(TREND_KEY[path.trend])}</Tag>}
      </div>
      <KeyValues rows={pathRows(t, path)} />
    </div>
  </li>)}</ul>
}

/** The sheet detail page: its status line, probe findings, stall handling, repair closure and optimization paths. */
function SheetDetail({ sheet, tickets }: { sheet: MaintenanceSheet; tickets: MaintenanceTicketRow[] }) {
  const { t } = usePanel()
  const mark = sheetMark(t, sheet)
  const stall = sheet.stallCheck
  const repairIds = [...new Set([...sheet.repairTicketIds ?? [], ...sheet.repairClosedTicketIds ?? []])]
  return <>
    <PageHead title={sheetTitle(t, sheet)} />
    <div className="dt-row-meta dt-status-line">
      <StageMark state={mark.dot} icon={mark.icon} label={mark.label} />
      <LabelValue label={t('maintenanceSheetId')} value={<span className="dt-mono">{sheet.sheetId}</span>} />
      <LabelValue label={t('maintenanceSheetSeq')} value={String(sheet.seq)} />
      <LabelValue label={t('maintenanceSheetTime')} value={<When at={sheet.startedAt} />} />
      <LabelValue label={t('maintenanceSheetDuration')} value={duration(sheet.durationMs)} />
      <LabelValue label={t('maintenanceTrigger')} value={t(`maintenanceTrigger.${sheet.trigger}`)} />
      {sheet.archivedAt && <LabelValue label={t('maintenanceArchivedAt')} value={<When at={sheet.archivedAt} />} />}
    </div>
    <ProbeTable findings={sheet.findings} tickets={tickets} />
    <Section title={t('maintenanceSheetStall')}>
      <Hint>{t('maintenanceStallSummary', { scanned: stall.scanned, holds: stall.holds, stuck: stall.stuck,
        woken: stall.woken.length, repairs: stall.repairs.length, unresolved: stall.unresolved.length })}</Hint>
      <KeyValues rows={[
        ...stall.woken.length ? [[t('maintenanceSheetWoken'), stall.woken.join('、')] as [string, ReactNode]] : [],
        ...stall.repairs.length ? [[t('maintenanceSheetRepairs'), stall.repairs.join('、')] as [string, ReactNode]] : [],
      ]} />
      {stall.unresolved.length > 0 && <ul className="dt-plain-list">{stall.unresolved.map(item =>
        <li key={`${item.probeId}:${item.fingerprint}`} className="dt-mono">{item.probeId} · {item.fingerprint} · {item.summary}</li>)}</ul>}
    </Section>
    {(repairIds.length > 0 || sheet.repairRequestIds?.length) && <Section title={t('maintenanceSheetRepairLinks')}>
      {sheet.repairRequestIds?.length ? <KeyValues rows={[[t('maintenanceSheetRepairRequests'),
        <span className="dt-mono">{sheet.repairRequestIds.join('、')}</span>]]} /> : null}
      {repairIds.length > 0 && <ul className="dt-list">{repairIds.map(id => <RepairLink key={id} id={id} tickets={tickets} />)}</ul>}
    </Section>}
    {sheet.optimizationPaths.length > 0 && <Section title={t('maintenanceSheetPaths')} count={sheet.optimizationPaths.length}>
      <PathList paths={sheet.optimizationPaths} total={1} />
    </Section>}
    {sheet.errors.length > 0 && <Section title={t('maintenanceSheetErrors')} count={sheet.errors.length}>
      <ul className="dt-list">{sheet.errors.map((error, index) => <li key={index} className="dt-row">
        <div className="dt-row-main"><div className="dt-row-title dt-error">{error}</div></div>
      </li>)}</ul>
    </Section>}
  </>
}

/** One metric row: the baseline and the posterior reading side by side. */
function MetricsLine({ label, metrics }: { label: string; metrics: Record<string, number> }) {
  const { t } = usePanel()
  const entries = Object.entries(metrics)
  return <LabelValue label={label} value={entries.length
    ? <span className="dt-mono">{entries.map(([name, value]) => `${name}=${value}`).join('、')}</span> : t('empty')} />
}

/**
 * The assessment detail page: its state line, the front-hall review with its actions, the statistics, the source
 * sheet index, each path with its evidence, the baseline/post metrics and the dispatch links.
 */
function AssessmentDetail({ assessment, sheets, tickets, reload }: { assessment: MaintenanceRsiBatch; sheets: MaintenanceSheet[]
  tickets: MaintenanceTicketRow[]; reload: () => Promise<void> }) {
  const { t, call, navigate } = usePanel()
  const [chosen, setChosen] = useState<string[]>([])
  const [constraints, setConstraints] = useState('')
  const review = (body: { verdict: 'approved' | 'revise' | 'partial' | 'rejected'; pathFingerprints?: string[] }) =>
    call('POST maintenance/rsi-assessments/:id/review', { id: assessment.batchId, body: { ...body,
      ...constraints.trim() ? { constraints: constraints.trim() } : {} } })
  const approve = useAction(() => review({ verdict: 'approved' }), { reload })
  const partial = useAction(() => review({ verdict: 'partial', pathFingerprints: chosen }), { reload })
  const revise = useAction(() => review({ verdict: 'revise' }), { reload })
  const reject = useAction(() => review({ verdict: 'rejected' }), { reload })
  const mark = assessmentMark(t, assessment)
  const pending = assessment.status === 'pending_main_review'
  const toggle = (fingerprint: string) => setChosen(chosen.includes(fingerprint)
    ? chosen.filter(item => item !== fingerprint) : [...chosen, fingerprint])
  const stats = assessment.stats
  return <>
    <PageHead title={assessmentTitle(t, assessment)} />
    <div className="dt-row-meta dt-status-line">
      <StageMark state={mark.dot} icon={mark.icon} label={mark.label} />
      <LabelValue label={t('maintenanceAssessmentId')} value={<span className="dt-mono">{assessment.batchId}</span>} />
      <LabelValue label={t('maintenanceSheetTime')} value={<When at={assessment.at} />} />
      <LabelValue label={t('maintenanceRisk')} value={t(`maintenanceRisk.${assessment.risk ?? 'low'}`)} />
      {assessment.deliveredAt && <LabelValue label={t('maintenanceBatchRelayedAt')} value={<When at={assessment.deliveredAt} />} />}
      {assessment.dismissedAt && <LabelValue label={t('maintenanceDismissedAt')} value={<When at={assessment.dismissedAt} />} />}
      {assessment.withdrawnAt && <LabelValue label={t('maintenanceWithdrawnAt')} value={<When at={assessment.withdrawnAt} />} />}
    </div>
    <Section title={t('maintenanceAssessmentReview')}>
      {assessment.withdrawnAt && <KeyValues rows={[
        ...assessment.withdrawnBy ? [[t('maintenanceWithdrawnBy'), <span className="dt-mono">{assessment.withdrawnBy}</span>] as [string, ReactNode]] : [],
        ...assessment.withdrawnReason ? [[t('maintenanceWithdrawnReason'), assessment.withdrawnReason] as [string, ReactNode]] : [],
      ]} />}
      {assessment.review ? <KeyValues rows={[
        [t('maintenanceReviewVerdict'), t(`maintenanceReviewVerdict.${assessment.review.verdict}`)],
        [t('maintenanceReviewAnchor'), <span className="dt-mono">{assessment.review.anchor}</span>],
        ...assessment.review.constraints ? [[t('maintenanceReviewConstraints'), assessment.review.constraints] as [string, ReactNode]] : [],
        ...assessment.review.returned?.length ? [[t('maintenanceReviewReturned'),
          assessment.review.returned.map(item => `${item.fingerprint}：${item.reason}`).join('；')] as [string, ReactNode]] : [],
      ]} /> : assessment.obsoletedAt ? <KeyValues rows={[
        [t('maintenanceObsoleteAt'), <When at={assessment.obsoletedAt} />],
        ...assessment.obsoletedBy ? [[t('maintenanceObsoleteAnchor'), <span className="dt-mono">{assessment.obsoletedBy}</span>] as [string, ReactNode]] : [],
      ]} /> : <Hint>{pending ? t('maintenanceReviewPending') : t('maintenanceNoReviewAnchor')}</Hint>}
      {pending && <div className="dt-actions">
        <Input value={constraints} onChange={event => setConstraints(event.target.value)}
          placeholder={t('maintenanceReviewConstraints')} aria-label={t('maintenanceReviewConstraints')} />
        <Button variant="primary" size="sm" icon={<Icon name="review" size={14} />} disabled={approve.busy}
          onClick={() => { void approve.run() }}>{t('maintenanceApprove')}</Button>
        <Button variant="outline" size="sm" icon={<Icon name="pull" size={14} />} disabled={partial.busy || !chosen.length}
          onClick={() => { void partial.run() }}>{t('maintenancePartialApprove')}</Button>
        <Button variant="outline" size="sm" icon={<Icon name="ask" size={14} />} disabled={revise.busy}
          onClick={() => { void revise.run() }}>{t('maintenanceRevise')}</Button>
        <Button variant="ghost" size="sm" icon={<Icon name="dismiss" size={14} />} disabled={reject.busy}
          onClick={() => { void reject.run() }}>{t('maintenanceReject')}</Button>
      </div>}
    </Section>
    <Section title={t('maintenanceAssessmentStats')} count={stats?.byFingerprint.length}>
      <Hint>{t('maintenanceAssessmentStatsLine', { sheets: stats?.sheets ?? assessment.sheetIds.length,
        completed: stats?.completed ?? 0, repair: stats?.repairDispatched ?? 0, stall: stats?.stallEvents ?? 0,
        median: stats?.medianDurationMs ?? 0, worst: stats?.worstDurationMs ?? 0 })}</Hint>
      {stats?.byFingerprint.length ? <KeyValues rows={[[t('maintenanceAssessmentRecurring'),
        <span className="dt-mono">{stats.byFingerprint.map(item => `${item.fingerprint}×${item.count}`).join('、')}</span>]]} /> : null}
    </Section>
    <Section title={t('maintenanceAssessmentSources')} count={assessment.sheetIds.length}>
      <ul className="dt-plain-list">{assessment.sheetIds.map(id => {
        const row = sheets.find(item => item.sheetId === id)
        return <li key={id}><button type="button" className="dt-textlink dt-mono" onClick={() => navigate({ page: 'maintenance',
          id })}>{id}</button>
          {row && <span className="dt-hint"> · {t(`maintenanceSheetStatus.${row.status ?? 'completed'}`)}</span>}</li>
      })}</ul>
    </Section>
    {assessment.paths.length > 0 && <Section title={t('maintenanceAssessmentPaths')} count={assessment.paths.length}
      hint={pending ? t('maintenanceSelectPaths') : undefined}>
      <PathList paths={assessment.paths} total={assessment.sheetIds.length} select={pending ? { chosen, toggle } : undefined} />
    </Section>}
    {/* 丢弃项不静默消失：过期 / 不再指认当前证据的 path 连同理由逐条留下。 */}
    {assessment.droppedPaths?.length ? <Section title={t('maintenanceDroppedPaths')} count={assessment.droppedPaths.length}>
      <ul className="dt-list">{assessment.droppedPaths.map((item, index) => <li key={`${item.fingerprint}:${index}`} className="dt-row">
        <div className="dt-row-main">
          <div className="dt-row-title">
            <span className="dt-mono">{item.fingerprint}</span>
            {item.ticketId && <Tag tone="neutral">{item.ticketId}</Tag>}
          </div>
          <div className="dt-row-meta">{item.reason}</div>
        </div>
      </li>)}</ul>
    </Section> : null}
    <Section title={t('maintenanceAssessmentMetrics')}>
      <div className="dt-row-meta">
        <MetricsLine label={t('maintenanceBatchBaseline')} metrics={assessment.baselineMetrics} />
        {assessment.postMetrics && <MetricsLine label={t('maintenanceBatchPostMetrics')} metrics={assessment.postMetrics} />}
      </div>
      <KeyValues rows={[[t('maintenanceBatchExpected'), assessment.expectedDelta]]} />
    </Section>
    <Section title={t('maintenanceAssessmentDispatch')}>
      <KeyValues rows={[
        [t('maintenanceAssessmentProposal'), assessment.proposalId ? <span className="dt-mono">{assessment.proposalId}</span> : t('empty')],
        [t('maintenanceBatchRelayedAt'), assessment.dispatchedAt ? <When at={assessment.dispatchedAt} /> : t('empty')],
        [t('maintenanceBatchProposal'), assessment.dispatchRequestId ? <span className="dt-mono">{assessment.dispatchRequestId}</span> : t('empty')],
      ]} />
      {assessment.ticketId && <ul className="dt-list"><RepairLink id={assessment.ticketId} tickets={tickets} /></ul>}
    </Section>
  </>
}

/**
 * The diagnostic dimensions as one hotspot summary: each dimension with only the metrics that have a reading, its
 * 7/30-day values and how many of its defined metrics were recorded. The grouping and the keys come from the server
 * projection of `METRICS`; this component never regroups them, and an unrecorded metric is left out, never shown as 0.
 */
function Dimensions({ dimensions }: { dimensions: NonNullable<MaintenanceTelemetry['dimensions']> }) {
  const { t } = usePanel()
  const shown = dimensions.flatMap(item => {
    const metrics = item.metrics.filter(metric => metric.window7 !== undefined || metric.window30 !== undefined)
    return metrics.length ? [{ dimension: item.dimension, readings: item.readings, total: item.metrics.length, metrics }] : []
  })
  return <Section title={t('maintenanceDimensions')} hint={t('maintenanceDimensionsHint')}>
    {shown.length ? <ul className="dt-list dt-cards">{shown.map(item => <li key={item.dimension} className="dt-card">
      <div className="dt-card-head"><div className="dt-row-main"><div className="dt-row-title">
        <span className="dt-card-title">{t(`maintenanceDimension.${item.dimension}`)}</span>
        <Tag tone="quiet">{t('maintenanceDimensionReadings', { readings: item.readings, total: item.total })}</Tag>
      </div></div></div>
      <KeyValues rows={item.metrics.map(metric => [metric.key, <span className="dt-mono">
        {`${t('maintenanceWindow7')} ${metric.window7 ?? t('empty')} · ${t('maintenanceWindow30')} ${metric.window30 ?? t('empty')}`}
      </span>] as [string, ReactNode])} />
    </li>)}</ul> : <Hint>{t('maintenanceDimensionsEmpty')}</Hint>}
  </Section>
}

function Telemetry({ telemetry }: { telemetry: MaintenanceTelemetry }) {
  const { t } = usePanel()
  // Both windows share one row per metric name, in a stable order whatever order the host wrote them in.
  const keys = [...new Set([...Object.keys(telemetry.window7), ...Object.keys(telemetry.window30)])].sort()
  const cell = (value: number | undefined) => value === undefined ? t('empty') : String(value)
  return <Section title={t('maintenanceTelemetry')} hint={t('maintenanceTelemetryHint')}>
    {keys.length ? <table className="dt-table">
      <thead><tr>
        <th>{t('maintenanceMetric')}</th><th>{t('maintenanceWindow7')}</th><th>{t('maintenanceWindow30')}</th>
      </tr></thead>
      <tbody>{keys.map(key => <tr key={key}>
        <td className="dt-mono">{key}</td><td>{cell(telemetry.window7[key])}</td><td>{cell(telemetry.window30[key])}</td>
      </tr>)}</tbody>
    </table> : <Hint>{t('maintenanceTelemetryEmpty')}</Hint>}
  </Section>
}

function MaintenanceTickets({ tickets, reload, onMore }: {
  tickets: MaintenanceView['tickets']; reload: () => Promise<void>; onMore: () => void
}) {
  const { t } = usePanel()
  return <Section title={t('maintenanceTickets')} count={tickets.total}>
    {tickets.items.length ? <ul className="dt-list">{tickets.items.map(ticket => <TicketLine key={ticket.id} ticket={ticket}
      openPage="maintenance" onChanged={reload} />)}</ul> : <Hint>{t('maintenanceTicketsEmpty')}</Hint>}
    {tickets.next_offset != null && <LoadMore onMore={onMore} />}
  </Section>
}

/** 一条结构化减负目标的展示文本：指标 · 现值 → 目标 · 减负量（中文单位）。 */
const savingText = (t: T, savings: NonNullable<MaintenanceProposal['savings']>): string =>
  [savings.metric, `${savings.from} → ${savings.to}`,
    t('maintenanceSavingsAmount', { amount: savings.amount, unit: t(`maintenanceSavingKind.${savings.kind}`) })]
    .filter((part): part is string => part !== undefined && part !== '').join(' · ')

/** 一条结案依据的展示文本：依据来源 · 复核实测/说明 · 净删行（有则写）。 */
const closureText = (t: T, closure: NonNullable<MaintenanceProposal['closure']>): string =>
  [t(`maintenanceClosureBasis.${closure.basis}`), closure.note,
    ...closure.prunedLines === undefined ? [] : [t('maintenanceClosurePruned', { lines: closure.prunedLines })]].join(' · ')

/** 清理契约的展示文本：兼容旧字符串与 Phase 2 对象。 */
const cleanupText = (cleanup: NonNullable<MaintenanceProposal['cleanup']>): string => {
  if (typeof cleanup === 'string') return cleanup
  const targets = cleanup.removeTargets.length ? cleanup.removeTargets.join(', ') : '[]'
  return [`replaces=${cleanup.replaces}`, `removeTargets=${targets}`, ...cleanup.rationale ? [`rationale=${cleanup.rationale}`] : []].join(' · ')
}

function ProposalCard({ proposal, reload }: { proposal: MaintenanceProposal; reload: () => Promise<void> }) {
  const { t, call } = usePanel()
  const dispatch = useAction(() => call('POST maintenance/proposals/:id/dispatch', { id: proposal.proposalId }), { reload })
  const dismiss = useAction(() => call('POST maintenance/proposals/:id/dismiss', { id: proposal.proposalId }), { reload })
  // A terminal verdict is the last word on a proposal; only a proposal still being decided takes actions.
  const settled = SETTLED_PROPOSAL.has(proposal.status)
  // Its ticket already completed, but the observation window is still running: the card says so instead of reading as done.
  const observing = (proposal.status === 'sent' || proposal.status === 'accepted') && proposal.ticketOutcome === 'completed'
  // 新增的轴、类型、组件、减负目标与结案依据都是可选字段：老记录缺哪个就省哪行，不补默认值。
  const rows: [string, ReactNode][] = [
    [t('maintenanceHypothesis'), proposal.hypothesis], [t('maintenanceEvidence'), proposal.evidence],
    [t('maintenanceExpectedDelta'), proposal.expectedDelta],
    ...proposal.priorityScore === undefined ? [] : [[t('maintenancePriority'),
      <span className="dt-mono">{String(proposal.priorityScore)}</span>] as [string, ReactNode]],
    ...proposal.proposalKind === undefined ? [] : [[t('maintenanceProposalKind'),
      `${t(`maintenanceProposalKind.${proposal.proposalKind}`)}（${proposal.proposalKind}）`] as [string, ReactNode]],
    ...proposal.targetComponent === undefined ? [] : [[t('maintenanceTargetComponent'),
      <span className="dt-mono">{proposal.targetComponent}</span>] as [string, ReactNode]],
    ...proposal.repoClass === undefined ? [] : [[t('maintenanceRepoClass'),
      `${t(`maintenanceRepoClass.${proposal.repoClass}`)}（${proposal.repoClass}）`] as [string, ReactNode]],
    ...proposal.savings === undefined ? [] : [[t('maintenanceSavings'),
      <span className="dt-mono">{savingText(t, proposal.savings)}</span>] as [string, ReactNode]],
    ...proposal.source === undefined ? [] : [[t('maintenanceSource'),
      <span className="dt-mono">{proposal.source}</span>] as [string, ReactNode]],
    ...proposal.cleanup === undefined ? [] : [[t('maintenanceCleanup'), cleanupText(proposal.cleanup)] as [string, ReactNode]],
    ...proposal.closure === undefined ? [] : [[t('maintenanceClosure'), closureText(t, proposal.closure)] as [string, ReactNode]],
    ...proposal.settledReason === undefined ? [] : [[t('maintenanceSettledReason'),
      <span className="dt-mono">{proposal.settledReason}</span>] as [string, ReactNode]],
  ]
  return <li className="dt-card">
    <div className="dt-card-head">
      <div className="dt-row-main">
        <div className="dt-row-title">
          <span className="dt-card-title dt-mono">{proposal.target}</span>
          <Tag tone={STATUS_TONE[proposal.status]}>{t(`maintenanceProposalStatus.${proposal.status}`)}</Tag>
          {proposal.withdrawn && <Tag tone="neutral">{t('maintenanceProposalWithdrawn')}</Tag>}
          {proposal.overruled && <Tag tone="warning">{t('maintenanceProposalOverruled', { status: t(`maintenanceProposalStatus.${proposal.overruled.status}`) })}</Tag>}
          <Tag tone={proposal.risk === 'high' ? 'danger' : 'neutral'}>{t(`maintenanceRisk.${proposal.risk}`)}</Tag>
          {proposal.priorityScore !== undefined && <span className="dt-hint" aria-label={t('maintenancePriority')}>{`P${proposal.priorityScore}`}</span>}
        </div>
      </div>
    </div>
    {observing && <ObservingNote since={proposal.appliedAt} until={proposal.windowEnd} />}
    <KeyValues rows={rows} />
    {!settled && <div className="dt-actions">
      {proposal.status === 'draft' && <Button variant="outline" size="sm" icon={<Icon name="pull" size={14} />}
        disabled={dispatch.busy} onClick={() => { void dispatch.run() }}>{t('maintenanceDispatch')}</Button>}
      <Button variant="ghost" size="sm" icon={<Icon name="dismiss" size={14} />} disabled={dismiss.busy}
        onClick={() => { void dismiss.run() }}>{t('maintenanceDismiss')}</Button>
    </div>}
  </li>
}

/** 一组提案的卡片：活跃与观察中在前，已完结折在按钮后（每组各管自己的折叠状态）。 */
function ProposalCards({ proposals, reload }: { proposals: MaintenanceProposal[]; reload: () => Promise<void> }) {
  const { t } = usePanel()
  const [historyOpen, setHistoryOpen] = useState(false)
  const active = proposals.filter(proposal => !SETTLED_PROPOSAL.has(proposal.status))
  const history = proposals.filter(proposal => SETTLED_PROPOSAL.has(proposal.status))
  return <>
    {active.length > 0 && <>
      <Hint>{t('maintenanceActiveGroup')}</Hint>
      <ul className="dt-list dt-cards">{active.map(proposal => <ProposalCard key={proposal.proposalId}
        proposal={proposal} reload={reload} />)}</ul>
    </>}
    {history.length > 0 && <>
      <Button variant="ghost" size="sm" aria-expanded={historyOpen} onClick={() => setHistoryOpen(!historyOpen)}>
        {historyOpen ? t('maintenanceHistoryHide') : t('maintenanceHistoryShow', { count: history.length })}
      </Button>
      {historyOpen && <ul className="dt-list dt-cards">{history.map(proposal => <ProposalCard key={proposal.proposalId}
        proposal={proposal} reload={reload} />)}</ul>}
    </>}
  </>
}

/**
 * The proposal list grouped by the four stable axes (their order mirrors the server's `MAINTENANCE_AXES`): each group
 * shows its axis name and key, and the proposals of that axis keep the active/observing-first, history-folded layout.
 * A proposal without an axis (a record written before the axes existed) lands in the unclassified group, never dropped.
 */
function Proposals({ proposals, reload }: { proposals: MaintenanceProposal[]; reload: () => Promise<void> }) {
  const { t } = usePanel()
  const groups: { axis?: AxisKey; items: MaintenanceProposal[] }[] = [
    ...AXIS_ORDER.map(axis => ({ axis, items: proposals.filter(proposal => proposal.axis === axis) })),
    { items: proposals.filter(proposal => proposal.axis === undefined) },
  ]
  const shown = groups.filter(group => group.items.length > 0)
  return <Section title={t('maintenanceProposals')} count={proposals.length}>
    {!proposals.length && <Hint>{t('maintenanceProposalsEmpty')}</Hint>}
    {shown.map(group => <div key={group.axis ?? 'unclassified'}>
      <div className="dt-subhead">
        <h3 className="dt-section-title">{group.axis === undefined ? t('maintenanceAxisUnclassified') : t(`maintenanceAxis.${group.axis}`)}</h3>
        {group.axis !== undefined && <span className="dt-mono dt-hint">{group.axis}</span>}
        <span className="dt-count">{group.items.length}</span>
      </div>
      <ProposalCards proposals={group.items} reload={reload} />
    </div>)}
  </Section>
}

/**
 * 四主轴罗盘：每个轴一张卡，读服务端 `data.axes` 投影（轴键、提案数、未结数、已验收益/退化与红线）；投影缺失时
 * 按提案的 `axis` 就地兜底聚合，连提案都没有时四张零值卡照常给出顺序，绝不崩。
 */
function AxisCompass({ axes, proposals }: { axes?: AxisView[]; proposals: MaintenanceProposal[] }) {
  const { t } = usePanel()
  const derived: AxisView[] = AXIS_ORDER.map(axis => {
    const mine = proposals.filter(proposal => proposal.axis === axis)
    const open = mine.filter(proposal => !SETTLED_PROPOSAL.has(proposal.status))
    return { axis, proposals: mine.length, open: open.length,
      verifiedGain: mine.filter(proposal => proposal.status === 'verified_gain').length,
      verifiedRegress: mine.filter(proposal => proposal.status === 'verified_regress').length,
      redLines: [...open].sort((left, right) => (right.priorityScore ?? 0) - (left.priorityScore ?? 0))
        .slice(0, 5).map(proposal => ({ fingerprint: proposal.fingerprint,
          ...proposal.priorityScore === undefined ? {} : { priorityScore: proposal.priorityScore },
          ...proposal.targetComponent === undefined ? {} : { targetComponent: proposal.targetComponent }, risk: proposal.risk })) }
  })
  const shown = axes?.length ? [...axes].sort((left, right) => AXIS_ORDER.indexOf(left.axis) - AXIS_ORDER.indexOf(right.axis)) : derived
  return <Section title={t('maintenanceAxes')} hint={t('maintenanceAxesHint')}>
    <ul className="dt-list">{shown.map(item => <li key={item.axis} className="dt-row">
      <div className="dt-row-main">
        <div className="dt-row-title">
          <span className="dt-card-title">{t(`maintenanceAxis.${item.axis}`)}</span>
          <Tag tone="quiet">{item.axis}</Tag>
          <Tag tone={item.open > 0 ? 'warning' : 'neutral'}>{t('maintenanceAxisCounts', { proposals: item.proposals, open: item.open })}</Tag>
          <Tag tone="success">{t('maintenanceAxisGain', { count: item.verifiedGain })}</Tag>
          <Tag tone={item.verifiedRegress > 0 ? 'danger' : 'neutral'}>{t('maintenanceAxisRegress', { count: item.verifiedRegress })}</Tag>
        </div>
        <div className="dt-row-meta">
          {item.redLines.length
            ? <span className="dt-mono">{t('maintenanceAxisRedLines')}：{item.redLines.map(line => line.priorityScore === undefined
              ? line.fingerprint : `${line.fingerprint}（${line.priorityScore}）`).join('、')}</span>
            : <span>{t('maintenanceAxisNoRedLines')}</span>}
        </div>
      </div>
    </li>)}</ul>
  </Section>
}

/** 组件健康概览（读 `data.components`）：总量、减法合计、Top 组件表与样例；无快照时整区不渲染。 */
function ComponentHealth({ components }: { components: ComponentsView }) {
  const { t } = usePanel()
  return <Section title={t('maintenanceComponents')} hint={t('maintenanceComponentsHint')} count={components.total}>
    <div className="dt-row-meta">
      <LabelValue label={t('maintenanceComponentsTotal')} value={String(components.total)} />
      <LabelValue label={t('maintenanceDeadExports')} value={String(components.deadExports)} />
      <LabelValue label={t('maintenanceOrphanFiles')} value={String(components.orphanFiles)} />
      {components.unusedBundles !== undefined && <LabelValue label={t('maintenanceUnusedBundles')} value={String(components.unusedBundles)} />}
      {components.netLineDelta !== undefined && <LabelValue label={t('maintenanceNetLineDelta')} value={String(components.netLineDelta)} />}
      {components.truncated && <Tag tone="warning">{t('maintenanceTruncated')}</Tag>}
    </div>
    {components.items.length ? <table className="dt-table">
      <thead><tr>
        <th>{t('maintenanceComponentName')}</th><th>{t('maintenanceRepoClass')}</th><th>{t('maintenanceComponentFiles')}</th>
        <th>{t('maintenanceComponentLines')}</th><th>{t('maintenanceMaxModuleLines')}</th>
        <th>{t('maintenanceDeadExports')}</th><th>{t('maintenanceOrphanFiles')}</th>
      </tr></thead>
      <tbody>{components.items.map(item => <tr key={item.name}>
        <td className="dt-mono">{item.name}</td>
        <td>{t(`maintenanceRepoClass.${item.repoClass}`)}</td>
        <td>{item.files}</td><td>{item.lines}</td><td>{item.maxModuleLines}</td>
        <td>{item.deadExports}</td><td>{item.orphanFiles}</td>
      </tr>)}</tbody>
    </table> : <Hint>{t('maintenanceComponentsEmpty')}</Hint>}
    {components.deadExportSamples?.length ? <KeyValues rows={[[t('maintenanceDeadExportSamples'),
      <span className="dt-mono">{components.deadExportSamples.map(sample => `${sample.file}:${sample.symbol}`).join('、')}</span>]]} /> : null}
    {components.orphanFileSamples?.length ? <KeyValues rows={[[t('maintenanceOrphanFileSamples'),
      <span className="dt-mono">{components.orphanFileSamples.join('、')}</span>]]} /> : null}
    {components.unusedBundleSamples?.length ? <KeyValues rows={[[t('maintenanceUnusedBundleSamples'),
      <span className="dt-mono">{components.unusedBundleSamples.join('、')}</span>]]} /> : null}
  </Section>
}

/** 静态上下文冷面（读 `data.surface`）：窗口天数、注入总数与零调用 Top 名单；无记录时整区不渲染。 */
function SurfaceCold({ surface }: { surface: SurfaceView }) {
  const { t } = usePanel()
  return <Section title={t('maintenanceSurface')} hint={t('maintenanceSurfaceHint')}>
    <div className="dt-row-meta">
      <LabelValue label={t('maintenanceSurfaceWindow')} value={t('maintenanceSurfaceWindowDays', { days: surface.windowDays })} />
      <LabelValue label={t('maintenanceSurfaceTools')} value={String(surface.tools)} />
      <LabelValue label={t('maintenanceSurfaceSkills')} value={String(surface.skills)} />
    </div>
    <KeyValues rows={[
      [t('maintenanceZeroCallTools'), surface.zeroCallTools.length
        ? <span className="dt-mono">{surface.zeroCallTools.join('、')}</span> : t('empty')],
      [t('maintenanceZeroCallSkills'), surface.zeroCallSkills.length
        ? <span className="dt-mono">{surface.zeroCallSkills.join('、')}</span> : t('empty')],
    ]} />
  </Section>
}

/** 一行摘要：多行原文压成一行，过长时截断；完整原文留在展开区。 */
function oneLine(text: string, max = 120): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

/**
 * 一件契约：摘要、类型、状态与元信息，展开区放去重键、一手证据、可选方案、草案路径与完整的裁决原文。
 * 唯一的按钮是展开：这里没有任何能迁移、裁决或写入契约的操作。
 */
function ContractLine({ contract }: { contract: ContractEnvelopeView }) {
  const { t } = usePanel()
  const [open, setOpen] = useState(false)
  const resolution = contract.resolution
  const rows: [string, ReactNode][] = [
    [t('maintenanceContractDedupe'), <span className="dt-mono">{contract.dedupeKey}</span>],
    [t('maintenanceEvidence'), <ClampText text={contract.facts} />],
    ...contract.options?.length ? [[t('maintenanceContractOptions'),
      <ul className="dt-plain-list">{contract.options.map((option, index) => <li key={index}>{option}</li>)}</ul>] as [string, ReactNode]] : [],
    ...contract.proposedSpecPath ? [[t('maintenanceContractSpecPath'),
      <span className="dt-mono">{contract.proposedSpecPath}</span>] as [string, ReactNode]] : [],
    ...resolution ? [[t('maintenanceContractInstruction'), <ClampText text={resolution.instruction} />] as [string, ReactNode],
      ...resolution.specPath ? [[t('maintenanceContractSpecPathResolved'),
        <span className="dt-mono">{resolution.specPath}</span>] as [string, ReactNode]] : []] : [],
  ]
  return <li className="dt-row">
    <div className="dt-row-main">
      <div className="dt-row-title">
        <Tag tone={CONTRACT_KIND_TONE[contract.kind]}>{t(`maintenanceContractKind.${contract.kind}`)}</Tag>
        <Tag tone={CONTRACT_STATUS_TONE[contract.status]}>{t(`maintenanceContractStatus.${contract.status}`)}</Tag>
        <span>{contract.summary}</span>
      </div>
      <div className="dt-row-meta">
        <span className="dt-mono">{contract.id}</span>
        {contract.sourceTicketId && <LabelValue label={t('maintenanceContractSource')}
          value={<span className="dt-mono">{contract.sourceTicketId}</span>} />}
        {contract.assessmentId && <LabelValue label={t('maintenanceContractAssessment')}
          value={<span className="dt-mono">{contract.assessmentId}</span>} />}
        <LabelValue label={t('maintenanceContractCreatedAt')} value={<When at={contract.createdAt} />} />
        {contract.answeredAt && <LabelValue label={t('maintenanceContractAnsweredAt')} value={<When at={contract.answeredAt} />} />}
        {resolution && <LabelValue label={t('maintenanceContractResolution')} value={<>
          <Tag tone={CONTRACT_VERDICT_TONE[resolution.verdict]}>{t(`maintenanceContractVerdict.${resolution.verdict}`)}</Tag>
          {resolution.instruction && <span> {oneLine(resolution.instruction)}</span>}
          {resolution.ownerApproved && <Tag tone="warning">{t('maintenanceContractOwnerApproved')}</Tag>}
          {resolution.resultTicketId && <span className="dt-mono"> {resolution.resultTicketId}</span>}
        </>} />}
      </div>
      <div className="dt-actions">
        <button type="button" className="dt-textlink dt-more" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? t('collapse') : t('expand')}
        </button>
      </div>
      {open && <KeyValues rows={rows} />}
    </div>
  </li>
}

/**
 * 契约信箱：后台递给前厅的契约件按状态分组（open / awaiting_owner / answered / expired / superseded），
 * 纯只读。面板不提供任何迁移、写入或裁决入口，裁决只在前厅的契约爪里发生。
 */
function ContractInbox({ inbox }: { inbox: ContractInboxView }) {
  const { t } = usePanel()
  const groups = inbox.groups.filter(group => group.items.length)
  return <Section title={t('maintenanceContracts')} count={inbox.total} hint={t('maintenanceContractsHint')}>
    {groups.length ? groups.map(group => <div key={group.status}>
      <div className="dt-subhead">
        <h3 className="dt-section-title">{t(`maintenanceContractStatus.${group.status}`)}</h3>
        <span className="dt-count">{group.items.length}</span>
      </div>
      <ul className="dt-list">{group.items.map(contract => <ContractLine key={contract.id} contract={contract} />)}</ul>
    </div>) : <Hint>{t('maintenanceContractsEmpty')}</Hint>}
    {inbox.total >= inbox.limit && <Hint>{t('maintenanceContractsMore', { count: inbox.limit })}</Hint>}
  </Section>
}

/**
 * The maintenance page: one record detail when the route names a sheet or an assessment, else the tabbed list -
 * inspections (health, cycle header, sheet flow), the maintenance Tickets, and the RSI board.
 */
export function MaintenancePage({ tab, id }: { tab: MaintenanceTab; id?: string }) {
  const { t, call, navigate } = usePanel()
  const [limit, setLimit] = useState(20)
  const { data, error, reload } = usePoll(() => call('GET maintenance', { query: { limit } }), [limit])
  const inspect = useAction(() => call('POST maintenance/inspect'), { reload })
  const evaluate = useAction(() => call('POST maintenance/evaluate'), { reload })
  if (!data) return <LoadState error={error} loading />
  const sheet = id === undefined ? undefined : (data.sheets ?? []).find(item => item.sheetId === id)
  const assessment = id === undefined ? undefined : (data.rsiBatches ?? []).find(item => item.batchId === id)
  if (id !== undefined) {
    if (sheet) return <SheetDetail sheet={sheet} tickets={data.tickets.items} />
    if (assessment) return <AssessmentDetail assessment={assessment} sheets={data.sheets ?? []} tickets={data.tickets.items} reload={reload} />
    return <><PageHead title={t('maintenanceDetailTitle')} /><Hint>{t('maintenanceDetailNotFound')}</Hint></>
  }
  return <>
    {error && <LoadState error={error} loading={false} />}
    <HealthHead inspection={data.inspection} inspect={inspect} evaluate={evaluate} />
    <div className="dt-subtabs" role="tablist" aria-label={t('maintenanceTabs')}>
      {MAINTENANCE_TABS.map(value => <button key={value} type="button" role="tab" aria-selected={value === tab} className="dt-subtab"
        onClick={() => navigate({ page: 'maintenance', query: { tab: value } }, true)}>{t(`maintenanceTab.${value}`)}</button>)}
    </div>
    {tab === 'inspect' && <>
      <CycleHead cycle={data.cycle} />
      <SheetFlow sheets={data.sheets ?? []} />
      <FastRounds rounds={data.fastRounds ?? []} />
    </>}
    {tab === 'tickets' && <MaintenanceTickets tickets={data.tickets} reload={reload} onMore={() => setLimit(limit + 20)} />}
    {tab === 'rsi' && <>
      <AxisCompass axes={data.axes} proposals={data.proposals} />
      <Assessments assessments={data.rsiBatches ?? []} />
      <Proposals proposals={data.proposals} reload={reload} />
      {data.components && <ComponentHealth components={data.components} />}
      {data.surface && <SurfaceCold surface={data.surface} />}
      <Dimensions dimensions={data.telemetry.dimensions ?? []} />
      <Telemetry telemetry={data.telemetry} />
    </>}
    {data.contracts && <ContractInbox inbox={data.contracts} />}
  </>
}
