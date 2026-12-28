/** Ticket detail page: stage and actions, Mandate details, undelivered/delivered Inputs, subscribed Threads, and Assignments. */
import { useState, type ReactNode } from 'react'
import { ApiError, usePoll, type TicketPageView } from './api.ts'
import { DisclosureRow, Dot, Icon, Tag, type IconName } from './controls.tsx'
import { decisionMark, reportDot, ticketMark } from './marks.ts'
import { usePanel } from './provider.tsx'
import { settingsRoute } from './route.ts'
import { Earlier, ThreadLine, automatedRuns } from './rows.tsx'
import { actorName, localized, readableMarkers, reasonLabel, valueLabel, when } from './text.ts'
import { ActionLink, ClampText, ConfirmButton, ExternalLink, Hint, KeyValues, LabelValue, LoadState, MarkdownLite, PageHead, Section,
  SessionButton, StageMark, When } from './widgets.tsx'

type Input = TicketPageView['inputs'][number]
function InputLine({ input, earlier = [] }: { input: Input; earlier?: { id: string; at: string; preview: string }[] }) {
  const { t, navigate } = usePanel()
  const trigger = input.kind === 'trigger' ? input.trigger : undefined
  return <li className="dt-row">
    <Dot state={input.delivered ? 'idle' : 'warning'} label={input.delivered ? t('inputDelivered') : t('inputUndelivered')} />
    <div className="dt-row-main">
      {trigger ? <div className="dt-row-title"><button type="button" className="dt-open" onClick={() => navigate({ page: 'trigger',
        id: trigger.thread, query: { trigger: trigger.id } })}>
        {actorName(t, trigger.actor)}{t('labelSeparator')}{readableMarkers(t, trigger.preview) || t('empty')}
      </button></div> : <div className="dt-row-title">{valueLabel(t, 'input', input.kind)}</div>}
      <div className="dt-row-meta">{input.kind === 'trigger' && <span>{valueLabel(t, 'input', input.kind)}</span>}<When
        at={input.at} /></div>
      {(input.kind === 'text' || input.kind === 'note') && input.text && <div className="dt-row-quote"><MarkdownLite text={input.text} /></div>}
      {trigger?.handback && <Hint>{t('inputHandedBack', { reason: trigger.handback.reason })}</Hint>}
      <Earlier items={earlier} />
    </div>
  </li>
}
function InputList({ inputs }: { inputs: Input[] }) {
  const sender = (input: Input) => input.kind === 'trigger' && input.trigger && !input.trigger.human
    ? `${input.trigger.actor.source}:${input.trigger.actor.id}` : undefined
  const shown = (input: Input) => ({ id: input.id, at: input.at, preview: input.kind === 'trigger' ? input.trigger?.preview ?? '' : '' })
  return <ul className="dt-list">{automatedRuns(inputs, sender).map(run => <InputLine key={run.item.id} input={run.item}
    earlier={run.earlier.map(shown)} />)}</ul>
}

