/**
 * The external atomic proposal route (卷宗 §3.1): the deterministic Trigger id that makes a retried submission
 * idempotent, the Trigger text and machine fields the Eval reads, and the two routes the maintenance service takes -
 * low/medium straight into `Passes.receive`, high into the single assessment slot the front hall reviews.
 *
 * They run on a real Store in a temporary directory with an injected clock and a collecting receive seam, so no test
 * depends on the wall clock or on the host.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Store } from '../src/app/store.ts'
import { Maintenance, type MaintenanceHost } from '../src/maintenance/service.ts'
import { INTAKE_SPOOL_DIR, ProposalSubmissionSchema, proposalTrigger, proposalTriggerId, type AtomicProposal } from '../src/maintenance/proposal.ts'
import type { RsiRecord } from '../src/maintenance/rsi.ts'
import type { ViewHost } from '../src/app/views/records.ts'
import type { ReceiveResult, Trigger } from '../src/core/index.ts'
import { contractId } from '../src/core/index.ts'

const NOW = '2026-12-19T12:00:00.000Z'
let directory: string
let store: Store
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'dsh-superagent-proposal-')); store = new Store(join(directory, 'orchestrator.sqlite')) })
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })

/** A compliant proposal of 卷宗 §3.1; each test overrides only the field it is about. */
const baseProposal = (overrides: Partial<AtomicProposal> = {}): AtomicProposal => ({
  atomId: 'acme/tool#trace-viewer',
  fingerprint: 'acme/tool#trace-viewer',
  actionKind: 'atomic_code_merge',
  upstream: { repo: 'acme/tool', path: 'src/trace/viewer.ts', commit: 'abc1234', license: 'MIT' },
  localTarget: { pain: '上下文里看不出工具调用耗时', target: 'src/app/views/tickets.ts' },
  planAndRollback: { steps: ['把上游的耗时聚合函数移植成独立模块', '在视图里接一行调用'], verify: 'pnpm vitest run tests/trace.spec.ts',
    backup: 'state/backup/tickets.ts.20261220', rollback: 'git checkout -- src/app/views/tickets.ts' },
  risk: 'low',
  ...overrides,
})
const viewHost = (): ViewHost => ({ store, sources: { kind: () => undefined },
  links: () => () => ({ url: '', label: { zh: '', en: '' } }) }) as unknown as ViewHost
const serviceOf = (overrides: Partial<MaintenanceHost> = {}): Maintenance => new Maintenance({
  store, machine: { stateDir: directory }, settings: () => store.settings(),
  engine: { note: () => { throw new Error('no repair in this test') } },
  sessions: { relay: () => {}, executorSessions: () => [], liveSessions: () => undefined }, views: viewHost,
  now: () => new Date(NOW), closing: () => false, ...overrides })

describe('proposal Trigger', () => {
  it('names one Trigger per proposal content, stable across key order and different for a revised plan', () => {
    const proposal = baseProposal()
    const reordered = { risk: proposal.risk, planAndRollback: proposal.planAndRollback, localTarget: proposal.localTarget,
      upstream: proposal.upstream, actionKind: proposal.actionKind, fingerprint: proposal.fingerprint, atomId: proposal.atomId } as AtomicProposal
    expect(proposalTriggerId(reordered)).toBe(proposalTriggerId(proposal))
    const revised = baseProposal({ planAndRollback: { ...proposal.planAndRollback, steps: ['换一种改法'] } })
    expect(proposalTriggerId(revised)).not.toBe(proposalTriggerId(proposal))
  })

  it('carries every field the worker needs into the text and the machine fields into meta', () => {
    const proposal = baseProposal()
    const origin = { file: 'state/trending-proposals/2026-12-20.json', script: 'scripts/trending-intake.mjs' }
    const trigger = proposalTrigger(proposal, origin, NOW)
    for (const text of [proposal.atomId, proposal.fingerprint, proposal.upstream.repo, proposal.upstream.path!, proposal.upstream.commit!,
      proposal.upstream.license, proposal.localTarget.pain, proposal.localTarget.target, ...proposal.planAndRollback.steps,
      proposal.planAndRollback.verify, proposal.planAndRollback.backup, proposal.planAndRollback.rollback, origin.file]) expect(trigger.text).toContain(text)
    expect(trigger.meta).toMatchObject({ kind: 'atomic_proposal', atom_id: proposal.atomId, fingerprint: proposal.fingerprint,
      action_kind: proposal.actionKind, risk: proposal.risk, upstream_repo: proposal.upstream.repo,
      upstream_license: proposal.upstream.license, upstream_path: proposal.upstream.path, upstream_commit: proposal.upstream.commit,
      local_target: proposal.localTarget.target, proposal_file: origin.file, submitted_by: origin.script })
  })

  it('uses the internal maintenance source and one thread per fingerprint', () => {
    const trigger = proposalTrigger(baseProposal(), undefined, NOW)
    expect(trigger).toMatchObject({ source: 'maintenance', human: false, at: NOW,
      actor: { source: 'maintenance', id: 'intake' }, threads: [{ source: 'maintenance', id: 'proposal:acme/tool#trace-viewer' }] })
  })
})

