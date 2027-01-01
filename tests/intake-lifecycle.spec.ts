/**
 * The external intake lifecycle (卷宗模块 5): every accepted external proposal is filed in the maintenance ledger
 * whatever its risk, a direct low / medium submission binds its landing ticket by the Trigger id, an observable
 * metric declared in `expectedSavings` opens the standard observation window, a static change closes on the landing
 * ticket's own review record, a non-completed ticket closes as dismissed without a cool-down, and the assessment
 * follows its proposal to a terminal state instead of staying dispatched.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Store } from '../src/app/store.ts'
import { KV } from '../src/kv.ts'
import type { Ticket } from '../src/core/index.ts'
import type { ViewHost } from '../src/app/views/records.ts'
import { Maintenance, type MaintenanceHost } from '../src/maintenance/service.ts'
import { proposalTriggerId, type AtomicProposal } from '../src/maintenance/proposal.ts'
import { Rsi, type RsiRecord } from '../src/maintenance/rsi.ts'

const NOW = '2026-12-19T12:00:00.000Z'
const DAY = 86_400_000
const at = (iso: string): Date => new Date(iso)
let directory: string
let store: Store
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'dsh-superagent-intake-')); store = new Store(join(directory, 'orchestrator.sqlite')) })
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })

const viewHost = (): ViewHost => ({ store, sources: { kind: () => undefined },
  links: () => () => ({ url: '', label: { zh: '', en: '' } }) }) as unknown as ViewHost
const serviceOf = (overrides: Partial<MaintenanceHost> = {}): Maintenance => new Maintenance({
  store, machine: { stateDir: directory }, settings: () => store.settings(),
  engine: { note: () => { throw new Error('no repair in this test') } },
  sessions: { relay: () => {}, executorSessions: () => [], liveSessions: () => undefined }, views: viewHost,
  now: () => at(NOW), closing: () => false, probes: [], ...overrides })
const rsiOf = (now: () => Date = () => at(NOW)): Rsi => new Rsi({ store, relay: () => {}, now })
/** Saves one ledger row through a typed local: the record's own fields (sentAt and the loop's bookkeeping) stay valid. */
const put = (record: RsiRecord): void => { store.maintenance.proposals.save(record) }

const proposal = (overrides: Partial<AtomicProposal> = {}): AtomicProposal => ({ atomId: 'acme/tool#trim',
  fingerprint: 'acme/tool#trim', actionKind: 'atomic_code_merge',
  upstream: { repo: 'acme/tool', path: 'src/x.ts', commit: 'abc1234', license: 'MIT' },
  localTarget: { pain: '日志噪音', target: 'src/maintenance/telemetry.ts' },
  planAndRollback: { steps: ['删掉死分支'], verify: 'pnpm exec vitest run tests/x.spec.ts', backup: 'state/backup/x', rollback: 'git checkout -- x' },
  risk: 'low', ...overrides })
const ticket = (id: string, extra: Partial<Ticket> = {}): Ticket => ({ id, title: id, decisionId: 'd', channels: [], assignments: [], inputs: [],
  undelivered: [], createdAt: NOW, updatedAt: NOW, origin: { triggerId: 'e1', triggerIds: ['e1'] },
  mandate: { strength: 'explicit', policyVersion: 'v', basis: { via: 'listed' }, actor: { source: 'feishu', id: 'ou_a' }, scope: '' }, ...extra })
const day = (date: string, metrics: Record<string, number>): { date: string; metrics: Record<string, number> } => ({ date, metrics })