function Details({ icon, title, open = false, children }: { icon: IconName; title: ReactNode; open?: boolean; children: ReactNode }) {
  const [shown, setShown] = useState(open)
  return <DisclosureRow icon={<Icon name={icon} />} title={title} open={shown} onToggle={() => setShown(!shown)}>
    <div className="dt-disclosure-body">{children}</div>
  </DisclosureRow>
}
function Assignments({ ticket }: { ticket: TicketPageView }) {
  const { t } = usePanel()
  const report = (state: string) => t('assignmentReportShort', { state: valueLabel(t, 'report', state) })
  return <ul className="dt-list">{ticket.assignments.slice().reverse().map((item, index) => <li key={item.id} className="dt-row">
    <Dot state={item.state === 'running' ? reportDot(item.report?.state) : 'idle'} label={valueLabel(t, 'assignment', item.state)} />
    <div className="dt-row-main">
      <div className="dt-row-title">{t('assignmentNumber', { number: ticket.assignments.length - index })}</div>
      <div className="dt-row-meta">
        {/* A running Assignment whose worker reported a non-progress state has ended its turn; show that report as its tag and end its span there. */}
        {item.turnEndedAt && item.report ? <Tag tone="neutral">{report(item.report.state)}</Tag> : <Tag tone={item.state === 'running'
          ? 'info'
          : 'neutral'}>{valueLabel(t, 'assignment', item.state)}</Tag>}
        {item.state !== 'running' && item.report && <span>{report(item.report.state)}</span>}
        <span>{t('assignmentSpan', { from: when(item.startedAt ?? item.createdAt, t('lang')), to: when(item.endedAt ?? item.turnEndedAt,
          t('lang')) || t('now') })}</span>
        {item.endedReason && <span>{reasonLabel(t, item.endedReason)}</span>}
      </div>
    </div>
    {item.ref && item.ref !== ticket.sessionId && <div className="dt-row-actions"><SessionButton variant="outline"
      sessionId={item.ref} /></div>}
  </li>)}</ul>
}
function MandateDetails({ ticket, actor }: { ticket: TicketPageView; actor: string }) {
  const { t, navigate } = usePanel()
  const { mandate, decision } = ticket
  const fact = (item: TicketPageView['basis']['facts'][number]): string => {
    if (item.name === 'legacyAuthority') return valueLabel(t, 'legacy', item.value)
    if (item.name === 'mode' || item.name === 'addressed') return valueLabel(t, item.name, item.value)
    if (item.name === 'admission') return valueLabel(t, 'admissionCell', item.value)
    if (item.name === 'rules') return item.value.map(rule => rule.name).join(t('listSeparator'))
    return item.name === 'sender' ? item.value : t('yes')
  }
  const { legacy } = ticket.basis
  // Omit `sender` when it matches `actor`, which is already shown on the status line.
  const facts = ticket.basis.facts.filter(item => !(item.name === 'sender' && item.value === actor))
  const direction = decision?.direction
  const rows: [string, ReactNode][] = decision ? [
    [t('term.trigger'), <button type="button" className="dt-trigger-link" onClick={() => navigate({ page: 'trigger', id: decision.thread,
      query: { trigger: decision.triggerIds[0] ?? '' } })}>
      <span className="dt-trigger-text">{readableMarkers(t, decision.preview) || t('empty')}</span>
      <span className="dt-row-meta"><span>{valueLabel(t, 'source', mandate.actor.source)} · {actor}</span><When at={decision.at} /></span>
    </button>],
    [t('term.decision'), <div className="dt-kv-stack">
      <span>{decisionMark(t, decision.outcome).label}</span>
      <Hint>{reasonLabel(t, decision.reason)}</Hint>
      {decision.rules.map(rule => <Hint key={rule.id}>{t(rule.matched ? 'ruleMatched' : 'ruleUnmatched', { rule: rule.name,
        reason: rule.reason })}</Hint>)}
      {direction && <Hint>{t('directionLine', { intent: t(direction.implementation_requested ? 'intentYes' : 'intentNo'),
        basis: valueLabel(t, 'targetBasis', direction.target_basis),
        design: t(direction.requires_design_decision ? 'designNeeded' : 'designNotNeeded') })} {t('directionEvidence',
          { evidence: direction.evidence })}</Hint>}
    </div>],
  ] : []
  const version = <button type="button" className="dt-textlink dt-mono" onClick={() => navigate(settingsRoute('eval',
    { version: mandate.policyVersion }))}>{mandate.policyVersion.slice(0, 8)}</button>
  // A follow-up names the Ticket whose review listed its work: the one link that opens it, next to the basis that says the same.
  const followupOf = ticket.followupOf
  return <Section title={t('mandateDetails')} icon="shield">
    <KeyValues rows={[...rows, [t('term.scope'), legacy ? t('legacyScopeShort') : mandate.scope || t('empty')],
      ...facts.map((item): [string, string] => [valueLabel(t, 'basis', item.name), fact(item)]),
      ...followupOf ? [[t('sourceTicket'), <button type="button" className="dt-textlink dt-mono"
        onClick={() => navigate({ page: 'execution', id: followupOf })}>{followupOf}</button>] as [string, ReactNode]] : [],
      ...legacy ? [] : [[t('policyVersion'), version] as [string, ReactNode]]]} />
  </Section>
}

const TASK_TONE = { open: 'quiet', doing: 'info', need: 'warning', done: 'success', failed: 'danger', retired: 'quiet' } as const
const SEAT_DOT = { idle: 'idle', busy: 'ongoing', offline: 'error' } as const
/**
 * The swarm sublayer's board for this Ticket: seats and the task each holds, the task states, and the pending approvals,
 * all read-only. A Ticket with no swarm record shows nothing; a failed side read adds no second error line to a page whose
 * own load already reports it.
 */