describe('submitting a proposal', () => {
  it('sends a low or medium proposal into the pipeline and reports the Trigger', () => {
    const received: Trigger[] = []
    const service = serviceOf({ receive: trigger => { received.push(trigger); return 'stored' } })
    const result = service.submitProposal({ proposal: baseProposal() })
    expect(result).toMatchObject({ status: 'accepted', receipt: { accepted: true, route: 'direct', duplicate: false } })
    expect(received).toHaveLength(1)
    expect(received[0]!.id).toBe(proposalTriggerId(baseProposal()))
    expect(result.status === 'accepted' && result.receipt.triggerId).toBe(received[0]!.id)
  })

  it('reports a retried submission as a duplicate under the same id', () => {
    const received: Trigger[] = []
    const service = serviceOf({ receive: trigger => { received.push(trigger); return 'duplicate' } })
    expect(service.submitProposal({ proposal: baseProposal() }))
      .toMatchObject({ status: 'accepted', receipt: { duplicate: true, proposalId: proposalTriggerId(baseProposal()) } })
    expect(received).toHaveLength(1)
  })

  it('reports a Trigger the source scope filtered', () => {
    const service = serviceOf({ receive: () => 'filtered' })
    expect(service.submitProposal({ proposal: baseProposal() })).toEqual({ status: 'filtered' })
  })

  it('refuses while the runtime closes or without a receive seam', () => {
    const closed = serviceOf({ closing: () => true, receive: () => 'stored' })
    expect(closed.submitProposal({ proposal: baseProposal() })).toEqual({ status: 'unavailable' })
    expect(serviceOf().submitProposal({ proposal: baseProposal() })).toEqual({ status: 'unavailable' })
  })

  it('keeps a high proposal for the front hall in the single review slot instead of the pipeline', () => {
    const received: Trigger[] = []
    const front: { id: string; text: string }[] = []
    const service = serviceOf({ receive: trigger => { received.push(trigger); return 'stored' },
      front: (id, text) => { front.push({ id, text }) } })
    const result = service.submitProposal({ proposal: baseProposal({ risk: 'high' }) })
    expect(result).toMatchObject({ status: 'accepted', receipt: { route: 'main-review', duplicate: false } })
    const assessment = store.maintenance.rsiBatches.latest()!
    expect(assessment).toMatchObject({ status: 'pending_main_review', risk: 'high', sheetIds: [],
      external: { atomId: 'acme/tool#trace-viewer', fingerprint: 'acme/tool#trace-viewer' } })
    expect(assessment.batchId).toMatch(/^rsi-ext-/)
    expect(result.status === 'accepted' && result.receipt.assessmentId).toBe(assessment.batchId)
    expect(received).toHaveLength(0)
    expect(front).toHaveLength(1)
    // 只发契约唤醒签；评审包全文在契约台账的 facts 里。
    expect(front[0]!.id).toBe(`contract:${contractId(`rsi-review:${assessment.batchId}`)}`)
    const contract = store.contracts.get(contractId(`rsi-review:${assessment.batchId}`))!
    expect(contract).toMatchObject({ kind: 'rsi_review', assessmentId: assessment.batchId, status: 'open' })
    expect(contract.facts).toContain(assessment.batchId)
    expect(contract.facts).toContain('待前厅裁决')
  })

  it('returns the pending assessment for the same fingerprint, refuses another high one, and cools a rejected fingerprint', () => {
    const service = serviceOf()
    const first = service.submitProposal({ proposal: baseProposal({ risk: 'high' }) })
    const pendingId = first.status === 'accepted' ? first.receipt.assessmentId! : ''
    expect(service.submitProposal({ proposal: baseProposal({ risk: 'high' }) }))
      .toMatchObject({ status: 'accepted', receipt: { duplicate: true, proposalId: pendingId } })
    const other = baseProposal({ atomId: 'acme/other#x', fingerprint: 'acme/other#x', risk: 'high' })
    expect(service.submitProposal({ proposal: other })).toEqual({ status: 'busy', pendingId })
    service.reviewAssessment(pendingId, { verdict: 'rejected' })
    const cooled = service.submitProposal({ proposal: baseProposal({ risk: 'high' }) })
    expect(cooled).toMatchObject({ status: 'cooldown' })
    // 前厅裁定②：服务端驳回冷却守 14 天，常数不改。
    expect(cooled.status === 'cooldown' ? Date.parse(cooled.until) - Date.parse(NOW) : 0).toBe(14 * 24 * 60 * 60 * 1000)
    // The verdict freed the slot: another fingerprint is taken.
    expect(service.submitProposal({ proposal: other })).toMatchObject({ status: 'accepted', receipt: { duplicate: false } })
  })

  it('dispatches an approved high proposal as a Trigger and keeps its plan in the task package', () => {
    const triggers: Trigger[] = []
    const service = serviceOf({ receive: trigger => { triggers.push(trigger); return 'stored' as ReceiveResult } })
    const submitted = service.submitProposal({ proposal: baseProposal({ risk: 'high' }) })
    const id = submitted.status === 'accepted' ? submitted.receipt.assessmentId! : ''
    const reviewed = service.reviewAssessment(id, { verdict: 'approved', anchor: 'msg-9' })!
    expect(reviewed).toMatchObject({ status: 'dispatched', injectedTriggerId: `rsi-assessment:${id}:msg-9` })
    expect(triggers).toHaveLength(1)
    expect(triggers[0]!.text).toContain('trace-viewer')
    expect(triggers[0]!.text).toContain('验活判据')
    expect(triggers[0]!.text).toContain('一键回滚')
    expect(triggers[0]!.meta).toMatchObject({ rsi_assessment_id: id, anchor: 'msg-9' })
  })

  it('raises a self-reported low risk when the landing point itself is graded high', () => {
    const received: Trigger[] = []
    const service = serviceOf({ receive: trigger => { received.push(trigger); return 'stored' } })
    const result = service.submitProposal({ proposal: baseProposal({ localTarget: { pain: '准入逻辑重复', target: 'src/policy.ts' } }) })
    expect(result).toMatchObject({ status: 'accepted', receipt: { route: 'main-review' } })
    expect(received).toHaveLength(0)
    // ⑥ 评估单与 paths 的风险用同一判据（影响面分级）：自评 low、落点 src/policy.ts 判 high，两处都必须 high。
    const assessment = store.maintenance.rsiBatches.latest()!
    expect(assessment.risk).toBe('high')
    expect(assessment.paths[0]!.risk).toBe('high')
    // ⑤ 不造假基线：评估单写明验活由落地工单复核层实跑；没有声明可观测指标时按工单复核记录的实测前后对照结案。
    expect(assessment.baselineMetrics).toEqual({})
    expect(assessment.expectedDelta).toContain('验活由落地工单复核层')
    expect(assessment.expectedDelta).toContain('实测前后对照结案')
  })

  it('keeps one review slot per lane: an RSI window waiting does not refuse an external proposal', () => {
    // ① RSI lane 已有一张待审（没有 external 字段），外部 lane 仍可收件，不再 409 busy。
    store.maintenance.rsiBatches.save({ batchId: 'rsi-20261219-1200-1', seq: 1, at: NOW, status: 'pending_main_review',
      sheetIds: [], paths: [], baselineMetrics: {}, expectedDelta: 'RSI 窗口', risk: 'high' })
    const front: { id: string; text: string }[] = []
    const service = serviceOf({ front: (id, text) => { front.push({ id, text }) } })
    const first = service.submitProposal({ proposal: baseProposal({ risk: 'high' }) })
    expect(first).toMatchObject({ status: 'accepted', receipt: { route: 'main-review', duplicate: false } })
    const externalId = first.status === 'accepted' ? first.receipt.assessmentId! : ''
    expect(externalId).toMatch(/^rsi-ext-/)
    expect(front).toHaveLength(1)
    // 同 lane 的第二张仍被挡住，而且指出的是外部那张，不是 RSI 那张。
    const other = baseProposal({ atomId: 'acme/other#x', fingerprint: 'acme/other#x', risk: 'high' })
    expect(service.submitProposal({ proposal: other })).toEqual({ status: 'busy', pendingId: externalId })
    // 两张待审各按自己的 id 裁决：外部这张批了，RSI 那张仍在等。
    expect(service.reviewAssessment(externalId, { verdict: 'approved', anchor: 'msg-1' })).toMatchObject({ status: 'dispatched' })
    expect(store.maintenance.rsiBatches.get('rsi-20261219-1200-1')).toMatchObject({ status: 'pending_main_review' })
  })

  it('leaves an external proposal out of the 7-day window: the landing ticket verifies it, the record keeps the pointer', async () => {
    const service = serviceOf({ receive: () => 'stored' })
    const submitted = service.submitProposal({ proposal: baseProposal({ risk: 'high' }) })
    const id = submitted.status === 'accepted' ? submitted.receipt.assessmentId! : ''
    service.reviewAssessment(id, { verdict: 'approved', anchor: 'msg-2' })
    const record = store.maintenance.proposals.list().find(item => item.fingerprint === `rsi:assessment:${id}`) as RsiRecord
    expect(record).toMatchObject({ pointer: 'ticket', baselineMetrics: {}, status: 'sent' })
    expect(record.expectedDelta).toContain('验活由落地工单复核层')
    // 把观察窗挪到过去：没有指针时 verify 会盖 verifiedAt，有指针时原样不动。
    store.maintenance.proposals.save(Object.assign({}, record, { windowEnd: '2026-12-18T00:00:00.000Z' }))
    await service.rsi.verify()
    const after = store.maintenance.proposals.get(record.proposalId)! as RsiRecord
    expect(after).toMatchObject({ status: 'sent' })
    expect(after.verifiedAt).toBeUndefined()
    expect(after.postMetrics).toBeUndefined()
  })
})

