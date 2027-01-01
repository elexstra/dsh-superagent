/**
 * 契约总线（架构卷宗 §2.1 / §2.2，阶段一）：
 * - `contract_envelope` 的持久化、`dedupeKey` 幂等与状态流转；
 * - `dragon_report` 只属于 orchestrator 主会话（前厅 speaking 会话、review、worker 都没有），
 *   且只经前厅内部会话（`sessions.front`）或主会话 relay 投递，绝不碰发件箱 / GitHub / 外部渠道；
 * - 唤醒签极简（契约号、类型、一句话摘要）。
 * 提示词铁律的断言在 `tests/prompts.spec.ts`。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { Store, SCHEMA_VERSION } from '../src/app/store.ts'
import { REVIEW_TOOLS } from '../src/app/sessions.ts'
import { mainTools, type MainToolsHost } from '../src/app/tools/main.ts'
import type { MaintenanceRsiBatchView } from '../src/app/views/maintenance.ts'
import type { RsiRecord } from '../src/maintenance/rsi.ts'
import { contractId, internalChannel, key, ticketStage, type ChannelRef, type ContractEnvelope, type Ticket } from '../src/core/index.ts'
import { KV } from '../src/kv.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'
import { toolSurface } from './fixtures/tool-surface.ts'

let directory: string
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'contract-bus-')) })
afterEach(() => { rmSync(directory, { recursive: true, force: true }) })
const started: Host[] = []
afterEach(async () => { for (const host of started.splice(0)) await host.stop() })

const envelope = (dedupeKey: string, overrides: Partial<ContractEnvelope> = {}): ContractEnvelope => ({
  id: contractId(dedupeKey), dedupeKey, kind: 'new_ticket_proposal', status: 'open',
  summary: '巡检发现的缺口', facts: 'cmd:pnpm test → 1 failed', createdAt: '2026-12-23T00:00:00.000Z', ...overrides,
})

it('persists one contract per dedupe key, across a restart, and moves it through its life', () => {
  const path = join(directory, 'db.sqlite')
  const store = new Store(path)
  const first = store.contracts.save(envelope('probe:1'))
  expect(first.created).toBe(true)
  expect(store.contracts.get(first.contract.id)).toEqual(first.contract)
  // 同一去重键第二次上报：不新增行、不覆盖已有内容（前厅读到的仍是最早那份证据）。
  const second = store.contracts.save(envelope('probe:1', { summary: '改过的摘要' }))
  expect(second.created).toBe(false)
  expect(second.contract).toEqual(first.contract)
  expect(store.contracts.list()).toHaveLength(1)
  // open → awaiting_owner → answered（带裁决与答复时间），answered 是终态。
  expect(store.contracts.update(first.contract.id, { status: 'awaiting_owner' })).toMatchObject({ status: 'awaiting_owner' })
  const answered = store.contracts.update(first.contract.id, { status: 'answered',
    resolution: { verdict: 'open_ticket', instruction: '照卷宗开一张普通单', ownerApproved: true } })!
  expect(answered).toMatchObject({ status: 'answered', resolution: { verdict: 'open_ticket', ownerApproved: true } })
  expect(answered.answeredAt).toBeDefined()
  expect(() => store.contracts.update(first.contract.id, { status: 'open' })).toThrow('answered cannot become open')
  // 另一件 open 契约可以被后一件取代；列表按状态收窄。
  const tail = store.contracts.save(envelope('probe:2', { kind: 'followup_tail' })).contract
  expect(store.contracts.update(tail.id, { status: 'superseded' })!.status).toBe('superseded')
  expect(store.contracts.list({ status: 'answered' }).map(item => item.id)).toEqual([first.contract.id])
  expect(store.contracts.get('unknown')).toBeUndefined()
  store.close()
  // 表是持久化状态，不是内存台账：重启后按去重键仍读得回裁决。
  const reopened = new Store(path)
  expect(reopened.contracts.byDedupe('probe:1')).toMatchObject({ status: 'answered', answeredAt: answered.answeredAt })
  reopened.close()
})

it('creates the contract table on an existing database without a schema bump', () => {
  const path = join(directory, 'db.sqlite')
  const first = new Store(path)
  first.db.exec('DROP TABLE contract_envelope')
  first.close()
  // 表由建表块幂等补建（`CREATE TABLE IF NOT EXISTS`），没有旧数据要改写，所以版本不变。
  const reopened = new Store(path)
  expect(reopened.get(KV.store.schema)).toBe(SCHEMA_VERSION)
  expect(reopened.contracts.list()).toEqual([])
  reopened.close()
})

it('builds dragon_report for the orchestrator main Session only', () => {
  const host = { masterId: 'master', resources: {} } as unknown as MainToolsHost
  const names = (id: string) => mainTools(host, { id } as Agent).map(tool => tool.name)
  expect(names('master')).toContain('dragon_report')
  // 前厅的 speaking 会话与 review 会话也走同一个 mainTools 工厂，但它们不是 masterId。
  expect(names('speaking-1')).not.toContain('dragon_report')
  expect(names('review-ticket-1')).not.toContain('dragon_report')
  // worker 用的是 executorTools，根本没有这个工具；它也不在 review 的 allow 集合里。
  expect(toolSurface().main.map(tool => tool.name)).toContain('dragon_report')
  expect(toolSurface().worker.map(tool => tool.name)).not.toContain('dragon_report')
  expect(REVIEW_TOOLS.has('dragon_report')).toBe(false)
})

/**
 * A runtime with a minimal Session source registered, so the front-hall target (`replySessionId`) can be configured.
 * The reply conversation has an agent when `reply` is set, so a delivery to it can actually land.
 */
async function frontHost(reply?: string, config: Record<string, unknown> = {}) {
  const host = await startRuntime()
  started.push(host)
  host.runtime.sources.register({ kind: 'session', title: { zh: '会话', en: 'Session' }, description: { zh: '', en: '' },
    schema: z.object({ replySessionId: z.string().default('') }).passthrough(), fields: [], health: [],
    channel: {
      async send(_host: unknown, message: { channel: { address: { sessionId?: string } }; id: string; text: string; kind: string }) {
        const sessionId = message.channel.address.sessionId
        if (!sessionId) return 'gone' as const
        if (!host.agents.get(sessionId)) return 'gone' as const
        host.deliveries({ sessionId, mode: 'queue', id: message.id, text: message.text })
        return 'sent' as const
      },
      link(address: { sessionId?: string }) {
        return { url: '', label: { zh: 'DSH 会话', en: 'DSH session' }, ...address.sessionId ? { sessionId: address.sessionId } : {} }
      },
    } } as never)
  if (reply) {
    await host.controller.create({ sessionId: reply })
    // The fixture's fake Session has no header; DSH gives every Session one and decoration reads it.
    ;(host.agents.get(reply) as unknown as { session: { header?: Record<string, unknown> } }).session.header = {}
  }
  const settings = host.runtime.store.settings()
  host.runtime.store.saveSettings({ ...settings, sources: { ...settings.sources,
    session: { enabled: true, config: reply ? { replySessionId: reply, ...config } : config } } })
  return host
}
const count = (h: Host, sql: string): number => Number((h.runtime.store.db.prepare(sql).get() as { n?: number }).n ?? 0)

/** Puts a current attention on a ticket; returns the deterministic attention id its contract dedupe key carries. */
function withAttention(h: Host, ticketId: string, question: string, at = '2026-12-24T00:00:00.000Z'): string {
  const ticket = h.runtime.store.tickets.get(ticketId)!
  const id = key('attention', ticketId, question, at)
  h.runtime.store.tickets.save({ ...ticket, attention: { id, question, askedAt: at, lastAskedAt: at, askCount: 1 } })
  return id
}

/** Records the current open human turn in the front hall Session, as DSH's history holds it while a tool runs. */
function humanTurn(h: Host, sessionId: string, id: string, text: string): void {
  const time = Date.now()
  h.persisted.set(sessionId, [
    { type: 'turn/start', data: { turn: 1 }, time },
    { type: 'user/message', data: { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }, time },
  ])
}

/** The current open turn of a front-hall Session, with no human message (its ordinary accounting turn). */
function assistantTurn(h: Host, sessionId: string, turn = 1): void {
  h.persisted.set(sessionId, [{ type: 'turn/start', data: { turn }, time: Date.now() }])
}

/** Appends the turn's final assistant reply and reports turn/end as DSH does; the Runtime binds pending attention replies here. */
function finishAssistantTurn(h: Host, sessionId: string, id: string, text: string, options: { turn?: number; reason?: string } = {}): void {
  const turn = options.turn ?? 1
  const time = Date.now()
  const events = [...(h.persisted.get(sessionId) ?? []),
    { type: 'assistant/message', data: { turn, step: 1, message: { id, role: 'assistant', content: [{ type: 'text', text }] } }, time },
    { type: 'turn/end', data: { turn, reason: options.reason ?? 'completed' }, time: time + 1 }]
  h.persisted.set(sessionId, events)
  h.ctx.emit('session/event', { id: sessionId } as never, events.at(-1) as never)
}

