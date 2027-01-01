// @vitest-environment jsdom
// The Maintenance page: health header and actions, the cycle header, the fast channel projection, the inspection
// sheet flow, maintenance Tickets, RSI telemetry, assessments and proposals, and the unified detail pages of sheets
// and assessments.
import { act } from 'react'
import { expect, it } from 'vitest'
import type { MaintenanceBatchPath, MaintenanceCycle, MaintenanceFinding, MaintenanceProposal, MaintenanceRsiBatch,
  MaintenanceSeverity, MaintenanceSheet, MaintenanceTelemetry, MaintenanceView } from '../src/client/api.ts'
import { zh } from '../src/client/locales.ts'
import { countdown, duration } from '../src/client/maintenance.tsx'
import { parseRoute } from '../src/client/route.ts'
import { MAINTENANCE_AXES, telemetryView } from '../src/app/views/maintenance.ts'
import { SEVERITY_RANK } from '../src/maintenance/summary.ts'
import { METRICS } from '../src/maintenance/telemetry.ts'
import { usePanel, mount, remount, all, find, click, at, text, settle } from './fixtures/panel.tsx'
import { server, ticketSummary } from './fixtures/panel-server.ts'

usePanel()

const finding = (overrides: Partial<MaintenanceFinding> = {}): MaintenanceFinding => ({ probeId: 'config.lib-ledger', category: 'config',
  severity: 'ok', code: 'maintenance.probe.config.lib-ledger.ok', summary: 'lib matches the deployment ledger',
  evidence: '/srv/lib hash abc123 → ledger abc123', fingerprint: 'fp-1', checkedAt: '2026-12-19T00:00:00Z', ...overrides })
const proposal = (overrides: Partial<MaintenanceProposal> = {}): MaintenanceProposal => ({ proposalId: 'p1', fingerprint: 'fp-1',
  target: 'src/app/passes.ts', hypothesis: 'the pass runs too often', evidence: 'triggers 10 → 30', expectedDelta: 'triggers per pass down',
  risk: 'low', status: 'draft', baselineMetrics: { triggers: 10 }, createdAt: '2026-12-19T00:00:00Z', ...overrides })
const path = (overrides: Partial<MaintenanceBatchPath> = {}): MaintenanceBatchPath => ({ fingerprint: 'tax:pressure:worker',
  area: 'tax', symptom: 'worker prefix is near its ceiling', evidence: 'tax.workerChars=14990 / 15000',
  suggestedPath: 'prompts/work.md', severity: 'warn', occurrences: 3, sheets: ['insp-01', 'insp-02'],
  baselineMetrics: { 'tax.workerChars': 14990 }, trend: 'rising', ...overrides })
const sheet = (overrides: Partial<MaintenanceSheet> = {}): MaintenanceSheet => ({ sheetId: 'insp-20261219-1800', seq: 1,
  startedAt: '2026-12-19T18:00:00+08:00', finishedAt: '2026-12-19T18:00:01+08:00', durationMs: 1200, trigger: 'scheduled',
  health: 'warn', status: 'repair_dispatched', archivedAt: '2026-12-19T18:00:01+08:00',
  stallCheck: { scanned: 4, holds: 2, stuck: 1, woken: ['t1'], repairs: ['m1'],
    unresolved: [{ fingerprint: 'fp-hold', probeId: 'session.dead-hold', summary: 'hold t2 waits on ended t3' }] },
  findings: [], optimizationPaths: [path(), path({ fingerprint: 'review:returns' })], rsiBatchId: null, errors: [], ...overrides })
const cycle = (overrides: Partial<MaintenanceCycle> = {}): MaintenanceCycle => ({ lastRunAt: '2026-12-19T17:30:00+08:00',
  nextRunAt: new Date(Date.now() + 90_000).toISOString(), pending: 14, batchSize: 24, archived: 3,
  nextMergeAt: new Date(Date.now() + 90 * 60_000).toISOString(), activeBatchId: 'rsi-20261219-1800-1', ...overrides })
const batch = (overrides: Partial<MaintenanceRsiBatch> = {}): MaintenanceRsiBatch => ({ batchId: 'rsi-20261219-1800-1', seq: 1,
  at: '2026-12-19T18:00:00+08:00', status: 'dispatched',
  sheetIds: Array.from({ length: 24 }, (_, index) => `insp-${String(index + 1).padStart(2, '0')}`),
  paths: [path()], baselineMetrics: { 'tax.workerChars': 14990 }, expectedDelta: 'tax.workerChars 下降', risk: 'low',
  proposalId: 'rsi-assessment:rsi-20261219-1800-1@2026-12-19T18:00:00+08:00', ticketId: 't9',
  postMetrics: { 'tax.workerChars': 14000 }, deliveredAt: '2026-12-19T18:00:05+08:00', ...overrides })
const telemetry = (overrides: Partial<MaintenanceTelemetry> = {}): MaintenanceTelemetry =>
  ({ days: [], window7: {}, window30: {}, dimensions: [], ...overrides })
type MaintenanceFastRound = NonNullable<MaintenanceView['fastRounds']>[number]
const fastRound = (overrides: Partial<MaintenanceFastRound> = {}): MaintenanceFastRound => ({
  at: '2026-12-19T16:00:00+08:00', reasons: ['ticket-ended'], findings: [], findingsMore: 0,
  repair: { requested: 0, woken: 0, closed: 0, recheck: 0 }, ...overrides })
const maintenance = (overrides: Partial<MaintenanceView> = {}): MaintenanceView => ({ inspection: { at: '2026-12-19T00:00:00Z',
  health: 'ok', findings: [], nextAt: '2026-12-19T00:30:00Z' }, tickets: { items: [], total: 0, next_offset: null },
  telemetry: telemetry(), proposals: [], ...overrides })
type ContractInbox = NonNullable<MaintenanceView['contracts']>
type ContractEnvelope = ContractInbox['groups'][number]['items'][number]
const contract = (overrides: Partial<ContractEnvelope> = {}): ContractEnvelope => ({ id: 'contract:a', dedupeKey: 'a',
  kind: 'attention', status: 'open', summary: '工单 t1 复核卡住', facts: 't1 → blocked: 需要设计稿',
  createdAt: '2026-12-23T00:00:00.000Z', ...overrides })
/** The inbox as the server groups it: five status groups in lifecycle order, each holding its own envelopes. */
const inbox = (items: ContractEnvelope[], overrides: Partial<ContractInbox> = {}): ContractInbox => ({ groups:
  (['open', 'awaiting_owner', 'answered', 'expired', 'superseded'] as ContractEnvelope['status'][])
    .map(status => ({ status, items: items.filter(item => item.status === status) })), total: items.length, limit: 50, ...overrides })
const storedRoute = () => (JSON.parse(sessionStorage.getItem('dsh-superagent/route') ?? 'null') as { route?: unknown } | null)?.route