describe('every accepted intake proposal is filed in the ledger', () => {
  it('files a low proposal with its intake metadata and binds the landing ticket by the Trigger id', () => {
    const received: string[] = []
    const service = serviceOf({ receive: trigger => { received.push(trigger.id); return 'stored' } })
    const submitted = proposal({ targetComponent: 'acme-tool', cleanup: '删掉死分支', repoClass: 'local_bundle',
      expectedSavings: { metric: 'tax.workerChars', kind: 'chars', current: 9000, target: 8000, amount: 1000 } })
    expect(service.submitProposal({ proposal: submitted })).toMatchObject({ status: 'accepted', receipt: { route: 'direct' } })
    const record = store.maintenance.proposals.get<RsiRecord>(`intake:${proposalTriggerId(submitted)}`)!
    expect(record).toMatchObject({ source: 'intake', axis: 'external_conversion', proposalKind: 'flow_fix', targetComponent: 'acme-tool',
      repoClass: 'local_bundle', cleanup: '删掉死分支', status: 'sent',
      expectedSavings: { metric: 'tax.workerChars', kind: 'chars', current: 9000, target: 8000, amount: 1000 } })
    expect(record.priorityScore).toBeGreaterThan(0)
    // A repeated submission of the same content finds its row and files nothing twice.
    service.submitProposal({ proposal: submitted })
    expect(store.maintenance.proposals.list().filter(row => row.source === 'intake')).toHaveLength(1)
    // The direct route spreads the landing ticket back onto the row by the Trigger id it came in under.
    const triggerId = proposalTriggerId(submitted)
    expect(received).toContain(triggerId)
    store.tickets.save(ticket('t-low', { origin: { triggerId, triggerIds: [triggerId] } }))
    service.bindAssessmentTicket('t-low')
    expect(store.maintenance.proposals.get<RsiRecord>(record.proposalId)!.ticketId).toBe('t-low')
  })

  it('files a high proposal too, and its assessment carries the declared metadata into the dispatched proposal', () => {
    const service = serviceOf({ receive: () => 'stored' })
    const submitted = proposal({ risk: 'high', targetComponent: 'acme-tool', cleanup: '删旧实现',
      expectedSavings: { metric: 'perf.rssMb', kind: 'mb', current: 1500, target: 1000, amount: 500 } })
    const result = service.submitProposal({ proposal: submitted })
    expect(result).toMatchObject({ status: 'accepted', receipt: { route: 'main-review' } })
    const assessmentId = result.status === 'accepted' ? result.receipt.assessmentId! : ''
    // A high proposal files no separate intake row: its assessment and dispatched proposal are the one ledger row.
    expect(store.maintenance.proposals.get<RsiRecord>(`intake:${proposalTriggerId(submitted)}`)).toBeUndefined()
    expect(store.maintenance.proposals.list().filter(row => row.source === 'intake')).toHaveLength(0)
    const assessment = store.maintenance.rsiBatches.get(assessmentId)!
    expect(assessment).toMatchObject({ axis: 'external_conversion', proposalKind: 'flow_fix', targetComponent: 'acme-tool',
      source: 'intake', expectedSavings: { metric: 'perf.rssMb', kind: 'mb', current: 1500, target: 1000, amount: 500 } })
    service.reviewAssessment(assessmentId, { verdict: 'approved', anchor: 'msg-1' })
    const record = store.maintenance.proposals.list().find(item => item.fingerprint === `rsi:assessment:${assessmentId}`) as RsiRecord
    expect(record).toMatchObject({ pointer: 'ticket', source: 'intake', axis: 'external_conversion',
      expectedSavings: { metric: 'perf.rssMb' } })
  })

  it('closes the whole high-risk chain to a terminal ledger row and counts the submission once', async () => {
    const service = serviceOf({ receive: () => 'stored' })
    const submitted = proposal({ risk: 'high', atomId: 'acme/tool#high-chain', fingerprint: 'acme/tool#high-chain',
      targetComponent: 'acme-tool', cleanup: '删旧分支', expectedSavings: { kind: 'lines', amount: 30 } })
    const result = service.submitProposal({ proposal: submitted })
    const assessmentId = result.status === 'accepted' ? result.receipt.assessmentId! : ''
    const ledger = () => store.maintenance.proposals.list().filter(row => row.source === 'intake')
    expect(ledger()).toHaveLength(0)
    service.reviewAssessment(assessmentId, { verdict: 'approved', anchor: 'msg-approve' })
    const dispatched = ledger().find(row => row.fingerprint === `rsi:assessment:${assessmentId}`)!
    expect(dispatched).toMatchObject({ status: 'sent', pointer: 'ticket', atomId: 'acme/tool#high-chain', source: 'intake',
      axis: 'external_conversion', proposalKind: 'flow_fix', targetComponent: 'acme-tool', repoClass: 'own_public',
      cleanup: '删旧分支', expectedSavings: { kind: 'lines', amount: 30 } })
    expect(dispatched.priorityScore).toBeGreaterThan(0)
    // The landing ticket comes in through the injected Trigger; the binding writes the ticket onto the proposal.
    const triggerId = store.maintenance.rsiBatches.get(assessmentId)!.injectedTriggerId!
    // The pipeline stores the injected Trigger with its assessment meta; the binding reads it back by the ticket origin.
    store.triggers.save({ id: triggerId, source: 'maintenance', threads: [{ source: 'maintenance', id: assessmentId }],
      actor: { source: 'maintenance', id: 'rsi' }, human: false, at: NOW, text: 'rsi assessment',
      meta: { kind: 'rsi_assessment', rsi_assessment_id: assessmentId, anchor: 'msg-approve', proposal_id: dispatched.proposalId } })
    store.tickets.save(ticket('t-high', { origin: { triggerId, triggerIds: [triggerId] },
      ended: { at: '2026-12-19T10:00:00.000Z', by: 'executor', outcome: 'completed' },
      assignments: [{ id: 'a1', state: 'ended', createdAt: NOW, startedAt: NOW, endedAt: '2026-12-19T10:00:00.000Z',
        report: { state: 'ready', summary: 'trimmed', at: '2026-12-19T10:00:00.000Z', by: 'review',
          verification: { command: 'pnpm exec vitest run tests/x.spec.ts', output: '1 passed' } } }] }))
    service.bindAssessmentTicket('t-high')
    expect(store.maintenance.proposals.get(dispatched.proposalId)).toMatchObject({ ticketId: 't-high' })
    const rsi = rsiOf(() => at('2026-12-19T23:00:00.000Z'))
    await rsi.verify()
    rsi.reconcile()
    const terminal = store.maintenance.proposals.get<RsiRecord>(dispatched.proposalId)!
    expect(terminal).toMatchObject({ status: 'verified_gain', settledReason: 'static_ticket_completed', ticketId: 't-high',
      closure: { basis: 'ticket_review', prunedLines: 30 } })
    expect(store.maintenance.rsiBatches.get(assessmentId)!.status).toBe('verified_gain')
    // No intake row is left in flight, and the funnel counts the atom once (assessment + dispatched proposal dedupe).
    expect(ledger().filter(row => row.status === 'sent' || row.status === 'accepted' || row.status === 'draft')).toEqual([])
    expect(ledger()).toHaveLength(1)
    const { dailyMetrics } = await import('../src/maintenance/telemetry.ts')
    const row = await dailyMetrics(store, at(NOW), { tickets: store.tickets.list() })
    expect(row.metrics).toMatchObject({ 'intake.submitted': 1, 'intake.accepted': 1, 'intake.landed': 1, 'intake.verifiedGain': 1 })
  })
})