it('reports to the front-hall conversation once per dedupe key, with a minimal wake, and never through the outbox', async () => {
  const h = await frontHost('session-front')
  const front = vi.spyOn(h.runtime.sessions, 'front')
  const first = await h.runTool(h.runtime.masterId, 'dragon_report', { kind: 'new_ticket_proposal', dedupe_key: 'inspection:gap-1',
    summary: '巡检发现一个缺口', facts: 'cmd:pnpm test → 1 failed', options: ['开单', '关掉'] }) as Record<string, unknown>
  await h.runtime.effects.idle()
  expect(first).toMatchObject({ kind: 'new_ticket_proposal', status: 'open', reported: true, delivery: 'front', front_session: 'session-front' })
  const stored = h.runtime.store.contracts.byDedupe('inspection:gap-1')!
  expect(stored).toMatchObject({ id: first.contract_id, status: 'open', facts: 'cmd:pnpm test → 1 failed', options: ['开单', '关掉'] })
  // 唤醒签极简：只有契约号、类型、一句话摘要，facts 一个字都不倒。
  expect(front).toHaveBeenCalledTimes(1)
  expect(front).toHaveBeenCalledWith(`contract:${stored.id}`, 'session-front', `【契约 ${stored.id}】new_ticket_proposal：巡检发现一个缺口`)
  // 同一去重键再报：同一个 id 与状态，不新增行、不再唤醒。
  const second = await h.runTool(h.runtime.masterId, 'dragon_report', { kind: 'new_ticket_proposal', dedupe_key: 'inspection:gap-1',
    summary: '换个说法', facts: 'another' }) as Record<string, unknown>
  await h.runtime.effects.idle()
  expect(second).toMatchObject({ contract_id: stored.id, status: 'open', reported: false, delivery: 'none' })
  expect(h.runtime.store.contracts.list()).toHaveLength(1)
  expect(front).toHaveBeenCalledTimes(1)
  // 只投内部会话：发件箱空、没有 reply 效果，主会话也没收到（配置了前厅就不回落 relay）。
  expect([count(h, 'SELECT COUNT(*) AS n FROM outbox'), count(h, "SELECT COUNT(*) AS n FROM effect WHERE kind = 'reply'")]).toEqual([0, 0])
  expect(h.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === h.runtime.masterId)).toHaveLength(0)
})

it('falls back to the main-Session relay when no front hall is configured, and says so', async () => {
  const h = await frontHost()
  const relay = vi.spyOn(h.runtime.sessions, 'relay')
  const result = await h.runTool(h.runtime.masterId, 'dragon_report', { kind: 'notice', dedupe_key: 'boundary:no-front',
    summary: '一个边界阻塞', facts: 'file:1' }) as Record<string, unknown>
  await h.runtime.effects.idle()
  expect(result).toMatchObject({ delivery: 'relay', reported: true })
  expect(String(result.note)).toContain('main Session relay')
  const stored = h.runtime.store.contracts.byDedupe('boundary:no-front')!
  expect(relay).toHaveBeenCalledWith(`contract:${stored.id}`, expect.stringContaining('【契约'))
  const toMaster = h.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === h.runtime.masterId)
  expect(toMaster).toHaveLength(1)
  expect(toMaster[0]!.text).toContain(`【契约 ${stored.id}】notice：一个边界阻塞`)
})

it('admits dragon_report to the orchestrator main Session, and to no other Session of the runtime', async () => {
  const h = await frontHost('session-front')
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const holds = (id: string) => h.tools.get(id)?.has('dragon_report') ?? false
  expect(holds(h.runtime.masterId)).toBe(true)
  expect(holds(`review-${ticket.id}`)).toBe(false)
  expect(holds(sessionId)).toBe(false)
  // 一个顶层非主会话（前厅 speaking 那一类）也拿不到：它没有角色绑定，`when` 不放行。
  await h.controller.create({ sessionId: 'speaking-1' })
  expect(holds('speaking-1')).toBe(false)
  for (const id of [`review-${ticket.id}`, sessionId]) {
    await expect(h.runTool(id, 'dragon_report', { kind: 'notice', dedupe_key: 'x', summary: 'x', facts: 'x' })).rejects.toThrow('not registered')
  }
})

/**
 * 阶段二（卷宗 §2.3）：前厅的三把契约爪 `dragon_inbox` / `dragon_decide` / `dragon_command`。
 * 可见性只在顶层前厅；裁决经既有 Engine / Maintenance 入口落到工单、RSI 与契约台账，开单走 `Passes.receive` 的内部 Trigger。
 */

/** Opens a top-level Session the way DSH does and decorates it with `header`, returning the tools registered to it. */
async function openSession(h: Host, sessionId: string, header: Record<string, unknown> = {}) {
  await h.controller.create({ sessionId })
  ;(h.agents.get(sessionId) as unknown as { session: { header: Record<string, unknown> } }).session.header = header
  await h.ctx.parallel('agent/created', { agent: h.agents.get(sessionId) } as never)
  return h.tools.get(sessionId)!
}

/** An RSI assessment waiting for the front hall, as the maintenance loop stores it. */
const pendingRsi = (batchId: string): MaintenanceRsiBatchView => ({
  batchId, seq: 1, at: '2026-12-20T05:33:07.166Z', status: 'pending_main_review', sheetIds: [], baselineMetrics: {}, expectedDelta: '下降', risk: 'high',
  paths: [{ fingerprint: 'probe:contract', area: 'config', symptom: '症状', evidence: '证据', suggestedPath: 'src/policy.ts',
    severity: 'mismatch', occurrences: 1, sheets: [], risk: 'high' }],
})

it('builds the contract claws for the top-level front hall only', () => {
  const host = { masterId: 'master', resources: {} } as unknown as MainToolsHost
  const names = (agent: unknown) => mainTools(host, agent as Agent).map(tool => tool.name)
  const claws = ['dragon_inbox', 'dragon_decide', 'dragon_command']
  expect(names({ id: 'speaking-1', session: { header: {} } })).toEqual(expect.arrayContaining(claws))
  // 子代理（有父会话）、review 会话与 orchestrator 主会话都没有。
  expect(names({ id: 'child-1', session: { header: { parentSession: 'speaking-1' } } })).not.toEqual(expect.arrayContaining(claws))
  expect(names({ id: 'review-ticket-1', session: { header: {} } })).not.toEqual(expect.arrayContaining(claws))
  expect(names({ id: 'master', session: { header: {} } })).not.toEqual(expect.arrayContaining(claws))
})

it('registers the contract claws in the front hall Session scope, and not in a child or the review layer', async () => {
  const h = await frontHost('session-front')
  const claws = ['dragon_inbox', 'dragon_decide', 'dragon_command']
  const speaking = await openSession(h, 'front-hall')
  for (const name of claws) expect(speaking.has(name)).toBe(true)
  const child = await openSession(h, 'front-hall-child', { parentSession: 'front-hall' })
  for (const name of claws) expect(child.has(name)).toBe(false)
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  for (const name of claws) expect(h.tools.get(`review-${ticket.id}`)!.has(name)).toBe(false)
})

it('reads the contract ledger in dragon_inbox without writing anything', async () => {
  const h = await frontHost('session-front')
  await openSession(h, 'front-hall')
  const store = h.runtime.store
  const open = store.contracts.save(envelope('inbox:open', { createdAt: '2026-12-23T00:00:01.000Z' })).contract
  const parked = store.contracts.save(envelope('inbox:parked', { createdAt: '2026-12-23T00:00:02.000Z' })).contract
  store.contracts.update(parked.id, { status: 'awaiting_owner' })
  const answered = store.contracts.save(envelope('inbox:answered', { createdAt: '2026-12-23T00:00:03.000Z' })).contract
  store.contracts.update(answered.id, { status: 'answered', resolution: { verdict: 'close', instruction: '不办' } })
  const before = store.contracts.list()
  const all = await h.runTool('front-hall', 'dragon_inbox', { status: 'all' }) as { contracts: ContractEnvelope[]; count: number }
  expect(all.count).toBe(3)
  expect(all.contracts.map(item => item.id)).toEqual([answered.id, parked.id, open.id])
  expect(all.contracts.find(item => item.id === answered.id)).toMatchObject({ status: 'answered', resolution: { verdict: 'close' } })
  // 默认只看等前厅的 open；awaiting_owner 另有过滤，limit 截断。
  expect((await h.runTool('front-hall', 'dragon_inbox', {}) as { contracts: ContractEnvelope[] }).contracts.map(item => item.id)).toEqual([open.id])
  expect((await h.runTool('front-hall', 'dragon_inbox', { status: 'awaiting_owner', limit: 5 }) as { contracts: ContractEnvelope[] }).contracts.map(item => item.id)).toEqual([parked.id])
  expect((await h.runTool('front-hall', 'dragon_inbox', { status: 'all', limit: 1 }) as { contracts: ContractEnvelope[] }).contracts).toHaveLength(1)
  // 只读：台账、工单与触发器一行都没变。
  expect(store.contracts.list()).toEqual(before)
  expect(store.tickets.list()).toHaveLength(0)
  expect(store.read.recentTriggers(0, 10)).toHaveLength(0)
})

it('parks a contract for the owner with await_owner and runs nothing', async () => {
  const h = await frontHost('session-front')
  await openSession(h, 'front-hall')
  const contract = h.runtime.store.contracts.save(envelope('gap:park')).contract
  const result = await h.runTool('front-hall', 'dragon_decide',
    { contract_id: contract.id, verdict: 'open_ticket', instruction: '照卷宗开单', await_owner: true }) as Record<string, unknown>
  expect(result).toMatchObject({ contract_id: contract.id, status: 'awaiting_owner', executed: false })
  const stored = h.runtime.store.contracts.get(contract.id)!
  expect(stored.status).toBe('awaiting_owner')
  expect(stored.resolution).toBeUndefined()
  expect(h.runtime.store.tickets.list()).toHaveLength(0)
  expect(h.runtime.store.read.recentTriggers(0, 10)).toHaveLength(0)
})

it('opens an ordinary ticket from a contract, with its dossier path readable and the contract answered', async () => {
  const h = await frontHost('session-front')
  await openSession(h, 'front-hall')
  const contract = h.runtime.store.contracts.save(envelope('gap:open', { summary: '巡检发现缺口' })).contract
  const spec = 'state/dossier-contract-open.md'
  const result = await h.runTool('front-hall', 'dragon_decide',
    { contract_id: contract.id, verdict: 'open_ticket', instruction: '按卷宗修缺口', spec_path: spec, owner_approved: true }) as Record<string, unknown>
  const ticket = h.runtime.store.tickets.get(String(result.ticket_id))!
  expect(ticket).toBeDefined()
  // 标准普通单：契约自己的依据（via contract），不是维修单，也没有 maintenance 字段。
  expect(ticket.mandate.basis).toMatchObject({ via: 'contract', source: 'contract' })
  expect(ticket.maintenance).toBeUndefined()
  // 不是维修单：阶段判据也不把它算成 maintenance（basis.source 是 contract，不是 maintenance）。
  expect(ticketStage(ticket).stage).not.toBe('maintenance')
  expect(ticket.mandate.scope).toContain('按卷宗修缺口')
  expect(ticket.mandate.scope).toContain(spec)
  // 内部 Trigger 的 meta 带 contract_id 与 spec_path，正文也点名权威卷宗。
  const trigger = h.runtime.store.read.recentTriggers(0, 10).find(item => item.id === ticket.origin.triggerId)!
  expect(trigger).toMatchObject({ source: 'contract', meta: expect.objectContaining({ contract_id: contract.id, spec_path: spec }) })
  expect(trigger.text).toContain(spec)
  // 契约落判：resolution 全字段 + answered 时间。
  const answered = h.runtime.store.contracts.get(contract.id)!
  expect(answered.status).toBe('answered')
  expect(answered.answeredAt).toBeDefined()
  expect(answered.resolution).toMatchObject({ verdict: 'open_ticket', instruction: '按卷宗修缺口', specPath: spec,
    ownerApproved: true, resultTicketId: ticket.id })
})

