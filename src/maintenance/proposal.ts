/**
 * One atomic proposal from an external intake script (卷宗 §3.1): the shared shape of the management route, the
 * deterministic Trigger id that makes a retried submission idempotent, and the Trigger text the orchestrator's Eval reads.
 */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { Trigger } from '../core/index.ts'
import type { MaintenanceExpectedSavings, MaintenanceSavingKind, MaintenanceSavings } from '../app/views/maintenance.ts'

/** The four action kinds (Phase 2 adds prune_or_simplify; old three remain valid). */
export type ActionKind = 'hot_load_plugin' | 'hot_swap_plugin' | 'atomic_code_merge' | 'prune_or_simplify'
/** The risk grades of 卷宗 §3.1 item 6: low and medium dispatch directly, high waits for the front hall. */
export type ProposalRisk = 'low' | 'medium' | 'high'
/** The four RSI axes an intake proposal may target (Phase 2). */
export type TargetAxis = 'anti_bloat' | 'perf_cost' | 'flow_waste' | 'external_conversion'

/** Phase 2 cleanup contract (new-format proposals). */
export interface ProposalCleanup { replaces: string; removeTargets: string[]; rationale?: string }
/** Phase 2 expected-savings contract (new-format proposals). */
export interface ProposalExpectedSavings { metric: string; targetDelta: string | number; verifyCmd: string }

/** The 6 hard fields of 卷宗 §3.1 as the route accepts them; unknown keys (evidence links and so on) are kept. */
export interface AtomicProposal {
  atomId: string
  fingerprint: string
  actionKind: ActionKind
  upstream: { repo: string; path?: string; commit?: string; license: string; codeCopyAllowed?: boolean }
  localTarget: { pain: string; target: string; files?: string[] }
  planAndRollback: { steps: string[]; verify: string; backup: string; rollback: string }
  risk: ProposalRisk
  /** Optional (卷宗模块 5): the component the change lands in, what it can prune, and how it may be changed. */
  targetAxis?: TargetAxis
  targetComponent?: string
  /** Old proposals may carry a string; Phase 2 new-format proposals carry the object contract. */
  cleanup?: string | ProposalCleanup
  repoClass?: string
  /**
   * Old proposals may carry the observation-window shape (kind/current/target/amount); Phase 2 new-format proposals
   * carry {metric, targetDelta, verifyCmd}. Both are tolerated by intakeSavingsOf/savingsTargetOf.
   */
  expectedSavings?: MaintenanceExpectedSavings | ProposalExpectedSavings
  [key: string]: unknown
}

/** The saving kinds an intake proposal may declare, the one enum the ledger and the observation window share. */
const SAVING_KINDS: readonly MaintenanceSavingKind[] = ['lines', 'ms', 'chars', 'count', 'mb']
/**
 * Reads an intake proposal's declared saving tolerantly: accepts both the old observation-window shape
 * ({metric, kind, current, target, amount}) and the Phase 2 intake shape ({metric, targetDelta, verifyCmd}).
 * Only known, well-typed fields survive; anything malformed is ignored instead of failing the submission.
 */
