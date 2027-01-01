import { afterEach, describe, expect, it, vi } from 'vitest'
import { maintenanceTicket, ticketStage, type Ticket } from '../src/core/index.ts'
import { maintenanceWorktree } from '../src/core/tickets.ts'
import { WorktreeNameSchema } from '../src/app/assessment.ts'
import { PROBES } from '../src/maintenance/inspector.ts'
import { KV } from '../src/kv.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })

/** Files a maintenance ticket as the main Session does; the tool's own schema refuses fewer than three occurrences. */
const file = (code: string, detail: string, occurrences = 3) => h!.runTool(h!.runtime.masterId, 'orchestrator_maintenance',
  { error_code: code, error_detail: detail, occurrences }) as Promise<{ ticket_id: string; state: string; occurrences: number }>
const close = (ticketId: string, recheck: string, followups?: { text: string; tags: string[] }[]) =>
  h!.runTool(h!.runtime.masterId, 'orchestrator_maintenance_close', { ticket_id: ticketId, recheck, ...followups ? { followups } : {} }) as Promise<{ ticket_id: string; state: string; closed: { recheck: string } | null; followups: string[] }>
/** Lets every queued pass and durable effect settle: a report's relay is one more effect behind the one the tool queued. */
const settle = async () => { for (let turn = 0; turn < 4; turn++) await h!.runtime.idle() }

it('stores the error itself as the ticket\'s Trigger, so the origin points at a real record', async () => {
  h = await startRuntime()
  const filed = await file('missing_tool', 'orchestrator_read is missing, acceptance stalls')
  const ticket = h.runtime.store.tickets.get(filed.ticket_id)!
  // 主人原话「以该错误为 trigger 创建维护工单」：origin 指向真实入库的错误 Trigger，不再是悬空字面 'maintenance'。
  expect(ticket.origin.triggerIds).toEqual([ticket.origin.triggerId])
  expect(h.runtime.store.triggers.get('maintenance')).toBeUndefined()
  const trigger = h.runtime.store.triggers.get(ticket.origin.triggerId)
  expect(trigger).toMatchObject({ source: 'maintenance', human: false,
    meta: { kind: 'maintenance', error_code: 'missing_tool', occurrences: 3, error_detail: 'orchestrator_read is missing, acceptance stalls' } })
  expect(trigger!.text).toContain('missing_tool')
  expect(trigger!.text).toContain('3')
  expect(trigger!.text).toContain('orchestrator_read is missing')
  expect(trigger!.channel).toBeUndefined()
  // 开单方读得到这条错误：orchestrator_read 的 trigger/<id> 页就是刚存下的原文。
  const read = await h.runTool(h.runtime.masterId, 'orchestrator_read', { resource: `trigger/${ticket.origin.triggerId}`, offset: 0 })
  expect(JSON.stringify(read)).toContain('missing_tool')
  expect(JSON.stringify(read)).toContain('orchestrator_read is missing')
  // 同一类错误的后续报告钉回同一张单与同一条 Trigger，不重复建单、也不重复写 trigger。
  expect(await file('missing_tool', 'the same error once more')).toMatchObject({ ticket_id: filed.ticket_id })
  expect(h.runtime.store.tickets.get(filed.ticket_id)!.origin.triggerId).toBe(ticket.origin.triggerId)
  expect(h.runtime.store.triggers.get(ticket.origin.triggerId)!.text).toBe(trigger!.text)
})