it('settles an attention contract in a non-human turn and binds that turn\'s assistant reply at turn/end', async function() {
  const h = await frontHost('session-front', { sessionIds: [{ id: 'front-hall', owner: true }] })
  await openSession(h, 'front-hall')
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const attentionId = withAttention(h, ticket.id, '上一轮结论还算数吗？')
  const contract = h.runtime.store.contracts.save(envelope(`attention:${ticket.id}:${attentionId}`,
    { kind: 'attention', sourceTicketId: ticket.id })).contract
  assistantTurn(h, 'front-hall')
  const result = await h.runTool('front-hall', 'dragon_decide',
    { contract_id: contract.id, verdict: 'authorize_ticket', instruction: '按上一轮结论继续' })
  expect(result).toMatchObject({ ticket_id: ticket.id, executed: true })
  const after = h.runtime.store.tickets.get(ticket.id)!
  expect(after.attention).toBeUndefined()
  // The question clears when the contract settles; the reply Trigger is bound only when the turn ends.
  expect(after.inputs.some(function(input) { return input.kind === 'trigger' && input.triggerId === 'assistant-reply-1' })).toBe(false)
  expect(after.inputs.some(function(input) { return input.kind === 'authority' && input.triggerId === 'assistant-reply-1' })).toBe(false)
  expect(after.inputs.some(function(input) { return input.kind === 'text' && input.text === '按上一轮结论继续' })).toBe(true)
  expect(h.runtime.store.contracts.get(contract.id)).toMatchObject({ status: 'answered', resolution: { verdict: 'authorize_ticket' } })
  expect(h.runtime.store.contracts.get(contract.id)!.resolution!.replyTriggerId).toBeUndefined()
  finishAssistantTurn(h, 'front-hall', 'assistant-reply-1', '**已核实**，按上一轮结论继续。')
  await Promise.resolve()
  expect(h.runtime.store.contracts.get(contract.id)!.resolution).toMatchObject({ verdict: 'authorize_ticket',
    resultTicketId: ticket.id, replyTriggerId: 'assistant-reply-1' })
  const reply = h.runtime.store.triggers.get('assistant-reply-1')!
  expect(reply).toMatchObject({ source: 'session', human: false, owner: true, actor: { source: 'session', id: '' },
    text: '已核实，按上一轮结论继续。',
    meta: { sessionId: 'front-hall', agent_reply: true, attentionContractIds: [contract.id] } })
})

it('binds the assistant reply rather than the human message when a person speaks in the same turn', async function() {
  const h = await frontHost('session-front', { sessionIds: [{ id: 'front-hall', owner: true }] })
  await openSession(h, 'front-hall')
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const attentionId = withAttention(h, ticket.id, '按这个方向做吗？')
  const contract = h.runtime.store.contracts.save(envelope(`attention:${ticket.id}:${attentionId}`,
    { kind: 'attention', sourceTicketId: ticket.id })).contract
  humanTurn(h, 'front-hall', 'human-reply-1', '人说的话')
  await h.runTool('front-hall', 'dragon_decide',
    { contract_id: contract.id, verdict: 'authorize_ticket', instruction: '按这个方向继续' })
  finishAssistantTurn(h, 'front-hall', 'assistant-reply-2', '**助手回复**')
  await Promise.resolve()
  const answered = h.runtime.store.contracts.get(contract.id)!
  expect(answered.resolution).toMatchObject({ verdict: 'authorize_ticket', replyTriggerId: 'assistant-reply-2' })
  expect(h.runtime.store.triggers.get('human-reply-1')).toBeUndefined()
  const reply = h.runtime.store.triggers.get('assistant-reply-2')!
  expect(reply).toMatchObject({ human: false, owner: true, text: '助手回复' })
  expect(reply.text).not.toContain('人说的话')
  expect(h.runtime.store.tickets.get(ticket.id)!.inputs.some(function(input) { return input.kind === 'authority' })).toBe(false)
  expect(h.runtime.store.tickets.get(ticket.id)!.inputs.some(function(input) { return input.kind === 'trigger' && input.triggerId === 'human-reply-1' })).toBe(false)
})

it('settles a stale attention contract instead of answering a newer question', async () => {
  const h = await frontHost('session-front')
  await openSession(h, 'front-hall')
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const oldId = withAttention(h, ticket.id, '旧问题？', '2026-12-24T00:00:00.000Z')
  const newId = withAttention(h, ticket.id, '新问题？', '2026-12-24T01:00:00.000Z')
  const contract = h.runtime.store.contracts.save(envelope(`attention:${ticket.id}:${oldId}`,
    { kind: 'attention', sourceTicketId: ticket.id })).contract
  humanTurn(h, 'front-hall', 'reply-stale', '回答新问题')
  await expect(h.runTool('front-hall', 'dragon_decide',
    { contract_id: contract.id, verdict: 'authorize_ticket', instruction: '按新回答继续' })).rejects.toThrow('no longer matches')
  expect(h.runtime.store.contracts.get(contract.id)!.status).toBe('superseded')
  expect(h.runtime.store.contracts.get(contract.id)!.resolution).toBeUndefined()
  expect(h.runtime.store.tickets.get(ticket.id)!.attention?.id).toBe(newId)
})

// approve 与 reject 都走同一条 Maintenance.reviewAssessment → Rsi.review；批准后评估单被下发（dispatched），
// 驳回留在 rejected。两行的 rsiBatches 状态、review.verdict 与契约 resolution 都断言。
it.each([
  ['approve', 'approved', 'dispatched'],
  ['reject', 'rejected', 'rejected'],
] as const)('records an RSI verdict (%s) from a contract through Maintenance.reviewAssessment', async (verdict, reviewVerdict, status) => {
  const h = await frontHost('session-front')
  await openSession(h, 'front-hall')
  const batchId = `rsi-contract-${verdict}`
  h.runtime.store.maintenance.rsiBatches.save(pendingRsi(batchId))
  const contract = h.runtime.store.contracts.save(envelope(`rsi:${verdict}`, { kind: 'rsi_review', assessmentId: batchId })).contract
  const result = await h.runTool('front-hall', 'dragon_decide',
    { contract_id: contract.id, verdict, instruction: '证据过期' }) as Record<string, unknown>
  expect(result).toMatchObject({ assessment_id: batchId, assessment_status: status })
  // 只做参数整形：一次 reviewAssessment → Rsi.review，锚点明说是契约，不冒充人的消息。
  expect(h.runtime.store.maintenance.rsiBatches.get(batchId)).toMatchObject({ status,
    review: { verdict: reviewVerdict, anchor: `contract:${contract.id}` } })
  expect(h.runtime.store.contracts.get(contract.id)!.resolution).toMatchObject({ verdict, instruction: '证据过期' })
})

/** 一条回退提案、它的父回归结论与父评估单，以及对应的 `rsi-rollback:*` 契约。 */
async function rollbackCase(h: Host): Promise<{ parentId: string; rollbackId: string; contract: ContractEnvelope }> {
  const store = h.runtime.store
  const parentId = 'p-regress'
  const rollbackId = `rollback:${parentId}`
  store.maintenance.proposals.save({ proposalId: parentId, fingerprint: 'fp-parent', target: 'prompts/work.md', hypothesis: 'h',
    evidence: 'e', expectedDelta: 'd', risk: 'low', status: 'verified_regress', baselineMetrics: { 'tax.workerChars': 10_000 },
    createdAt: '2026-12-20T00:00:00.000Z', verifiedAt: '2026-12-30T00:00:00.000Z' })
  const rollback: RsiRecord = { proposalId: rollbackId, fingerprint: 'rollback:fp-parent', target: '回退 p-regress', hypothesis: 'h',
    evidence: 'e', expectedDelta: 'd', risk: 'high', status: 'sent', rollbackOf: parentId,
    baselineMetrics: { 'tax.workerChars': 12_000 }, createdAt: '2026-12-30T00:00:00.000Z' }
  store.maintenance.proposals.save(rollback)
  store.maintenance.rsiBatches.save({ batchId: 'rsi-parent', seq: 1, at: '2026-12-20T00:00:00.000Z', status: 'verified_regress',
    sheetIds: [], paths: [], baselineMetrics: {}, expectedDelta: 'd', risk: 'medium', proposalId: parentId })
  const contract = store.contracts.save(envelope(`rsi-rollback:${parentId}`, { kind: 'rsi_review', summary: '回退提案' })).contract
  return { parentId, rollbackId, contract }
}

it('settles a rollback proposal when its rsi-rollback contract is rejected, withdrawing the parent conclusion', async () => {
  const h = await frontHost('session-front')
  await openSession(h, 'front-hall')
  const store = h.runtime.store
  const { parentId, rollbackId, contract } = await rollbackCase(h)
  const result = await h.runTool('front-hall', 'dragon_decide',
    { contract_id: contract.id, verdict: 'reject', instruction: '不回退' }) as Record<string, unknown>
  expect(result).toMatchObject({ settled: 'reject', rollback_proposal_id: rollbackId, rollback_status: 'dismissed' })
  expect(store.maintenance.proposals.get(rollbackId)).toMatchObject({ status: 'dismissed', settledReason: 'contract_rejected' })
  expect(store.maintenance.proposals.get(parentId)).toMatchObject({ status: 'verified_regress', withdrawn: { rollbackId } })
  expect(store.maintenance.rsiBatches.get('rsi-parent')).toMatchObject({ status: 'withdrawn' })
  expect(store.contracts.get(contract.id)).toMatchObject({ status: 'answered', resolution: { verdict: 'reject' } })
})