function SwarmSection({ id }: { id: string }) {
  const { t, call } = usePanel()
  const { data, error } = usePoll(() => call('GET tickets/:id/swarm', { id }), [id])
  if (!data || error || !data.events) return null
  const shown = data.tasks.counts.filter(item => item.count > 0)
  const states = data.tasks.counts.map(item => `${t(`swarmTask.${item.state}`)} ${item.count}`).join(t('listSeparator'))
  return <Section title={t('swarmBoard')} count={data.tasks.total || undefined} icon="review">
    <div className="dt-row-meta">
      <LabelValue label={t('swarmHead')} value={<span className="dt-mono" title={data.head ?? undefined}>{data.head?.slice(-12)
        ?? t('empty')}</span>} />
      <LabelValue label={t('swarmWakes')} value={data.wakes} />
      {data.paused && <Tag tone="warning">{t('swarmPaused')}</Tag>}
    </div>
    {data.tasks.total > 0 && <>
      <div className="dt-swarm-bar" role="img" aria-label={states}>
        {shown.map(item => <span key={item.state} data-state={item.state} style={{ flexGrow: item.count, flexBasis: 0 }} />)}
      </div>
      <div className="dt-swarm-states">{shown.map(item => <Tag key={item.state} tone={TASK_TONE[item.state]}>
        {t(`swarmTask.${item.state}`)} {item.count}</Tag>)}</div>
    </>}
    {data.seats.length > 0 && <ul className="dt-list">{data.seats.map(seat => <li key={seat.seatId} className="dt-row">
      <Dot state={SEAT_DOT[seat.state]} label={t(`swarmSeat.${seat.state}`)} />
      <div className="dt-row-main">
        <div className="dt-row-title"><span className="dt-mono">{seat.seatId}</span>
          <Tag tone="quiet">{t(`swarmRole.${seat.role}`)}</Tag>
          {seat.workspace === 'worktree' && <Tag tone="outline">{t('swarmWorktree')}</Tag>}
        </div>
        <div className="dt-row-meta">{seat.held ? <>
          <span>{t('swarmHolding')}</span><span className="dt-mono">{seat.held.taskId}</span><span>{seat.held.title}</span>
          <Tag tone={TASK_TONE[seat.held.state]}>{t(`swarmTask.${seat.held.state}`)}</Tag>
        </> : <span>{t('swarmNoHeld')}</span>}</div>
      </div>
    </li>)}</ul>}
    {data.approvals.length > 0 && <>
      <div className="dt-row-meta">{t('swarmApprovals')}</div>
      <ul className="dt-plain-list">{data.approvals.map(item => <li key={item.approvalId}>
        <Tag tone={item.tier === 'owner' ? 'danger' : 'warning'}>{t(`swarmTier.${item.tier}`)}</Tag>{' '}
        <span className="dt-mono">{item.approvalId}</span> · {item.action}
      </li>)}</ul>
    </>}
  </Section>
}

function holdInterval(ms: number): string {
  if (ms >= 3_600_000) {
    const hours = ms / 3_600_000
    return `${Number.isInteger(hours) ? hours : hours.toFixed(1)}h`
  }
  if (ms >= 60_000) return `${Math.round(ms / 60_000)}m`
  return `${Math.round(ms / 1000)}s`
}