it('relays the second ready of the same assignment after a rework instruction instead of dropping it', async () => {
  h = await startRuntime()
  const filed = await file('missing_tool', 'orchestrator_read is missing, acceptance stalls')
  await settle()
  const worker = `worker-${filed.ticket_id}`
  const relays = () => h!.deliveries.mock.calls.map(([call]) => call.text).filter(text => text.includes('维修单') && text.includes(filed.ticket_id))
  await h.runTool(worker, 'orchestrator_report', { state: 'ready', summary: 'First fix.\n\n命令：pnpm test\n实际输出：1 passed' })
  await settle()
  expect(relays()).toHaveLength(1)
  expect(relays()[0]).toContain('First fix.')
  // orchestrator 复测不通过，按 relay 文案调 orchestrator_authorize 退回重修：仍落在同一个 assignment 上。
  await h.runTool(h.runtime.masterId, 'orchestrator_authorize', { ticket_id: filed.ticket_id, instruction: '复测仍未通过：补上缺失工具再报 ready。' })
  await settle()
  await new Promise(resolve => setTimeout(resolve, 5))
  await h.runTool(worker, 'orchestrator_report', { state: 'ready', summary: 'Second fix.\n\n命令：pnpm test\n实际输出：2 passed' })
  await settle()
  // 第二次报告若被按 requestId 去重吞掉，orchestrator 永远等不到回音，也就无法关单。
  expect(relays()).toHaveLength(2)
  expect(relays()[1]).toContain('Second fix.')
  expect(await close(filed.ticket_id, 'pwsh -c "node state/pass.mjs" → 通过')).toMatchObject({ state: 'completed' })
  // 维修单由 orchestrator 亲自关账（2026-12-20，卷宗 §2.3.2）：结束方记 orchestrator，不再是 executor。
  expect(h.runtime.store.tickets.get(filed.ticket_id)!.ended).toMatchObject({ by: 'orchestrator', outcome: 'completed' })
})

it('keeps a maintenance worker Session on the maintenance preset when DSH selects another preset for it', async () => {
  const presets = { select: vi.fn(async (_agent: unknown, preset: string) => preset) }
  h = await startRuntime(undefined, { agentPresets: presets })
  const filed = await file('dispatch_failed', 'orchestrator_route accepted a decision but the launch never came')
  await settle()
  const worker = `worker-${filed.ticket_id}`
  presets.select.mockClear()
  h.ctx.emit('agent-preset/selected', worker, 'dsh-superagent-worker')
  await vi.waitFor(() => expect(presets.select).toHaveBeenCalledWith(h!.agents.get(worker), 'dsh-superagent-maintenance'))
})

it("keeps orchestrator_report in the maintenance worker's own scope, where a repair preset's allow list cannot hide it", async () => {
  h = await startRuntime()
  const filed = await file('dispatch_failed', 'orchestrator_route accepted a decision but the launch never came')
  await settle()
  const worker = `worker-${filed.ticket_id}`
  // 部署侧 maintenance preset 的 prompt-scope 白名单若不含任何
  // orchestrator_* 工具，DSH 的限制沿 scope 链取交集、只豁免本 scope 的注册，所以全局注册的回传工具会被它裁掉：
  // 维护 worker 会话因此拿不到 orchestrator_report，正常结束的轮次在报告门槛上反复打回（2026-12-19 跨单 9 次）。
  const agent = h.agents.get(worker) as unknown as { ctx: { tools: { restrict(rule: { allow: string[] }): () => void } } }
  const undo = agent.ctx.tools.restrict({ allow: ['read', 'glob', 'grep', 'web_search', 'ask_user_question', 'todo_write', 'present',
    'subagent', 'send_message', 'list_agents', 'interrupt_agent', 'pwsh', 'job_output', 'job_list', 'job_kill'] })
  try {
    expect(h.tools.get(worker)?.has('orchestrator_report')).toBe(true)
    await h.runTool(worker, 'orchestrator_report', { state: 'ready', summary: 'The gate tool is reachable under the preset restriction.' })
    await settle()
  } finally {
    undo()
  }
})

it('reads the main Session preset through the host registry, so the retired-preset probe judges it', async () => {
  const presets = { presetForSession: vi.fn(() => 'dsh-superagent-router-retired'), list: vi.fn(async () => [{ id: 'dsh-superagent-router' }]) }
  h = await startRuntime(undefined, { agentPresets: presets })
  const round = await h.runtime.maintenance.inspect({ autoRepair: false })
  const finding = round.findings.find(item => item.probeId === 'session.retired-preset')
  expect(finding).toMatchObject({ severity: 'mismatch', category: 'session' })
  expect(finding!.evidence).toContain('dsh-superagent-router-retired')
  expect(finding!.evidence).toContain('不在册')
  expect(presets.presetForSession).toHaveBeenCalled()
})