it('shows the health header, the sheet flow and the maintenance Tickets, and the RSI board by tab', async () => {
  server.maintenance = maintenance({
    inspection: { at: '2026-12-19T00:00:00Z', health: 'warn', nextAt: '2026-12-19T00:30:00Z', findings: [
      finding({ probeId: 'flow.tail-backlog', category: 'flow', severity: 'ok', summary: 'tail pool is small', evidence: 'tail 0 < 10' }),
      finding({ probeId: 'config.lib-ledger', category: 'config', severity: 'mismatch', summary: 'lib differs from the ledger',
        evidence: '/srv/lib hash abc123 → ledger def456' }),
    ] },
    sheets: [sheet({ sheetId: 'insp-20261219-1800', findings: [
      finding({ probeId: 'flow.tail-backlog', category: 'flow', severity: 'ok', summary: 'tail pool is small', evidence: 'tail 0 < 10' }),
      finding({ probeId: 'config.lib-ledger', category: 'config', severity: 'mismatch', summary: 'lib differs from the ledger',
        evidence: '/srv/lib hash abc123 → ledger def456' }),
      finding({ probeId: 'channel.outbox', category: 'channel', severity: 'warn', summary: 'outbox retries',
        evidence: 'outbox 3 retries at 2026-12-19T00:00:00Z' }),
    ] })],
    tickets: { items: [ticketSummary({ id: 'm1', title: '维修：通道双发' }, { stage: 'maintenance' })], total: 1, next_offset: null },
    telemetry: telemetry({ days: [{ date: '2026-12-18', metrics: { triggers: 4 } }], window7: { triggers: 10, accepts: 2 },
      window30: { accepts: 5, triggers: 40 } }),
    proposals: [proposal()],
  })
  at({ page: 'maintenance' })
  await mount()
  // Block 1: the health header names the overall state, the last and next inspection, and both actions.
  expect(document.querySelector('.dt-status-line')?.textContent).toContain(zh['maintenanceHealth.warn'])
  expect(document.querySelector('.dt-status-line')?.textContent).toContain(zh.maintenanceLastInspection)
  expect(text()).toContain(zh.maintenanceInspectNow)
  expect(text()).toContain(zh.maintenanceEvaluate)
  // Block 2: the sheet flow is a Ticket row - stage mark, readable title, one meta line, the action slot - and the
  // machine id is never the title.
  const row = document.querySelector('.dt-list .dt-ticket')!
  expect(row.querySelector('.dt-ticket-stage .dt-stage')).not.toBeNull()
  expect(row.querySelector('.dt-ticket-body > .dt-row-title > .dt-open')).not.toBeNull()
  expect(row.querySelector('.dt-ticket-body > .dt-ticket-meta')).not.toBeNull()
  expect(row.querySelector('.dt-ticket-body > .dt-ticket-actions')).not.toBeNull()
  expect(row.querySelector('.dt-row-title')?.textContent).not.toContain('insp-')
  // The probe table lives in the sheet detail, not in the list.
  expect(document.querySelector('.dt-table')).toBeNull()
  await click(row.querySelector('.dt-open') as HTMLElement)
  expect(storedRoute()).toEqual({ page: 'maintenance', id: 'insp-20261219-1800' })
  // The detail follows the Ticket page skeleton: page head, status line, sections.
  expect(document.querySelector('.dt-page-head')).not.toBeNull()
  expect(document.querySelector('.dt-status-line')).not.toBeNull()
  // Probe findings, most serious first, each with its category and first-hand evidence.
  expect(all('.dt-table tbody tr').map(line => line.querySelector('.dt-mono')?.textContent))
    .toEqual(['config.lib-ledger', 'channel.outbox', 'flow.tail-backlog'])
  expect(all('.dt-table tbody tr')[0]?.textContent).toContain(zh['maintenanceHealth.mismatch'])
  expect(all('.dt-table tbody tr')[0]?.textContent).toContain('/srv/lib hash abc123 → ledger def456')
  expect(all('.dt-table tbody tr')[1]?.textContent).toContain(zh['probeCategory.channel'])
  // Back to the list (the detail page has no tab bar, the same as a Ticket detail), then the Ticket list tab.
  expect(find(zh['tab.maintenance'], '.dt-page-head .dt-btn')).not.toBeNull()
  await click(find(zh['tab.maintenance'], '.dt-page-head .dt-btn'))
  // Block 3: the maintenance-only Ticket list, on its own tab.
  await click(zh['maintenanceTab.tickets'])
  expect(document.querySelector('.dt-subtab[aria-selected="true"]')?.textContent).toBe(zh['maintenanceTab.tickets'])
  expect(all('.dt-ticket .dt-open').map(button => button.textContent)).toContain('维修：通道双发')
  // Block 4: the 7/30-day table is sorted by metric name, and each proposal carries its status, risk, and evidence.
  await click(zh['maintenanceTab.rsi'])
  expect(all('.dt-table tbody tr').map(line => [...line.querySelectorAll('td')].map(cell => cell.textContent))).toEqual([
    ['accepts', '2', '5'], ['triggers', '10', '40']])
  expect(all('.dt-card .dt-tag').map(tag => tag.textContent)).toEqual([zh['maintenanceProposalStatus.draft'], zh['maintenanceRisk.low']])
  expect(all('.dt-card .dt-kv > div').map(line => line.textContent)).toEqual(expect.arrayContaining([
    `${zh.maintenanceHypothesis}the pass runs too often`, `${zh.maintenanceEvidence}triggers 10 → 30`,
    `${zh.maintenanceExpectedDelta}triggers per pass down`]))
  // The selected tab is the route, so a remount reopens it.
  expect(storedRoute()).toEqual({ page: 'maintenance', query: { tab: 'rsi' } })
})

it('reads a maintenance tab or Ticket from the route and drops what it does not know', () => {
  expect(parseRoute({ page: 'maintenance', query: { tab: 'rsi' } })).toEqual({ page: 'maintenance', query: { tab: 'rsi' } })
  expect(parseRoute({ page: 'maintenance', query: { tab: 'nope' } })).toEqual({ page: 'maintenance' })
  expect(parseRoute({ page: 'maintenance', id: 't1', query: { tab: 'rsi' } })).toEqual({ page: 'maintenance', id: 't1' })
  expect(parseRoute({ page: 'maintenance', id: '', query: { tab: 'tickets' } })).toEqual({ page: 'maintenance', query: { tab: 'tickets' } })
})

it('runs an inspection or an RSI evaluation from the header and reloads the page data', async () => {
  at({ page: 'maintenance' })
  await mount()
  const reads = () => server.requests.filter(request => request.method === 'GET' && request.path.startsWith('maintenance?')).length
  const before = reads()
  await click(zh.maintenanceInspectNow)
  expect(server.requests).toContainEqual(expect.objectContaining({ path: 'maintenance/inspect', method: 'POST' }))
  expect(reads()).toBeGreaterThan(before)
  await click(zh.maintenanceEvaluate)
  expect(server.requests).toContainEqual(expect.objectContaining({ path: 'maintenance/evaluate', method: 'POST' }))
})

it('marks a header action busy and disabled until its inspection or evaluation answers', async () => {
  at({ page: 'maintenance' })
  await mount()
  // Hold the next POST open so the busy state can be observed; resolving it lets the action finish and reload.
  const hold = (hook: 'inspecting' | 'evaluating') => {
    let release = () => {}
    const held = new Promise<void>(resolve => { release = resolve })
    server[hook] = () => held
    return release
  }
  const state = (name: string) => {
    const button = find(name) as HTMLButtonElement
    return { disabled: button.disabled, busy: button.getAttribute('aria-busy'), spinning: button.classList.contains('dt-btn-busy') }
  }
  for (const [action, hook, other, path] of [
    [zh.maintenanceInspectNow, 'inspecting', zh.maintenanceEvaluate, 'maintenance/inspect'],
    [zh.maintenanceEvaluate, 'evaluating', zh.maintenanceInspectNow, 'maintenance/evaluate'],
  ] as const) {
    const release = hold(hook)
    await act(async () => { find(action).click() })
    expect(server.requests).toContainEqual(expect.objectContaining({ path, method: 'POST' }))
    // In flight: disabled, exposed as busy, and the icon spins; the other action stays idle.
    expect(state(action)).toEqual({ disabled: true, busy: 'true', spinning: true })
    expect(state(other)).toEqual({ disabled: false, busy: 'false', spinning: false })
    await act(async () => { release() })
    await settle()
    // Answered: the button is usable again.
    expect(state(action)).toEqual({ disabled: false, busy: 'false', spinning: false })
  }
})

