/**
 * 工单 ba989c31 的三场景受控端到端验证（集成席，2026-12-20）。
 *
 * 用真实 Runtime / Engine / Tickets / Maintenance / Rsi / HTTP 路由，配临时 SQLite 状态目录（fixture 的 mkdtemp），
 * 只替身 DSH 宿主与模型会话：被判定的业务环节没有 mock。
 *
 * a) review 预结案 → 不 ended、不归档 → orchestrator 退回（清 pendingClose）→ orchestrator 正式关单（by=orchestrator）→ 归档。
 * b) 一轮全绿巡检 → 巡检单 status=completed 且 archivedAt 落标（隔离的空 Store + 默认设置）。
 * c) 24 张已存档巡检单 → 12 小时 RSI 评估单 pending_main_review → 评审包投前厅 replySessionId（不是 masterId）
 *    → POST maintenance/rsi-assessments/:id/review approved → dispatched 任务包下放 orchestrator。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { Store } from '../src/app/store.ts'
import { Maintenance } from '../src/maintenance/service.ts'
import { SettingsSchema } from '../src/policy.ts'
import type { MaintenanceOptimizationPath, MaintenanceSheetView } from '../src/app/views/maintenance.ts'
import type { ViewHost } from '../src/app/views/records.ts'
import type { Ticket } from '../src/core/index.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })

const NOW = '2026-12-20T12:00:00.000Z'
const pathOf = (fingerprint: string): MaintenanceOptimizationPath => ({ fingerprint, area: 'config', symptom: `${fingerprint} 症状`,
  evidence: `${fingerprint} 一手证据`, suggestedPath: 'src/x.ts', severity: 'mismatch' })
/** 高风险落点：权限与安全边界，只有这类才进前厅评审。 */
const highPath = (fingerprint: string): MaintenanceOptimizationPath => ({ fingerprint, area: 'config', symptom: `${fingerprint} 触及权限边界`,
  evidence: `${fingerprint} 一手证据`, suggestedPath: 'src/policy.ts', severity: 'mismatch' })
const sheet = (seq: number, optimizationPaths: MaintenanceOptimizationPath[] = []): MaintenanceSheetView => ({
  sheetId: `insp-20261220-${String(seq).padStart(4, '0')}`, seq, startedAt: NOW, finishedAt: NOW, durationMs: 100, trigger: 'scheduled',
  health: 'ok', status: 'completed', archivedAt: NOW,
  stallCheck: { scanned: 0, holds: 0, stuck: 0, woken: [], repairs: [], unresolved: [] }, findings: [], optimizationPaths,
  rsiBatchId: null, errors: [] })

it('a) review pre-close keeps the ticket open and unarchived; the orchestrator returns it, then formally closes and archives', async () => {
  h = await startRuntime()
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const id = one.ticket.id
  const review = `review-${id}`
  const ticket = () => h!.runtime.store.tickets.get(id)!
  const archived = () => h!.workspaceRegistry.archivedSessionIds

  await h.runTool(one.sessionId, 'orchestrator_report', { state: 'ready', summary: '改动完成，回归通过' })
  const passed = await h.runTool(review, 'orchestrator_review_result', { ticket_id: id, passed: true }) as Record<string, unknown>
  console.log('[a] review pass →', JSON.stringify(passed))
  expect(ticket().ended).toBeUndefined()
  expect(ticket().pendingClose).toMatchObject({ by: 'review', outcome: 'completed' })
  expect(archived()).not.toContain(one.sessionId)

  const back = await h.runTool(h.runtime.masterId, 'orchestrator_authorize',
    { ticket_id: id, instruction: '补跑一次回归再收口', to_review: true }) as Record<string, unknown>
  console.log('[a] orchestrator return →', JSON.stringify(back))
  expect(ticket().pendingClose).toBeUndefined()
  expect(ticket().ended).toBeUndefined()
  expect(archived()).not.toContain(one.sessionId)

  await h.runTool(review, 'orchestrator_review_result', { ticket_id: id, passed: true })
  const closed = await h.runTool(h.runtime.masterId, 'orchestrator_verify', { ticket_id: id, close: true, close_reason: '范围内工作已闭合' }) as Record<string, unknown>
  console.log('[a] orchestrator close →', JSON.stringify(closed))
  expect(ticket().ended).toMatchObject({ by: 'orchestrator', outcome: 'completed' })
  await vi.waitFor(() => expect(archived()).toContain(one.sessionId))
  console.log('[a] archived sessions →', JSON.stringify(archived()))
})

