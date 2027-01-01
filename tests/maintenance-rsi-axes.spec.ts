/**
 * The four-axis compass and the deterministic net-yield priority (卷宗模块 3): every rule belongs to exactly one
 * axis and stamps its metadata on every proposal, the priority score is a pure formula, and the new rules fire only
 * on their own evidence floors (dead exports / orphan files / unused bundles / net growth, the round P90 with enough
 * samples and its slowest stage, swarm reclaims, the zero-call surface, and the intake funnel). All data is neutral.
 */
import { describe, expect, it } from 'vitest'
import type { ArchitectureSnapshot, MaintenancePerf, MaintenanceSurface } from '../src/kv.ts'
import type { MaintenanceMetricDay } from '../src/app/views/maintenance.ts'
import { LIMITS } from '../src/limits.ts'
import { AXES, KERNEL_COMPONENT, priorityScoreOf, prMandateOf, savingYield } from '../src/maintenance/rsi/paths.ts'
import { RSI_RULES, RULE_META } from '../src/maintenance/rsi/rules.ts'
import type { RsiContext } from '../src/maintenance/rsi/types.ts'
import { ARCH_DEAD_EXPORTS, ARCH_MAX_PATHS, ARCH_NET_LINE_GROWTH, ARCH_ORPHAN_FILES, ARCH_UNUSED_BUNDLES, FOLLOWUP_BACKLOG, PERF_RSS_MB,
  PERF_ROUND_MIN_SAMPLES, PERF_ROUND_P90_MS, SURFACE_ZERO_CALL_MIN, SWARM_NUDGE_HOTSPOT, SWARM_RECLAIMS_HOTSPOT, TAX_PRESSURE } from '../src/maintenance/thresholds.ts'

const NOW = '2026-12-23T12:00:00.000Z'
const at = (iso: string): Date => new Date(iso)
const day = (date: string, metrics: Record<string, number>): MaintenanceMetricDay => ({ date, metrics })
const context = (overrides: Partial<RsiContext> = {}): RsiContext => ({ now: at(NOW), days: [], inspections: [], tickets: [], outbox: [], ...overrides })
const runRule = (id: string, ctx: RsiContext) => RSI_RULES.find(rule => rule.id === id)!.run(ctx)
const snapshot = (overrides: Partial<ArchitectureSnapshot> = {}): ArchitectureSnapshot => ({ at: NOW, sourceFiles: 10, sourceLines: 1000,
  maxModuleLines: 100, largeModules: 0, duplicateGroups: 0, growthStreak: 0, ...overrides })

describe('priority score and component classes', () => {
  it('scores severity x (1 + over-line) x component weight x (1 + saving yield), rounded to two decimals', () => {
    // warn 1, own_public 1.5, overLine 1 (factor 2), no saving: 1 * 2 * 1.5 * 1 = 3.
    expect(priorityScoreOf({ severity: 'warn' })).toBe(3)
    expect(priorityScoreOf({ severity: 'mismatch', repoClass: 'own_public' })).toBe(9)
    expect(priorityScoreOf({ severity: 'warn', repoClass: 'local_bundle' })).toBe(2.4)
    expect(priorityScoreOf({ severity: 'warn', repoClass: 'upstream_pr_eligible' })).toBe(2.6)
    expect(priorityScoreOf({ severity: 'warn', repoClass: 'third_party_readonly' })).toBe(1)
    // over-line ratio is capped at 4: 1 * 5 * 1.5 = 7.5.
    expect(priorityScoreOf({ severity: 'warn', overLine: 9 })).toBe(7.5)
    expect(priorityScoreOf({ severity: 'warn', overLine: 2 })).toBe(4.5)
    // A quantified saving adds its yield: half the reading saved doubles the factor at most.
    expect(priorityScoreOf({ severity: 'warn', savings: { kind: 'lines', from: 100, to: 50, amount: 50 } })).toBe(4.5)
    expect(priorityScoreOf({ severity: 'mismatch', overLine: 3, repoClass: 'upstream_pr_eligible',
      savings: { kind: 'ms', metric: 'perf.roundP90Ms', from: 200, to: 100, amount: 100 } })).toBe(23.4)
  })

  it('derives the saving yield from the share of the reading a change moves', () => {
    expect(savingYield(undefined)).toBe(0)
    expect(savingYield({ kind: 'lines', from: 100, to: 40, amount: 60 })).toBe(0.6)
    expect(savingYield({ kind: 'lines', from: 100, to: 100, amount: 0 })).toBe(0)
    expect(savingYield({ kind: 'count', from: 0, to: 0, amount: 4 })).toBe(1)
  })

  it('states the PR mandate only for pure optimization / pruning on changeable classes', () => {
    expect(prMandateOf('own_public', 'perf_optimize')).toContain('性能优化')
    expect(prMandateOf('own_public', 'perf_optimize')).toContain('自动 PR')
    expect(prMandateOf('own_public', 'code_prune')).toContain('代码精简')
    expect(prMandateOf('upstream_pr_eligible', 'code_prune')).toContain('上游')
    expect(prMandateOf('upstream_pr_eligible', 'perf_optimize')).toContain('净删行数')
    expect(prMandateOf('local_bundle', 'code_prune')).toBeUndefined()
    expect(prMandateOf('third_party_readonly', 'perf_optimize')).toBeUndefined()
    expect(prMandateOf('own_public', 'flow_fix')).toBeUndefined()
    expect(prMandateOf(undefined, 'code_prune')).toBeUndefined()
  })
})