it('binds a rollback ticket opened from an approved rsi-rollback contract and closes the rollback once it completed', async () => {
  const h = await frontHost('session-front')
  await openSession(h, 'front-hall')
  const store = h.runtime.store
  const { parentId, rollbackId, contract } = await rollbackCase(h)
  const result = await h.runTool('front-hall', 'dragon_decide',
    { contract_id: contract.id, verdict: 'approve', instruction: '开单落地回退' }) as Record<string, unknown>
  const ticketId = String(result.ticket_id)
  expect(store.contracts.get(contract.id)!.resolution).toMatchObject({ verdict: 'approve', resultTicketId: ticketId })
  // 补绑不重发提案文本：状态与 sentAt 不变，只写入工单号。
  const bound = store.maintenance.proposals.get<RsiRecord>(rollbackId)!
  expect(bound).toMatchObject({ status: 'sent', ticketId })
  expect(bound.sentAt).toBeUndefined()
  // 回退工单完结：回退提案结案，父回归结论与评估单撤回。
  store.tickets.save({ ...store.tickets.get(ticketId)!, ended: { at: '2026-12-31T00:00:00.000Z', by: 'orchestrator', outcome: 'completed' } })
  h.runtime.maintenance.rsi.reconcile()
  expect(store.maintenance.proposals.get(rollbackId)).toMatchObject({ status: 'verified_gain', settledReason: 'rollback_completed',
    appliedAt: '2026-12-31T00:00:00.000Z', ticketId })
  expect(store.maintenance.proposals.get(parentId)!.withdrawn).toMatchObject({ rollbackId })
  expect(store.maintenance.rsiBatches.get('rsi-parent')).toMatchObject({ status: 'withdrawn' })
})

it('settles hold on the ledger without running work, and refuses a second decision', async () => {
  const h = await frontHost('session-front')
  await openSession(h, 'front-hall')
  const contract = h.runtime.store.contracts.save(envelope('gap:hold')).contract
  const held = await h.runTool('front-hall', 'dragon_decide', { contract_id: contract.id, verdict: 'hold', instruction: '等主人回来' }) as Record<string, unknown>
  expect(held).toMatchObject({ contract_id: contract.id, status: 'answered', executed: false })
  expect(h.runtime.store.contracts.get(contract.id)!.resolution).toMatchObject({ verdict: 'hold', instruction: '等主人回来' })
  expect(h.runtime.store.tickets.list()).toHaveLength(0)
  expect(h.runtime.store.read.recentTriggers(0, 10)).toHaveLength(0)
  await expect(h.runTool('front-hall', 'dragon_decide', { contract_id: contract.id, verdict: 'close', instruction: '关闭' }))
    .rejects.toThrow('already answered')
})

it('delivers a dragon_command to an existing ticket instead of opening one', async () => {
  const h = await frontHost('session-front')
  await openSession(h, 'front-hall')
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const before = h.runtime.store.tickets.list().length
  const result = await h.runTool('front-hall', 'dragon_command',
    { title: '补一步', mandate: '补齐日志', spec_path: 'state/cmd-target.md', target_ticket_id: ticket.id }) as Record<string, unknown>
  expect(result).toMatchObject({ ticket_id: ticket.id, delivered_to: ticket.id })
  expect(h.runtime.store.tickets.list()).toHaveLength(before)
  expect(h.runtime.store.tickets.get(ticket.id)!.inputs.some(input => input.kind === 'text' && input.text.includes('state/cmd-target.md'))).toBe(true)
})

it('opens a ticket from dragon_command with its dossier path in the mandate', async () => {
  const h = await frontHost('session-front')
  await openSession(h, 'front-hall')
  const result = await h.runTool('front-hall', 'dragon_command',
    { title: '前厅交办', mandate: '写一份卷宗', spec_path: 'state/cmd-open.md', priority: 'high' }) as Record<string, unknown>
  const ticket = h.runtime.store.tickets.get(String(result.ticket_id))!
  expect(ticket.title).toBe('前厅交办')
  expect(ticket.mandate.basis).toMatchObject({ via: 'contract' })
  expect(ticket.mandate.scope).toContain('state/cmd-open.md')
  const trigger = h.runtime.store.read.recentTriggers(0, 10).find(item => item.id === ticket.origin.triggerId)!
  expect(trigger.meta).toMatchObject({ kind: 'contract_command', spec_path: 'state/cmd-open.md', priority: 'high' })
})

it('says a gated follow-up layer back to its source conversation when a followup_tail contract is approved', async () => {
  const h = await frontHost('session-front')
  await openSession(h, 'front-hall')
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  h.runtime.engine.reviewResult(ticket.id, true)
  h.runtime.engine.closeTicket(ticket.id)
  h.runtime.store.tickets.save({ ...h.runtime.store.tickets.get(ticket.id)!,
    followupNeedsReply: { at: '2026-12-23T00:00:00.000Z', depth: 3, limit: 2, items: ['第三层'] } })
  const contract = h.runtime.store.contracts.save(envelope('needs-reply:1', { kind: 'followup_tail', sourceTicketId: ticket.id })).contract
  const text = '这一层说回去：还差两处没核。'
  const result = await h.runTool('front-hall', 'dragon_decide',
    { contract_id: contract.id, verdict: 'approve', instruction: text }) as Record<string, unknown>
  // approve 复用 Engine.reply 的 purpose=followup：话回到来源会话，不是另开一张单。
  expect(result).toMatchObject({ ticket_id: ticket.id, executed: true })
  await h.runtime.idle()
  expect(h.runtime.store.receipts.get(key('reply', ticket.id, text))).toMatchObject({ status: 'sent' })
  expect(h.runtime.store.contracts.get(contract.id)!.resolution).toMatchObject({ verdict: 'approve', instruction: text })
})

/**
 * 契约爪的归类（2026-12-24，工单 7f143223）：`dragon_command` 与 `dragon_decide` 的 accept 必须带 `workspace`。
 * 不带时 `messages.ts:50-51` 的 `workspaceFolder(outcome.workspace)` 返回空，工单目录直接落在 `executor.directory`
 * 根上——这就是某个云同步根目录堆出 17 个 `contract-*` 文件夹的成因（含它们派生的 followup 目录）。
 * 这组用例逐级钉住推导：显式 workspace → 来源工单继承 → 卷宗路径归类 → 兜底 `maintenance`。
 */

/** A host whose ticket root is `executor.directory`, the root the contract claws classify against. */
async function routedHost() {
  const h = await frontHost('session-front')
  const root = join(h.directory, 'tickets')
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, directory: root } })
  return { h, root }
}

/** Where a ticket was placed: its directory, the folder under the root, and its execution name. */
function placement(h: Host, ticketId: string) {
  const execution = h.runtime.store.tickets.get(ticketId)!.execution!
  return { directory: execution.directory, folder: dirname(execution.directory), name: execution.name }
}

it('places a dragon_command ticket in the workspace the front hall names, under its worktree name', async () => {
  const { h, root } = await routedHost()
  await openSession(h, 'front-hall')
  const result = await h.runTool('front-hall', 'dragon_command', { title: '前厅交办', mandate: '写一份卷宗',
    workspace: 'deepseek-harness-desktop', worktree_name: 'front-desk-contract' }) as Record<string, unknown>
  const ticketId = String(result.ticket_id)
  const { directory, folder, name } = placement(h, ticketId)
  // worktree_name 覆盖默认的 contract-* 短名；目录名仍是执行名（短名 + 工单 id 前 12 位）。
  expect(name).toBe(`front-desk-contract-${ticketId.slice(0, 12)}`)
  expect(folder).toBe(join(root, 'deepseek-harness-desktop'))
  expect(directory).toBe(join(root, 'deepseek-harness-desktop', name))
})

it('files a dragon_command ticket under the top folder that holds its dossier', async () => {
  const { h, root } = await routedHost()
  await openSession(h, 'front-hall')
  const folder = 'Desktop Build Workspace'
  const dossier = join(root, folder, 'state', 'dossier-routing.md')
  const first = await h.runTool('front-hall', 'dragon_command',
    { title: '按卷宗修缺口', mandate: '照卷宗修归类缺口', spec_path: dossier }) as Record<string, unknown>
  expect(placement(h, String(first.ticket_id)).folder).toBe(join(root, folder))
  // `/` 与 `\` 混用、尾随分隔符都不影响归类：同一个一级子目录。
  const mixed = `${root}/${folder}\\state/sub/dossier.md${sep}`
  const second = await h.runTool('front-hall', 'dragon_command',
    { title: '按同一份卷宗再修', mandate: '照卷宗修第二个缺口', spec_path: mixed }) as Record<string, unknown>
  expect(placement(h, String(second.ticket_id)).folder).toBe(join(root, folder))
  // 卷宗不在 root 下（前缀相同但不是一个目录，如 workspace 与 workspace2）：不归类，兜底 maintenance。
  const sibling = await h.runTool('front-hall', 'dragon_command',
    { title: '卷宗在边界外', mandate: '照边界外的卷宗修', spec_path: join(`${root}2`, 'state', 'dossier.md') }) as Record<string, unknown>
  expect(placement(h, String(sibling.ticket_id)).folder).toBe(join(root, 'maintenance'))
})

