/**
 * 集中审批收口协议的数据部分（架构卷宗 §2.5）。
 *
 * 这里只做三件事：定义 `ApprovalPacket` 的线上形态、把「硬红线」判成分级、维护未决队列与批复回写。
 * 它不碰会话、不发消息、不落盘：队列递到交流层与看板回写由宿主接线（`src/app/swarm.ts` 的 `SwarmRuntime.decide`
 * 与 `src/app/tools/approval.ts` 的 `swarm_decide`）。
 *
 * 证据格式沿用 checkedAttention 硬门。判据与结论行解析唯一定义在纯叶 `src/attention.ts`（无依赖；蜂群子层
 * 是纯模块，只允许引用这种共享叶模块，不 import core），这里从它引用，不另立一套判据；真正的校验仍在宿主接线处做。
 */
import { attentionVerdict } from '../attention.ts'

export type ApprovalTier = 'bear' | 'owner'

export type ApprovalVerdictState = 'approved' | 'rejected' | 'revise'

export interface ApprovalOption {
  id: string
  label: string
}

/** 架构卷宗 §2.5 原样的审批包；字段含义以那里的注释为准。 */
export interface ApprovalPacket {
  approvalId: string
  ticketId: string
  taskId: string
  seatId: string
  /** bear: 先递负责人当场裁决；owner: 命中硬红线须 owner 拍板 */
  tier: ApprovalTier
  /** 一句说清卡点与待批动作 */
  action: string
  /** 可逆性、影响面、涉及路径 */
  risk: string
  /** 沿用 checkedAttention 硬门：必须含一手核验命令/文件:行与「→ 仍在 / → 无阻塞」 */
  evidence: string
  options: ApprovalOption[]
  createdAt: string
}

/** 批复：approved / rejected / revise，revise 带约束说明返工。 */
export interface ApprovalVerdict {
  state: ApprovalVerdictState
  /** 批复附带的约束说明：revise 时是返工要求，approved / rejected 时是执行边界。 */
  constraints?: string
  by: string
  at: string
  /** owner 级批复必须带主人消息的 human_trigger_id（人令溯源，见 src/core/authority.ts）。 */
  humanTriggerId?: string
}

export interface ApprovalEntry {
  packet: ApprovalPacket
  verdict: ApprovalVerdict | null
}

/** 与 `src/attention.ts` 的结论行同源；这两个名字留给同目录的调度器与测试，不另存一份字面量。 */
export { ATTENTION_HELD as APPROVAL_HELD, ATTENTION_NONE as APPROVAL_NONE } from '../attention.ts'

/**
 * 只读最后一行结论，供构造与测试核对；不是硬门本身。
 * 与 `attentionVerdict` 同一解析：`→ 仍在` / `→ 无阻塞` 以外的结论（含 `→ 已解除`）都归 `unknown`。
 */
export function approvalEvidenceVerdict(evidence: string): 'held' | 'none' | 'unknown' {
  const verdict = attentionVerdict(evidence)
  return verdict === 'held' || verdict === 'none' ? verdict : 'unknown'
}

export type RedLineId = 'delete-user-data' | 'external-publish' | 'credentials' | 'permissions' | 'cost' | 'persona'

export interface RedLine {
  id: RedLineId
  label: string
}

/**
 * 硬红线的完整集合（卷宗 §2.5 的「自动分级」名单）。顺序就是分级结果的报告顺序，
 * 增删一条红线只改这里，并补一条对应单测。
 */
export const RED_LINES: readonly RedLine[] = [
  { id: 'delete-user-data', label: '删除用户数据' },
  { id: 'external-publish', label: '对外发布（PR / 评论 / 发信）' },
  { id: 'credentials', label: '修改凭据' },
  { id: 'permissions', label: '修改权限配置' },
  { id: 'cost', label: '产生费用' },
  { id: 'persona', label: '修改核心人格 / 设定文件' },
]

/**
 * 判级输入：动作本身不参与判级（自由文本不可靠），只认结构化事实与路径。
 * `touches` 由提交审批包的席位如实填写，路径规则兜住「改了设定文件却说只是改文案」的情况。
 */
export interface ApprovalSubject {
  /** 一句话动作，只用于展示。 */
  action: string
  touches?: Partial<Record<RedLineId, boolean>>
  paths?: readonly string[]
}

export interface TierDecision {
  tier: ApprovalTier
  /** 命中的红线，按 RED_LINES 的顺序。 */
  reasons: RedLineId[]
}

export interface OwnerPathRule {
  id: RedLineId
  label: string
  /** prefix：路径段前缀；name：文件名；suffix：扩展名。 */
  kind: 'prefix' | 'name' | 'suffix'
  values: readonly string[]
}

/**
 * 路径型红线：设定/人格文件与凭据配置。只列明确目录与文件名，不做模糊猜测；
 * 相对路径按工单目录解释，绝对路径按路径段包含匹配。
 */
export const OWNER_PATH_RULES: readonly OwnerPathRule[] = [
  { id: 'persona', label: '核心人格 / 设定文件', kind: 'prefix', values: ['prompts/', 'skills/'] },
  { id: 'persona', label: '核心人格 / 设定文件', kind: 'name', values: ['cordis.patch.yml'] },
  { id: 'credentials', label: '凭据 / 权限配置', kind: 'name', values: ['.env', '.npmrc', '.netrc', '.git-credentials', 'auth.json', 'credentials.json'] },
  { id: 'credentials', label: '凭据 / 权限配置', kind: 'suffix', values: ['.pem', '.key', '.p12', '.pfx'] },
]