export function intakeSavingsOf(value: unknown): MaintenanceExpectedSavings | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const savings: MaintenanceExpectedSavings = {}
  if (typeof record.metric === 'string' && record.metric.trim() !== '') savings.metric = record.metric.trim()
  if (typeof record.kind === 'string' && (SAVING_KINDS as readonly string[]).includes(record.kind)) savings.kind = record.kind as MaintenanceSavingKind
  for (const field of ['current', 'target', 'amount'] as const) {
    const number = record[field]
    if (typeof number === 'number' && Number.isFinite(number)) savings[field] = number
  }
  // Phase 2 intake shape: {metric, targetDelta, verifyCmd}. Keep metric (already read) and carry the new fields
  // so downstream storage/inspection can see them; do not guess kind/current/target/amount from targetDelta.
  const td = record.targetDelta
  if (typeof td === 'string' && td.trim() !== '') savings.targetDelta = td.trim()
  else if (typeof td === 'number' && Number.isFinite(td)) savings.targetDelta = td
  if (typeof record.verifyCmd === 'string' && record.verifyCmd.trim() !== '') savings.verifyCmd = record.verifyCmd.trim()
  return Object.keys(savings).length ? savings : undefined
}
/** The reduction target a declared saving stands for, when it names a kind and at least one hard number. */
export function savingsTargetOf(expected: MaintenanceExpectedSavings | undefined): MaintenanceSavings | undefined {
  if (expected?.kind === undefined) return undefined
  const from = expected.current ?? expected.target ?? expected.amount
  if (from === undefined) return undefined
  const to = expected.target ?? expected.current ?? from
  const amount = expected.amount ?? Math.max(0, from - to)
  return { kind: expected.kind, ...expected.metric === undefined ? {} : { metric: expected.metric }, from, to, amount: Math.max(0, amount) }
}
/** The repository classes an intake proposal may declare; anything else falls back to the neutral default. */
const REPO_CLASSES: readonly string[] = ['own_public', 'local_bundle', 'upstream_pr_eligible', 'third_party_readonly']
/** The class a proposal declared, or the neutral default (`own_public`) for a missing or unknown value. */
export function repoClassOf(value: unknown): 'own_public' | 'local_bundle' | 'upstream_pr_eligible' | 'third_party_readonly' {
  return typeof value === 'string' && REPO_CLASSES.includes(value) ? value as 'own_public' | 'local_bundle' | 'upstream_pr_eligible' | 'third_party_readonly' : 'own_public'
}

/** Where the proposal came from, for the audit trail: the proposal file and the submitting script. */
export interface ProposalOrigin { file?: string; script?: string }
/** The `POST intake/proposals` body. */
export interface ProposalSubmission { proposal: AtomicProposal; origin?: ProposalOrigin }

/** Loopback file-spool directory name under `<stateDir>` for local CLI intake when browser HTTP access is disabled. */
export const INTAKE_SPOOL_DIR = 'intake-spool'
/** Poll interval (ms) for draining `<stateDir>/intake-spool/pending`. */
export const INTAKE_SPOOL_POLL_MS = 2_000
/** Maximum byte length of one spooled proposal file (matches HTTP route body cap). */
export const INTAKE_SPOOL_MAX_BYTES = 128 * 1024
/** Retention (ms) for completed spool receipts in `<stateDir>/intake-spool/receipts`. */
export const INTAKE_SPOOL_RECEIPT_TTL_MS = 24 * 60 * 60 * 1000

/**
 * Shared mechanical validation schema for external atomic proposals (used by both the HTTP route and the loopback
 * file-spool intake seam). License gating, fingerprint derivation, and rejection cooldown remain in the submitting CLI.
 *
 * Phase 2 contract (aligned with workspace scripts/lib/proposal-shapes.js): actionKind adds prune_or_simplify;
 * targetAxis/targetComponent optional; cleanup/expectedSavings required for new-format proposals. Backward compat:
 * pure old proposals (no new fields, old actionKind) remain valid without cleanup/expectedSavings.
 */
const UpstreamSchema = z.object({ repo: z.string().min(1), path: z.string().min(1).optional(), commit: z.string().min(1).optional(),
  license: z.string().min(1), codeCopyAllowed: z.boolean().optional() })
  .refine(upstream => upstream.path !== undefined || upstream.commit !== undefined,
    { message: 'upstream.path or upstream.commit is required', path: ['path'] })

const ProposalCleanupSchema = z.object({
  replaces: z.string().trim().min(1),
  removeTargets: z.array(z.string().trim().min(1)),
  rationale: z.string().trim().min(1).optional(),
}).strict()