it('b) a fully green inspection round stores status=completed with archivedAt', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-superagent-e2e-b-'))
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  try {
    store.saveSettings(SettingsSchema.parse({}))
    const viewHost = (): ViewHost => ({ store, sources: { kind: () => undefined },
      links: () => () => ({ url: '', label: { zh: '', en: '' } }) }) as unknown as ViewHost
    const service = new Maintenance({ store, machine: { stateDir: directory }, settings: () => store.settings(),
      engine: { note: () => { throw new Error('no repair in this scenario') } },
      sessions: { relay: () => {}, executorSessions: () => [], liveSessions: () => undefined }, views: viewHost,
      now: () => new Date(NOW), closing: () => false })
    const round = await service.inspect({ autoRepair: true })
    const stored = store.maintenance.sheets.latest()!
    console.log('[b] round →', JSON.stringify({ at: round.at, health: round.health, findings: round.findings.length }))
    console.log('[b] sheet →', JSON.stringify({ sheetId: stored.sheetId, health: stored.health, status: stored.status,
      archivedAt: stored.archivedAt, repairTicketIds: stored.repairTicketIds, errors: stored.errors }))
    expect(stored).toMatchObject({ status: 'completed', health: 'ok', archivedAt: NOW })
    expect(stored.repairTicketIds).toBeUndefined()
    // 已存档：它进了巡检单列表，不再是「解析不出终态」的一轮。
    expect(store.maintenance.sheets.list().map(item => item.sheetId)).toContain(stored.sheetId)
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }) }
})

it('c) an RSI assessment reaches the real pipeline as a Trigger, binds its ticket, and only high risk visits the front hall', async () => {
  h = await startRuntime()
  // 前厅会话：Session 来源的「回复集中到」目标；它不是 orchestrator 的 masterId。
  // Session 来源在夹具里没有注册（生产由 src/sources/session.ts 的插件注册），这里只补一个带同一配置字段的最小宿主来源。
  h.runtime.sources.register({ kind: 'session', title: { zh: '会话', en: 'Session' }, description: { zh: '', en: '' },
    schema: z.object({ replySessionId: z.string().default('') }).passthrough(), fields: [], health: [] })
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings(SettingsSchema.parse({ ...settings,
    sources: { ...settings.sources, session: { enabled: true, config: { replySessionId: 'session-front' } } } }))
  await h.controller.create({ sessionId: 'session-front' })
  const frontCalls = () => h!.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === 'session-front')

  // 1) 中低风险：不惊动前厅，直接构造内部 Trigger 注入主管道。
  for (let seq = 1; seq <= 24; seq++) h.runtime.store.maintenance.sheets.add(sheet(seq, [pathOf('probe:e2e-medium')]))
  const merged = (await h.runtime.maintenance.rsi.cycle({ force: true }))!
  const auto = h.runtime.store.maintenance.rsiBatches.get(merged.batchId)!
  console.log('[c] auto assessment →', JSON.stringify({ batchId: auto.batchId, status: auto.status, risk: auto.paths.map(path => path.risk),
    trigger: auto.injectedTriggerId }))
  expect(auto).toMatchObject({ status: 'dispatched' })
  expect(auto.injectedTriggerId).toBeDefined()
  expect(frontCalls()).toHaveLength(0)
  const trigger = h.runtime.store.triggers.get(auto.injectedTriggerId!)!
  expect(trigger).toMatchObject({ source: 'maintenance', human: false,
    meta: expect.objectContaining({ rsi_assessment_id: auto.batchId, anchor: 'auto:risk' }) })
  // 主管道真的收到了它：Eval 起来，候选卡投给 orchestrator 主会话。
  await h.runtime.idle()
  expect(h.runtime.engine.candidate(trigger.id)).toBeDefined()
  // 主会话按正常路由决定接单：Decision → 建单 → 回写评估单与提案。
  const routed = await h.route({ kind: 'accept', trigger_id: trigger.id, title: 'RSI 优化：中低风险直通', worktree_name: 'rsi-e2e-medium',
    acknowledgement: '收到，按方案开单落地。', facts: '无事实断言（内部维护 Trigger）' }) as { ticket?: { ticket_id: string } }
  await h.runtime.idle()
  const bound = h.runtime.store.maintenance.rsiBatches.get(auto.batchId)!
  console.log('[c] bound ticket →', JSON.stringify({ ticketId: bound.ticketId, boundAt: bound.boundAt, proposal: bound.proposalId }))
  expect(bound.ticketId).toBe(routed.ticket!.ticket_id)
  expect(h.runtime.store.maintenance.proposals.get(bound.proposalId!)!.ticketId).toBe(bound.ticketId)

  // 2) 高风险：只有它进前厅待审；批准后同样注入 Trigger，不再只发纯文本。
  for (let seq = 25; seq <= 48; seq++) h.runtime.store.maintenance.sheets.add(sheet(seq, [highPath('probe:e2e-high')]))
  const highMerged = (await h.runtime.maintenance.rsi.cycle({ force: true }))!
  expect(highMerged).toMatchObject({ status: 'pending_main_review' })
  await vi.waitFor(() => expect(frontCalls().some(call => call.text.includes(highMerged.batchId))).toBe(true))
  const receipt = await h.api('POST', `maintenance/rsi-assessments/${highMerged.batchId}/review`, { verdict: 'approved', anchor: 'e2e-msg-1' })
  console.log('[c] POST review →', receipt.status)
  expect(receipt.status).toBe(200)
  const reviewed = h.runtime.store.maintenance.rsiBatches.get(highMerged.batchId)!
  console.log('[c] reviewed →', JSON.stringify({ status: reviewed.status, trigger: reviewed.injectedTriggerId }))
  expect(reviewed).toMatchObject({ status: 'dispatched', injectedTriggerId: `rsi-assessment:${highMerged.batchId}:e2e-msg-1` })
  expect(h.runtime.store.triggers.get(reviewed.injectedTriggerId!)).toBeDefined()
})