it('dispatches or dismisses a proposal and shows its new status after the reload', async () => {
  server.maintenance = maintenance({ proposals: [proposal(), proposal({ proposalId: 'p2', fingerprint: 'fp-2',
    target: 'prompts/orchestrator.md' })] })
  at({ page: 'maintenance', query: { tab: 'rsi' } })
  await mount()
  const card = (index: number) => all('.dt-card')[index]!
  const action = (element: HTMLElement, label: string) => [...element.querySelectorAll('button')]
    .find(button => button.textContent?.trim() === label)!
  await click(action(card(0), zh.maintenanceDispatch))
  expect(server.requests).toContainEqual(expect.objectContaining({ path: 'maintenance/proposals/p1/dispatch', method: 'POST' }))
  expect(card(0).querySelector('.dt-tag')?.textContent).toBe(zh['maintenanceProposalStatus.sent'])
  await click(action(card(1), zh.maintenanceDismiss))
  expect(server.requests).toContainEqual(expect.objectContaining({ path: 'maintenance/proposals/p2/dismiss', method: 'POST' }))
  // 已忽略是终态：卡片移进折叠的已完结区，展开后才带新状态出现。
  expect(all('.dt-card')).toHaveLength(1)
  await click(zh.maintenanceHistoryShow.replace('{count}', '1'))
  const settled = all('.dt-card').find(item => item.textContent?.includes('prompts/orchestrator.md'))!
  expect(settled.querySelector('.dt-tag')?.textContent).toBe(zh['maintenanceProposalStatus.dismissed'])
})

it('opens a maintenance Ticket on the maintenance detail route, which renders the Ticket page', async () => {
  server.maintenance = maintenance({ tickets: { items: [ticketSummary({ id: 't1', title: '维修：通道双发' },
    { stage: 'maintenance' })], total: 1, next_offset: null } })
  at({ page: 'maintenance', query: { tab: 'tickets' } })
  await mount()
  expect(all('.dt-ticket .dt-stage').map(stage => stage.textContent)).toContain(zh['stage.maintenance'])
  await click('维修：通道双发')
  expect(storedRoute()).toEqual({ page: 'maintenance', id: 't1' })
  expect(document.querySelector('.dt-page-title h2')?.textContent).toBe('修复回归')
  // Back returns to the maintenance page the Ticket was opened from.
  expect(document.querySelector('.dt-page-head > .dt-btn')?.textContent).toBe(zh['tab.maintenance'])
})

it('shows a maintenance Ticket\'s error code, occurrences and close re-check, and links a probe to its Ticket', async () => {
  const record = { problem: { code: 'probe.channel.double-send', detail: 'the same text twice at 2026-12-19T00:00:00Z' }, occurrences: 3,
    at: '2026-12-19T00:00:00Z', closed: { at: '2026-12-19T01:00:00Z', recheck: 'reran the send: it went out once' } }
  server.maintenance = maintenance({
    sheets: [sheet({ findings: [
      finding({ probeId: 'channel.double-send', category: 'channel', severity: 'mismatch', code: record.problem.code,
        summary: 'double send', evidence: 'two triggers 0 ms apart' }),
      finding({ probeId: 'config.lib-ledger', category: 'config', severity: 'mismatch', code: 'probe.config.lib-ledger',
        summary: 'lib differs' }),
    ] })],
    tickets: { items: [ticketSummary({ id: 'm1', title: '维修：通道双发', maintenance: record }, { stage: 'maintenance' })],
      total: 1, next_offset: null },
  })
  // The Ticket detail is the same page the maintenance route opens, with the same projected record.
  server.ticketDetails.m1 = { ...server.ticketDetails.t1!, id: 'm1', title: '维修：通道双发', maintenance: record }
  at({ page: 'maintenance' })
  await mount()
  // The probe table is in the sheet detail; a probe links to the Ticket whose problem code is its own.
  await click(document.querySelector('.dt-list .dt-ticket .dt-open') as HTMLElement)
  expect(all('.dt-table tbody tr').map(line => [...line.querySelectorAll('td')].at(-1)?.textContent))
    .toEqual(['m1', zh.empty])
  await click('m1')
  expect(storedRoute()).toEqual({ page: 'maintenance', id: 'm1' })
  expect(text()).toContain(zh.maintenanceRecord)
  expect(text()).toContain(record.problem.code)
  expect(text()).toContain(record.closed.recheck)
})

it('carries a maintenance Ticket\'s record on its Ticket list row', async () => {
  const record = { problem: { code: 'probe.channel.double-send', detail: 'the same text twice at 2026-12-19T00:00:00Z' }, occurrences: 3,
    at: '2026-12-19T00:00:00Z', closed: { at: '2026-12-19T01:00:00Z', recheck: 'reran the send: it went out once' } }
  server.maintenance = maintenance({ tickets: { items: [ticketSummary({ id: 'm1', title: '维修：通道双发', maintenance: record },
    { stage: 'maintenance' })], total: 1, next_offset: null } })
  at({ page: 'maintenance', query: { tab: 'tickets' } })
  await mount()
  const meta = all('.dt-ticket .dt-row-meta').at(-1)?.textContent ?? ''
  expect(meta).toContain(record.problem.code)
  expect(meta).toContain(String(record.occurrences))
  expect(meta).toContain(record.closed.recheck)
})

it('formats a countdown and a sheet duration', () => {
  expect(countdown(29 * 60_000 + 42_000)).toBe('29:42')
  expect(countdown(59_999)).toBe('00:59')
  expect(countdown(-1)).toBe('00:00')
  expect(duration(850)).toBe('850 ms')
  expect(duration(1200)).toBe('1.2 s')
  expect(duration(125_000)).toBe('2 m 05 s')
})

it('shows the 30-minute countdown, the pending progress, the archived count, the 12-hour countdown and the active assessment', async () => {
  const state = cycle()
  server.maintenance = maintenance({ cycle: state })
  at({ page: 'maintenance' })
  await mount()
  const head = document.querySelector('.dt-cycle-head')!
  const values = [...head.querySelectorAll('.dt-lv-value')].map(node => node.textContent)
  // Both countdowns are wired to their next time, ticking in mm:ss; the pure formatter is pinned above.
  expect(values[0]).toMatch(/^01:(29|30)$/)
  expect(values[1]).toBe('14 / 24')
  expect(values[2]).toBe('3')
  expect(values[3]).toMatch(/^89:5\d$/)
  expect(values[4]).toBe('rsi-20261219-1800-1')
})

it('keeps the unscheduled placeholders when the cycle has no data', async () => {
  at({ page: 'maintenance' })
  await mount()
  const head = document.querySelector('.dt-cycle-head')!
  expect([...head.querySelectorAll('.dt-lv-value')].map(node => node.textContent))
    .toEqual([zh.maintenanceUnscheduled, zh.maintenanceUnscheduled, '0', zh.maintenanceUnscheduled, zh.empty])
})