export function TicketPage({ id }: { id: string }) {
  const { t, call } = usePanel()
  const { data, error, reload } = usePoll(() => call('GET tickets/:id', { id }), [id])
  const after = async (request: Promise<unknown>) => { await request; await reload() }
  if (!data) return <><PageHead
    title={t('term.ticket')} />{error instanceof ApiError && error.missing ? <Hint>{t('ticketNotFound')}</Hint> : <LoadState
      error={error} loading />}</>
  const status = ticketMark(t, data)
  const actor = actorName(t, data.mandate.actor)
  const { legacy } = data.basis
  const undelivered = data.inputs.filter(input => !input.delivered)
  const failedText = /^(?:\w+Error|Error)\b[:：]/.test(data.summary)
  // Assignments are stored oldest first (`Ticket.assignments`), so the last one with a report is the newest: it says whether
  // the halt was a blocked one or a failure.
  const failed = [...data.assignments].reverse().find(item => item.report)?.report?.state === 'failed'
  const opening = data.threads.find(thread => thread.url)
  const ended = data.ended && (() => {
    const outcome = valueLabel(t, 'outcome', data.ended.outcome), reason = reasonLabel(t, data.ended.reason), time = when(data.ended.at,
      t('lang'))
    return reason ? t('endedAt', { time, outcome, reason }) : t('endedAtShort', { time, outcome })
  })()
  // The repair record of a maintenance Ticket, projected by `ticketLine` from `Ticket.maintenance` itself.
  const maintenance = data.maintenance
  return <>
    <PageHead title={data.title}>
      {opening?.url && <ActionLink href={opening.url}>{t('openThread', { source: valueLabel(t, 'source', opening.source) })}</ActionLink>}
      {data.actions.retry && <ConfirmButton variant="outline" icon="refresh" label={t('retry')} title={t('retryTitle')}
        message={t('retryConfirm', { title: data.title })}
        onConfirm={() => after(call('POST tickets/:id/retry', { id }))} />}
      {data.sessionId && <SessionButton variant="outline" sessionId={data.sessionId} />}
    </PageHead>
    {error && <LoadState error={error} loading={false} />}
    <div className="dt-row-meta dt-status-line">
      <StageMark state={status.dot} icon={status.icon} label={status.label} />
      <LabelValue label={t('ticketMandateLabel')} value={valueLabel(t, 'strength', data.mandate.strength)} />
      <LabelValue label={t('ticketActorLabel')} value={`${valueLabel(t, 'source', data.mandate.actor.source)} · ${actor}`} />
      <LabelValue label={t('ticketUpdatedLabel')} value={when(data.updatedAt, t('lang'))} />
    </div>
    {/* 挂起的工单在状态行下给出 review 原因与自动排期信息，让主人一眼看见何时会再次复查；没有 hold 字段时退回原来那一句。 */}
    {data.stage === 'idle' && data.action === 'hold' && (data.hold ? <div className="dt-banner">
      <div className="dt-row-meta">
        {data.hold.kind && <LabelValue label={t('holdKindLabel')} value={valueLabel(t, 'holdKind', data.hold.kind)} />}
        {data.hold.nextCheckAt && <LabelValue label={t('holdNextCheckAt')} value={when(data.hold.nextCheckAt, t('lang'))} />}
        {data.hold.wakeAt && <LabelValue label={t('holdWakeAt')} value={when(data.hold.wakeAt, t('lang'))} />}
        {(data.hold.kind === 'waiting_tickets' || data.hold.watchTickets.length > 0) && <LabelValue label={t('holdWatchTickets')}
          value={data.hold.watchTickets.length > 0 ? data.hold.watchTickets.join(t('listSeparator')) : t('empty')} />}
        {data.hold.lastCheckedAt && <LabelValue label={t('holdLastCheckedAt')} value={when(data.hold.lastCheckedAt, t('lang'))} />}
        {data.hold.recheckEveryMs != null && <LabelValue label={t('holdRecheckEvery')} value={holdInterval(data.hold.recheckEveryMs)} />}
      </div>
      <Hint>{readableMarkers(t, data.hold.reason)}</Hint>
    </div> : data.note && <Hint>{readableMarkers(t, data.note.text)}</Hint>)}
    {ended && <Hint>{ended}</Hint>}
    {data.attention && <div className="dt-banner"><span className="dt-banner-label">{t('attentionPrefix')}</span><MarkdownLite
      text={data.attention.question} />
      {data.reply && (data.reply.sessionId
        ? <div className="dt-banner-actions"><SessionButton variant="outline" sessionId={data.reply.sessionId}
          label={t('answerIn', { source: valueLabel(t, 'source', data.reply.source) })} /></div>
        : data.reply.url ? <div className="dt-banner-actions">
          <ActionLink href={data.reply.url} icon="message">{t('answerIn', { source: valueLabel(t, 'source', data.reply.source) })}</ActionLink>
        </div> : null)}</div>}
    {/* Ordinary progress stays in the Session/Channels; only a report that halted work (blocked/failed) is shown here. */}
    {data.actions.retry && data.summary && <p className={`dt-banner${failed ? ' dt-danger' : ''}${failedText ? ' dt-mono' : ''}`}>
      <span className="dt-banner-label">{t(failed ? 'failedPrefix' : 'blockedPrefix')}</span>{data.summary}
    </p>}
    {data.deliveryError && <p className="dt-banner dt-danger dt-mono">
      <span className="dt-banner-label">{t('deliveryFailedPrefix')}</span>{data.deliveryError}
    </p>}
    {maintenance && <Section title={t('maintenanceRecord')} icon="alert">
      <KeyValues rows={[
        [t('maintenanceErrorCode'), <span className="dt-mono">{maintenance.problem.code}</span>],
        [t('maintenanceProblemDetail'), <ClampText text={maintenance.problem.detail} />],
        [t('maintenanceOccurrences'), String(maintenance.occurrences)],
        [t('maintenanceOpenedAt'), <When at={maintenance.at} />],
        ...maintenance.closed ? [[t('maintenanceClosedAt'), <When at={maintenance.closed.at} />] as [string, ReactNode],
          [t('maintenanceRecheck'), <ClampText text={maintenance.closed.recheck} />] as [string, ReactNode]] : [],
      ]} />
    </Section>}
    <MandateDetails ticket={data} actor={actor} />
    <SwarmSection id={id} />
    {undelivered.length > 0 && <Section title={t('undeliveredInputs')} count={undelivered.length}>
      <Hint>{data.deliveryError ? t('inputRetryHint') : data.paused ? t('inputPausedHint') : t('inputWaitingHint')}</Hint>
      <InputList inputs={undelivered} />
    </Section>}
    {data.threads.length > 0 && <Section title={t('subscribedThreads')} count={data.threads.length}>
      <ul className="dt-list">{data.threads.map(thread => <ThreadLine key={thread.key} thread={thread} ticketId={data.id}
        context={thread.context} />)}</ul>
    </Section>}
    <div className="dt-details">
      {/* A single Assignment adds nothing beyond the status line; list Assignments only once work has been resumed or handed over. */}
      {data.assignments.length > 1 && <Details icon="queue" title={`${t('term.assignment')} · ${data.assignments.length}`} open><Assignments
        ticket={data} /></Details>}
      {data.environment.length > 0 && <Details icon="settings" title={t('term.environment')}>
        <table className="dt-table"><tbody>{data.environment.map(variable => <tr key={variable.key} title={localized(t,
          variable.description)}>
          <td className="dt-mono">{variable.key}</td><td className="dt-mono">{variable.value || <span
            className="dt-hint">{t('empty')}</span>}</td>
        </tr>)}</tbody></table>
      </Details>}
      <Details icon="message" title={t('term.channel')}>
        <ul className="dt-plain-list">{data.channels.map((item, index) => item.sessionId ? <li key={index}>
          <SessionButton variant="outline" sessionId={item.sessionId} label={localized(t, item.label)} />
        </li> : item.url ? <li key={index}>
          <ExternalLink href={item.url} icon={item.source === 'github' ? 'pull' : 'message'}>{localized(t, item.label)}</ExternalLink>
        </li> : null)}</ul>
      </Details>
      {data.inputs.length > undelivered.length && <Details icon="inbox" title={t('deliveredInputs',
        { count: data.inputs.length - undelivered.length })}>
        <InputList inputs={data.inputs.filter(input => input.delivered)} />
      </Details>}
      <Details icon="hash" title={t('identifiers')}>
        <KeyValues rows={[[t('ticketId'), <span className="dt-mono">{data.id}</span>], [t('executionDirectory'), <span
          className="dt-mono">{data.directory ?? t('empty')}</span>],
          ...legacy && data.mandate.scope ? [[t('legacyAssignment'), <span
            className="dt-mono dt-clamp">{data.mandate.scope}</span>] as [string, ReactNode]] : []]} />
      </Details>
    </div>
    {data.actions.stop && <div className="dt-danger-zone">
      <span className="dt-hint">{t('stopHint')}</span>
      <ConfirmButton variant="outline" label={t('stop')} title={t('stopConfirmTitle')} message={t('stopConfirm', { title: data.title })}
        onConfirm={() => after(call('POST tickets/:id/stop', { id }))} />
    </div>}
  </>
}