it('re-binds a main Session stuck on a retired generation before judging it, then relays one self-check', async () => {
  const { bindScopeParent, createScope } = await import('@deepseek-ai/dsh-scope')
  const oldGeneration = {}, currentGeneration = {}
  let binding: ReturnType<typeof bindScopeParent> | undefined
  const mount = vi.fn(async () => { binding!.rebind(currentGeneration); return { id: 'dsh-superagent-router' } })
  const presets = {
    presetForSession: vi.fn(() => 'dsh-superagent-router'),
    composedPreset: vi.fn(() => 'dsh-superagent-router'),
    list: vi.fn(async () => [{ id: 'dsh-superagent-router' }]),
    acquireScope: vi.fn(async () => ({ key: currentGeneration, [Symbol.asyncDispose]: async () => {} })),
    mount,
  }
  h = await startRuntime(undefined, { agentPresets: presets })
  // The standing main Session is bound to a generation the registry no longer serves: its own scope's parent is old.
  const ownKey = {}
  const scope = createScope(h.ctx, ownKey)
  binding = bindScopeParent(ownKey, oldGeneration)
  const main = h.agents.get(h.runtime.masterId) as unknown as { ctx: unknown }
  main.ctx = scope.ctx
  try {
    const round = await h.runtime.maintenance.inspect({ autoRepair: false })
    expect(mount).toHaveBeenCalledWith(scope.ctx, 'dsh-superagent-router')
    // After the rebind the probe is green for the real reason: the parent is the recorded preset's current generation.
    expect(round.findings.find(item => item.probeId === 'session.retired-preset')).toMatchObject({ severity: 'ok' })
    // The migration queues one self-check relay into the main Session's routing queue.
    await settle()
    expect(h.deliveries.mock.calls.map(([call]) => call.text).join('\n')).toContain('迁移自检')
  } finally {
    await scope.dispose()
  }
})

it('sends the retired-preset repair request instead of failing the round on an over-long worktree name', async () => {
  // session.retired-preset 不是桥的高确定性类，要同一错配攒满 MAINTENANCE_OCCURRENCES 次才发请求：跑真实的三轮巡检
  // （不预置计数）。桥不再自己开维修单，而是把标准化请求交给 orchestrator；这里同时守住旧病：轮次不因超长 worktree 名失败。
  const presets = { presetForSession: vi.fn(() => 'dsh-superagent-router-retired'), list: vi.fn(async () => [{ id: 'dsh-superagent-router' }]) }
  h = await startRuntime(undefined, { agentPresets: presets })
  const code = 'maintenance.probe.session.retired-preset.mismatch'
  const requests = () => h!.deliveries.mock.calls.map(([call]) => call.text)
    .filter(text => text.includes('【维修单请求】') && text.includes(code))
  const rounds = []
  for (let seen = 0; seen < 3 && !requests().length; seen++) {
    // 每轮的检查时间（checkedAt）是桥计数去重的键，隔开 2ms 保证三轮不是同一个时间戳。
    if (seen) await new Promise(resolve => setTimeout(resolve, 2))
    rounds.push(await h.runtime.maintenance.inspect({ autoRepair: true }))
  }
  await settle()
  const round = rounds.at(-1)!
  // No ticket opened by the bridge: the orchestrator owns it and the request names the tool it should call.
  expect(h.runtime.store.tickets.list().filter(ticket => ticket.maintenance?.problem.code === code)).toEqual([])
  expect(requests()).toHaveLength(1)
  expect(requests()[0]).toContain('orchestrator_maintenance')
  expect(requests()[0]).toContain('同类去重键（error_code）')
  expect(h.runtime.store.maintenance.inspections.latest()?.at).toBe(round.at)
  expect(round.findings).toContainEqual(expect.objectContaining({ probeId: 'session.retired-preset', severity: 'mismatch' }))
  // The round's archived sheet records the request it sent.
  expect(h.runtime.store.maintenance.sheets.latest()).toMatchObject({ status: 'repair_dispatched', repairRequestIds: [expect.any(String)] })
})