it('opens a sheet detail with its status line, stall handling, repair links, paths and errors', async () => {
  server.maintenance = maintenance({
    sheets: [sheet({ sheetId: 'insp-a', rsiBatchId: 'rsi-1', errors: ['探针 channel.outbox 失败'],
      repairTicketIds: ['m1'], repairRequestIds: ['repair-request:x:y'], repairClosedTicketIds: ['m2'] })],
    tickets: { items: [ticketSummary({ id: 'm1', title: '维修：通道双发' }, { stage: 'maintenance' })], total: 1, next_offset: null },
  })
  at({ page: 'maintenance' })
  await mount()
  await click(document.querySelector('.dt-list .dt-ticket .dt-open') as HTMLElement)
  expect(document.querySelector('.dt-status-line')?.textContent).toContain('insp-a')
  expect(document.querySelector('.dt-status-line')?.textContent).toContain(zh['maintenanceTrigger.scheduled'])
  expect(text()).toContain('扫描 4 · hold 2 · 卡死 1 · 唤醒 1 · 维修 1 · 未解决 1')
  expect(text()).toContain('t1')
  expect(text()).toContain('session.dead-hold · fp-hold · hold t2 waits on ended t3')
  // The repair request id and both the linked and the closed repair ticket are on the detail.
  expect(text()).toContain('repair-request:x:y')
  expect(text()).toContain('m1')
  expect(text()).toContain('m2')
  // Each optimization path keeps its fingerprint and first-hand evidence.
  expect(text()).toContain('tax:pressure:worker')
  expect(text()).toContain('tax.workerChars=14990 / 15000')
  expect(text()).toContain('探针 channel.outbox 失败')
})

it('truncates a long sheet flow and shows the rest on demand', async () => {
  server.maintenance = maintenance({ sheets: Array.from({ length: 7 }, (_, index) => sheet({ sheetId: `insp-${index}` })) })
  at({ page: 'maintenance' })
  await mount()
  expect(all('.dt-ticket')).toHaveLength(5)
  await click(zh.loadMore)
  expect(all('.dt-ticket')).toHaveLength(7)
})

it('opens an RSI assessment detail with its review, statistics, source index, paths, metrics and dispatch links', async () => {
  const assessment = batch()
  server.maintenance = maintenance({ rsiBatches: [assessment] })
  server.ticketDetails.t9 = { ...server.ticketDetails.t1!, id: 't9', title: 'RSI 执行单' }
  at({ page: 'maintenance', query: { tab: 'rsi' } })
  await mount()
  // The list row is the Ticket skeleton with a readable title, not the machine id.
  const row = document.querySelector('.dt-list .dt-ticket')!
  expect(row.querySelector('.dt-ticket-stage .dt-stage')).not.toBeNull()
  expect(row.querySelector('.dt-row-title')?.textContent).not.toContain('rsi-')
  await click(row.querySelector('.dt-open') as HTMLElement)
  expect(storedRoute()).toEqual({ page: 'maintenance', id: 'rsi-20261219-1800-1' })
  expect(document.querySelector('.dt-status-line')?.textContent).toContain(zh['maintenanceBatchStatus.dispatched'])
  // One path as merged: severity, fingerprint, hits over the assessment, trend, and its landing point.
  expect(text()).toContain('tax:pressure:worker')
  expect(text()).toContain('命中 3 / 24')
  expect(text()).toContain(zh['maintenanceTrend.rising'])
  expect(text()).toContain('prompts/work.md')
  // Baseline, expected improvement and posterior metrics.
  expect(text()).toContain('tax.workerChars=14990')
  expect(text()).toContain('tax.workerChars 下降')
  expect(text()).toContain('tax.workerChars=14000')
  // The 24 source sheets are the assessment's index, each opening its own detail.
  expect(text()).toContain('insp-01')
  expect(text()).toContain('insp-24')
  // The Ticket link opens the maintenance Ticket detail.
  await click('t9')
  expect(storedRoute()).toEqual({ page: 'maintenance', id: 't9' })
})

it('reviews a pending RSI assessment from its detail: the verdicts and the review route', async () => {
  server.maintenance = maintenance({ rsiBatches: [batch({ status: 'pending_main_review' })] })
  at({ page: 'maintenance', query: { tab: 'rsi' } })
  await mount()
  await click(document.querySelector('.dt-list .dt-ticket .dt-open') as HTMLElement)
  // All the verdicts are offered to the front hall on the detail page, never on the list.
  for (const label of [zh.maintenanceApprove, zh.maintenancePartialApprove, zh.maintenanceRevise, zh.maintenanceReject])
    expect(text()).toContain(label)
  // The reload after the action polls again, so the assertion looks at the review requests themselves.
  const reviews = () => server.requests.filter(item => item.path.startsWith('maintenance/rsi-assessments/'))
  await click(zh.maintenanceApprove)
  await settle()
  expect(reviews().at(-1)).toMatchObject({ path: 'maintenance/rsi-assessments/rsi-20261219-1800-1/review',
    method: 'POST', body: { verdict: 'approved' } })
})

it('opens a no-action assessment detail as a quiet window without paths or review actions', async () => {
  server.maintenance = maintenance({ rsiBatches: [batch({ status: 'no_action', paths: [], baselineMetrics: {},
    expectedDelta: '无达标项：本窗口全绿，不发空单', ticketId: undefined, proposalId: undefined, postMetrics: undefined })] })
  at({ page: 'maintenance', query: { tab: 'rsi' } })
  await mount()
  // 空窗是已完结的历史窗口：展开折叠区后打开它的详情。
  await click(zh.maintenanceHistoryShow.replace('{count}', '1'))
  await click(document.querySelector('.dt-list .dt-ticket .dt-open') as HTMLElement)
  expect(text()).toContain(zh['maintenanceBatchStatus.no_action'])
  expect(text()).not.toContain(zh.maintenanceApprove)
})

it('uses the Ticket row skeleton for sheets and assessments, with no private maintenance styles', async () => {
  server.maintenance = maintenance({ sheets: [sheet()], rsiBatches: [batch()],
    tickets: { items: [ticketSummary()], total: 1, next_offset: null } })
  at({ page: 'maintenance', query: { tab: 'tickets' } })
  await mount()
  // The row skeleton of a real Ticket line: the classes of the row, of the stage column and of the body's lines.
  const shape = (row: Element) => ({ classes: [...row.classList].sort(),
    stage: row.querySelector(':scope > .dt-ticket-stage')?.className,
    lines: [...(row.querySelector(':scope > .dt-ticket-body')?.children ?? [])].map(child => child.className) })
  const ticket = shape(all('.dt-ticket')[0]!)
  expect(ticket).toMatchObject({ classes: ['dt-link', 'dt-row', 'dt-ticket'], stage: 'dt-ticket-stage',
    lines: ['dt-row-title', 'dt-row-meta dt-ticket-meta', 'dt-ticket-actions'] })
  expect(all('.dt-ticket').map(row => [row.getAttribute('data-state'), row.querySelector('.dt-stage')?.getAttribute('data-state')]))
    .toEqual([['ongoing', 'ongoing']])
  await click(zh['maintenanceTab.inspect'])
  expect(shape(all('.dt-ticket')[0]!)).toEqual(ticket)
  expect(all('.dt-ticket').map(row => row.getAttribute('data-state'))).toEqual(['warning'])
  await click(zh['maintenanceTab.rsi'])
  expect(shape(all('.dt-ticket')[0]!)).toEqual(ticket)
  expect(all('.dt-ticket').map(row => row.getAttribute('data-state'))).toEqual(['ongoing'])
  // The private card styles of the old list layout are gone: one Ticket visual language for the whole page.
  expect(all('.dt-sheet, .dt-batch, .dt-path')).toHaveLength(0)
})

it('shows the empty hints for the sheet flow and the RSI assessments', async () => {
  at({ page: 'maintenance' })
  await mount()
  expect(text()).toContain(zh.maintenanceSheetsEmpty)
  await click(zh['maintenanceTab.rsi'])
  expect(text()).toContain(zh.maintenanceRsiBatchesEmpty)
})