const ProposalExpectedSavingsSchema = z.object({
  metric: z.string().trim().min(1),
  targetDelta: z.union([z.string().trim().min(1), z.number().finite()]),
  verifyCmd: z.string().trim().min(1),
}).strict()

const LegacyExpectedSavingsSchema = z.custom<MaintenanceExpectedSavings>((v) => v !== null && typeof v === 'object' && !Array.isArray(v))

const AtomicProposalSchema = z.looseObject({ atomId: z.string().min(1), fingerprint: z.string().min(1),
  actionKind: z.enum(['hot_load_plugin', 'hot_swap_plugin', 'atomic_code_merge', 'prune_or_simplify']), upstream: UpstreamSchema,
  localTarget: z.object({ pain: z.string().min(1), target: z.string().min(1), files: z.array(z.string().min(1)).optional() }),
  planAndRollback: z.object({ steps: z.array(z.string().min(1)).min(1), verify: z.string().min(1), backup: z.string().min(1),
    rollback: z.string().min(1) }), risk: z.enum(['low', 'medium', 'high']),
  targetAxis: z.enum(['anti_bloat', 'perf_cost', 'flow_waste', 'external_conversion']).optional(),
  targetComponent: z.string().trim().min(1).optional(),
  cleanup: z.union([z.string(), ProposalCleanupSchema]).optional(),
  expectedSavings: z.union([ProposalExpectedSavingsSchema, LegacyExpectedSavingsSchema]).optional(),
}).superRefine((proposal, ctx) => {
  const hasNewField = 'cleanup' in proposal || 'expectedSavings' in proposal || 'targetAxis' in proposal || 'targetComponent' in proposal
  const isNewFormat = proposal.actionKind === 'prune_or_simplify' || hasNewField
  if (!isNewFormat) return // pure old proposal: backward compatible

  // new-format: expectedSavings required and must match Phase 2 shape
  const es = ProposalExpectedSavingsSchema.safeParse(proposal.expectedSavings)
  if (!es.success) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['expectedSavings'],
      message: 'expectedSavings is required for new-format proposals: {metric, targetDelta, verifyCmd}' })
  }

  // new-format: cleanup required and must match Phase 2 shape + actionKind rules
  const cu = ProposalCleanupSchema.safeParse(proposal.cleanup)
  if (!cu.success) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['cleanup'],
      message: 'cleanup is required for new-format proposals: {replaces, removeTargets, rationale?}' })
    return
  }
  const cleanup = cu.data
  const isPruneOrSwap = proposal.actionKind === 'prune_or_simplify' || proposal.actionKind === 'hot_swap_plugin'
  if (isPruneOrSwap) {
    if (cleanup.replaces === 'none') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['cleanup', 'replaces'],
        message: 'hot_swap_plugin / prune_or_simplify must not use replaces:"none"' })
    }
    if (cleanup.removeTargets.length < 1) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['cleanup', 'removeTargets'],
        message: 'hot_swap_plugin / prune_or_simplify requires non-empty removeTargets' })
    }
    return
  }
  // atomic_code_merge / hot_load_plugin (new format): allow pure-add or real replacement
  if (cleanup.replaces === 'none') {
    if (!cleanup.rationale || cleanup.rationale.trim() === '') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['cleanup', 'rationale'],
        message: 'pure-add (replaces:"none") requires a non-empty rationale' })
    }
    if (cleanup.removeTargets.length !== 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['cleanup', 'removeTargets'],
        message: 'pure-add (replaces:"none") requires removeTargets to be []' })
    }
    return
  }
  if (cleanup.removeTargets.length < 1) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['cleanup', 'removeTargets'],
      message: 'cleanup with a real replacement requires non-empty removeTargets' })
  }
})

export const ProposalSubmissionSchema = z.object({ proposal: AtomicProposalSchema,
  origin: z.object({ file: z.string().min(1).optional(), script: z.string().min(1).optional() }).strict().optional() }).strict()