it('keeps every maintenance worktree name inside the Executor\'s schema, for every probe and extreme code', () => {
  // inspector.ts 的全部探针各取 ok 与 mismatch：过去 session.* 的类全塌成 maintenance-maintenance-probe-session。
  // 17 = 合流时 main 的探针数 15（hold-core 在工单 fae67d38 里加了 session.dead-hold）加 channel.decision-resend、再加本单的 channel.front-contract-duplicate；探针增减时这里跟着改。
  expect(PROBES).toHaveLength(17)
  const codes = PROBES.flatMap(probe => ['ok', 'mismatch'].map(severity => `maintenance.probe.${probe.id}.${severity}`))
  const extreme = ['', '...', '维修.流程.错误', '中文错误', 'a'.repeat(500), `probe.${'word'.repeat(100)}`, 'a.b.c.d.e',
    'UPPER_case-CODE', 'missing_tool', 'dispatch_failed', 'maintenance', '0', '-']
  const names = [...codes, ...extreme].map(code => ({ code, name: maintenanceWorktree(code) }))
  // 短 code 维持可读、稳定的名字，不被摘要改写。
  expect(maintenanceWorktree('missing_tool')).toBe('maintenance-missing-tool')
  expect(maintenanceWorktree('dispatch_failed')).toBe('maintenance-dispatch-failed')
  for (const { code, name } of names) expect(WorktreeNameSchema.safeParse(name).success, `${code} → ${name}`).toBe(true)
  // 截断的类靠完整 code 的摘要区分：全部 probe 的 ok/mismatch 两两不同名。
  expect(new Set(names.slice(0, codes.length).map(item => item.name)).size).toBe(codes.length)
})

it('opens a maintenance ticket only for one class of error seen three times, and hands it to the repair agent at once', async () => {
  h = await startRuntime()
  await expect(file('missing_tool', 'orchestrator_read is missing, acceptance stalls', 2)).rejects.toThrow(/occurrences/)
  const filed = await file('missing_tool', 'orchestrator_read is missing, acceptance stalls')
  const ticket = h.runtime.store.tickets.get(filed.ticket_id)!
  expect(ticket.maintenance).toMatchObject({ problem: { code: 'missing_tool' }, occurrences: 3 })
  expect(ticket.ended).toBeUndefined()
  // It starts for the repair agent at once, with the execution directory an ordinary ticket gets.
  expect(ticket.execution?.directory).toBeTruthy()
  await settle()
  // The same class seen again inside the window is the same ticket, not a second one.
  expect(await file('missing_tool', 'the same error once more')).toMatchObject({ ticket_id: filed.ticket_id })
  expect(h.runtime.store.tickets.list()).toHaveLength(1)
  // Another class is its own ticket.
  const other = await file('dispatch_failed', 'orchestrator_route accepted a decision but the launch never came')
  expect(other.ticket_id).not.toBe(filed.ticket_id)
  expect(h.runtime.store.tickets.get(other.ticket_id)!.maintenance?.problem.code).toBe('dispatch_failed')
  await settle()
})

it('runs under the maintenance repair preset with no review layer, and reports back to the Session that opened it', async () => {
  h = await startRuntime()
  const filed = await file('dispatch_failed', 'orchestrator_route accepted a decision but the launch never came')
  await settle()
  const worker = `worker-${filed.ticket_id}`
  expect(h.controller.create).toHaveBeenCalledWith(expect.objectContaining({ sessionId: worker, agentPreset: 'dsh-superagent-maintenance' }))
  // 维修单没有 review 层：报告直接回到开单的主会话，不另建 review 会话。
  expect(h.agents.has(`review-${filed.ticket_id}`)).toBe(false)
  // A worker's dropped report would leave a third state: the tool refuses it and points at blocked/failed.
  await expect(h.runTool(worker, 'orchestrator_report', { state: 'dropped', summary: 'gave up' })).rejects.toThrow(/two states/)
  await h.runTool(worker, 'orchestrator_report', { state: 'ready', summary: 'Fixed the launch path.\n\n命令：pnpm test\n实际输出：3 passed' })
  await settle()
  const delivered = h.deliveries.mock.calls.map(([call]) => call.text)
  expect(delivered.some(text => text.includes('维修单') && text.includes(filed.ticket_id))).toBe(true)
  // A completed report still reads as running: only the orchestrator's close completes the ticket.
  expect(ticketStage(h.runtime.store.tickets.get(filed.ticket_id)!)).toEqual({ stage: 'working' })
})