it('projects the seven dimensions from METRICS, never inventing a 0 for a metric without a reading', () => {
  const now = Date.parse('2026-12-22T12:00:00Z')
  const empty = telemetryView([], now)
  // The seven dimensions and their members are METRICS' own grouping, in dimension order.
  expect(empty.dimensions!.map(item => item.dimension)).toEqual([1, 2, 3, 4, 5, 6, 7])
  for (const item of empty.dimensions!) {
    const defined = Object.entries(METRICS).filter(([, spec]) => (spec as { dimension?: number }).dimension === item.dimension)
      .map(([key]) => key)
    expect(item.metrics.map(metric => metric.key)).toEqual(defined)
    expect(item.readings).toBe(0)
    for (const metric of item.metrics) {
      expect(Object.hasOwn(metric, 'window7')).toBe(false)
      expect(Object.hasOwn(metric, 'window30')).toBe(false)
    }
  }
  const filled = telemetryView([{ date: '2026-12-22', metrics: { 'stage.workMin': 12, 'tools.failedCalls': 3 } }], now)
  const metricOf = (dimension: number, key: string) => filled.dimensions!.find(item => item.dimension === dimension)!
    .metrics.find(item => item.key === key)!
  expect(metricOf(1, 'stage.workMin')).toMatchObject({ window7: 12, window30: 12 })
  expect(metricOf(4, 'tools.failedCalls')).toMatchObject({ window7: 3, window30: 3 })
  // A metric the stored days did not record stays absent: the panel shows it blank, never a fake 0.
  expect(metricOf(1, 'stage.acceptToStartMin')).not.toHaveProperty('window7')
  expect(filled.dimensions!.find(item => item.dimension === 1)!.readings).toBe(1)
})

it('shows the dimension hotspot summary with an explicit empty state on the RSI tab', async () => {
  at({ page: 'maintenance', query: { tab: 'rsi' } })
  await mount()
  expect(text()).toContain(zh.maintenanceDimensionsEmpty)
})

it('shows each dimension with its metrics and 7/30-day readings, and only the metrics that have one', async () => {
  server.maintenance = maintenance({ telemetry: telemetry({
    window7: { 'stage.workMin': 12, 'rework.returned': 3 }, window30: { 'stage.workMin': 15, 'rework.returned': 5 },
    dimensions: [
      { dimension: 1, readings: 1, metrics: [{ key: 'stage.workMin', direction: 'lower', window7: 12, window30: 15 },
        { key: 'stage.acceptToStartMin', direction: 'lower' }] },
      { dimension: 2, readings: 1, metrics: [{ key: 'rework.returned', direction: 'lower', window7: 3, window30: 5 }] },
    ] }) })
  at({ page: 'maintenance', query: { tab: 'rsi' } })
  await mount()
  expect(text()).not.toContain(zh.maintenanceDimensionsEmpty)
  expect(text()).toContain(zh['maintenanceDimension.1'])
  expect(text()).toContain(zh['maintenanceDimension.2'])
  expect(text()).toContain('stage.workMin')
  expect(text()).toContain('12')
  expect(text()).toContain('15')
  // No reading means no row: a missing metric is never rendered as 0.
  expect(text()).not.toContain('stage.acceptToStartMin')
})

it('renders the architecture dimension with its readings, and no fake 0 for a metric without one', async () => {
  server.maintenance = maintenance({ telemetry: telemetry({ dimensions: [
    { dimension: 7, readings: 2, metrics: [
      { key: 'arch.maxModuleLines', direction: 'lower', window7: 1200, window30: 1500 },
      { key: 'arch.eventLoopLagP90Ms', direction: 'lower', window7: 40, window30: 55 },
      { key: 'arch.idlePolledThreads', direction: 'lower' },
    ] },
  ] }) })
  at({ page: 'maintenance', query: { tab: 'rsi' } })
  await mount()
  expect(text()).toContain(zh['maintenanceDimension.7'])
  expect(text()).toContain('arch.maxModuleLines')
  // The whole rendered line, not a bare number that could match anything: "7 日 <w7> · 30 日 <w30>".
  expect(text()).toContain('7 日 1200 · 30 日 1500')
  expect(text()).toContain('arch.eventLoopLagP90Ms')
  expect(text()).toContain('7 日 40 · 30 日 55')
  // The third metric has no reading: it is left out, never shown as 0.
  expect(text()).not.toContain('arch.idlePolledThreads')
  // The stale flag is not injected here either: no reading, no row - the panel never adds a 0 of its own.
  expect(text()).not.toContain('arch.snapshotStale')
})

it('renders the stale architecture snapshot when it has a reading', async () => {
  server.maintenance = maintenance({ telemetry: telemetry({ dimensions: [
    { dimension: 7, readings: 1, metrics: [{ key: 'arch.snapshotStale', direction: 'higher', window7: 1, window30: 1 }] },
  ] }) })
  at({ page: 'maintenance', query: { tab: 'rsi' } })
  await mount()
  expect(text()).toContain(zh['maintenanceDimension.7'])
  expect(text()).toContain('arch.snapshotStale')
  expect(text()).toContain('7 日 1 · 30 日 1')
})

it('shows an obsolete assessment with when and why it was dropped, and no review actions', async () => {
  const clock = '2026-12-20T06:00:00.000Z'
  server.maintenance = maintenance({ rsiBatches: [batch({ status: 'obsolete', paths: [], obsoletedAt: clock,
    obsoletedBy: `maintenance:obsolete:${clock}`,
    droppedPaths: [{ fingerprint: 'probe:session:stale-ticket:gone', ticketId: 't1', reason: '工单已结束，不再指认当前证据' }] })] })
  at({ page: 'maintenance', query: { tab: 'rsi' } })
  await mount()
  await click(zh.maintenanceHistoryShow.replace('{count}', '1'))
  expect(all('.dt-list .dt-ticket .dt-tag').map(tag => tag.textContent)).toContain(zh['maintenanceBatchStatus.obsolete'])
  await click(document.querySelector('.dt-list .dt-ticket .dt-open') as HTMLElement)
  expect(text()).toContain(zh['maintenanceBatchStatus.obsolete'])
  // The automatic exit keeps its time and its anchor, and each dropped path keeps its reason.
  expect(document.querySelector(`time[datetime="${clock}"]`)).not.toBeNull()
  expect(text()).toContain(`maintenance:obsolete:${clock}`)
  expect(text()).toContain('probe:session:stale-ticket:gone')
  expect(text()).toContain('工单已结束，不再指认当前证据')
  expect(text()).not.toContain(zh.maintenanceApprove)
})

it('still shows a historical rejected assessment that has no obsoletedAt', async () => {
  server.maintenance = maintenance({ rsiBatches: [batch({ status: 'rejected',
    review: { verdict: 'rejected', at: '2026-12-19T20:00:00.000Z', anchor: 'main:17' } })] })
  at({ page: 'maintenance', query: { tab: 'rsi' } })
  await mount()
  await click(zh.maintenanceHistoryShow.replace('{count}', '1'))
  await click(document.querySelector('.dt-list .dt-ticket .dt-open') as HTMLElement)
  expect(text()).toContain(zh['maintenanceBatchStatus.rejected'])
  expect(text()).toContain('main:17')
  expect(text()).not.toContain(zh.maintenanceObsoleteAt)
})