it('inherits the folder of the ticket a contract is about', async () => {
  const { h, root } = await routedHost()
  await openSession(h, 'front-hall')
  const { ticket: source } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  // 来源工单已由 Router 归进 `maintenance`（这里直接改写它的执行目录来模拟）。
  const stored = h.runtime.store.tickets.get(source.id)!
  h.runtime.store.tickets.save({ ...stored,
    execution: { ...stored.execution!, directory: join(root, 'maintenance', stored.execution!.name) } })
  const contract = h.runtime.store.contracts.save(envelope('routing:inherit', { sourceTicketId: source.id })).contract
  const result = await h.runTool('front-hall', 'dragon_decide',
    { contract_id: contract.id, verdict: 'open_ticket', instruction: '接着来源工单修下去' }) as Record<string, unknown>
  const { directory, folder, name } = placement(h, String(result.ticket_id))
  expect(folder).toBe(join(root, 'maintenance'))
  expect(directory).toBe(join(root, 'maintenance', name))
})

it('never lands a contract ticket in the ticket root itself, and falls back to maintenance', async () => {
  const { h, root } = await routedHost()
  await openSession(h, 'front-hall')
  // 无 workspace、无卷宗、无来源：硬底线 `maintenance`。
  const command = await h.runTool('front-hall', 'dragon_command', { title: '无归类的交办', mandate: '直接开单' }) as Record<string, unknown>
  const bare = placement(h, String(command.ticket_id))
  expect(bare.folder).toBe(join(root, 'maintenance'))
  expect(bare.directory).not.toBe(join(root, bare.name))
  expect(dirname(bare.directory)).not.toBe(root)
  // 显式 workspace 非法（路径穿越）：按未传处理，仍不落根。
  const escaped = await h.runTool('front-hall', 'dragon_command',
    { title: '穿越的归类', mandate: '越界的 workspace', workspace: '../escape' }) as Record<string, unknown>
  expect(placement(h, String(escaped.ticket_id)).folder).toBe(join(root, 'maintenance'))
  // 来源工单不在 root 下（前缀边界 `tickets2`）：不继承，兜底 maintenance。
  const { ticket: source } = await h.acceptedTicket(feishu('2', '@bot 再来一单'))
  const outside = h.runtime.store.tickets.get(source.id)!
  h.runtime.store.tickets.save({ ...outside,
    execution: { ...outside.execution!, directory: join(`${root}2`, 'maintenance', outside.execution!.name) } })
  const contract = h.runtime.store.contracts.save(envelope('routing:outside', { sourceTicketId: source.id })).contract
  const decided = await h.runTool('front-hall', 'dragon_decide',
    { contract_id: contract.id, verdict: 'open_ticket', instruction: '边界外不继承' }) as Record<string, unknown>
  expect(placement(h, String(decided.ticket_id)).folder).toBe(join(root, 'maintenance'))
})

it('keeps a contract ticket\'s follow-up beside it instead of in the ticket root', async () => {
  const { h, root } = await routedHost()
  await openSession(h, 'front-hall')
  const result = await h.runTool('front-hall', 'dragon_command',
    { title: '前厅交办', mandate: '写一份卷宗', workspace: 'deepseek-harness-desktop' }) as Record<string, unknown>
  const ticketId = String(result.ticket_id)
  const parent = placement(h, ticketId)
  expect(parent.folder).toBe(join(root, 'deepseek-harness-desktop'))
  h.runtime.engine.reviewResult(ticketId, true)
  h.runtime.engine.closeTicket(ticketId)
  const opened = h.runtime.engine.followupTicket(ticketId, ['把卷宗补完'], '补完卷宗') as { id: string }
  // `delivery.ts:94-96` 的 followup 继承父目录：父单已在子目录里，子单自然也在子目录里，不再回到 root。
  const followup = placement(h, opened.id)
  expect(dirname(followup.directory)).toBe(parent.folder)
  expect(dirname(followup.directory)).not.toBe(root)
  expect(followup.directory).toBe(join(parent.folder, followup.name))
})

it('places a follow-up of a root-placed source under maintenance, not in the ticket root', async () => {
  const { h, root } = await routedHost()
  const { ticket: source } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  // Simulate a legacy/root-placed source (pre-floor): its execution directory sits directly under the executor root.
  const stored = h.runtime.store.tickets.get(source.id)!
  h.runtime.store.tickets.save({ ...stored,
    execution: { ...stored.execution!, directory: join(root, stored.execution!.name) } })
  h.runtime.engine.reviewResult(source.id, true)
  h.runtime.engine.closeTicket(source.id)
  const opened = h.runtime.engine.followupTicket(source.id, ['把根层遗留补完'], '补完根层遗留') as { id: string }
  const followup = placement(h, opened.id)
  expect(dirname(followup.directory)).toBe(join(root, 'maintenance'))
  expect(followup.directory).toBe(join(root, 'maintenance', followup.name))
  expect(dirname(followup.directory)).not.toBe(root)
})

it('blocks a followup_tail plain-text reply to the front main session when the contract exists, and blocks an attention ask duplicate for the same attention (contract remains)', async () => {
  const h = await frontHost('session-front')
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  // Repoint the origin to the front main session so reply routing resolves to the front session.
  const origin = h.runtime.store.triggers.get(ticket.origin.triggerId)!
  h.runtime.store.triggers.save({ ...origin, channel: { source: 'session', thread: 'session-front', address: { sessionId: 'session-front' } } })
  // Prepare the ticket for a followup reply.
  h.runtime.engine.reviewResult(ticket.id, true)
  h.runtime.engine.closeTicket(ticket.id)
  h.runtime.store.tickets.save({ ...h.runtime.store.tickets.get(ticket.id)!,
    followupNeedsReply: { at: '2026-12-23T00:00:00.000Z', depth: 3, limit: 2, items: ['第三层'] } })

  // followup_tail contract exists (open) -> duplicate to front is hard-blocked.
  const followupContract = h.runtime.store.contracts.save(envelope('needs-reply:front', { kind: 'followup_tail', sourceTicketId: ticket.id })).contract
  const blockedFollowup = h.runtime.engine.reply({ purpose: 'followup', ticketId: ticket.id, text: '回前厅' })
  expect(blockedFollowup).toMatchObject({ status: 'dropped', reason: 'contractBusDuplicate' })
  expect(h.runtime.store.receipts.get(blockedFollowup.id)).toBeUndefined()
  expect(h.runtime.store.contracts.get(followupContract.id)?.status).toBe('open')

  // Still blocked after the contract is answered (any status).
  h.runtime.store.contracts.update(followupContract.id, { status: 'answered', resolution: { verdict: 'close', instruction: '关' } })
  const stillBlocked = h.runtime.engine.reply({ purpose: 'followup', ticketId: ticket.id, text: '回前厅 again' })
  expect(stillBlocked).toMatchObject({ status: 'dropped', reason: 'contractBusDuplicate' })

  // attention contract exists for this exact attention -> front-hall plain-text ask is a duplicate (contract bus is the only front-hall path).
  const t2 = h.runtime.store.tickets.get(ticket.id)!
  h.runtime.store.tickets.save({ ...t2, attention: { id: 'att-1', question: '要不要继续？', askedAt: '2026-12-24T00:00:00.000Z', lastAskedAt: '2026-12-24T00:00:00.000Z', triggerId: origin.id, askCount: 1 } })
  const attentionContract = h.runtime.store.contracts.save(envelope(`attention:${ticket.id}:att-1`, { kind: 'attention', sourceTicketId: ticket.id })).contract
  const ask = h.runtime.engine.reply({ purpose: 'attention', ticketId: ticket.id, question: '要不要继续？', text: '要不要继续？' })
  await h.runtime.outbox.sent()
  expect(ask).toMatchObject({ status: 'dropped', reason: 'contractBusDuplicate' })
  expect(h.runtime.store.receipts.get(key('attention-reply', 'att-1'))).toBeUndefined()
  expect(h.runtime.store.contracts.get(attentionContract.id)?.status).toBe('open')
})

/**
 * 2026-12-24（退回项 1）：闸门曾用 `list({ limit: 500 })` 的窗口回答「这件契约在不在」。契约表没有保留期，窗口被更多
 * 新契约挤满后，最旧的那件就掉出窗口，闸门对它静默失效。这里把目标契约放在窗口之外（600 件无关契约更新），断言
 * 精确键（`contracts.bySource`）仍然拦得住，同时记下旧判据此刻确实看不见它。
 */
it('blocks the duplicate even when its contract is older than the list window the old gate read (precise key)', async () => {
  const h = await frontHost('session-front')
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const origin = h.runtime.store.triggers.get(ticket.origin.triggerId)!
  h.runtime.store.triggers.save({ ...origin, channel: { source: 'session', thread: 'session-front', address: { sessionId: 'session-front' } } })
  h.runtime.engine.reviewResult(ticket.id, true)
  h.runtime.engine.closeTicket(ticket.id)
  h.runtime.store.tickets.save({ ...h.runtime.store.tickets.get(ticket.id)!,
    followupNeedsReply: { at: '2026-12-23T00:00:00.000Z', depth: 3, limit: 2, items: ['第三层'] } })
  const target = h.runtime.store.contracts.save(envelope('needs-reply:oldest', { kind: 'followup_tail', sourceTicketId: ticket.id,
    createdAt: '2026-01-01T00:00:00.000Z' })).contract
  h.runtime.store.atomic(() => {
    for (let index = 0; index < 600; index++) {
      h.runtime.store.contracts.save(envelope(`unrelated:${index}`, { kind: 'new_ticket_proposal', sourceTicketId: `ticket-${index}`,
        createdAt: '2026-12-24T00:00:00.000Z' }))
    }
  })
  // 旧判据此刻看不见目标契约：最近的 500 件里没有它，按窗口回答必然放行。
  expect(h.runtime.store.contracts.list({ limit: 500 }).some(item => item.id === target.id)).toBe(false)
  // 精确键仍在：目标契约是这张工单唯一的一件 followup_tail。
  expect(h.runtime.store.contracts.bySource(ticket.id, 'followup_tail').map(item => item.id)).toEqual([target.id])
  const reply = h.runtime.engine.reply({ purpose: 'followup', ticketId: ticket.id, text: '回前厅（旧契约）' })
  expect(reply).toMatchObject({ status: 'dropped', reason: 'contractBusDuplicate' })
  expect(h.runtime.store.receipts.get(reply.id)).toBeUndefined()
})