it('keeps a maintenance ticket to its worker in the swarm: its inputs never open a review Session', async () => {
  h = await startRuntime()
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, swarm: true } })
  const filed = await file('missing_tool', 'orchestrator_read is missing, acceptance stalls')
  await settle()
  // 退回指令本会先交给 review；维修单没有 review 层，它直接落到 worker。
  await h.runTool(h.runtime.masterId, 'orchestrator_authorize', { ticket_id: filed.ticket_id, instruction: '补齐缺失的工具再报 ready。' })
  await settle()
  expect(h.agents.has(`review-${filed.ticket_id}`)).toBe(false)
  expect(h.deliveries.mock.calls.some(([call]) => call.sessionId === `worker-${filed.ticket_id}` && call.text.includes('补齐缺失的工具'))).toBe(true)
})

it('closes a maintenance ticket only once its repair is reported ready, keeping the re-check on the ticket', async () => {
  h = await startRuntime()
  const filed = await file('missing_tool', 'orchestrator_read is missing, acceptance stalls')
  await settle()
  const worker = `worker-${filed.ticket_id}`
  // Nothing to confirm before the repair agent says the flow is fixed.
  await expect(close(filed.ticket_id, 'pwsh -c "node state/pass.mjs" → ok')).rejects.toThrow(/not reported ready/)
  await expect(close(filed.ticket_id, '   ')).rejects.toThrow()
  await h.runTool(worker, 'orchestrator_report', { state: 'ready', summary: 'Added the missing tool.' })
  await settle()
  expect(await close(filed.ticket_id, 'pwsh -c "node state/pass.mjs" → 通过；工单验收不再中断')).toMatchObject({ ticket_id: filed.ticket_id, state: 'completed' })
  const ended = h.runtime.store.tickets.get(filed.ticket_id)!
  expect(ended.ended).toMatchObject({ outcome: 'completed' })
  expect(ended.maintenance?.closed?.recheck).toContain('state/pass.mjs')
  // Closing again is idempotent, and an ordinary ticket is not closed here.
  expect(await close(filed.ticket_id, 'again')).toMatchObject({ ticket_id: filed.ticket_id, state: 'completed' })
  const accepted = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await expect(close(accepted.ticket.id, 'pwsh -c echo')).rejects.toThrow(/maintenance ticket/)
})

it('records tagged gaps when closing, merges them by text, and writes nothing on an ended ticket', async () => {
  h = await startRuntime()
  const filed = await file('missing_tool', 'orchestrator_read is missing, acceptance stalls')
  await settle()
  await h.runTool(`worker-${filed.ticket_id}`, 'orchestrator_report', { state: 'ready', summary: 'Added the missing tool.' })
  await settle()
  const closed = await close(filed.ticket_id, 'pwsh -c "node state/pass.mjs" → 通过',
    [{ text: ' 补一条回归测试 ', tags: ['测试'] }, { text: '补一条回归测试', tags: ['维护'] }, { text: '补一条回归测试', tags: ['测试'] }])
  expect(closed).toMatchObject({ ticket_id: filed.ticket_id, state: 'completed', followups: ['补一条回归测试'] })
  const after = h.runtime.store.tickets.get(filed.ticket_id)!
  expect(after.followups).toEqual(['补一条回归测试'])
  // 按 trim 后原文去重；先写下的标签不被后写的同一条覆盖。
  expect(after.followupTags).toEqual([{ text: '补一条回归测试', tags: ['测试'] }])
  expect(after.maintenance?.closed?.recheck).toContain('state/pass.mjs')
  // 已结束的单原样返回：再带余项也不写。
  const before = JSON.stringify(after)
  const again = await close(filed.ticket_id, 'again', [{ text: '第二轮缺口', tags: ['维护'] }])
  expect(again.followups).toEqual(['补一条回归测试'])
  expect(JSON.stringify(h.runtime.store.tickets.get(filed.ticket_id)!)).toEqual(before)
})