/** Maps a `Maintenance.submitProposal` result onto the uniform status/body contract used by HTTP and file-spool receipts. */
export function proposalSubmissionResponse(submitted: ProposalSubmissionResult):
  { status: 200; body: ProposalReceipt } | { status: 409 | 503; body: { error: string } } {
  if (submitted.status === 'busy') return { status: 409, body: { error: `An assessment is already awaiting main review: ${submitted.pendingId}` } }
  if (submitted.status === 'cooldown') return { status: 409, body: { error: `This fingerprint is cooling down until ${submitted.until}` } }
  if (submitted.status === 'filtered') return { status: 409, body: { error: 'The Trigger was filtered by the Source scope' } }
  if (submitted.status === 'unavailable') return { status: 503, body: { error: 'The Trigger receive seam is unavailable' } }
  return { status: 200, body: submitted.receipt }
}

/** The receipt a script writes into its ledger: the id it submitted under and where it went. */
export interface ProposalReceipt {
  accepted: true
  route: 'direct' | 'main-review'
  duplicate: boolean
  /** The Trigger id (direct) or the assessment id (main-review): the id the ledger records. */
  proposalId: string
  triggerId?: string
  assessmentId?: string
  at: string
}

/** What the service decided: accepted with a receipt, or refused with the reason the route maps to a status. */
export type ProposalSubmissionResult =
  | { status: 'accepted'; receipt: ProposalReceipt }
  | { status: 'busy'; pendingId: string }
  | { status: 'cooldown'; until: string }
  | { status: 'filtered' }
  | { status: 'unavailable' }

/** The risk order: a proposal's self-report never lowers the grade its landing point would get. */
const RISK_ORDER: Record<ProposalRisk, number> = { low: 0, medium: 1, high: 2 }
/** The stricter of two risk grades (DESIGN §5.3: escalate, never downgrade). */
export const higherRisk = (left: ProposalRisk, right: ProposalRisk): ProposalRisk =>
  RISK_ORDER[left] >= RISK_ORDER[right] ? left : right