describe('rule metadata: every rule has one axis and stamps it on its proposals', () => {
  it('covers every registered rule with one of the four axes', () => {
    const ids = RSI_RULES.map(rule => rule.id)
    expect(ids).toEqual(['tax.pressure', 'review.returns', 'probe.recurring', 'followup.backlog', 'eval.unavailable',
      'outbox.failures', 'stage.bottleneck', 'rework.roots', 'swarm.efficiency', 'tools.friction', 'context.economy',
      'models.stability', 'arch.optimize', 'perf.overhead', 'swarm.reclaims', 'surface.cold', 'intake.yield'])
    for (const id of ids) expect(Object.keys(RULE_META)).toContain(id)
    expect(new Set(Object.values(RULE_META).map(meta => meta.axis))).toEqual(new Set(AXES))
    expect(RULE_META['arch.optimize']!.axis).toBe('anti_bloat')
    expect(RULE_META['tax.pressure']!.axis).toBe('perf_cost')
    expect(RULE_META['context.economy']!.axis).toBe('perf_cost')
    expect(RULE_META['swarm.reclaims']!.axis).toBe('flow_waste')
    expect(RULE_META['intake.yield']!.axis).toBe('external_conversion')
    expect(RULE_META['surface.cold']!.axis).toBe('anti_bloat')
  })

  it('gives every rule a quantified saving target, so the priority score grows with its saving yield', () => {
    const limit = LIMITS.staticPrefix.orchestrator
    const hotDay = day('2026-12-23', {
      'tax.orchestratorChars': Math.ceil(limit.chars * (TAX_PRESSURE + 0.02)),
      'tax.orchestratorBytes': Math.ceil(limit.bytes * (TAX_PRESSURE + 0.02)),
      'reviews.returned': 8, 'reviews.passed': 2, 'probes.mismatch': 5,
      'triggers.received': 20, 'triggers.unavailable': 8,
      'stage.closeLagMin': 90, 'stage.workP90Min': 150,
      'rework.returned': 8, 'rework.reopened': 3, 'rework.reviewAuthored': 9, 'rework.unverifiedReady': 1,
      'swarm.writeConflicts': 2, 'swarm.nudges': 4, 'swarm.outputRatio': 0.9, 'swarm.reclaims': SWARM_RECLAIMS_HOTSPOT + 2,
      'tools.failedCalls': 12, 'tools.paramInvalid': 9, 'tools.guardBlocked': 1, 'tools.searchDegraded': 1, 'tools.timeouts': 1,
      'context.assignmentsMedian': 5, 'context.compactions': 8,
      'models.failedReports': 12, 'models.malformed': 8, 'models.timeouts': 1, 'models.rateLimited': 1,
      'arch.maxModuleLines': 1900, 'arch.largeModules': 3, 'arch.duplicateGroups': 4, 'arch.eventLoopLagP90Ms': 120,
      'perf.roundP90Ms': 200_000, 'perf.roundSamples': PERF_ROUND_MIN_SAMPLES, 'perf.rssMb': PERF_RSS_MB + 100,
      'surface.zeroCallTools': 2, 'surface.zeroCallSkills': 1, 'intake.submitted': 20, 'intake.landed': 2,
    })
    const pooled = [{ id: 'pool', title: 'pool', decisionId: 'd', channels: [], assignments: [], inputs: [], undelivered: [],
      createdAt: NOW, updatedAt: NOW, origin: { triggerId: 'e1', triggerIds: ['e1'] },
      mandate: { strength: 'explicit', policyVersion: 'v', basis: { via: 'listed' }, actor: { source: 'feishu', id: 'ou_a' }, scope: '' },
      ended: { at: NOW, by: 'executor', outcome: 'completed' as const }, verification: { state: 'passed' as const, at: NOW },
      followups: Array.from({ length: FOLLOWUP_BACKLOG }, (_, index) => `tail ${index}`) }]
    const finding = (fingerprint: string) => ({ probeId: 'config.lib-ledger', category: 'config' as const, severity: 'mismatch' as const,
      code: 'maintenance.probe.config.lib-ledger.mismatch', summary: 's', evidence: 'e', fingerprint, checkedAt: NOW })
    const ctx = context({
      days: [hotDay],
      tickets: pooled as unknown as RsiContext['tickets'],
      inspections: [NOW, NOW, NOW].map(at => ({ at, health: 'mismatch' as const, findings: [finding('config:x')] })),
      outbox: [{ key: 'k', attempts: 3, error: 'boom' }],
      architecture: snapshot({ maxModuleLines: 1900, largeModules: 3, duplicateGroups: 4 }),
      perf: { date: '2026-12-23', rounds: [1, 2, 3, 4, 5], slowestStage: 'archScanMs',
        stages: { inspectProbesMs: 10, archScanMs: 190_000, metricsMs: 20, rsiCycleMs: 30 } },
      surface: { at: NOW, windowDays: 30, tools: 2, skills: 1, zeroCallTools: ['cold-tool'], zeroCallSkills: ['cold-skill'] },
    })
    for (const rule of RSI_RULES) {
      const outputs = rule.run(ctx)
      expect(outputs.length, rule.id).toBeGreaterThan(0)
      for (const output of outputs) {
        const saving = output.savings
        expect(saving, `${rule.id} ${output.fingerprint}`).toBeDefined()
        expect(saving!.metric, rule.id).toBeTruthy()
        expect(saving!.kind, rule.id).toMatch(/^(lines|ms|chars|count|mb)$/)
        expect(Number.isFinite(saving!.from) && Number.isFinite(saving!.to), rule.id).toBe(true)
        expect(saving!.amount, `${rule.id} ${output.fingerprint}`).toBeGreaterThan(0)
        // 优先级含减负收益：同一提案去掉 savings 后的分数必须严格更低（没有 savings 折扣的“不加不减”仍按严重度与组件权重算）。
        const plain = priorityScoreOf({ severity: output.fingerprint.startsWith('probe:recurring') ? 'mismatch' : 'warn',
          repoClass: output.repoClass })
        expect(output.priorityScore!, `${rule.id} ${output.fingerprint}`).toBeGreaterThan(plain)
      }
    }
  })

  it('stamps axis, kind, component, class, source, priority and the PR mandate on a rule proposal', () => {
    const limit = LIMITS.staticPrefix.orchestrator
    const chars = Math.ceil(limit.chars * (TAX_PRESSURE + 0.02))
    const [proposal] = runRule('tax.pressure', context({ days: [day('2026-12-23', { 'tax.orchestratorChars': chars,
      'tax.orchestratorBytes': Math.ceil(chars * 1.2) })] }))
    expect(proposal).toMatchObject({ fingerprint: 'tax:pressure:orchestrator', axis: 'perf_cost', proposalKind: 'perf_optimize',
      targetComponent: KERNEL_COMPONENT, repoClass: 'own_public', source: 'tax.pressure' })
    expect(proposal!.priorityScore).toBeGreaterThan(0)
    expect(proposal!.hypothesis).toContain('允许以「性能优化」名义发起 PR')
  })
})

