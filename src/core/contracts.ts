/**
 * 后台调度层与前厅主会话之间的结构化契约件（架构卷宗 §2.1）：
 * 所有后台调度层递给前厅主会话的事项都作为 `ContractEnvelope` 落库，按 `dedupeKey` 幂等追踪生命周期。
 * 这里只有模型类型与状态判据；持久化在 `src/app/store.ts` 的 `contracts`，上行工具是 `dragon_report`。
 */
import { key } from './ids.ts'
import { unclaimedFollowups, type Ticket } from './model.ts'

/**
 * 一件契约的性质：工单复核阻塞待决、超链深尾巴待定去留、维修单/巡检/自查发现的新系统缺口拟开普通工单、
 * 高风险 RSI 评估单需前厅裁决，以及仅限重要边界阻塞/异常知会（普通完结不打扰）。
 */
export type ContractKind = 'attention' | 'followup_tail' | 'new_ticket_proposal' | 'rsi_review' | 'notice'
/** `ContractKind` 的全部取值，也是 `dragon_report` 的 kind 枚举与面板分组的唯一来源。 */
export const CONTRACT_KINDS = ['attention', 'followup_tail', 'new_ticket_proposal', 'rsi_review', 'notice'] as const satisfies readonly ContractKind[]

/**
 * 一件契约的位置：`open` 刚递交、前厅还没读；`awaiting_owner` 前厅已读、在等主人拍板；
 * `answered` 已裁决（带 `resolution` 与 `answeredAt`）；`expired` 过期作废；`superseded` 被后一件契约取代。
 */
export type ContractStatus = 'open' | 'awaiting_owner' | 'answered' | 'expired' | 'superseded'

/** 前厅对一件契约的裁决：批准、驳回、开单、授权工单、挂起、推迟、关闭。 */
export type ContractVerdict = 'approve' | 'reject' | 'open_ticket' | 'authorize_ticket' | 'hold' | 'defer' | 'close'
/** `ContractVerdict` 的全部取值，也是前厅 `dragon_decide` 的 verdict 枚举与面板展示的唯一来源。 */
export const CONTRACT_VERDICTS = ['approve', 'reject', 'open_ticket', 'authorize_ticket', 'hold', 'defer', 'close'] as const satisfies readonly ContractVerdict[]
/**
 * 前厅落下的裁决内容：裁决、给后台的指令原文，以及它落盘的权威卷宗路径（`specPath`，零猜谜）、
 * 是否已获主人当面授权（`ownerApproved`，涉及主人红线时标明）、系统据此开出或唤醒的工单号（`resultTicketId`）。
 */
export interface ContractResolution {
  verdict: ContractVerdict
  instruction: string
  specPath?: string
  ownerApproved?: boolean
  resultTicketId?: string
  /** The person's message whose reply settled this contract; the front hall binds it to the exact question. */
  replyTriggerId?: string
}

/**
 * 一件契约的完整内容（架构卷宗 §2.1）：`id` 由 `dedupeKey` 确定性推出，`facts` 是一手证据原文，
 * `summary` 是一句话核心事项，`options` 是可选拍板方案，`proposedSpecPath` 是已有草案/报告的路径。
 */
export interface ContractEnvelope {
  id: string
  dedupeKey: string
  kind: ContractKind
  status: ContractStatus
  /** 来源工单（维修单、普通单等）。 */
  sourceTicketId?: string
  /** 若为 RSI 评估单。 */
  assessmentId?: string
  summary: string
  facts: string
  options?: string[]
  proposedSpecPath?: string
  createdAt: string
  answeredAt?: string
  resolution?: ContractResolution
}

/** 契约号只由去重键决定：同一件事重报几次都是同一个 id，持久层与唤醒签因此天然幂等。 */
export const contractId = (dedupeKey: string): string => key('contract', dedupeKey)

/**
 * 一件要前厅裁决的事项，交给 `contractOf` 落成契约件：去重键决定 id 与幂等，kind 说它是什么，
 * facts 是一手证据原文，sourceTicketId / assessmentId 指回它来自哪张工单或哪张评估单。
 */
export interface ContractMatter {
  dedupeKey: string
  kind: ContractKind
  summary: string
  facts: string
  sourceTicketId?: string
  assessmentId?: string
  options?: string[]
  proposedSpecPath?: string
}

/** 由事项与时刻造一件契约件：`dragon_report` 与内部来源（RSI 评审包、回退提案等）共用同一形状，不各写一份。 */
export const contractOf = (matter: ContractMatter, createdAt: string): ContractEnvelope => ({
  id: contractId(matter.dedupeKey), dedupeKey: matter.dedupeKey, kind: matter.kind, status: 'open',
  summary: matter.summary, facts: matter.facts, createdAt,
  ...matter.sourceTicketId ? { sourceTicketId: matter.sourceTicketId } : {},
  ...matter.assessmentId ? { assessmentId: matter.assessmentId } : {},
  ...matter.options?.length ? { options: matter.options } : {},
  ...matter.proposedSpecPath ? { proposedSpecPath: matter.proposedSpecPath } : {},
})

/** 契约唤醒签的唯一写法：只有契约号、类型与一句话摘要，绝不倒工程日志。 */
export const contractWake = (contract: Pick<ContractEnvelope, 'id' | 'kind' | 'summary'>): string =>
  `【契约 ${contract.id}】${contract.kind}：${contract.summary}`