it('shows a dismissed assessment as closed, with its time and the evidence it kept, and no review actions', async () => {
  const clock = '2026-12-23T14:00:00.000Z'
  server.maintenance = maintenance({ rsiBatches: [batch({ status: 'dismissed', dismissedAt: clock,
    verifiedAt: '2026-12-23T09:53:36.795Z', postMetrics: { 'tax.workerChars': 14000 } })] })
  at({ page: 'maintenance', query: { tab: 'rsi' } })
  await mount()
  await click(zh.maintenanceHistoryShow.replace('{count}', '1'))
  expect(all('.dt-list .dt-ticket .dt-tag').map(tag => tag.textContent)).toContain(zh['maintenanceBatchStatus.dismissed'])
  await click(document.querySelector('.dt-list .dt-ticket .dt-open') as HTMLElement)
  expect(text()).toContain(zh['maintenanceBatchStatus.dismissed'])
  // 结案时间与保留的后验读数都还在：结案不是删证据。
  expect(document.querySelector(`time[datetime="${clock}"]`)).not.toBeNull()
  expect(text()).toContain(zh.maintenanceBatchPostMetrics)
  expect(text()).not.toContain(zh.maintenanceApprove)
})

it('shows a withdrawn assessment as retracted, with its time, the rollback and the reading it kept', async () => {
  const clock = '2026-12-23T14:00:00.000Z'
  server.maintenance = maintenance({ rsiBatches: [batch({ status: 'withdrawn', withdrawnAt: clock, withdrawnBy: 'rollback:rsi-1',
    withdrawnReason: '回退提案 rollback:rsi-1 已结案，退化结论撤回', verifiedAt: '2026-12-23T09:53:36.795Z',
    postMetrics: { 'tax.workerChars': 14000 } })] })
  at({ page: 'maintenance', query: { tab: 'rsi' } })
  await mount()
  await click(zh.maintenanceHistoryShow.replace('{count}', '1'))
  expect(all('.dt-list .dt-ticket .dt-tag').map(tag => tag.textContent)).toContain(zh['maintenanceBatchStatus.withdrawn'])
  await click(document.querySelector('.dt-list .dt-ticket .dt-open') as HTMLElement)
  expect(text()).toContain(zh['maintenanceBatchStatus.withdrawn'])
  // 撤回时间、回退单与理由都在；后验读数与验效时间没有被撤回删掉。
  expect(document.querySelector(`time[datetime="${clock}"]`)).not.toBeNull()
  expect(text()).toContain('rollback:rsi-1')
  expect(text()).toContain('回退提案 rollback:rsi-1 已结案，退化结论撤回')
  expect(text()).toContain(zh.maintenanceBatchPostMetrics)
  expect(text()).not.toContain(zh.maintenanceApprove)
})

it('marks a proposal whose regression was withdrawn, and one overruled by the assessment verdict', async () => {
  const clock = '2026-12-23T14:00:00.000Z'
  server.maintenance = maintenance({ proposals: [
    proposal({ proposalId: 'p-withdrawn', status: 'verified_regress', withdrawn: { at: clock, rollbackId: 'rollback:p-withdrawn', reason: 'r' } }),
    proposal({ proposalId: 'p-overruled', status: 'dismissed',
      overruled: { status: 'verified_regress', by: 'rejected', batchId: 'rsi-1', at: clock } }),
  ] })
  at({ page: 'maintenance', query: { tab: 'rsi' } })
  await mount()
  // 两条都是已完结提案：展开折叠的历史区才看得到撤回与覆盖标记。
  await click(zh.maintenanceHistoryShow.replace('{count}', '2'))
  expect(text()).toContain(zh.maintenanceProposalWithdrawn)
  expect(text()).toContain(zh.maintenanceProposalOverruled.replace('{status}', zh['maintenanceProposalStatus.verified_regress']))
})

it('shows the flat and inconclusive verdicts as settled, with no dispatch or dismiss action', async () => {
  server.maintenance = maintenance({ proposals: [
    proposal({ proposalId: 'p-flat', target: 'prompts/a.md', status: 'verified_flat' }),
    proposal({ proposalId: 'p-ic', target: 'prompts/b.md', status: 'verified_inconclusive' }),
  ] })
  at({ page: 'maintenance', query: { tab: 'rsi' } })
  await mount()
  await click(zh.maintenanceHistoryShow.replace('{count}', '2'))
  expect(all('.dt-card .dt-tag').map(tag => tag.textContent)).toEqual(expect.arrayContaining([
    zh['maintenanceProposalStatus.verified_flat'], zh['maintenanceProposalStatus.verified_inconclusive']]))
  expect(all('.dt-card .dt-actions')).toHaveLength(0)
})

it('marks a proposal and an assessment whose ticket completed but whose window is still open', async () => {
  const appliedAt = '2026-12-13T00:00:00.000Z'
  const windowEnd = '2026-12-20T00:00:00.000Z'
  server.maintenance = maintenance({
    proposals: [proposal({ status: 'sent', ticketId: 't9', ticketOutcome: 'completed', appliedAt, windowEnd })],
    rsiBatches: [batch({ status: 'dispatched', ticketOutcome: 'completed', appliedAt, windowEnd })],
  })
  at({ page: 'maintenance', query: { tab: 'rsi' } })
  await mount()
  // 提案卡与评估单行都标出「工单已完成 · 观察中」，并带观察窗到期与起算时刻。
  expect(all('.dt-tag').filter(tag => tag.textContent === zh.maintenanceObserving)).toHaveLength(2)
  expect(all(`.dt-tag[title="${windowEnd}"]`).length).toBeGreaterThanOrEqual(2)
  expect(all(`.dt-tag[title="${appliedAt}"]`).length).toBeGreaterThanOrEqual(2)
  // 仍是活跃项，留在未折叠的主列表里。
  expect(all('.dt-card')).toHaveLength(1)
  expect(all('.dt-list .dt-ticket')).toHaveLength(1)
})

it('orders probe findings most serious first, in the server\'s one severity order', async () => {
  const severities: MaintenanceSeverity[] = ['ok', 'mismatch', 'warn']
  server.maintenance = maintenance({ sheets: [sheet({ findings: severities.map((severity, index) =>
    finding({ probeId: `p${index}`, severity, fingerprint: `fp-${index}` })) })] })
  at({ page: 'maintenance' })
  await mount()
  await click(document.querySelector('.dt-list .dt-ticket .dt-open') as HTMLElement)
  const shown = all('.dt-table tbody tr').map(line => line.querySelector('.dt-tag')?.textContent)
  const expected = [...severities].sort((a, b) => SEVERITY_RANK[b] - SEVERITY_RANK[a])
    .map(severity => zh[`maintenanceHealth.${severity}`])
  expect(shown).toEqual(expected)
  expect(expected).toEqual([zh['maintenanceHealth.mismatch'], zh['maintenanceHealth.warn'], zh['maintenanceHealth.ok']])
})

it('shows the fast channel projection newest first, with reasons, findings and repair actions', async () => {
  server.maintenance = maintenance({ fastRounds: [
    fastRound({ at: '2026-12-19T16:00:00+08:00', reasons: ['ticket-ended', 'process-error'],
      findings: [{ code: 'maintenance.probe.channel.outbox.mismatch', fingerprint: 'channel:outbox:a', severity: 'mismatch' }],
      findingsMore: 2, repair: { requested: 1, woken: 2, closed: 0, recheck: 1 } }),
    fastRound({ at: '2026-12-19T17:00:00+08:00', reasons: ['timer'] }),
  ] })
  at({ page: 'maintenance' })
  await mount()
  const section = [...document.querySelectorAll('.dt-section')]
    .find(node => node.querySelector('.dt-section-name')?.textContent === zh.maintenanceFastRounds)!
  expect(section).toBeDefined()
  // Newest first: the record is stored oldest first and shown the other way round.
  expect([...section.querySelectorAll('time')].map(node => node.getAttribute('datetime')))
    .toEqual(['2026-12-19T17:00:00+08:00', '2026-12-19T16:00:00+08:00'])
  const rows = [...section.querySelectorAll('.dt-row')]
  expect(rows[0]?.textContent).toContain('timer')
  // A round lists its trigger reasons, the problems it saw, and what the repair layer did about them.
  expect(rows[1]?.textContent).toContain('ticket-ended')
  expect(rows[1]?.textContent).toContain('process-error')
  expect(rows[1]?.textContent).toContain('maintenance.probe.channel.outbox.mismatch')
  expect(rows[1]?.textContent).toContain('channel:outbox:a')
  expect(rows[1]?.textContent).toContain(zh['maintenanceHealth.mismatch'])
  expect(rows[1]?.textContent).toContain('1 条')
  expect(rows[1]?.textContent).toContain('另有 2 条')
  expect(rows[1]?.textContent).toContain('请求 1 · 唤醒 2 · 关单 0 · 复测 1')
})