it('refuses untagged, unknown-tag or marker-tagged gaps without closing or writing', async () => {
  h = await startRuntime()
  const filed = await file('dispatch_failed', 'orchestrator_route accepted a decision but the launch never came')
  await settle()
  await h.runTool(`worker-${filed.ticket_id}`, 'orchestrator_report', { state: 'ready', summary: 'Fixed the launch path.' })
  await settle()
  // 缺标签在 core 当场拒收（工具的 schema 是同一判据的早退）。
  expect(() => h!.runtime.engine.closeMaintenance(filed.ticket_id, 'pwsh -c echo → ok', [{ text: '无标签', tags: [] }]))
    .toThrow(/at least one tag/)
  await expect(close(filed.ticket_id, 'pwsh -c echo → ok', [{ text: '未知标签', tags: ['不存在的标签'] }])).rejects.toThrow(/not in it/)
  await expect(close(filed.ticket_id, 'pwsh -c echo → ok', [{ text: '迁移标记', tags: ['未分类'] }])).rejects.toThrow(/migration marker/)
  const after = h.runtime.store.tickets.get(filed.ticket_id)!
  expect(after.ended).toBeUndefined()
  expect(after.maintenance?.closed).toBeUndefined()
  expect(after.followups).toBeUndefined()
  expect(after.followupTags).toBeUndefined()
  // 合法的一次才真正落库关账。
  await close(filed.ticket_id, 'pwsh -c echo → ok', [{ text: '合法缺口', tags: ['维护'] }])
  expect(h.runtime.store.tickets.get(filed.ticket_id)!.followups).toEqual(['合法缺口'])
})

it('opens an ordinary follow-up ticket from an ended maintenance ticket, with a review layer of its own', async () => {
  h = await startRuntime()
  const filed = await file('missing_tool', 'orchestrator_read is missing, acceptance stalls')
  await settle()
  await h.runTool(`worker-${filed.ticket_id}`, 'orchestrator_report', { state: 'ready', summary: 'Added the missing tool.' })
  await settle()
  await close(filed.ticket_id, 'pwsh -c "node state/pass.mjs" → ok', [{ text: '补一条回归测试', tags: ['测试'] }])
  await h.runTool(h.runtime.masterId, 'orchestrator_verify', { ticket_id: filed.ticket_id,
    verdicts: [{ followups: ['补一条回归测试'], state: 'confirmed', facts: '缺口可读 → file:src/core/tickets.ts:1 → 成立', reason: '缺口属实' }] })
  const opened = await h.runTool(h.runtime.masterId, 'orchestrator_followup',
    { ticket_id: filed.ticket_id, followups: ['补一条回归测试'] }) as { ticket_id: string }
  const child = h.runtime.store.tickets.get(opened.ticket_id)!
  // 派生单是普通单：不带维修字段，mandate 里也没有 maintenance 来源。
  expect(maintenanceTicket(child)).toBe(false)
  expect(child.maintenance).toBeUndefined()
  expect(child.mandate.basis).toEqual({ via: 'review-followup' })
  expect(child.mandate.basis.source).toBeUndefined()
  expect(child.origin.followupOf).toBe(filed.ticket_id)
  expect(child.execution).toBeDefined()
  // 执行器以 `!maintenanceTicket` 决定起 review：普通子单有 review 会话，维修单没有。
  await settle()
  expect(h.agents.has(`review-${opened.ticket_id}`)).toBe(true)
})