describe('architecture subtraction candidates', () => {
  const owner = (repoClass: 'own_public' | 'third_party_readonly', field: 'deadExports' | 'orphanFiles' = 'deadExports') =>
    ({ name: repoClass === 'own_public' ? 'kernel-src' : 'vendor-lib', repoClass, files: 10, lines: 100, maxModuleLines: 20,
      deadExports: field === 'deadExports' ? ARCH_DEAD_EXPORTS : 0, orphanFiles: field === 'orphanFiles' ? ARCH_ORPHAN_FILES : 0 })

  it('proposes dead exports with a file:symbol sample, savings and the owning component class', () => {
    const rule = snapshot({ deadExports: ARCH_DEAD_EXPORTS + 3, // global panorama includes third-party
      actionableDeadExports: ARCH_DEAD_EXPORTS + 1, components: [owner('own_public')],
      actionableDeadExportSamples: [{ file: 'src/dead.ts', symbol: 'unusedHelper' }] })
    const [path] = runRule('arch.optimize', context({ architecture: rule, days: [] }))
    expect(path).toMatchObject({ fingerprint: expect.stringContaining(':dead-exports'), axis: 'anti_bloat', proposalKind: 'code_prune',
      targetComponent: 'kernel-src', repoClass: 'own_public', target: 'src/dead.ts',
      savings: { kind: 'count', metric: 'arch.deadExports', from: ARCH_DEAD_EXPORTS + 1, to: 0, amount: ARCH_DEAD_EXPORTS + 1 } })
    expect(path!.evidence).toContain('src/dead.ts:unusedHelper')
    expect(path!.evidence).toContain('可修改组件 actionable')
    expect(path!.evidence).toContain('全局观测=8')
    expect(path!.priorityScore).toBeGreaterThan(0)
  })

  it('never proposes a change against a third-party component: it only appears in the profile', () => {
    const rule = snapshot({ deadExports: ARCH_DEAD_EXPORTS + 3, components: [owner('third_party_readonly')],
      deadExportSamples: [{ file: 'vendor/dead.ts', symbol: 'unusedHelper' }] })
    expect(runRule('arch.optimize', context({ architecture: rule }))).toEqual([])
  })

  it('falls back on old snapshots but never targets third_party_readonly samples without actionable evidence', () => {
    // Old snapshot: no actionable fields, global sample points at third-party path.
    const old = snapshot({ deadExports: ARCH_DEAD_EXPORTS + 3,
      deadExportSamples: [{ file: 'vendor/dsh-free-search/lib/activity.js', symbol: 'withSession' }],
      components: [owner('third_party_readonly'), { ...owner('own_public'), deadExports: 0 }] })
    // No confirmed modifiable sample => no candidate with external target.
    expect(runRule('arch.optimize', context({ architecture: old }))).toEqual([])

    const oldOrphan = snapshot({ orphanFiles: ARCH_ORPHAN_FILES + 2,
      orphanFileSamples: ['vendor/dsh-free-search/lib/orphan.js'],
      components: [owner('third_party_readonly', 'orphanFiles'), { ...owner('own_public', 'orphanFiles'), orphanFiles: 0 }] })
    expect(runRule('arch.optimize', context({ architecture: oldOrphan }))).toEqual([])
  })

  it('proposes orphan files, unused bundles and net growth on their own lines', () => {
    const orphan = runRule('arch.optimize', context({ architecture: snapshot({ orphanFiles: ARCH_ORPHAN_FILES + 2,
      actionableOrphanFiles: ARCH_ORPHAN_FILES,
      components: [owner('own_public', 'orphanFiles')], actionableOrphanFileSamples: ['src/lonely.ts'] }) }))
    expect(orphan[0]).toMatchObject({ fingerprint: expect.stringContaining(':orphan-files'), target: 'src/lonely.ts',
      savings: { kind: 'count', metric: 'arch.orphanFiles', from: ARCH_ORPHAN_FILES, to: 0, amount: ARCH_ORPHAN_FILES } })
    expect(orphan[0]!.evidence).toContain('可修改组件 actionable')
    const unused = runRule('arch.optimize', context({ architecture: snapshot({ unusedBundles: ARCH_UNUSED_BUNDLES + 1,
      unusedBundleSamples: ['@local/old-bundle'] }) }))
    expect(unused[0]).toMatchObject({ fingerprint: expect.stringContaining(':unused-bundles'), proposalKind: 'plugin_slim',
      targetComponent: '@local/old-bundle', repoClass: 'local_bundle',
      savings: { kind: 'count', metric: 'arch.unusedBundles', from: ARCH_UNUSED_BUNDLES + 1, to: 0 } })
    const growth = runRule('arch.optimize', context({ architecture: snapshot({ netLineDelta: ARCH_NET_LINE_GROWTH }) }))
    expect(growth[0]).toMatchObject({ fingerprint: expect.stringContaining(':net-growth'), proposalKind: 'code_prune',
      savings: { kind: 'lines', metric: 'arch.netLineDelta', from: ARCH_NET_LINE_GROWTH, to: 0, amount: ARCH_NET_LINE_GROWTH } })
    // A shrinking period is never a growth proposal.
    expect(runRule('arch.optimize', context({ architecture: snapshot({ netLineDelta: -ARCH_NET_LINE_GROWTH }) }))).toEqual([])
  })

  it('keeps at most ARCH_MAX_PATHS candidates and no longer fires on the single-point round reading', () => {
    const all = snapshot({ deadExports: ARCH_DEAD_EXPORTS, orphanFiles: ARCH_ORPHAN_FILES, unusedBundles: ARCH_UNUSED_BUNDLES,
      netLineDelta: ARCH_NET_LINE_GROWTH, components: [owner('own_public', 'orphanFiles')] })
    expect(runRule('arch.optimize', context({ architecture: all })).length).toBeLessThanOrEqual(ARCH_MAX_PATHS)
    // One spiked arch.maintenanceRoundMs alone does not propose anything any more: the P90 rule owns the round time.
    const spiked = context({ days: [day('2026-12-23', { 'arch.maintenanceRoundMs': 400_000 })] })
    expect(runRule('arch.optimize', spiked)).toEqual([])
    expect(runRule('perf.overhead', spiked)).toEqual([])
  })
})

