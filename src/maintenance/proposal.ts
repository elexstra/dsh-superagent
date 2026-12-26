/**
 * One atomic proposal from an external intake script (卷宗 §3.1): the shared shape of the management route, the
 * deterministic Trigger id that makes a retried submission idempotent, and the Trigger text the orchestrator's Eval reads.
 */
import { createHash } from 'node:crypto'
import type { Trigger } from '../core/index.ts'

/** The three action kinds of 卷宗 §3.1 item 2. */
export type ActionKind = 'hot_load_plugin' | 'hot_swap_plugin' | 'atomic_code_merge'
/** The risk grades of 卷宗 §3.1 item 6: low and medium dispatch directly, high waits for the front hall. */
export type ProposalRisk = 'low' | 'medium' | 'high'

/** The 6 hard fields of 卷宗 §3.1 as the route accepts them; unknown keys (evidence links and so on) are kept. */
export interface AtomicProposal {
  atomId: string
  fingerprint: string
  actionKind: ActionKind
  upstream: { repo: string; path?: string; commit?: string; license: string; codeCopyAllowed?: boolean }
  localTarget: { pain: string; target: string; files?: string[] }
  planAndRollback: { steps: string[]; verify: string; backup: string; rollback: string }
  risk: ProposalRisk
  [key: string]: unknown
}

/** Where the proposal came from, for the audit trail: the proposal file and the submitting script. */
export interface ProposalOrigin { file?: string; script?: string }
/** The `POST intake/proposals` body. */
export interface ProposalSubmission { proposal: AtomicProposal; origin?: ProposalOrigin }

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
  return [
    `【外部原子提案】${proposal.atomId}（指纹 ${proposal.fingerprint}，风险 ${risk}${risk === proposal.risk ? ''
      : `；提案自评 ${proposal.risk}，按落点升档`}）`,
    `动作类型：${proposal.actionKind}`,
    `上游：${upstreamLine(proposal.upstream)}`,
    `本机痛点：${proposal.localTarget.pain}`,
    `落点：${proposal.localTarget.target}${proposal.localTarget.files?.length ? `（文件：${proposal.localTarget.files.join('、')}）` : ''}`,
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
      ...origin?.file ? { proposal_file: origin.file } : {}, ...origin?.script ? { submitted_by: origin.script } : {} },
  }
}