describe('loopback intake spool', () => {
  const pendingDir = () => join(directory, INTAKE_SPOOL_DIR, 'pending')
  const receiptsDir = () => join(directory, INTAKE_SPOOL_DIR, 'receipts')
  const enqueue = (name: string, content: unknown) => {
    mkdirSync(pendingDir(), { recursive: true })
    writeFileSync(join(pendingDir(), name), typeof content === 'string' ? content : JSON.stringify(content))
  }
  const receiptOf = (name: string) => JSON.parse(readFileSync(join(receiptsDir(), name), 'utf8')) as { status: number; body: Record<string, unknown>; at: string }

  it('drains low/medium proposals through submitProposal and writes atomic receipts', () => {
    const received: Trigger[] = []
    const service = serviceOf({ receive: trigger => { received.push(trigger); return 'stored' } })
    enqueue('req-1.json', { proposal: baseProposal(), origin: { file: 'state/proposals/2026-12-31.json', script: 'test' } })
    expect(service.drainIntakeSpool()).toBe(1)
    expect(received).toHaveLength(1)
    expect(existsSync(join(pendingDir(), 'req-1.json'))).toBe(false)
    expect(receiptOf('req-1.json')).toMatchObject({ status: 200, body: { accepted: true, route: 'direct', duplicate: false, triggerId: received[0]!.id } })
  })

  it('routes high-risk spooled proposals to main-review and reports 409 busy on a second one', () => {
    const front: string[] = []
    const service = serviceOf({ front: id => { front.push(id) }, receive: () => 'stored' })
    enqueue('high-1.json', { proposal: baseProposal({ risk: 'high' }) })
    enqueue('high-2.json', { proposal: baseProposal({ atomId: 'acme/tool#second', fingerprint: 'acme/tool#second', risk: 'high' }) })
    expect(service.drainIntakeSpool()).toBe(2)
    expect(front).toHaveLength(1)
    const first = receiptOf('high-1.json')
    expect(first).toMatchObject({ status: 200, body: { accepted: true, route: 'main-review' } })
    const second = receiptOf('high-2.json')
    expect(second.status).toBe(409)
    expect(String(second.body.error)).toContain(String(first.body.assessmentId))
  })

  it('rejects malformed or schema-invalid spooled files with 400 and prunes expired receipts', () => {
    const service = serviceOf({ receive: () => 'stored' })
    mkdirSync(receiptsDir(), { recursive: true })
    const stale = join(receiptsDir(), 'old-receipt.json')
    writeFileSync(stale, '{"status":200}\n')
    const oldTime = new Date(Date.parse(NOW) - 48 * 3600_000)
    utimesSync(stale, oldTime, oldTime)
    enqueue('bad-json.json', '{not json')
    enqueue('bad-shape.json', { proposal: { atomId: 'only-id' } })
    expect(service.drainIntakeSpool()).toBe(2)
    expect(receiptOf('bad-json.json').status).toBe(400)
    expect(receiptOf('bad-shape.json').status).toBe(400)
    expect(existsSync(stale)).toBe(false)
  })

  it('accepts a Phase 2 new-format proposal through spool (prune_or_simplify + cleanup + expectedSavings)', () => {
    const received: Trigger[] = []
    const service = serviceOf({ receive: trigger => { received.push(trigger); return 'stored' } })
    const proposal = baseProposal({
      atomId: 'acme/tool#dead-export-prune',
      fingerprint: 'acme/tool#dead-export-prune',
      actionKind: 'prune_or_simplify',
      targetAxis: 'anti_bloat',
      targetComponent: 'dsh-superagent-general',
      cleanup: { replaces: 'src/maintenance/unused.ts', removeTargets: ['src/maintenance/unused.ts'], rationale: '零引用死代码' },
      expectedSavings: { metric: '净删行数', targetDelta: -20, verifyCmd: 'pnpm typecheck' },
    })
    enqueue('phase2.json', { proposal, origin: { script: 'test' } })
    expect(service.drainIntakeSpool()).toBe(1)
    expect(receiptOf('phase2.json')).toMatchObject({ status: 200, body: { accepted: true, route: 'direct' } })
    expect(received).toHaveLength(1)
    expect(received[0]!.meta).toMatchObject({ action_kind: 'prune_or_simplify', target_axis: 'anti_bloat', target_component: 'dsh-superagent-general' })
  })
})