it('counts an aborted review turn from the live session stream, and not a worker\'s', async () => {
  h = await startRuntime()
  const review = 'review-abcdef0123456789', worker = 'worker-abcdef0123456789'
  await h.runtime.sessions.ensure(review, h.directory, 'review:probe', 'reviewer')
  await h.runtime.sessions.ensure(worker, h.directory, 'worker:probe', 'worker')
  // The host's persisted turn/end lines: a line carries no Session identity, only the turn and why it ended.
  const aborted = (reason: string) => ({ type: 'turn/end', time: Date.now(), data: { turn: 1, reason: { kind: 'aborted', reason: { kind: reason } } } })
  h.persisted.set(review, [aborted('user')])
  h.persisted.set(worker, [aborted('parent')])
  // Both Sessions are alive and running, which is what the stream reads: without the role the reader passes in,
  // the two aborted turns would be indistinguishable.
  h.agents.get(review)!.status = 'running'
  h.agents.get(worker)!.status = 'running'
  await h.runtime.maintenance.inspect({ autoRepair: false })
  const metrics = h.runtime.store.maintenance.metrics.list().at(-1)!.metrics
  // One aborted turn was a review turn; the worker's aborted turn is not counted.
  expect(metrics['reload.reviewTurns']).toBe(1)
})

describe('re-check before opening a repair ticket (架构 §3.2)', () => {
  const CODE = 'maintenance.probe.session.stale-ticket.mismatch'
  const at = '2026-01-01T00:00:00.000Z'
  const stalled = (id: string, updatedAt: string): Ticket => ({ id, title: `stalled ${id}`, decisionId: 'd', channels: [], assignments: [], inputs: [],
    undelivered: [], createdAt: updatedAt, updatedAt, origin: { triggerId: 'e1', triggerIds: ['e1'] },
    mandate: { strength: 'explicit', policyVersion: 'v', basis: { via: 'listed' }, actor: { source: 'feishu', id: 'ou_a' }, scope: '' } })

  it('writes a healed fingerprint off, returns the live ticket when covered, and opens with the fresh evidence when live', async () => {
    h = await startRuntime()
    const stale = stalled('closeout-stale', new Date().toISOString())
    h.runtime.store.tickets.save(stale)
    const fingerprint = `session:stale-ticket:${stale.id}`
    h.runtime.store.set(KV.maintenance.mismatch(fingerprint), { probeId: 'session.stale-ticket', code: CODE, severity: 'mismatch',
      count: 1, firstAt: at, lastAt: at, evidence: '上一轮巡检：工单超静默且无 hold' })
    const call = async (detail: string) => await h!.runTool(h!.runtime.masterId, 'orchestrator_maintenance',
      { error_code: CODE, error_detail: detail, occurrences: 3, fingerprint }) as { ticket_id?: string; state: string; occurrences?: number }
    const repairs = () => h!.runtime.store.tickets.list().filter(ticket => ticket.maintenance?.problem.code === CODE)

    // healed：工单已不再静默、探针不再上报；静默销账，不建单。
    const healed = await call('已自愈，应销账')
    expect(healed.ticket_id).toBeUndefined()
    expect(repairs()).toHaveLength(0)

    // 又静默了：live，正常建单；finding 的一手证据原文接在 error_detail 后面，原 detail 不丢。
    h.runtime.store.tickets.save({ ...h.runtime.store.tickets.get(stale.id)!, updatedAt: at })
    const opened = await call('工单 closeout-stale 卡住：无 hold 但一直不动')
    expect(opened.ticket_id).toBeTruthy()
    const detail = h.runtime.store.tickets.get(opened.ticket_id!)!.maintenance?.problem.detail ?? ''
    expect(detail).toContain('工单 closeout-stale 卡住：无 hold 但一直不动')
    expect(detail).toContain('ticket closeout-stale')
    expect(detail).toContain('无 hold')

    // covered：同类在办维修单已覆盖该指纹，不新建，返回既有单。
    const covered = await call('同一指纹再报一次')
    expect(covered.ticket_id).toBe(opened.ticket_id)
    expect(repairs()).toHaveLength(1)
  })

  it('falls back to opening a ticket when the covered repair ends between the re-check and the second read', async () => {
    h = await startRuntime()
    const first = await file('missing_tool', 'orchestrator_read is missing, acceptance stalls')
    // recheck 读到在办单后返回 covered，但在工具第二次读工单表之前那张单结束了：不销账，回落成正常建单。
    vi.spyOn(h.runtime.maintenance, 'recheck').mockImplementation(async () => {
      h!.runtime.store.tickets.save({ ...h!.runtime.store.tickets.get(first.ticket_id)!,
        ended: { at: new Date().toISOString(), by: 'orchestrator', outcome: 'completed' } })
      return { status: 'covered', finding: { probeId: 'probe.fake', category: 'flow', severity: 'mismatch', code: 'missing_tool',
        summary: 'still broken', evidence: 'still broken', fingerprint: 'fake:problem', checkedAt: new Date().toISOString() } }
    })
    const second = await h.runTool(h.runtime.masterId, 'orchestrator_maintenance',
      { error_code: 'missing_tool', error_detail: 'came back while the first repair ended', occurrences: 3,
        fingerprint: 'fake:problem' }) as { ticket_id: string; recheck?: string }
    expect(second.ticket_id).toBeTruthy()
    expect(second.ticket_id).not.toBe(first.ticket_id)
    expect(second.recheck).toBe('covered')
  })

  it('opens the ticket anyway when the re-check cannot be read', async () => {
    h = await startRuntime()
    vi.spyOn(h.runtime.maintenance, 'recheck').mockRejectedValueOnce(new Error('KV unreadable'))
    const filed = await h.runTool(h.runtime.masterId, 'orchestrator_maintenance',
      { error_code: 'missing_tool', error_detail: 'orchestrator_read is missing, acceptance stalls', occurrences: 3,
        fingerprint: 'session:stale-ticket:gone' }) as { ticket_id: string }
    expect(h.runtime.store.tickets.get(filed.ticket_id)!.maintenance?.problem.code).toBe('missing_tool')
  })

  it('keeps the old call without a fingerprint exactly as it was', async () => {
    h = await startRuntime()
    const recheck = vi.spyOn(h.runtime.maintenance, 'recheck')
    h.runtime.store.set(KV.maintenance.mismatch('session:stale-ticket:nobody'), { probeId: 'session.stale-ticket', code: CODE,
      severity: 'mismatch', count: 1, firstAt: at, lastAt: at, evidence: 'unrelated record' })
    const filed = await file('missing_tool', 'orchestrator_read is missing, acceptance stalls')
    expect(filed.ticket_id).toBeTruthy()
    expect(recheck).not.toHaveBeenCalled()
  })
})