function slashed(path: string): string {
  return path.replaceAll('\\', '/').replace(/\/+/g, '/').replace(/^\.\//, '').replace(/\/$/, '')
}

/**
 * 路径是否命中规则。Windows 大小写不敏感，所以一律先小写；
 * prefix 既认开头也认路径中间的目录段（绝对路径下 prompts/ 不会在开头）。
 */
function matchesPath(rule: OwnerPathRule, path: string): boolean {
  const value = slashed(path).toLowerCase()
  if (!value) return false
  switch (rule.kind) {
    case 'prefix':
      return rule.values.some(prefix => value === prefix.slice(0, -1) || value.startsWith(prefix) || value.includes(`/${prefix}`))
    case 'name':
      return rule.values.some(name => (value.split('/').at(-1) ?? '') === name)
    case 'suffix':
      return rule.values.some(suffix => value.endsWith(suffix))
  }
}

/** 把动作判成 bear / owner；任何一条红线命中即 owner，其余一律 bear。 */
export function classifyTier(subject: ApprovalSubject): TierDecision {
  const hit = new Set<RedLineId>()
  for (const line of RED_LINES) if (subject.touches?.[line.id] === true) hit.add(line.id)
  for (const path of subject.paths ?? []) {
    for (const rule of OWNER_PATH_RULES) if (matchesPath(rule, path)) hit.add(rule.id)
  }
  const reasons = RED_LINES.map(line => line.id).filter(id => hit.has(id))
  return { tier: reasons.length > 0 ? 'owner' : 'bear', reasons }
}

/** 统一队列的排序口径：先 createdAt、后 approvalId，逐码元比较，不受 locale 影响。 */
function compareEntries(a: ApprovalEntry, b: ApprovalEntry): number {
  if (a.packet.createdAt !== b.packet.createdAt) return a.packet.createdAt < b.packet.createdAt ? -1 : 1
  if (a.packet.approvalId !== b.packet.approvalId) return a.packet.approvalId < b.packet.approvalId ? -1 : 1
  return 0
}

const copy = (entry: ApprovalEntry): ApprovalEntry => structuredClone(entry)

/**
 * 批复的不变量，`ApprovalQueue.decide` 与宿主回写看板共用同一份判据：
 * 一个包只批一次；owner 级必须带 human_trigger_id；revise 必须带约束说明。
 * 违反时抛错而不是静默改写，免得把未经授权的放行当成已批准。
 */
export function checkVerdict(packet: ApprovalPacket, decided: ApprovalVerdict | null, verdict: ApprovalVerdict): void {
  if (decided) throw new Error(`审批包 ${packet.approvalId} 已批复（${decided.state}）`)
  if (packet.tier === 'owner' && !verdict.humanTriggerId?.trim()) {
    throw new Error(`owner 级审批包 ${packet.approvalId} 的批复必须带主人消息的 human_trigger_id`)
  }
  if (verdict.state === 'revise' && !verdict.constraints?.trim()) throw new Error(`审批包 ${packet.approvalId} 的 revise 批复必须带约束说明`)
}

/**
 * 未决审批队列与批复回写。纯数据结构：不持久化、不通知，阶段二再把每次变化写进看板事件流。
 *
 * 不变量见 `checkVerdict`。
 */
export class ApprovalQueue {
  private readonly items = new Map<string, ApprovalEntry>()

  /** 收下一个审批包；同一 approvalId 重复提交视为冲突。 */
  submit(packet: ApprovalPacket): ApprovalEntry {
    if (this.items.has(packet.approvalId)) throw new Error(`审批包 ${packet.approvalId} 已提交`)
    const entry: ApprovalEntry = { packet, verdict: null }
    this.items.set(packet.approvalId, entry)
    return copy(entry)
  }

  get(approvalId: string): ApprovalEntry | undefined {
    const entry = this.items.get(approvalId)
    return entry ? copy(entry) : undefined
  }

  /** 未决条目，按统一队列口径排序。 */
  pending(): ApprovalEntry[] {
    return this.list().filter(entry => entry.verdict === null)
  }

  /** 全部条目（含已批复），同一排序口径。 */
  entries(): ApprovalEntry[] {
    return this.list()
  }

  /** 一张任务上的全部审批包，用于批复后回写看板时定位需要解除 need 的 taskId。 */
  forTask(ticketId: string, taskId: string): ApprovalEntry[] {
    return this.list().filter(entry => entry.packet.ticketId === ticketId && entry.packet.taskId === taskId)
  }

  /**
   * 回写批复。owner 级必须带 human_trigger_id，revise 必须带约束说明；
   * 同一审批包只接受一次批复，重复回写抛错以免两个结论互相覆盖。
   */
  decide(approvalId: string, verdict: ApprovalVerdict): ApprovalEntry {
    const entry = this.items.get(approvalId)
    if (!entry) throw new Error(`未知的审批包 ${approvalId}`)
    checkVerdict(entry.packet, entry.verdict, verdict)
    const decided: ApprovalEntry = { packet: entry.packet, verdict: { ...verdict } }
    this.items.set(approvalId, decided)
    return copy(decided)
  }

  private list(): ApprovalEntry[] {
    return [...this.items.values()].map(copy).sort(compareEntries)
  }
}