describe('Phase 2 proposal contract (schema alignment with workspace proposal-shapes.js)', () => {
  const parse = (proposal: unknown) => ProposalSubmissionSchema.safeParse({ proposal })
  const ok = (proposal: unknown) => expect(parse(proposal).success).toBe(true)
  const bad = (proposal: unknown, path0?: string) => {
    const r = parse(proposal)
    expect(r.success).toBe(false)
    if (!r.success && path0) expect(r.error.issues.some(i => i.path.some(seg => String(seg) === path0))).toBe(true)
  }

  const phase2Base = () => ({
    ...baseProposal(),
    actionKind: 'atomic_code_merge' as const,
    targetAxis: 'perf_cost' as const,
    targetComponent: 'dsh-superagent-general',
    cleanup: { replaces: 'none', removeTargets: [] as string[], rationale: '纯新增，不替换旧路径；无新增常驻依赖' },
    expectedSavings: { metric: 'P90 维护轮耗时', targetDelta: '-10%', verifyCmd: 'pnpm vitest run tests/proposal-intake.spec.ts' },
  })

  it('keeps old-format proposals valid (backward compat, no new fields)', () => {
    ok(baseProposal())
    ok(baseProposal({ actionKind: 'hot_load_plugin' }))
    ok(baseProposal({ actionKind: 'hot_swap_plugin' }))
    ok(baseProposal({ actionKind: 'atomic_code_merge', risk: 'medium' }))
  })

  it('accepts prune_or_simplify as actionKind in new format', () => {
    ok({
      ...baseProposal({ atomId: 'acme/tool#dead-prune', fingerprint: 'acme/tool#dead-prune' }),
      actionKind: 'prune_or_simplify',
      targetAxis: 'anti_bloat',
      targetComponent: 'dsh-free-search',
      cleanup: { replaces: 'src/old-index.ts', removeTargets: ['src/old-index.ts'], rationale: '旧入口已无调用' },
      expectedSavings: { metric: '净删行数', targetDelta: 120, verifyCmd: 'pnpm typecheck' },
    })
  })

  it('treats any new field as new-format and requires cleanup + expectedSavings', () => {
    bad({ ...baseProposal(), targetAxis: 'anti_bloat' }, 'cleanup')
    bad({ ...baseProposal(), targetComponent: 'dsh-superagent-general' }, 'cleanup')
    bad({ ...phase2Base(), cleanup: undefined }, 'cleanup')
    bad({ ...phase2Base(), expectedSavings: undefined }, 'expectedSavings')
  })

  it('rejects prune_or_simplify / hot_swap_plugin when replaces is none or removeTargets is empty', () => {
    bad({
      ...phase2Base(),
      actionKind: 'prune_or_simplify',
      atomId: 'acme/tool#x', fingerprint: 'acme/tool#x',
      cleanup: { replaces: 'none', removeTargets: [], rationale: 'x' },
    }, 'replaces')
    bad({
      ...phase2Base(),
      actionKind: 'hot_swap_plugin',
      atomId: 'acme/tool#y', fingerprint: 'acme/tool#y',
      cleanup: { replaces: 'src/old.ts', removeTargets: [] },
    }, 'removeTargets')
  })

  it('allows atomic_code_merge/hot_load_plugin pure-add only with replaces:none + rationale + empty removeTargets', () => {
    ok(phase2Base())
    bad({ ...phase2Base(), cleanup: { replaces: 'none', removeTargets: [] } }, 'rationale')
    bad({ ...phase2Base(), cleanup: { replaces: 'none', removeTargets: ['a.ts'], rationale: 'x' } }, 'removeTargets')
    ok({ ...phase2Base(), cleanup: { replaces: 'src/old.ts', removeTargets: ['src/old.ts'] } })
    bad({ ...phase2Base(), cleanup: { replaces: 'src/old.ts', removeTargets: [] } }, 'removeTargets')
  })

  it('validates targetAxis enum and targetComponent non-empty', () => {
    bad({ ...phase2Base(), targetAxis: 'unknown_axis' }, 'targetAxis')
    bad({ ...phase2Base(), targetComponent: '   ' }, 'targetComponent')
  })

  it('validates expectedSavings shape (metric, targetDelta string|number, verifyCmd)', () => {
    bad({ ...phase2Base(), expectedSavings: { metric: '', targetDelta: 1, verifyCmd: 'x' } }, 'expectedSavings')
    bad({ ...phase2Base(), expectedSavings: { metric: 'm', targetDelta: '  ', verifyCmd: 'x' } }, 'expectedSavings')
    bad({ ...phase2Base(), expectedSavings: { metric: 'm', targetDelta: 1, verifyCmd: '' } }, 'expectedSavings')
    bad({ ...phase2Base(), expectedSavings: { metric: 'm', targetDelta: {}, verifyCmd: 'x' } }, 'expectedSavings')
    ok({ ...phase2Base(), expectedSavings: { metric: '净删行数', targetDelta: 12, verifyCmd: 'pnpm typecheck' } })
  })
})