it('shows the fast channel empty hint when no fast round has run', async () => {
  at({ page: 'maintenance' })
  await mount()
  expect(text()).toContain(zh.maintenanceFastRoundsEmpty)
})

it('shows the contract mailbox read-only, grouped by status with every field and the full text on demand', async () => {
  server.maintenance = maintenance({ contracts: inbox([
    contract({ id: 'contract:open', dedupeKey: 'open', summary: '工单 t1 复核卡住', sourceTicketId: 't1', options: ['开单', '关掉'],
      proposedSpecPath: 'state/a.md' }),
    contract({ id: 'contract:owner', dedupeKey: 'owner', kind: 'new_ticket_proposal', status: 'awaiting_owner',
      summary: '巡检缺口待拍板', createdAt: '2026-12-23T00:30:00.000Z' }),
    contract({ id: 'contract:done', dedupeKey: 'done', kind: 'rsi_review', status: 'answered', summary: 'RSI 高风险已裁决',
      createdAt: '2026-12-23T01:00:00.000Z', answeredAt: '2026-12-23T02:00:00.000Z',
      resolution: { verdict: 'open_ticket', instruction: '照卷宗开一张普通单', specPath: 'state/done.md', ownerApproved: true,
        resultTicketId: 't9' } }),
  ]) })
  at({ page: 'maintenance' })
  await mount()
  const section = [...document.querySelectorAll('.dt-section')]
    .find(node => node.querySelector('.dt-section-name')?.textContent === zh.maintenanceContracts)!
  expect(section).toBeDefined()
  // Only the non-empty status groups show, in lifecycle order.
  expect([...section.querySelectorAll('.dt-subhead h3')].map(node => node.textContent)).toEqual([
    zh['maintenanceContractStatus.open'], zh['maintenanceContractStatus.awaiting_owner'], zh['maintenanceContractStatus.answered']])
  // Each envelope shows id, kind, status, source Ticket, summary, created/answered time and the resolution summary.
  const rows = [...section.querySelectorAll('.dt-row')]
  expect(rows).toHaveLength(3)
  expect(rows[0]!.textContent).toContain('contract:open')
  expect(rows[0]!.textContent).toContain(zh['maintenanceContractKind.attention'])
  expect(rows[0]!.textContent).toContain(zh['maintenanceContractStatus.open'])
  expect(rows[0]!.textContent).toContain('t1')
  expect(rows[0]!.textContent).toContain('工单 t1 复核卡住')
  expect(rows[0]!.querySelector('time')?.getAttribute('datetime')).toBe('2026-12-23T00:00:00.000Z')
  expect(rows[2]!.textContent).toContain(zh['maintenanceContractVerdict.open_ticket'])
  expect(rows[2]!.textContent).toContain('照卷宗开一张普通单')
  expect(rows[2]!.textContent).toContain('t9')
  expect([...rows[2]!.querySelectorAll('time')].map(node => node.getAttribute('datetime')))
    .toEqual(['2026-12-23T01:00:00.000Z', '2026-12-23T02:00:00.000Z'])
  // facts / options / proposedSpecPath stay folded until asked for; then the original text shows.
  expect(section.textContent).not.toContain('t1 → blocked: 需要设计稿')
  expect(section.textContent).not.toContain('state/a.md')
  await click(find(zh.expand, '.dt-more'))
  expect(section.textContent).toContain('t1 → blocked: 需要设计稿')
  expect(section.textContent).toContain('state/a.md')
  expect(section.textContent).toContain('开单')
  // Read-only: the rows carry only the expand toggles (the section head's info tip aside), and nothing was written.
  const buttons = [...section.querySelectorAll('.dt-row button')]
  expect(buttons).toHaveLength(3)
  expect(buttons.every(button => button.hasAttribute('aria-expanded'))).toBe(true)
  expect(server.requests.filter(request => request.method === 'POST')).toEqual([])
})

it('shows the contract mailbox empty hint when there is no envelope', async () => {
  server.maintenance = maintenance({ contracts: inbox([]) })
  at({ page: 'maintenance' })
  await mount()
  expect(text()).toContain(zh.maintenanceContractsEmpty)
})