it('d) a front-hall delivery is a durable effect: a failed attempt keeps the row, and the retry delivers once', async () => {
  h = await startRuntime()
  await h.controller.create({ sessionId: 'session-front' })
  const requestId = 'rsi-assessment:rsi-e2e-durable'
  const text = '【RSI 评估单】rsi-e2e-durable（待主会话评审）'
  // The first attempt fails as a busy Session does; before this change the message was dropped with a log line.
  const prompt = vi.spyOn(h.runtime.sessions, 'prompt').mockRejectedValueOnce(new Error('session busy'))
  h.runtime.sessions.front(requestId, 'session-front', text)
  await h.runtime.effects.idle()
  const row = () => h!.runtime.store.db.prepare('SELECT value FROM effect WHERE kind = ? AND key = ?').get('front', requestId) as { value?: string } | undefined
  expect(JSON.parse(row()!.value!)).toEqual({ sessionId: 'session-front', text })
  prompt.mockRestore()
  // Make the retry due now instead of waiting out its backoff; the handler that runs is the real one.
  h.runtime.store.db.prepare('UPDATE effect SET due = 0 WHERE kind = ? AND key = ?').run('front', requestId)
  h.runtime.effects.kick()
  await h.runtime.effects.idle()
  const front = () => h!.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === 'session-front')
  expect(front().map(call => call.text)).toEqual([text])
  // The same request id is the same message: the delivery layer does not repeat it.
  h.runtime.sessions.front(requestId, 'session-front', text)
  await h.runtime.effects.idle()
  expect(front()).toHaveLength(1)
})

it('e) relays the RSI review package to the main Session when no front-hall reply target is configured', async () => {
  h = await startRuntime()
  // No Session source in this fixture: the front seam has no replySessionId, so it falls back to the main-Session relay.
  for (let seq = 1; seq <= 24; seq++) h.runtime.store.maintenance.sheets.add(sheet(seq, [highPath('probe:relay')]))
  const assessment = (await h.runtime.maintenance.rsi.cycle({ force: true }))!
  await h.runtime.effects.idle()
  const toMaster = h.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === h!.runtime.masterId)
  expect(toMaster.some(call => call.text.includes(assessment.batchId))).toBe(true)
})