it('does not block followup replies to a non-front external session (feishu) even when a contract exists', async () => {
  const h = await frontHost('session-front')
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  // Origin stays on feishu (non-front, external channel) — must not be blocked.
  h.runtime.engine.reviewResult(ticket.id, true)
  h.runtime.engine.closeTicket(ticket.id)
  h.runtime.store.tickets.save({ ...h.runtime.store.tickets.get(ticket.id)!,
    followupNeedsReply: { at: '2026-12-23T00:00:00.000Z', depth: 3, limit: 2, items: ['第三层'] } })
  h.runtime.store.contracts.save(envelope('needs-reply:nonfront-feishu', { kind: 'followup_tail', sourceTicketId: ticket.id }))
  const text = '发到飞书，不是前厅'
  const reply = h.runtime.engine.reply({ purpose: 'followup', ticketId: ticket.id, text })
  await h.runtime.idle()
  expect(reply.status).not.toBe('dropped')
  expect(reply.reason).not.toBe('contractBusDuplicate')
  expect(h.runtime.store.receipts.get(key('reply', ticket.id, text))).toMatchObject({ status: 'sent' })
})

it('does not block followup replies to an independent session that is not the front main session', async () => {
  const h = await frontHost() // no replySessionId configured; only masterId is front
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  // Point origin at an independent session conversation (not masterId, no replySessionId configured).
  const origin = h.runtime.store.triggers.get(ticket.origin.triggerId)!
  h.runtime.store.triggers.save({ ...origin, channel: { source: 'session', thread: 'session-side', address: { sessionId: 'session-side' } } })
  h.runtime.engine.reviewResult(ticket.id, true)
  h.runtime.engine.closeTicket(ticket.id)
  h.runtime.store.tickets.save({ ...h.runtime.store.tickets.get(ticket.id)!,
    followupNeedsReply: { at: '2026-12-23T00:00:00.000Z', depth: 3, limit: 2, items: ['第三层'] } })
  h.runtime.store.contracts.save(envelope('needs-reply:side', { kind: 'followup_tail', sourceTicketId: ticket.id }))
  const reply = h.runtime.engine.reply({ purpose: 'followup', ticketId: ticket.id, text: '发到独立会话' })
  expect(reply.status).not.toBe('dropped')
  expect(reply.reason).not.toBe('contractBusDuplicate')
})

it('dragon_decide approve on a front-main-session followup returns an explicit blocked result (no crash, contract answered)', async () => {
  const h = await frontHost('session-front')
  await openSession(h, 'front-hall')
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  // Repoint origin to front main session so the followup target is the front.
  const origin = h.runtime.store.triggers.get(ticket.origin.triggerId)!
  h.runtime.store.triggers.save({ ...origin, channel: { source: 'session', thread: 'session-front', address: { sessionId: 'session-front' } } })
  h.runtime.engine.reviewResult(ticket.id, true)
  h.runtime.engine.closeTicket(ticket.id)
  h.runtime.store.tickets.save({ ...h.runtime.store.tickets.get(ticket.id)!,
    followupNeedsReply: { at: '2026-12-23T00:00:00.000Z', depth: 3, limit: 2, items: ['第三层'] } })
  const contract = h.runtime.store.contracts.save(envelope('needs-reply:front-approve', { kind: 'followup_tail', sourceTicketId: ticket.id })).contract
  const result = await h.runTool('front-hall', 'dragon_decide',
    { contract_id: contract.id, verdict: 'approve', instruction: '回前厅' }) as Record<string, unknown>
  expect(result).toMatchObject({ ticket_id: ticket.id, executed: false, blocked: 'contract_bus_duplicate' })
  expect(String(result.message)).toContain('契约总线')
  // The contract is still answered (the front hall's decision is recorded).
  expect(h.runtime.store.contracts.get(contract.id)!.resolution).toMatchObject({ verdict: 'approve' })
})

it('orchestrator_reply returns explicit contractBusDuplicate status instead of retrying', async () => {
  const h = await frontHost('session-front')
  const master = h.runtime.masterId
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  // Repoint origin to front main session.
  const origin = h.runtime.store.triggers.get(ticket.origin.triggerId)!
  h.runtime.store.triggers.save({ ...origin, channel: { source: 'session', thread: 'session-front', address: { sessionId: 'session-front' } } })
  h.runtime.engine.reviewResult(ticket.id, true)
  h.runtime.engine.closeTicket(ticket.id)
  h.runtime.store.tickets.save({ ...h.runtime.store.tickets.get(ticket.id)!,
    followupNeedsReply: { at: '2026-12-23T00:00:00.000Z', depth: 3, limit: 2, items: ['第三层'] } })
  h.runtime.store.contracts.save(envelope('needs-reply:tool', { kind: 'followup_tail', sourceTicketId: ticket.id }))
  const result = await h.runTool(master, 'orchestrator_reply',
    { purpose: 'followup', ticket_id: ticket.id, text: '再发一遍' }) as Record<string, unknown>
  expect(result).toMatchObject({ status: 'dropped', reason: 'contractBusDuplicate' })
  expect(String(result.message)).toContain('不要重试')
})

it('auto-consumes contracts whose attention or follow-up matter the ticket already settled', async () => {
  const h = await frontHost()
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const store = h.runtime.store
  const reconcile = () => (h.runtime as unknown as { reconcileContracts(): void }).reconcileContracts()
  const at = '2026-12-24T00:00:00.000Z'
  const oldId = key('attention', ticket.id, '旧问题？', at)
  const attentionId = withAttention(h, ticket.id, '当前问题？', at)
  const stale = store.contracts.save(envelope(`attention:${ticket.id}:${oldId}`,
    { kind: 'attention', sourceTicketId: ticket.id })).contract
  const live = store.contracts.save(envelope(`attention:${ticket.id}:${attentionId}`,
    { kind: 'attention', sourceTicketId: ticket.id })).contract
  reconcile()
  expect(store.contracts.get(stale.id)!.status).toBe('superseded')
  expect(store.contracts.get(live.id)!.status).toBe('open')
  const cleared = store.tickets.get(ticket.id)!
  const { attention: _removed, ...withoutAttention } = cleared
  store.tickets.save(withoutAttention)
  reconcile()
  expect(store.contracts.get(live.id)!.status).toBe('expired')
  // followup_tail: still open while its item is unclaimed, expired once the item is closed/consumed.
  const gatedAt = '2026-12-24T02:00:00.000Z'
  const current = store.tickets.get(ticket.id)!
  store.tickets.save({ ...current, followups: ['补一项'], verification: { state: 'passed', at: gatedAt },
    followupNeedsReply: { at: gatedAt, depth: 1, limit: 2, items: ['补一项'] } })
  const tail = store.contracts.save(envelope(`needs-reply:${ticket.id}:${gatedAt}`,
    { kind: 'followup_tail', sourceTicketId: ticket.id })).contract
  reconcile()
  expect(store.contracts.get(tail.id)!.status).toBe('open')
  const withClosure = store.tickets.get(ticket.id)!
  store.tickets.save({ ...withClosure, followupClosures: [{ at: gatedAt, reason: '前厅已消化', items: ['补一项'] }] })
  reconcile()
  expect(store.contracts.get(tail.id)!.status).toBe('expired')
})

it('refuses to act on a contract that already auto-settled as stale', async () => {
  const h = await frontHost('session-front')
  await openSession(h, 'front-hall')
  const stale = h.runtime.store.contracts.save(envelope('gap:auto-settled', { kind: 'new_ticket_proposal' })).contract
  h.runtime.store.contracts.update(stale.id, { status: 'expired' })
  await expect(h.runTool('front-hall', 'dragon_decide',
    { contract_id: stale.id, verdict: 'open_ticket', instruction: '开单' })).rejects.toThrow('already settled (expired)')
  expect(h.runtime.store.tickets.list()).toHaveLength(0)
})

it('falls back to the ticket Session or the main Session when the source channel is missing', () => {
  const main: ChannelRef = { source: 'session', thread: 'main', address: { sessionId: 'main' } }
  const own: ChannelRef = { source: 'session', thread: 'own', address: { sessionId: 'own' } }
  const ticket = { channels: [own] } as Ticket
  // 渠道不存在（契约来源的工单 channels=[]）与公开 GitHub 一样回落到内部会话：工单自己的 session 渠道优先，否则主会话。
  expect(internalChannel(undefined, ticket, main)).toEqual(own)
  expect(internalChannel(undefined, { ...ticket, channels: [] }, main)).toEqual(main)
  expect(internalChannel(undefined, undefined, main)).toEqual(main)
  // 非公开渠道原样返回；公开 GitHub 渠道不接收对内消息。
  const github: ChannelRef = { source: 'github', thread: 'acme/widgets#1', address: { number: '1' } }
  expect(internalChannel(github, ticket, main)).toEqual(own)
  const privateGithub: ChannelRef = { source: 'github', thread: 'acme/widgets#1', address: { number: '1', private: 'true' } }
  expect(internalChannel(privateGithub, ticket, main)).toEqual(privateGithub)
})

it('blocks a no-channel attention ask to the front hall session when the same attention contract exists', async () => {
  const h = await frontHost('session-front')
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const store = h.runtime.store
  // 现场形态：工单没有渠道（channels=[]），来源 trigger 没有 channel（契约来源）。
  const { channel: _channel, ...channeless } = store.triggers.get(ticket.origin.triggerId)!
  store.triggers.save(channeless)
  store.tickets.save({ ...store.tickets.get(ticket.id)!, channels: [] })
  const attentionId = withAttention(h, ticket.id, '要不要继续？')
  store.contracts.save(envelope(`attention:${ticket.id}:${attentionId}`, { kind: 'attention', sourceTicketId: ticket.id }))
  const reply = h.runtime.engine.reply({ purpose: 'attention', ticketId: ticket.id, question: '要不要继续？', text: '要不要继续？' })
  await h.runtime.outbox.sent()
  // 契约总线已承载该 attention：前厅主会话不再收到 outbox 纯文本重复投递。
  expect(reply).toMatchObject({ status: 'dropped', reason: 'contractBusDuplicate' })
  expect(store.receipts.get(reply.id)).toBeUndefined()
  expect(store.receipts.recent(100).filter(r => r.purpose === 'attention' && r.ticketId === ticket.id)).toEqual([])
})