describe('the new rules and their gates', () => {
  it('judges the round time on the day P90 only with enough samples, naming the slowest stage', () => {
    const perf: MaintenancePerf = { date: '2026-12-23', rounds: [1, 2, 3, 4, 5], slowestStage: 'archScanMs',
      stages: { inspectProbesMs: 10, archScanMs: 190_000, metricsMs: 20, rsiCycleMs: 30 } }
    const enough = context({ perf, days: [day('2026-12-23', { 'perf.roundP90Ms': 200_000, 'perf.roundSamples': PERF_ROUND_MIN_SAMPLES })] })
    const [path] = runRule('perf.overhead', enough)
    expect(path).toMatchObject({ fingerprint: 'perf:round-p90', axis: 'perf_cost', proposalKind: 'perf_optimize',
      baselineMetrics: { 'perf.roundP90Ms': 200_000 } })
    expect(path!.evidence).toContain('archScanMs=190000ms')
    expect(path!.hypothesis).toContain('archScanMs')
    expect(path!.target).toContain('architecture.ts')
    expect(path!.savings).toEqual({ kind: 'ms', metric: 'perf.roundP90Ms', from: 200_000, to: PERF_ROUND_P90_MS, amount: 80_000 })
    // Too few samples: no P90, no proposal (a single slow round would be noise).
    const few = context({ days: [day('2026-12-23', { 'perf.roundP90Ms': 200_000, 'perf.roundSamples': PERF_ROUND_MIN_SAMPLES - 1 })] })
    expect(runRule('perf.overhead', few)).toEqual([])
  })

  it('proposes an occupancy reading only over its own line', () => {
    const over = runRule('perf.overhead', context({ days: [day('2026-12-23', { 'perf.rssMb': PERF_RSS_MB + 128 })] }))
    expect(over[0]).toMatchObject({ fingerprint: 'perf:rss', axis: 'perf_cost', savings: { kind: 'mb', metric: 'perf.rssMb',
      from: PERF_RSS_MB + 128, to: PERF_RSS_MB, amount: 128 } })
    expect(runRule('perf.overhead', context({ days: [day('2026-12-23', { 'perf.rssMb': PERF_RSS_MB - 1 })] }))).toEqual([])
  })

  it('projects swarm reclaims over their hot line, and the efficiency rule leaves that case to it', () => {
    const hot = day('2026-12-23', { 'swarm.reclaims': SWARM_RECLAIMS_HOTSPOT + 2, 'swarm.nudges': SWARM_NUDGE_HOTSPOT + 1,
      'swarm.outputRatio': 0.9 })
    const [reclaim] = runRule('swarm.reclaims', context({ days: [hot] }))
    expect(reclaim).toMatchObject({ fingerprint: 'reclaims:swarm', axis: 'flow_waste', proposalKind: 'flow_fix',
      savings: { kind: 'count', metric: 'swarm.reclaims', from: SWARM_RECLAIMS_HOTSPOT + 2, to: 0 } })
    expect(runRule('swarm.efficiency', context({ days: [hot] }))).toEqual([])
    // Without a reclaims hotspot the nudges reading still triggers the efficiency rule.
    const nudgesOnly = day('2026-12-23', { 'swarm.reclaims': 1, 'swarm.nudges': SWARM_NUDGE_HOTSPOT + 1, 'swarm.outputRatio': 0.9 })
    expect(runRule('swarm.reclaims', context({ days: [nudgesOnly] }))).toEqual([])
    expect(runRule('swarm.efficiency', context({ days: [nudgesOnly] }))).toHaveLength(1)
  })

  it('names the heaviest zero-call tools and skills from the surface record', () => {
    const surface: MaintenanceSurface = { at: NOW, windowDays: 30, tools: 4, skills: 2, zeroCallTools: ['cold-tool-b', 'cold-tool-a'],
      zeroCallSkills: ['cold-skill'] }
    const ctx = context({ surface, days: [day('2026-12-23', { 'surface.zeroCallTools': 2, 'surface.zeroCallSkills': 1 })] })
    const proposals = runRule('surface.cold', ctx)
    expect(proposals.map(item => item.fingerprint).sort()).toEqual(['surface:cold-skills', 'surface:cold-tools'])
    const tools = proposals.find(item => item.fingerprint === 'surface:cold-tools')!
    expect(tools).toMatchObject({ axis: 'anti_bloat', proposalKind: 'code_prune', savings: { kind: 'count',
      metric: 'surface.zeroCallTools', from: 2, to: 0 } })
    expect(tools.evidence).toContain('cold-tool-b、cold-tool-a')
    expect(tools.evidence).toContain('可能漏计 MCP 或离线 session 调用')
    expect(runRule('surface.cold', context({ days: [day('2026-12-23', { 'surface.zeroCallTools': SURFACE_ZERO_CALL_MIN - 1 })] }))).toEqual([])
  })

  it('skips cold-surface proposals when coverage is insufficient (first baseline, <1 day events)', () => {
    const surface: MaintenanceSurface = { at: NOW, windowDays: 30, tools: 4, skills: 2,
      zeroCallTools: ['cold-tool-b', 'cold-tool-a'], zeroCallSkills: ['cold-skill'], coverageInsufficient: true,
      coverageNote: '覆盖不足：surfaceCalls 首次建立且本轮折叠事件覆盖 < 1 天' }
    const ctx = context({ surface, days: [day('2026-12-23', { 'surface.zeroCallTools': 2, 'surface.zeroCallSkills': 1 })] })
    expect(runRule('surface.cold', ctx)).toEqual([])
  })

  it('proposes the intake funnel only below its landing line', () => {
    const poor = runRule('intake.yield', context({ days: [day('2026-12-23', { 'intake.submitted': 20, 'intake.landed': 2 })] }))
    expect(poor[0]).toMatchObject({ fingerprint: 'intake:conversion', axis: 'external_conversion', proposalKind: 'flow_fix',
      baselineMetrics: { 'intake.submitted': 20, 'intake.landed': 2 } })
    expect(runRule('intake.yield', context({ days: [day('2026-12-23', { 'intake.submitted': 20, 'intake.landed': 18 })] }))).toEqual([])
    expect(runRule('intake.yield', context({ days: [day('2026-12-23', { 'intake.submitted': 5, 'intake.landed': 0 })] }))).toEqual([])
  })
})