/** Key-order independent JSON, so the digest names the content and not the serializer's order. */
const canonical = (value: unknown): string => {
  if (value === undefined || value === null || typeof value !== 'object') return JSON.stringify(value ?? null)
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record).filter(key => record[key] !== undefined).sort()
    .map(key => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`
}

/** Stable digest of the proposal content: the same proposal always names the same Trigger, a revised one does not. */
export const proposalDigest = (proposal: AtomicProposal): string =>
  createHash('sha256').update(canonical(proposal)).digest('hex').slice(0, 12)

/** The Trigger id: the delivery idempotency key (`Intake.receive` drops a known id as duplicate). */
export const proposalTriggerId = (proposal: AtomicProposal): string =>
  `atomic-proposal:${proposal.fingerprint}:${proposalDigest(proposal)}`

const upstreamLine = (upstream: AtomicProposal['upstream']): string => [
  upstream.repo, upstream.path ? `路径 ${upstream.path}` : '', upstream.commit ? `commit ${upstream.commit}` : '',
  `许可证 ${upstream.license}`, upstream.codeCopyAllowed === false ? '只提炼思想、不抄源码' : ''].filter(Boolean).join('；')

/** The task text the Eval and the worker read: every field the proposal needs to be landed. `risk` is the routing grade, which may be stricter than the proposal's own report. */
export function proposalText(proposal: AtomicProposal, origin?: ProposalOrigin, risk: ProposalRisk = proposal.risk): string {
  const cleanup = proposal.cleanup
  const cleanupLines = cleanup === undefined ? []
    : typeof cleanup === 'string' ? [`清理：${cleanup}`]
    : [
      `清理替换：${cleanup.replaces}`,
      `清理目标：${cleanup.removeTargets.length ? cleanup.removeTargets.join('、') : '（无）'}`,
      ...cleanup.rationale ? [`清理理由：${cleanup.rationale}`] : [],
    ]
  const expectedSavings = proposal.expectedSavings as (MaintenanceExpectedSavings | ProposalExpectedSavings | undefined)
  const es = expectedSavings && typeof expectedSavings === 'object' ? expectedSavings as Record<string, unknown> : undefined
  const savingsLine = es
    ? `预期收益：metric=${String(es.metric ?? '')}${es.targetDelta !== undefined ? `，targetDelta=${String(es.targetDelta)}` : ''}${es.verifyCmd ? `，verifyCmd=${String(es.verifyCmd)}` : ''}${es.kind ? `，kind=${String(es.kind)}` : ''}${es.amount !== undefined ? `，amount=${String(es.amount)}` : ''}`
    : undefined
  return [
    `【外部原子提案】${proposal.atomId}（指纹 ${proposal.fingerprint}，风险 ${risk}${risk === proposal.risk ? ''
      : `；提案自评 ${proposal.risk}，按落点升档`}）`,
    `动作类型：${proposal.actionKind}`,
    ...proposal.targetAxis ? [`目标主轴：${proposal.targetAxis}`] : [],
    ...proposal.targetComponent ? [`目标组件：${proposal.targetComponent}`] : [],
    `上游：${upstreamLine(proposal.upstream)}`,
    `本机痛点：${proposal.localTarget.pain}`,
    `落点：${proposal.localTarget.target}${proposal.localTarget.files?.length ? `（文件：${proposal.localTarget.files.join('、')}）` : ''}`,
    ...cleanupLines,
    ...savingsLine ? [savingsLine] : [],
    '最小可行改动：',
    ...proposal.planAndRollback.steps.map((step, index) => `${index + 1}. ${step}`),
    `验活判据：${proposal.planAndRollback.verify}`,
    `旧件备份：${proposal.planAndRollback.backup}`,
    `一键回滚：${proposal.planAndRollback.rollback}`,
    ...origin?.file ? [`提案原文：${origin.file}`] : [],
    '这是外部进件桥投来的正式提案：请走评估与建单，按上述落点开一张工单交给蜂群落地，按验活判据核验并保留可一键回滚的备份。',
  ].join('\n')
}

/**
 * The standard internal Trigger of one proposal. Source `maintenance` is the internal source `Policy` admits
 * without the IM lists (policy.ts:232); one thread per fingerprint keeps each proposal's Eval separate. The id
 * digests the submitted proposal, while `risk` is the routing grade (a higher grade is recorded, never hidden).
 */
export function proposalTrigger(proposal: AtomicProposal, origin: ProposalOrigin | undefined, at: string,
  risk: ProposalRisk = proposal.risk): Trigger {
  return {
    id: proposalTriggerId(proposal), source: 'maintenance', threads: [{ source: 'maintenance', id: `proposal:${proposal.fingerprint}` }],
    actor: { source: 'maintenance', id: 'intake' }, human: false, at, text: proposalText(proposal, origin, risk),
    meta: { kind: 'atomic_proposal', atom_id: proposal.atomId, fingerprint: proposal.fingerprint, action_kind: proposal.actionKind,
      risk, ...risk === proposal.risk ? {} : { reported_risk: proposal.risk },
      upstream_repo: proposal.upstream.repo, upstream_license: proposal.upstream.license,
      ...proposal.upstream.path ? { upstream_path: proposal.upstream.path } : {},
      ...proposal.upstream.commit ? { upstream_commit: proposal.upstream.commit } : {},
      local_target: proposal.localTarget.target,
      ...proposal.targetAxis ? { target_axis: proposal.targetAxis } : {},
      ...proposal.targetComponent ? { target_component: proposal.targetComponent } : {},
      ...origin?.file ? { proposal_file: origin.file } : {}, ...origin?.script ? { submitted_by: origin.script } : {} },
  }
}