/**
 * The contract one attention makes: the ticket, the question, and the check review recorded behind it.
 * The same attention id always names the same contract, so a day-later re-ask reports nothing new.
 */
export const attentionMatter = (ticket: Pick<Ticket, 'id' | 'title' | 'attention'>): ContractMatter | undefined => {
  const attention = ticket.attention
  if (!attention) return undefined
  return { dedupeKey: `attention:${ticket.id}:${attention.id}`, kind: 'attention', sourceTicketId: ticket.id,
    summary: `工单 ${ticket.id} 等人回答：${attention.question}`,
    facts: [`工单：${ticket.title}（${ticket.id}）`, `问题：${attention.question}`,
      ...attention.check ? [`一手核实（${attention.checkedAt}）：${attention.check}`] : []].join('\n'),
    options: ['authorize_ticket（把指令交回 review 层）', 'hold', 'close'] }
}
/**
 * The contract a follow-up layer gated by chain depth makes: the items stay pooled, and the front hall decides whether
 * to say the layer back to its source conversation (`approve`), open an ordinary ticket, or close it.
 */
export const followupTailMatter = (ticket: Pick<Ticket, 'id' | 'followupNeedsReply'>): ContractMatter | undefined => {
  const gated = ticket.followupNeedsReply
  if (!gated) return undefined
  return { dedupeKey: `needs-reply:${ticket.id}:${gated.at}`, kind: 'followup_tail', sourceTicketId: ticket.id,
    summary: `工单 ${ticket.id} 的 followup 到第 ${gated.depth} 层被链深闸住（上限 ${gated.limit}）`,
    facts: ['这一层没有开单，条目留在池里：', ...gated.items.map(item => `- ${item}`), '',
      '往下走：dragon_decide approve（instruction 作为 purpose=followup 的话发回来源会话），或 open_ticket 另开普通单，或 close。'].join('\n'),
    options: ['approve（说回来源会话）', 'open_ticket', 'close'] }
}

/**
 * 每种状态下允许迁往的状态；`answered`、`expired`、`superseded` 是终态，不再迁出。
 * 同一状态重复写入不算迁移（`contractCanMove` 放行），`answered` 的 resolution 仍可补齐。
 */
export const CONTRACT_NEXT: Readonly<Record<ContractStatus, readonly ContractStatus[]>> = {
  open: ['awaiting_owner', 'answered', 'expired', 'superseded'],
  awaiting_owner: ['answered', 'expired', 'superseded'],
  answered: [],
  expired: [],
  superseded: [],
}

/** 一件契约能否从 `from` 迁到 `to`：状态不变，或 `to` 在 `CONTRACT_NEXT[from]` 里。 */
export const contractCanMove = (from: ContractStatus, to: ContractStatus): boolean => from === to || CONTRACT_NEXT[from].includes(to)

/** The ticket question an attention contract is about: the suffix of its deterministic dedupe key. */
export function contractAttentionId(contract: Pick<ContractEnvelope, 'kind' | 'dedupeKey' | 'sourceTicketId'>): string | undefined {
  if (contract.kind !== 'attention' || !contract.sourceTicketId) return undefined
  const prefix = `attention:${contract.sourceTicketId}:`
  return contract.dedupeKey.startsWith(prefix) ? contract.dedupeKey.slice(prefix.length) || undefined : undefined
}

/** The follow-up tail gate a followup_tail contract is about: the timestamp suffix of its deterministic dedupe key. */
export function contractFollowupAt(contract: Pick<ContractEnvelope, 'kind' | 'dedupeKey' | 'sourceTicketId'>): string | undefined {
  if (contract.kind !== 'followup_tail' || !contract.sourceTicketId) return undefined
  const prefix = `needs-reply:${contract.sourceTicketId}:`
  return contract.dedupeKey.startsWith(prefix) ? contract.dedupeKey.slice(prefix.length) || undefined : undefined
}

/**
 * The terminal status a still-waiting contract now deserves because the ticket pipeline already consumed its source
 * matter: a question whose attention was replaced is superseded, one whose attention cleared or ended is expired;
 * a follow-up tail whose items were taken or closed is expired. `undefined` keeps the contract live.
 */
export function staleContractStatus(
  contract: ContractEnvelope,
  ticket: Ticket | undefined,
  tickets: readonly Ticket[],
): 'expired' | 'superseded' | undefined {
  if (contract.status !== 'open' && contract.status !== 'awaiting_owner') return undefined
  if (contract.kind === 'attention') {
    const attentionId = contractAttentionId(contract)
    if (!attentionId) return undefined
    if (!ticket || ticket.ended || ticket.revoked) return 'expired'
    if (ticket.attention?.id === attentionId) return undefined
    return ticket.attention ? 'superseded' : 'expired'
  }
  if (contract.kind === 'followup_tail') {
    const at = contractFollowupAt(contract)
    if (!at) return undefined
    if (!ticket || ticket.revoked) return 'expired'
    const needs = ticket.followupNeedsReply
    if (!needs) return 'expired'
    if (needs.at !== at) return 'superseded'
    const unclaimed = new Set(unclaimedFollowups(ticket, tickets))
    return (needs.items ?? []).some(item => unclaimed.has(item.trim())) ? undefined : 'expired'
  }
  return undefined
}