it('records the reload time at ready and the round sample, stages and occupancy from a live round', async () => {
  h = await startRuntime()
  // The Runtime writes its construction-to-ready time when it becomes ready.
  const reload = h.runtime.store.get(KV.maintenance.reload)
  expect(reload?.ms).toBeGreaterThan(0)
  await h.runtime.maintenance.inspect({ autoRepair: false })
  const perf = h.runtime.store.get(KV.maintenance.perf)
  expect(perf?.rounds.length).toBeGreaterThanOrEqual(1)
  expect(perf?.stages).toMatchObject({ inspectProbesMs: expect.any(Number), metricsMs: expect.any(Number), rsiCycleMs: expect.any(Number) })
  expect(['inspectProbesMs', 'archScanMs', 'metricsMs', 'rsiCycleMs']).toContain(perf?.slowestStage)
  // The next round's day row reads the stored samples, the reload record and the live process / Store occupancy.
  await h.runtime.maintenance.inspect({ autoRepair: false })
  const metrics = h.runtime.store.maintenance.metrics.list().at(-1)!.metrics
  expect(metrics['perf.roundSamples']).toBeGreaterThanOrEqual(1)
  expect(metrics['perf.roundP50Ms']).toBeGreaterThan(0)
  expect(metrics['perf.rssMb']).toBeGreaterThan(0)
  expect(metrics['perf.heapUsedMb']).toBeGreaterThan(0)
  expect(metrics['perf.dbSizeMb']).toBeGreaterThan(0)
  expect(metrics['perf.reloadMs']).toBeGreaterThan(0)
})