describe('the observation window and static closure replace the pointer skip', () => {
  it('opens the standard window for an observable metric after the landing ticket completed', async () => {
    const landingAt = '2026-12-19T10:00:00.000Z'
    // The fast window closes 24h after landing (12-20T10:00): its one whole post day is 12-20, the equal-length
    // baseline day right before the landing day is 12-18.
    store.maintenance.metrics.save(day('2026-12-18', { 'tax.workerChars': 9000 }))
    store.maintenance.metrics.save(day('2026-12-20', { 'tax.workerChars': 8000 }))
    // Ten rounds after landing satisfy the fast window's sample count (24h).
    for (let index = 0; index < 10; index++) store.maintenance.sheets.add({ sheetId: `insp-20261219-${String(index).padStart(4, '0')}`,
      seq: index + 1, startedAt: new Date(Date.parse(landingAt) + 60_000 + index * 1000).toISOString(),
      finishedAt: new Date(Date.parse(landingAt) + 61_000 + index * 1000).toISOString(), durationMs: 100, trigger: 'scheduled',
      health: 'ok', status: 'completed', archivedAt: landingAt, stallCheck: { scanned: 0, holds: 0, stuck: 0, woken: [], repairs: [], unresolved: [] },
      findings: [], optimizationPaths: [], rsiBatchId: null, errors: [] })
    store.tickets.save(ticket('t-obs', { ended: { at: landingAt, by: 'executor', outcome: 'completed' } }))
    put({ proposalId: 'p-obs', fingerprint: 'intake:acme/tool#trim', target: 'src/x.ts', hypothesis: 'h', evidence: 'e',
      expectedDelta: 'd', risk: 'low', status: 'sent', baselineMetrics: {}, createdAt: NOW, sentAt: NOW, ticketId: 't-obs',
      pointer: 'ticket', source: 'intake', axis: 'external_conversion', proposalKind: 'flow_fix',
      expectedSavings: { metric: 'tax.workerChars', kind: 'chars', current: 9000, target: 8000, amount: 1000 } })
    store.maintenance.rsiBatches.save({ batchId: 'rsi-ext-20261219-1200-1', seq: 1, at: NOW, status: 'dispatched', sheetIds: [],
      paths: [], baselineMetrics: {}, expectedDelta: 'x', risk: 'low', proposalId: 'p-obs', source: 'intake' })
    // Before the window closes the record stays in flight with no verdict; only the applied time is recorded.
    await rsiOf(() => at('2026-12-20T00:00:00.000Z')).verify()
    expect(store.maintenance.proposals.get<RsiRecord>('p-obs')).toMatchObject({ status: 'sent', appliedAt: landingAt })
    expect(store.maintenance.proposals.get<RsiRecord>('p-obs')!.verifiedAt).toBeUndefined()
    // Once the window closes with the metric improved, the case draws its verdict and the assessment follows it.
    const rsi = rsiOf(() => at('2026-12-22T12:00:00.000Z'))
    const verified = await rsi.verify()
    expect(verified.map(item => item.proposalId)).toEqual(['p-obs'])
    const after = store.maintenance.proposals.get<RsiRecord>('p-obs')!
    expect(after).toMatchObject({ status: 'verified_gain', postMetrics: { 'tax.workerChars': 8000 } })
    expect(after.verifiedAt).toBeDefined()
    rsi.reconcile()
    expect(store.maintenance.rsiBatches.get('rsi-ext-20261219-1200-1')).toMatchObject({ status: 'verified_gain' })
  })

  it('closes a static intake change on its completed ticket, carrying the review verification and pruned lines', async () => {
    const landingAt = '2026-12-19T10:00:00.000Z'
    store.tickets.save(ticket('t-static', { ended: { at: landingAt, by: 'executor', outcome: 'completed' },
      assignments: [{ id: 'a1', state: 'ended', createdAt: NOW, startedAt: NOW, endedAt: landingAt,
        report: { state: 'ready', summary: 'trimmed dead branch', at: landingAt, by: 'review',
          verification: { command: 'pnpm exec vitest run tests/x.spec.ts', output: '1 passed' } } }] }))
    put({ proposalId: 'p-static', fingerprint: 'intake:acme/tool#trim', target: 'src/x.ts', hypothesis: 'h',
      evidence: 'e', expectedDelta: 'd', risk: 'low', status: 'sent', baselineMetrics: {}, createdAt: NOW, sentAt: NOW,
      ticketId: 't-static', pointer: 'ticket', source: 'intake', axis: 'external_conversion', proposalKind: 'flow_fix',
      expectedSavings: { kind: 'lines', amount: 40 } })
    store.maintenance.rsiBatches.save({ batchId: 'rsi-ext-20261219-1200-2', seq: 2, at: NOW, status: 'dispatched', sheetIds: [],
      paths: [], baselineMetrics: {}, expectedDelta: 'x', risk: 'low', proposalId: 'p-static', source: 'intake' })
    const rsi = rsiOf(() => at('2026-12-20T00:00:00.000Z'))
    const verified = await rsi.verify()
    expect(verified.map(item => item.proposalId)).toEqual(['p-static'])
    const after = store.maintenance.proposals.get<RsiRecord>('p-static')!
    expect(after).toMatchObject({ status: 'verified_gain', settledReason: 'static_ticket_completed',
      closure: { ticketId: 't-static', basis: 'ticket_review', prunedLines: 40 } })
    expect(after.closure!.note).toContain('1 passed')
    rsi.reconcile()
    expect(store.maintenance.rsiBatches.get('rsi-ext-20261219-1200-2')).toMatchObject({ status: 'verified_gain' })
  })

  it('closes a static change without a measured review output as inconclusive, never as a verified gain', async () => {
    const landingAt = '2026-12-19T10:00:00.000Z'
    store.tickets.save(ticket('t-nomeasure', { ended: { at: landingAt, by: 'executor', outcome: 'completed' },
      assignments: [{ id: 'a1', state: 'ended', createdAt: NOW, startedAt: NOW, endedAt: landingAt,
        report: { state: 'ready', summary: 'trimmed', at: landingAt, by: 'review' } }] }))
    put({ proposalId: 'p-nomeasure', fingerprint: 'intake:acme/tool#nomeasure', target: 'src/x.ts', hypothesis: 'h',
      evidence: 'e', expectedDelta: 'd', risk: 'low', status: 'sent', baselineMetrics: {}, createdAt: NOW, sentAt: NOW,
      ticketId: 't-nomeasure', pointer: 'ticket', source: 'intake', axis: 'external_conversion', proposalKind: 'flow_fix',
      expectedSavings: { kind: 'lines', amount: 40 } })
    store.maintenance.rsiBatches.save({ batchId: 'rsi-ext-20261219-1200-4', seq: 4, at: NOW, status: 'dispatched', sheetIds: [],
      paths: [], baselineMetrics: {}, expectedDelta: 'x', risk: 'low', proposalId: 'p-nomeasure', source: 'intake' })
    const rsi = rsiOf(() => at('2026-12-19T23:00:00.000Z'))
    const verified = await rsi.verify()
    expect(verified.map(item => item.proposalId)).toEqual(['p-nomeasure'])
    const after = store.maintenance.proposals.get<RsiRecord>('p-nomeasure')!
    // No measured before/after evidence: the case closes as inconclusive, not as a verified gain, and carries no pruned lines.
    expect(after).toMatchObject({ status: 'verified_inconclusive', settledReason: 'static_ticket_completed',
      closure: { ticketId: 't-nomeasure', basis: 'ticket_completed' } })
    expect(after.closure!.note).toContain('无复核实测输出')
    expect(after.closure!.prunedLines).toBeUndefined()
    expect(store.keys(KV.maintenance.proposalCooldown('intake:acme/tool#nomeasure'))).toEqual([])
    rsi.reconcile()
    expect(store.maintenance.rsiBatches.get('rsi-ext-20261219-1200-4')).toMatchObject({ status: 'verified_inconclusive' })
  })

  it('closes a non-completed landing as dismissed without a cool-down, and the assessment follows', () => {
    const landingAt = '2026-12-19T10:00:00.000Z'
    store.tickets.save(ticket('t-drop', { ended: { at: landingAt, by: 'executor', outcome: 'dropped' } }))
    put({ proposalId: 'p-drop', fingerprint: 'intake:acme/tool#drop', target: 'src/x.ts', hypothesis: 'h',
      evidence: 'e', expectedDelta: 'd', risk: 'low', status: 'sent', baselineMetrics: {}, createdAt: NOW, sentAt: NOW,
      ticketId: 't-drop', pointer: 'ticket', source: 'intake', axis: 'external_conversion', proposalKind: 'flow_fix' })
    store.maintenance.rsiBatches.save({ batchId: 'rsi-ext-20261219-1200-3', seq: 3, at: NOW, status: 'dispatched', sheetIds: [],
      paths: [], baselineMetrics: {}, expectedDelta: 'x', risk: 'low', proposalId: 'p-drop', source: 'intake' })
    const rsi = rsiOf(() => at('2026-12-20T00:00:00.000Z'))
    rsi.reconcile()
    expect(store.maintenance.proposals.get<RsiRecord>('p-drop')).toMatchObject({ status: 'dismissed', settledReason: 'ticket_dropped' })
    expect(store.maintenance.rsiBatches.get('rsi-ext-20261219-1200-3')).toMatchObject({ status: 'dismissed' })
    // No 14-day cool-down is written for a case that merely ended: a real recurrence must still be proposed.
    expect(store.keys(KV.maintenance.proposalCooldown('intake:acme/tool#drop'))).toEqual([])
  })

  it('writes the machine-readable target sheet atomically to the configured path, or under stateDir by default', () => {
    const target = join(directory, 'nested', 'targets.json')
    store.maintenance.metrics.save(day('2026-12-19', { 'arch.deadExports': 9, 'swarm.reclaims': 12, 'intake.submitted': 20,
      'intake.landed': 2 }))
    const rsi = new Rsi({ store, relay: () => {}, now: () => at(NOW), exportTargetsPath: target })
    expect(rsi.exportTargets()).toBe(target)
    const sheet = JSON.parse(readFileSync(target, 'utf8')) as { generatedAt: string
      axes: { axis: string; health: string; redLines: { metric: string }[] }[]
      targets: { axis: string; targetComponent: string; metric: string; currentValue: number; threshold: number; symptom: string; desiredAction: string }[] }
    expect(sheet.generatedAt).toBe(NOW)
    expect(sheet.axes.map(axis => axis.axis)).toEqual(['anti_bloat', 'perf_cost', 'flow_waste', 'external_conversion'])
    expect(sheet.axes.find(axis => axis.axis === 'anti_bloat')).toMatchObject({ health: 'warn' })
    expect(sheet.axes.find(axis => axis.axis === 'external_conversion')).toMatchObject({ health: 'red' })
    expect(sheet.axes.find(axis => axis.axis === 'perf_cost')).toMatchObject({ health: 'ok', redLines: [] })
    expect(sheet.targets.length).toBeLessThanOrEqual(5)
    expect(sheet.targets[0]).toMatchObject({ axis: 'external_conversion', metric: 'intake.landed', currentValue: 2, threshold: 10,
      desiredAction: 'improve_intake_conversion' })
    expect(sheet.targets.some(item => item.metric === 'arch.deadExports' && item.desiredAction === 'prune_dead_code'
      && item.targetComponent.length > 0)).toBe(true)
    expect(sheet.targets.some(item => item.metric === 'swarm.reclaims' && item.desiredAction === 'reduce_swarm_reclaims')).toBe(true)
    // Without a configured path the sheet lands under the state directory; a temp file is renamed away.
    const defaulted = new Rsi({ store, relay: () => {}, now: () => at(NOW), stateDir: directory })
    expect(defaulted.exportTargets()).toBe(join(directory, 'rsi-bottleneck-targets.json'))
    expect(existsSync(join(directory, 'rsi-bottleneck-targets.json'))).toBe(true)
    expect(existsSync(`${join(directory, 'rsi-bottleneck-targets.json')}.${process.pid}.tmp`)).toBe(false)
  })

  it('counts the intake funnel of the day in the telemetry row', async () => {
    const { dailyMetrics } = await import('../src/maintenance/telemetry.ts')
    store.tickets.save(ticket('t-land', { ended: { at: '2026-12-19T09:00:00.000Z', by: 'executor', outcome: 'completed' } }))
    put({ proposalId: 'i-1', fingerprint: 'intake:a', target: 'x', hypothesis: 'h', evidence: 'e', expectedDelta: 'd',
      risk: 'low', status: 'verified_gain', baselineMetrics: {}, createdAt: '2026-12-19T01:00:00.000Z', sentAt: '2026-12-19T01:00:00.000Z',
      verifiedAt: '2026-12-19T11:00:00.000Z', ticketId: 't-land', source: 'intake',
      closure: { at: '2026-12-19T11:00:00.000Z', ticketId: 't-land', basis: 'ticket_review', note: 'n', prunedLines: 12 } })
    put({ proposalId: 'i-2', fingerprint: 'intake:b', target: 'x', hypothesis: 'h', evidence: 'e', expectedDelta: 'd',
      risk: 'low', status: 'verified_regress', baselineMetrics: {}, createdAt: '2026-12-19T02:00:00.000Z', sentAt: '2026-12-19T02:00:00.000Z',
      verifiedAt: '2026-12-19T10:00:00.000Z', source: 'intake' })
    put({ proposalId: 'rule-1', fingerprint: 'rule:x', target: 'x', hypothesis: 'h', evidence: 'e', expectedDelta: 'd',
      risk: 'low', status: 'draft', baselineMetrics: {}, createdAt: '2026-12-19T03:00:00.000Z', source: 'tax.pressure' })
    const row = await dailyMetrics(store, at(NOW), { tickets: store.tickets.list() })
    expect(row.metrics).toMatchObject({ 'intake.submitted': 2, 'intake.accepted': 2, 'intake.landed': 1, 'intake.prunedLines': 12,
      'intake.verifiedGain': 1, 'intake.verifiedRegress': 1 })
    // The rule draft is not an intake row: another day counts nothing from this day.
    const quiet = await dailyMetrics(store, at(new Date(Date.parse(NOW) + DAY).toISOString()), { tickets: store.tickets.list() })
    expect(Object.keys(quiet.metrics).filter(key => key.startsWith('intake.'))).toEqual([])
  })
})