it('routes a no-channel attention ask to frontSession (replySessionId) and gates the front-hall duplicate (router gets nothing)', async () => {
  const h = await frontHost('session-front')
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const store = h.runtime.store
  // 无渠道 attention（契约来源工单）：没有 channel，只能走 mainChannel 回退。
  const { channel: _channel, ...channeless } = store.triggers.get(ticket.origin.triggerId)!
  store.triggers.save(channeless)
  store.tickets.save({ ...store.tickets.get(ticket.id)!, channels: [] })
  const attentionId = withAttention(h, ticket.id, '要不要继续？')
  store.contracts.save(envelope(`attention:${ticket.id}:${attentionId}`, { kind: 'attention', sourceTicketId: ticket.id }))
  const reply = await h.runTool(h.runtime.masterId, 'orchestrator_reply', { purpose: 'attention', ticket_id: ticket.id, human_action: '要不要继续？', text: '要不要继续？' }) as { status: string; reason?: string }
  await h.runtime.outbox.sent()
  // mainChannel 回退到 frontSession（replySessionId），命中前厅契约去重闸；Router(masterId) 不会收到。
  expect(reply).toMatchObject({ status: 'dropped', reason: 'contractBusDuplicate' })
  expect(store.receipts.get(key('attention-reply', attentionId))).toBeUndefined()
  // Router(masterId) 没收到这条 ask。
  expect(store.receipts.recent(100).filter(r => r.purpose === 'attention' && r.channel.address.sessionId === h.runtime.masterId)).toEqual([])
  // 前厅主会话也没有 outbox 纯文本投递。
  expect(store.receipts.recent(100).filter(r => r.purpose === 'attention' && r.ticketId === ticket.id)).toEqual([])
})

it('gates a no-channel contract-source attention ask at front hall (contract bus only); repeat is idempotent; no leak to router/github', async () => {
  const h = await frontHost('session-front')
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const store = h.runtime.store
  // 现场形态：契约来源工单 channels=[]，来源 trigger 无 channel。
  const { channel: _channel, ...channeless } = store.triggers.get(ticket.origin.triggerId)!
  store.triggers.save(channeless)
  store.tickets.save({ ...store.tickets.get(ticket.id)!, channels: [] })
  const attentionId = withAttention(h, ticket.id, '要不要继续？')
  store.contracts.save(envelope(`attention:${ticket.id}:${attentionId}`, { kind: 'attention', sourceTicketId: ticket.id }))

  const reply = await h.runTool(h.runtime.masterId, 'orchestrator_reply', { purpose: 'attention', ticket_id: ticket.id, human_action: '要不要继续？', text: '请确认是否继续' }) as { status: string; reason?: string }
  await h.runtime.outbox.sent()
  expect(reply).toMatchObject({ status: 'dropped', reason: 'contractBusDuplicate' })
  expect(store.receipts.get(key('attention-reply', attentionId))).toBeUndefined()

  // Router(masterId) 没有这条 ask。
  expect(store.receipts.recent(100).filter(r => r.purpose === 'attention' && r.channel.address.sessionId === h.runtime.masterId)).toEqual([])
  // 不外泄到 GitHub/公开渠道。
  expect(store.receipts.recent(100).filter(r => r.channel.source === 'github')).toEqual([])

  // 重复调用/engine.reply 幂等（同一 id、同一去重结果，不产生 outbox receipt）。
  const again = h.runtime.engine.reply({ purpose: 'attention', ticketId: ticket.id, question: '要不要继续？', text: '请确认是否继续' })
  await h.runtime.outbox.sent()
  expect(again.id).toBe(key('attention-reply', attentionId))
  expect(again).toMatchObject({ status: 'dropped', reason: 'contractBusDuplicate' })
  expect(store.receipts.recent(100).filter(r => r.purpose === 'attention' && r.ticketId === ticket.id)).toHaveLength(0)
})

it('treats masterId as front hall when replySessionId is not configured (attention duplicate gated, no outbox plain text)', async () => {
  const h = await frontHost() // no replySessionId
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const store = h.runtime.store
  const { channel: _channel, ...channeless } = store.triggers.get(ticket.origin.triggerId)!
  store.triggers.save(channeless)
  store.tickets.save({ ...store.tickets.get(ticket.id)!, channels: [] })
  const attentionId = withAttention(h, ticket.id, '要不要继续？')
  store.contracts.save(envelope(`attention:${ticket.id}:${attentionId}`, { kind: 'attention', sourceTicketId: ticket.id }))
  const reply = await h.runTool(h.runtime.masterId, 'orchestrator_reply', { purpose: 'attention', ticket_id: ticket.id, human_action: '要不要继续？', text: '请确认是否继续' }) as { status: string; reason?: string }
  await h.runtime.outbox.sent()
  expect(reply).toMatchObject({ status: 'dropped', reason: 'contractBusDuplicate' })
  expect(store.receipts.get(key('attention-reply', attentionId))).toBeUndefined()
  expect(store.receipts.recent(100).filter(r => r.purpose === 'attention' && r.ticketId === ticket.id)).toEqual([])
})

it('end-to-end: front-hall attention is contract-only (no outbox duplicate); dragon_decide settles contract, clears attention, wakes review, binds replyTriggerId', async function() {
  const h = await frontHost('session-front', { sessionIds: [{ id: 'session-front', owner: true }] })
  await h.ctx.parallel('agent/created', { agent: h.agents.get('session-front') } as never)
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const store = h.runtime.store

  // 无渠道 + attention（契约来源工单形态）。
  const { channel: _channel, ...channeless } = store.triggers.get(ticket.origin.triggerId)!
  store.triggers.save(channeless)
  store.tickets.save({ ...store.tickets.get(ticket.id)!, channels: [] })
  const attentionId = withAttention(h, ticket.id, '桌面端也要吗？')
  const contract = store.contracts.save(envelope(`attention:${ticket.id}:${attentionId}`, { kind: 'attention', sourceTicketId: ticket.id })).contract

  // 确保 review 会话存在，这样 wakeContractTicket 会走 toReview=true。
  await openSession(h, `review-${ticket.id}`)

  // 前厅由契约总线承载该 attention；orchestrator_reply 不再向前厅 outbox 重复投递纯文本。
  const ask = await h.runTool(h.runtime.masterId, 'orchestrator_reply', { purpose: 'attention', ticket_id: ticket.id, human_action: '桌面端也要吗？', text: '桌面端也要吗？' }) as { status: string; reason?: string }
  await h.runtime.outbox.sent()
  expect(ask).toMatchObject({ status: 'dropped', reason: 'contractBusDuplicate' })
  expect(store.receipts.get(key('attention-reply', attentionId))).toBeUndefined()
  expect(store.receipts.recent(100).filter(r => r.purpose === 'attention' && r.ticketId === ticket.id)).toEqual([])
  expect(store.receipts.recent(100).filter(r => r.purpose === 'attention' && r.channel.address.sessionId === h.runtime.masterId)).toEqual([])

  // 前厅会话用 dragon_decide 回答 attention 契约（带一个回合，结束时 finishAssistantTurn）。
  assistantTurn(h, 'session-front')
  const decided = await h.runTool('session-front', 'dragon_decide',
    { contract_id: contract.id, verdict: 'authorize_ticket', instruction: '只做移动端，不做桌面端' }) as Record<string, unknown>
  expect(decided).toMatchObject({ contract_id: contract.id, ticket_id: ticket.id, executed: true })

  // ticket.attention 被消费；review 被唤醒（authorizeTicket 生效，ticket.inputs 收到 instruction）。
  const after = store.tickets.get(ticket.id)!
  expect(after.attention).toBeUndefined()
  expect(after.inputs.some(input => input.kind === 'text' && input.text === '只做移动端，不做桌面端')).toBe(true)
  const reviewDelivery = h.deliveries.mock.calls.find(([call]) => (call as { sessionId?: string }).sessionId === `review-${ticket.id}`)
  expect(reviewDelivery).toBeDefined()

  // 回合末绑定 replyTriggerId。
  expect(store.contracts.get(contract.id)?.resolution?.replyTriggerId).toBeUndefined()
  finishAssistantTurn(h, 'session-front', 'assistant-reply-e2e-1', '已确认：只做移动端，不做桌面端。')
  await Promise.resolve()
  const answered = store.contracts.get(contract.id)!
  expect(answered.status).toBe('answered')
  expect(answered.resolution).toMatchObject({ verdict: 'authorize_ticket', resultTicketId: ticket.id, replyTriggerId: 'assistant-reply-e2e-1' })

  // withdraw 语义：未发出的 pending ask 被撤回（settleAttention 清理的是该 attention 的 ask id）。
  const attentionId2 = withAttention(h, ticket.id, '还有别的吗？', '2026-12-24T01:00:00.000Z')
  const pendingId = key('attention-reply', attentionId2)
  h.runtime.store.atomic(() => {
    h.runtime.store.receipts.add({ id: pendingId, channel: { source: 'session', thread: 'side-session', address: { sessionId: 'side-session' } }, text: '还有别的吗？', kind: 'reply', purpose: 'attention', ticketId: ticket.id, attentionId: attentionId2 })
  })
  expect(h.runtime.store.receipts.get(pendingId)?.status).toBe('pending')
  h.runtime.engine.settleAttention(ticket.id, attentionId2)
  expect(h.runtime.store.receipts.get(pendingId)).toBeUndefined()
})

