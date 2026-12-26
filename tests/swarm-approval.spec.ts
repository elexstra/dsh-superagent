/** 集中审批：硬红线分级、未决队列与批复回写。 */
import { describe, expect, it } from 'vitest'
import { ATTENTION_CHECK_MAX, ATTENTION_CLEARED, ATTENTION_HELD, ATTENTION_NONE, attentionVerdict } from '../src/attention.ts'
import { ATTENTION_CHECK_MAX as CORE_CHECK_MAX } from '../src/core/attention.ts'
import type { ApprovalPacket, ApprovalVerdict, RedLineId } from '../src/swarm/approval.ts'
import { APPROVAL_HELD, APPROVAL_NONE, ApprovalQueue, approvalEvidenceVerdict, classifyTier, RED_LINES } from '../src/swarm/approval.ts'
// resources.ts 排在工具层之前：它是冷入口用例的被测入口，必须第一个求值。
// 反过来以工具层为冷入口时，仍会经 resources → executor/dsh → assessment → tools/tool 取到未初始化的 schema；
// 那是 9568f56 起就有的旧环（tests/swarm-maintenance.spec.ts 顶部的预导入注释即为证），不是本单引入。
import { readResource } from '../src/app/resources.ts'
import { ToolFailure } from '../src/app/failure.ts'
import { swarmTools } from '../src/app/tools/swarm.ts'

function packet(approvalId: string, extra: Partial<ApprovalPacket> = {}): ApprovalPacket {
  return {
    approvalId,
    ticketId: 'ticket-1',
    taskId: 'task-1',
    seatId: 'seat-a',
    tier: 'bear',
    action: '放行一次常规改动',
    risk: '可回滚，只动 src/swarm',
    evidence: `看板重放（SwarmJournal.load）：task-1 无阻塞 ${APPROVAL_NONE}`,
    options: [{ id: 'ok', label: '同意' }, { id: 'no', label: '驳回' }],
    createdAt: '2026-12-19T00:00:00.000Z',
    ...extra,
  }
}

function verdict(extra: Partial<ApprovalVerdict> = {}): ApprovalVerdict {
  return { state: 'approved', by: 'bear', at: '2026-12-19T00:01:00.000Z', ...extra }
}

describe('审批分级', () => {
  const redLines: RedLineId[] = ['delete-user-data', 'external-publish', 'credentials', 'permissions', 'cost', 'persona']

  it('每条硬红线单独命中都判 owner', () => {
    expect(RED_LINES.map(line => line.id)).toEqual(redLines)
    for (const id of redLines) {
      expect(classifyTier({ action: '做点什么', touches: { [id]: true } }), id).toEqual({ tier: 'owner', reasons: [id] })
    }
  })

  it('同时命中多条时按 RED_LINES 的顺序报告', () => {
    expect(classifyTier({ action: '发布并花钱', touches: { cost: true, 'external-publish': true } }).reasons).toEqual(['external-publish', 'cost'])
  })

  it('路径规则：prompts/ 与 skills/ 是设定文件，.env 与 .pem 是凭据', () => {
    expect(classifyTier({ action: '改提示词', paths: ['prompts/orchestrator.md'] })).toEqual({ tier: 'owner', reasons: ['persona'] })
    expect(classifyTier({ action: '改技能', paths: ['skills/dsh-superagent-swarm/SKILL.md'] })).toEqual({ tier: 'owner', reasons: ['persona'] })
    expect(classifyTier({ action: '改预设', paths: ['cordis.patch.yml'] })).toEqual({ tier: 'owner', reasons: ['persona'] })
    expect(classifyTier({ action: '改环境', paths: ['.env'] })).toEqual({ tier: 'owner', reasons: ['credentials'] })
    expect(classifyTier({ action: '换证书', paths: ['deploy/server.PEM'] })).toEqual({ tier: 'owner', reasons: ['credentials'] })
  })

  it('路径规则大小写不敏感，绝对路径里的目录段也认', () => {
    expect(classifyTier({ action: '改提示词', paths: ['C:\\repo\\Prompts\\worker.md'] }).tier).toBe('owner')
    expect(classifyTier({ action: '改环境', paths: ['C:\\repo\\.ENV'] }).tier).toBe('owner')
  })

  it('普通技术取舍与常规放行是 bear', () => {
    expect(classifyTier({ action: '合并一个可回滚的组件更新', paths: ['src/swarm/board.ts'] })).toEqual({ tier: 'bear', reasons: [] })
    expect(classifyTier({ action: '补齐单测', touches: { cost: false } })).toEqual({ tier: 'bear', reasons: [] })
  })

  it('证据结论只认最后一行', () => {
    expect(approvalEvidenceVerdict(`命令 → 输出\n${APPROVAL_HELD}`)).toBe('held')
    expect(approvalEvidenceVerdict(`命令 → 输出\n${APPROVAL_NONE}`)).toBe('none')
    expect(approvalEvidenceVerdict('只有一句 → 已解除')).toBe('unknown')
  })

  it('审批证据与 attention 判据同源：同一输入同一结论，常量只有一份定义', () => {
    const samples = [`命令 → 输出\n${ATTENTION_HELD}`, `命令 → 输出\n${ATTENTION_NONE}`, `命令 → 输出\n${ATTENTION_CLEARED}`, '没有结论行', '']
    for (const sample of samples) {
      const shared = attentionVerdict(sample)
      expect(approvalEvidenceVerdict(sample), sample).toBe(shared === 'held' || shared === 'none' ? shared : 'unknown')
    }
    expect(APPROVAL_HELD).toBe(ATTENTION_HELD)
    expect(APPROVAL_NONE).toBe(ATTENTION_NONE)
    expect(CORE_CHECK_MAX).toBe(ATTENTION_CHECK_MAX)
  })
})

