import { expect, it } from 'vitest'
import type { EffectKind } from '../src/app/effects.ts'
import { en, zh, type DshSuperagentKey } from '../src/client/locales.ts'
import { reasonLabel, type T } from '../src/client/text.ts'
import { REASONS, USER_ERRORS } from '../src/core/index.ts'

const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort()

it('words both neutral verdicts, the observing state and the folded history in both languages', () => {
  const keys = ['maintenanceProposalStatus.verified_flat', 'maintenanceProposalStatus.verified_inconclusive',
    'maintenanceBatchStatus.verified_flat', 'maintenanceBatchStatus.verified_inconclusive', 'maintenanceObserving',
    'maintenanceObservingUntil', 'maintenanceObservingSince', 'maintenanceActiveGroup', 'maintenanceHistoryShow',
    'maintenanceHistoryHide'] as const
  for (const key of keys) {
    expect(zh[key]).toBeTruthy()
    expect(en[key]).toBeTruthy()
  }
  expect(zh['maintenanceProposalStatus.verified_flat']).toBe('后验持平')
  expect(zh['maintenanceProposalStatus.verified_inconclusive']).toBe('后验不可比')
  expect(en['maintenanceProposalStatus.verified_flat']).toBe('Verified flat')
  expect(en['maintenanceProposalStatus.verified_inconclusive']).toBe('Inconclusive')
  expect(zh['maintenanceBatchStatus.verified_flat']).toBe('验效持平')
  expect(zh['maintenanceBatchStatus.verified_inconclusive']).toBe('验效不可比')
})

it('names the same placeholders in both languages', () => {
  const keys = Object.keys(zh) as DshSuperagentKey[]
  expect(keys.filter(key => placeholders(zh[key]).join() !== placeholders(en[key]).join())).toEqual([])
  expect(keys.filter(key => !zh[key] || !en[key])).toEqual([])
})

it('words a reason by its code with its values, each of a batch, and words a person or an assessor wrote as written', () => {
  const t = ((key: DshSuperagentKey, values: Record<string, string> = {}) => (zh[key] ?? key).replace(/\{(\w+)\}/g, (_match, name: string) => values[name] ?? '')) as T
  expect(reasonLabel(t, 'retried')).toBe(zh['reason.retried'])
  expect(reasonLabel(t, [{ code: 'routed', values: { ticket: 't1' } }])).toBe('已转给工单 t1')
  expect(reasonLabel(t, [{ code: 'not_a_member', triggerId: '1' }, { code: 'no_mention', triggerId: '2' }]))
    .toBe(`${zh['reason.not_a_member']}；${zh['reason.no_mention']}`)
  expect(reasonLabel(t, [{ code: 'said', values: { text: 'The button is already blue' } }])).toBe('The button is already blue')
  // A code the panel has no words for reads as the host words it.
  expect(reasonLabel(t, { code: 'some_new_filter' })).toBe('some_new_filter')
  expect(reasonLabel(t, 'The button is already blue')).toBe('The button is already blue')
})

it('names every health entry of dsh-superagent itself, which the overview shows when it fails', () => {
  // Each entry by its writer: dsh-superagent, the model budget retries, every kind of the effect queue, Channel messages, the
  // Executor, the unavailable Evals of the last hour, and the archive a finished ticket's end runs.
  const entries = { runtime: 0, models: 0, reply: 0, worker: 0, assessment: 0, launch: 0, delivery: 0, relay: 0,
    front: 0, notice: 0, evals: 0, archive: 0 } satisfies Record<EffectKind | 'runtime' | 'models' | 'reply' | 'worker' | 'evals' | 'archive', 0>
  expect(Object.keys(entries).filter(name => !(`health.${name}` in zh))).toEqual([])
})

it('words every refusal the host words by code, in both languages', () => {
  expect(Object.keys(USER_ERRORS).filter(code => !zh[`userError.${code}` as DshSuperagentKey]
    || !en[`userError.${code}` as DshSuperagentKey])).toEqual([])
})

it('has words for every reason code the core records', () => {
  expect(Object.keys(REASONS).filter(code => code !== 'said' && !(`reason.${code}` in zh))).toEqual([])
})

it('words the reasons agents read in the glossary\'s words: a sender on the list, a Thread', () => {
  expect(Object.values(REASONS).filter(text => /\b(member|members|topic)\b/i.test(text))).toEqual([])
})

it('words the four axes, the proposal metadata, the component health and the static surface in both languages', () => {
  const keys = ['maintenanceAxes', 'maintenanceAxesHint', 'maintenanceAxis.anti_bloat', 'maintenanceAxis.perf_cost',
    'maintenanceAxis.flow_waste', 'maintenanceAxis.external_conversion', 'maintenanceAxisUnclassified', 'maintenanceAxisCounts',
    'maintenanceAxisGain', 'maintenanceAxisRegress', 'maintenanceAxisRedLines', 'maintenanceAxisNoRedLines',
    'maintenancePriority', 'maintenanceProposalKind', 'maintenanceProposalKind.perf_optimize', 'maintenanceProposalKind.code_prune',
    'maintenanceProposalKind.plugin_slim', 'maintenanceProposalKind.flow_fix', 'maintenanceTargetComponent', 'maintenanceRepoClass',
    'maintenanceRepoClass.own_public', 'maintenanceRepoClass.local_bundle', 'maintenanceRepoClass.upstream_pr_eligible',
    'maintenanceRepoClass.third_party_readonly', 'maintenanceSavings', 'maintenanceSavingsAmount', 'maintenanceSavingKind.lines',
    'maintenanceSavingKind.ms', 'maintenanceSavingKind.chars', 'maintenanceSavingKind.count', 'maintenanceSavingKind.mb',
    'maintenanceSource', 'maintenanceCleanup', 'maintenanceClosure', 'maintenanceClosureBasis.ticket_review',
    'maintenanceClosureBasis.ticket_completed', 'maintenanceClosurePruned', 'maintenanceSettledReason', 'maintenanceComponents',
    'maintenanceComponentsHint', 'maintenanceComponentsTotal', 'maintenanceDeadExports', 'maintenanceOrphanFiles',
    'maintenanceUnusedBundles', 'maintenanceNetLineDelta', 'maintenanceTruncated', 'maintenanceComponentName',
    'maintenanceComponentFiles', 'maintenanceComponentLines', 'maintenanceMaxModuleLines', 'maintenanceComponentsEmpty',
    'maintenanceDeadExportSamples', 'maintenanceOrphanFileSamples', 'maintenanceUnusedBundleSamples', 'maintenanceSurface',
    'maintenanceSurfaceHint', 'maintenanceSurfaceWindow', 'maintenanceSurfaceWindowDays', 'maintenanceSurfaceTools',
    'maintenanceSurfaceSkills', 'maintenanceZeroCallTools', 'maintenanceZeroCallSkills'] as const
  for (const key of keys) {
    expect(zh[key], key).toBeTruthy()
    expect(en[key], key).toBeTruthy()
  }
})