it('does not re-deliver a missing attention ask to front hall when the attention contract is awaiting_owner; reconcile is a no-op; router gets none', async () => {
  const h = await frontHost('session-front')
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const store = h.runtime.store
  // 无渠道契约来源工单：channels=[]，来源 trigger 无 channel（现场形态）。
  const { channel: _channel, ...channeless } = store.triggers.get(ticket.origin.triggerId)!
  store.triggers.save(channeless)
  store.tickets.save({ ...store.tickets.get(ticket.id)!, channels: [] })
  const attentionId = withAttention(h, ticket.id, '要不要继续？')
  // attention 契约已存在且处于 awaiting_owner（签名唤醒已发过/已读过的现场形态）。
  const contract = store.contracts.save(envelope(`attention:${ticket.id}:${attentionId}`, { kind: 'attention', sourceTicketId: ticket.id })).contract
  store.contracts.update(contract.id, { status: 'awaiting_owner' })
  // before: 无 attention ask receipt（历史缺口）。
  expect(store.receipts.recent(100).filter(r => r.purpose === 'attention' && r.ticketId === ticket.id)).toEqual([])

  ;(h.runtime as unknown as { reconcileAttentionAsks(): void }).reconcileAttentionAsks()
  await h.runtime.outbox.sent()

  // 前厅主会话不补发 outbox 纯文本（契约总线是唯一前厅通道）；契约仍 awaiting_owner。
  expect(store.receipts.recent(100).filter(r => r.purpose === 'attention' && r.ticketId === ticket.id)).toEqual([])
  expect(store.receipts.recent(100).filter(r => r.purpose === 'attention' && r.channel.address.sessionId === h.runtime.masterId)).toEqual([])
  expect(store.contracts.get(contract.id)?.status).toBe('awaiting_owner')

  // 重复 pass 仍无副作用。
  ;(h.runtime as unknown as { reconcileAttentionAsks(): void }).reconcileAttentionAsks()
  await h.runtime.outbox.sent()
  expect(store.receipts.recent(100).filter(r => r.purpose === 'attention' && r.ticketId === ticket.id)).toHaveLength(0)
})

it('does not send a front-hall outbox re-ask when attentionDue re-asks (contract bus remains the only front path)', async () => {
  const h = await frontHost('session-front')
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const store = h.runtime.store
  // 无渠道契约来源工单（现场形态）。
  const { channel: _channel, ...channeless } = store.triggers.get(ticket.origin.triggerId)!
  store.triggers.save(channeless)
  store.tickets.save({ ...store.tickets.get(ticket.id)!, channels: [] })
  const attentionId = withAttention(h, ticket.id, '要不要继续？')
  store.contracts.save(envelope(`attention:${ticket.id}:${attentionId}`, { kind: 'attention', sourceTicketId: ticket.id }))

  // ask#1 已经被契约总线承载（前厅不走 outbox 纯文本）。
  const ask1 = h.runtime.engine.reply({ purpose: 'attention', ticketId: ticket.id, question: '要不要继续？', text: '要不要继续？' })
  await h.runtime.outbox.sent()
  const ask1Id = key('attention-reply', attentionId)
  expect(ask1).toMatchObject({ status: 'dropped', reason: 'contractBusDuplicate' })
  expect(store.receipts.get(ask1Id)).toBeUndefined()

  // 让 attention 到期重问（>24h）。
  const current = store.tickets.get(ticket.id)!
  store.tickets.save({ ...current, attention: { ...current.attention!, lastAskedAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString() } })

  h.runtime.engine.attentionDue()
  await h.runtime.outbox.sent()

  const after = store.tickets.get(ticket.id)!
  expect(after.attention?.askCount).toBe(2)
  // 24h 重问不向前厅主会话补发 outbox 纯文本（无 ask#2 receipt）。
  const ask2Id = key('attention-reply', attentionId, '2')
  expect(store.receipts.get(ask2Id)).toBeUndefined()
  expect(store.receipts.recent(100).filter(r => r.purpose === 'attention' && r.ticketId === ticket.id)).toEqual([])
  // Router 无。
  expect(store.receipts.recent(100).filter(r => r.purpose === 'attention' && r.channel.address.sessionId === h.runtime.masterId)).toEqual([])
  // attention 契约只有 1 条（按 attention.id 幂等，不因重问重复）。
  expect(store.contracts.list().filter(c => c.kind === 'attention' && c.sourceTicketId === ticket.id)).toHaveLength(1)
})

it('creates one attention contract on first trigger and does not outbox-duplicate to front hall; contract wake coexists', async () => {
  const h = await frontHost('session-front')
  const front = vi.spyOn(h.runtime.sessions, 'front')
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const store = h.runtime.store
  // 无渠道契约来源工单（契约来源现场形态）。
  const { channel: _channel, ...channeless } = store.triggers.get(ticket.origin.triggerId)!
  store.triggers.save(channeless)
  store.tickets.save({ ...store.tickets.get(ticket.id)!, channels: [] })

  // 新建 attention：不手工调 orchestrator_reply。
  h.runtime.engine.attention(ticket.id, 'Desktop too?')
  await h.runtime.outbox.sent()

  const attention = store.tickets.get(ticket.id)!.attention!
  const askId = key('attention-reply', attention.id)
  // 前厅由契约总线唯一通知：不向前厅主会话发送 outbox 纯文本。
  expect(store.receipts.get(askId)).toBeUndefined()
  expect(store.receipts.recent(100).filter(r => r.purpose === 'attention' && r.ticketId === ticket.id)).toEqual([])
  // Router(masterId) 没收到。
  expect(store.receipts.recent(100).filter(r => r.purpose === 'attention' && r.channel.address.sessionId === h.runtime.masterId)).toEqual([])
  // 契约签名唤醒存在（契约总线唯一前厅通道），且前厅只被唤醒 1 次。
  const contracts = store.contracts.list().filter(c => c.kind === 'attention' && c.sourceTicketId === ticket.id)
  expect(contracts).toHaveLength(1)
  expect(contracts[0]?.dedupeKey).toBe(`attention:${ticket.id}:${attention.id}`)
  const wakes = front.mock.calls.filter(([requestId]) => String(requestId) === `contract:${contracts[0]!.id}`)
  expect(wakes).toHaveLength(1)
})

it('does not let an old attention contract mask a fresh attention on the same ticket (scenario D)', async () => {
  const h = await frontHost('session-front')
  const front = vi.spyOn(h.runtime.sessions, 'front')
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const store = h.runtime.store
  // 无渠道契约来源工单（前厅主会话形态）。
  const { channel: _channel, ...channeless } = store.triggers.get(ticket.origin.triggerId)!
  store.triggers.save(channeless)
  store.tickets.save({ ...store.tickets.get(ticket.id)!, channels: [] })

  // 前一个 attention 已解决：契约保留（answered），attention 已清空。
  const oldId = withAttention(h, ticket.id, '旧问题？', '2026-12-24T00:00:00.000Z')
  const oldContract = store.contracts.save(envelope(`attention:${ticket.id}:${oldId}`, { kind: 'attention', sourceTicketId: ticket.id })).contract
  store.contracts.update(oldContract.id, { status: 'answered', resolution: { verdict: 'authorize_ticket', instruction: '继续' } })
  store.tickets.save({ ...store.tickets.get(ticket.id)!, attention: undefined })

  front.mockClear()

  // 同一工单后续全新 attention（新 attention.id）。
  h.runtime.engine.attention(ticket.id, '新问题？')
  await h.runtime.outbox.sent()

  const fresh = store.tickets.get(ticket.id)!.attention!
  expect(fresh.id).not.toBe(oldId)

  // 新契约正常创建并唤醒前厅 1 次。
  const contracts = store.contracts.list().filter(c => c.kind === 'attention' && c.sourceTicketId === ticket.id)
  const freshContract = contracts.find(c => c.dedupeKey === `attention:${ticket.id}:${fresh.id}`)
  expect(freshContract).toMatchObject({ status: 'open' })
  const wakes = front.mock.calls.filter(([requestId]) => String(requestId) === `contract:${freshContract!.id}`)
  expect(wakes).toHaveLength(1)

  // 不双发 outbox：旧契约不误拦新 attention，新 attention 自己的前厅路径也只走契约总线。
  expect(store.receipts.get(key('attention-reply', fresh.id))).toBeUndefined()
  expect(store.receipts.recent(100).filter(r => r.purpose === 'attention' && r.ticketId === ticket.id)).toEqual([])

  // 旧契约仍在（历史记录不被改写）。
  expect(store.contracts.get(oldContract.id)?.status).toBe('answered')
})

it('delivers attention ask and 24h re-ask to an independent non-front session (scenario E)', async () => {
  const h = await frontHost() // no replySessionId: masterId is the only front hall
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const store = h.runtime.store
  // 来源是独立非前厅 session（不在 frontSessions 集合里；无 replySessionId 重定向）。
  await h.controller.create({ sessionId: 'session-side' })
  ;(h.agents.get('session-side') as unknown as { session: { header?: Record<string, unknown> } }).session.header = {}
  const origin = store.triggers.get(ticket.origin.triggerId)!
  store.triggers.save({ ...origin, channel: { source: 'session', thread: 'session-side', address: { sessionId: 'session-side' } } })
  store.tickets.save({ ...store.tickets.get(ticket.id)!, channels: [{ source: 'session', thread: 'session-side', address: { sessionId: 'session-side' } }] })

  h.runtime.engine.attention(ticket.id, '需要确认一下？')
  await h.runtime.outbox.sent()

  const attention = store.tickets.get(ticket.id)!.attention!
  const ask1Id = key('attention-reply', attention.id)
  expect(store.receipts.get(ask1Id)).toMatchObject({ status: 'sent', purpose: 'attention', ticketId: ticket.id })
  expect(store.receipts.get(ask1Id)?.channel.address.sessionId).toBe('session-side')

  // 24h 重问也能正常送达非前厅会话。
  store.tickets.save({ ...store.tickets.get(ticket.id)!, attention: { ...attention, lastAskedAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString() } })
  h.runtime.engine.attentionDue()
  await h.runtime.outbox.sent()

  const after = store.tickets.get(ticket.id)!.attention!
  expect(after.askCount).toBe(2)
  const ask2Id = key('attention-reply', attention.id, '2')
  expect(store.receipts.get(ask2Id)).toMatchObject({ status: 'sent', purpose: 'attention', ticketId: ticket.id })
  expect(store.receipts.get(ask2Id)?.channel.address.sessionId).toBe('session-side')
})