it('lays the RSI tab out as the four-axis compass and groups proposals under their axis with the new fields', async () => {
  const NOW = '2026-12-23T00:00:00.000Z'
  server.maintenance = maintenance({
    // The server projection arrives in an arbitrary order: the panel lays it out in the four-axis display order.
    axes: [
      { axis: 'perf_cost', proposals: 1, open: 1, verifiedGain: 0, verifiedRegress: 0,
        redLines: [{ fingerprint: 'perf:round-p90', priorityScore: 7.5, targetComponent: 'kernel', risk: 'medium' }] },
      { axis: 'anti_bloat', proposals: 1, open: 0, verifiedGain: 1, verifiedRegress: 0, redLines: [] },
      { axis: 'flow_waste', proposals: 0, open: 0, verifiedGain: 0, verifiedRegress: 0, redLines: [] },
      { axis: 'external_conversion', proposals: 1, open: 1, verifiedGain: 0, verifiedRegress: 1, redLines: [] },
    ],
    proposals: [
      proposal({ proposalId: 'p-bloat', fingerprint: 'arch:dead', target: 'src/dead.ts', status: 'verified_gain', axis: 'anti_bloat',
        priorityScore: 9, proposalKind: 'code_prune', targetComponent: 'kernel', repoClass: 'own_public',
        savings: { kind: 'count', metric: 'arch.deadExports', from: 6, to: 0, amount: 6 }, source: 'arch.optimize', cleanup: '删死导出',
        settledReason: 'static_ticket_completed', closure: { at: NOW, ticketId: 't1', basis: 'ticket_review',
          note: '实测前后对照：pnpm test → 1 passed', prunedLines: 12 } }),
      proposal({ proposalId: 'p-perf', fingerprint: 'perf:round-p90', target: 'src/maintenance/service.ts', status: 'sent', axis: 'perf_cost',
        priorityScore: 7.5, proposalKind: 'perf_optimize', targetComponent: 'kernel', repoClass: 'upstream_pr_eligible',
        savings: { kind: 'ms', metric: 'perf.roundP90Ms', from: 200000, to: 120000, amount: 80000 }, source: 'perf.overhead' }),
      proposal({ proposalId: 'p-intake', fingerprint: 'intake:x', target: 'src/x.ts', status: 'sent', axis: 'external_conversion',
        priorityScore: 1, proposalKind: 'flow_fix', targetComponent: 'acme-tool', repoClass: 'local_bundle', source: 'intake' }),
      proposal({ proposalId: 'p-old', fingerprint: 'old:fp', target: 'src/old.ts', status: 'draft' }),
    ],
  })
  at({ page: 'maintenance', query: { tab: 'rsi' } })
  await mount()
  // Compass rows follow the server's axis order and carry their counts and red lines.
  const compass = all('.dt-card-title').slice(0, MAINTENANCE_AXES.length).map(node => node.textContent)
  expect(compass).toEqual(MAINTENANCE_AXES.map(axis => (zh as Record<string, string>)[`maintenanceAxis.${axis}`]))
  const page = text()
  expect(page).toContain(zh.maintenanceAxisCounts.replace('{proposals}', '1').replace('{open}', '1'))
  expect(page).toContain(zh.maintenanceAxisGain.replace('{count}', '1'))
  expect(page).toContain(zh.maintenanceAxisRegress.replace('{count}', '1'))
  expect(page).toContain('perf:round-p90（7.5）')
  // Proposals group under their own axis; a record without an axis lands in the unclassified group, never dropped.
  expect(all('.dt-subhead .dt-section-title').slice(0, 4).map(node => node.textContent)).toEqual([
    zh['maintenanceAxis.anti_bloat'], zh['maintenanceAxis.perf_cost'], zh['maintenanceAxis.external_conversion'],
    zh.maintenanceAxisUnclassified])
  // The settled anti_bloat proposal folds behind its group's history button; opening it shows the new fields.
  expect(all('.dt-card').find(card => card.textContent?.includes('src/dead.ts'))).toBeUndefined()
  await click(zh.maintenanceHistoryShow.replace('{count}', '1'))
  const bloat = all('.dt-card').find(card => card.textContent?.includes('src/dead.ts'))!
  expect(bloat.textContent).toContain(zh.maintenancePriority)
  expect(bloat.textContent).toContain('9')
  expect(bloat.textContent).toContain(`${zh['maintenanceProposalKind.code_prune']}（code_prune）`)
  expect(bloat.textContent).toContain(`${zh['maintenanceRepoClass.own_public']}（own_public）`)
  expect(bloat.textContent).toContain('arch.deadExports · 6 → 0 · ' + zh.maintenanceSavingsAmount
    .replace('{amount}', '6').replace('{unit}', zh['maintenanceSavingKind.count']))
  expect(bloat.textContent).toContain(zh.maintenanceSource)
  expect(bloat.textContent).toContain('arch.optimize')
  expect(bloat.textContent).toContain('删死导出')
  expect(bloat.textContent).toContain(zh['maintenanceClosureBasis.ticket_review'])
  expect(bloat.textContent).toContain(zh.maintenanceClosurePruned.replace('{lines}', '12'))
  expect(bloat.textContent).toContain('实测前后对照：pnpm test → 1 passed')
  expect(bloat.textContent).toContain('static_ticket_completed')
  // An open perf proposal shows its speed-saving target and the upstream class.
  const perf = all('.dt-card').find(card => card.textContent?.includes('src/maintenance/service.ts'))!
  expect(perf.textContent).toContain(`perf.roundP90Ms · 200000 → 120000 · ` + zh.maintenanceSavingsAmount
    .replace('{amount}', '80000').replace('{unit}', zh['maintenanceSavingKind.ms']))
  expect(perf.textContent).toContain(`${zh['maintenanceProposalKind.perf_optimize']}（perf_optimize）`)
  expect(perf.textContent).toContain(`${zh['maintenanceRepoClass.upstream_pr_eligible']}（upstream_pr_eligible）`)
  // An old record without any new field stays as it was: no new rows are invented for it.
  const old = all('.dt-card').find(card => card.textContent?.includes('src/old.ts'))!
  expect(old.textContent).not.toContain(zh.maintenancePriority)
  expect(old.textContent).not.toContain(zh.maintenanceSavings)
  expect(old.textContent).not.toContain(zh.maintenanceClosure)
})

it('shows the component health overview and the zero-call surface, omitting both when the server has no record', async () => {
  const NOW = '2026-12-23T00:00:00.000Z'
  server.maintenance = maintenance({
    components: { at: NOW, total: 3,
      items: [
        { name: 'kernel', repoClass: 'own_public', files: 10, lines: 500, maxModuleLines: 120, deadExports: 6, orphanFiles: 2 },
        { name: 'vendor-lib', repoClass: 'third_party_readonly', files: 4, lines: 80, maxModuleLines: 30, deadExports: 0, orphanFiles: 1 },
      ],
      deadExports: 6, orphanFiles: 3, unusedBundles: 2, netLineDelta: -15, truncated: true,
      deadExportSamples: [{ file: 'src/dead.ts', symbol: 'unusedHelper' }], orphanFileSamples: ['src/lonely.ts'],
      unusedBundleSamples: ['@local/old-bundle'] },
    surface: { at: NOW, windowDays: 30, tools: 12, skills: 4, zeroCallTools: ['cold-tool-a', 'cold-tool-b'], zeroCallSkills: ['cold-skill'] },
    proposals: [],
  })
  at({ page: 'maintenance', query: { tab: 'rsi' } })
  await mount()
  const page = text()
  expect(page).toContain(zh.maintenanceComponents)
  expect(page).toContain(zh.maintenanceTruncated)
  expect(page).toContain(`${zh.maintenanceComponentsTotal} 3`)
  expect(page).toContain(`${zh.maintenanceUnusedBundles} 2`)
  expect(page).toContain(`${zh.maintenanceNetLineDelta} -15`)
  const rows = all('.dt-table tbody tr').map(row => [...row.querySelectorAll('td')].map(cell => cell.textContent))
  expect(rows).toEqual([
    ['kernel', zh['maintenanceRepoClass.own_public'], '10', '500', '120', '6', '2'],
    ['vendor-lib', zh['maintenanceRepoClass.third_party_readonly'], '4', '80', '30', '0', '1'],
  ])
  expect(page).toContain('src/dead.ts:unusedHelper')
  expect(page).toContain('src/lonely.ts')
  expect(page).toContain('@local/old-bundle')
  expect(page).toContain(zh.maintenanceSurface)
  expect(page).toContain(zh.maintenanceSurfaceWindowDays.replace('{days}', '30'))
  expect(page).toContain('cold-tool-a、cold-tool-b')
  expect(page).toContain('cold-skill')
  // No record at all: neither section is rendered, so nothing is filled with zeros.
  server.maintenance = maintenance({ proposals: [] })
  at({ page: 'maintenance', query: { tab: 'rsi' } })
  await remount()
  expect(text()).not.toContain(zh.maintenanceComponents)
  expect(text()).not.toContain(zh.maintenanceSurface)
})

it('renders old data without axes, components, surface or the new proposal fields without failing', async () => {
  server.maintenance = maintenance({ proposals: [proposal({ status: 'sent' })] })
  at({ page: 'maintenance', query: { tab: 'rsi' } })
  await mount()
  const page = text()
  // The compass falls back to the proposals and still shows the four axis rows in order.
  expect(page).toContain(zh.maintenanceAxes)
  expect(all('.dt-card-title').slice(0, MAINTENANCE_AXES.length).map(node => node.textContent))
    .toEqual(MAINTENANCE_AXES.map(axis => (zh as Record<string, string>)[`maintenanceAxis.${axis}`]))
  // The one old proposal lands in the unclassified group and keeps its card; nothing new is invented from nothing.
  expect(page).toContain(zh.maintenanceAxisUnclassified)
  expect(all('.dt-card')).toHaveLength(1)
  for (const label of [zh.maintenanceSavings, zh.maintenanceClosure, zh.maintenancePriority, zh.maintenanceSettledReason]) {
    expect(all('.dt-card .dt-kv > div').map(line => line.textContent).join('')).not.toContain(label)
  }
  expect(page).not.toContain(zh.maintenanceComponents)
  expect(page).not.toContain(zh.maintenanceSurface)
})