describe('未决队列与回写', () => {
  it('按 (createdAt, approvalId) 列出未决条目，批复后离开队列', () => {
    const queue = new ApprovalQueue()
    queue.submit(packet('ap-b', { createdAt: '2026-12-19T00:00:02.000Z' }))
    queue.submit(packet('ap-a', { createdAt: '2026-12-19T00:00:01.000Z' }))
    queue.submit(packet('ap-c', { createdAt: '2026-12-19T00:00:01.000Z' }))
    expect(queue.pending().map(entry => entry.packet.approvalId)).toEqual(['ap-a', 'ap-c', 'ap-b'])
    queue.decide('ap-c', verdict())
    expect(queue.pending().map(entry => entry.packet.approvalId)).toEqual(['ap-a', 'ap-b'])
    expect(queue.get('ap-c')?.verdict?.state).toBe('approved')
  })

  it('approved / rejected / revise 都回写，revise 带约束说明', () => {
    const queue = new ApprovalQueue()
    for (const id of ['ap-1', 'ap-2', 'ap-3']) queue.submit(packet(id))
    queue.decide('ap-1', verdict({ state: 'approved' }))
    queue.decide('ap-2', verdict({ state: 'rejected', constraints: '范围外' }))
    queue.decide('ap-3', verdict({ state: 'revise', constraints: '只改 board.ts，并补一条分叉测试' }))
    expect(queue.entries().map(entry => [entry.packet.approvalId, entry.verdict?.state, entry.verdict?.constraints])).toEqual([
      ['ap-1', 'approved', undefined],
      ['ap-2', 'rejected', '范围外'],
      ['ap-3', 'revise', '只改 board.ts，并补一条分叉测试'],
    ])
  })

  it('revise 没有约束说明时拒绝回写', () => {
    const queue = new ApprovalQueue()
    queue.submit(packet('ap-1'))
    expect(() => queue.decide('ap-1', verdict({ state: 'revise' }))).toThrow(/约束说明/)
    expect(queue.get('ap-1')?.verdict).toBeNull()
  })

  it('owner 级批复必须带 human_trigger_id', () => {
    const queue = new ApprovalQueue()
    queue.submit(packet('ap-owner', { tier: 'owner' }))
    expect(() => queue.decide('ap-owner', verdict())).toThrow(/human_trigger_id/)
    expect(queue.get('ap-owner')?.verdict).toBeNull()
    const decided = queue.decide('ap-owner', verdict({ humanTriggerId: 'ht-42' }))
    expect(decided.verdict?.humanTriggerId).toBe('ht-42')
  })

  it('同一个审批包只能批复一次，未知 id 直接报错', () => {
    const queue = new ApprovalQueue()
    queue.submit(packet('ap-1'))
    queue.decide('ap-1', verdict())
    expect(() => queue.decide('ap-1', verdict({ state: 'rejected' }))).toThrow(/已批复/)
    expect(() => queue.decide('ap-missing', verdict())).toThrow(/未知/)
    expect(() => queue.submit(packet('ap-1'))).toThrow(/已提交/)
  })

  it('按工单与任务定位审批包，供解除 need 时回写看板', () => {
    const queue = new ApprovalQueue()
    queue.submit(packet('ap-1', { taskId: 'task-1' }))
    queue.submit(packet('ap-2', { taskId: 'task-2' }))
    queue.submit(packet('ap-3', { taskId: 'task-1', ticketId: 'ticket-2' }))
    expect(queue.forTask('ticket-1', 'task-1').map(entry => entry.packet.approvalId)).toEqual(['ap-1'])
    expect(queue.forTask('ticket-2', 'task-1').map(entry => entry.packet.approvalId)).toEqual(['ap-3'])
  })

  it('返回值是拷贝：外部改条目不会污染队列', () => {
    const queue = new ApprovalQueue()
    queue.submit(packet('ap-1'))
    const entry = queue.get('ap-1')!
    entry.packet.action = '被外部改掉'
    expect(queue.get('ap-1')?.packet.action).toBe('放行一次常规改动')
  })
})

describe('swarm_ask 的 touches schema', () => {
  const ask = () => swarmTools({ swarm: {} as never, ticketId: 'ticket-1', seatId: 'seat-a', seatAlive: () => true,
    wakeSeat: async () => true, askReview: async () => true, relayApproval: () => {} }).find(item => item.name === 'swarm_ask')!
  const args = (touches: unknown) => ({ action: '删掉旧表', risk: '可回滚，只动 src/a', evidence: `看板重放 → 无阻塞`,
    options: [{ id: 'ok', label: '同意' }], touches })

  it('六个合法红线键都通过，键集合来自 RED_LINES', () => {
    const all = Object.fromEntries(RED_LINES.map(line => [line.id, true]))
    expect(ask().schema.parse(args(all))).toMatchObject({ touches: all })
  })

  it('拼错的键被 schema 拒绝，而不是静默忽略', () => {
    expect(() => ask().schema.parse(args({ cost: true, cosst: true }))).toThrow(/cosst/)
  })
})

describe('冷入口', () => {
  // 直接 import resources.ts（不经 runtime）：它只从叶子 failure.ts 取失败原语，取到的 schema 必须已初始化。
  it('resources.ts 不经 runtime 就能拒绝未知资源，且是带 code 的 ToolFailure', async () => {
    const error = await readResource({} as never, 'nope', 0, undefined).then(() => undefined, (reason: unknown) => reason)
    expect(error).toBeInstanceOf(ToolFailure)
    expect(error).toMatchObject({ code: 'UNKNOWN_TARGET' })
  })
})
