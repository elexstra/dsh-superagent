/**
 * 同类流程错误自动计数并转交 orchestrator（工单 888e5923）：维修单机制（6193b4e0）已经有了开单、两态与回传，但没有任何
 * 代码累计失败次数或主动通知主会话，维修单只能靠人读日志或巡检才发现。这里钉住最小闭环：同一 error_code 满
 * MAINTENANCE_OCCURRENCES 次时，主会话收到一条可直接行动的消息；已有在办维修单时不再通知；不同 error_code 各自独立；
 * 自由文本的 worker 自报不成类。
 */
import { afterEach, expect, it, vi } from 'vitest'
import { latestAssignment, processErrorCode, type Ticket } from '../src/core/index.ts'
import { KV } from '../src/kv.ts'
import { ProcessErrors } from '../src/app/process-errors.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })

/** 一个带稳定 code 的非瞬时失败：不走「过一会儿重试」那条路，直接落 failed 报告。 */
const broken = (code: string) => Object.assign(new Error(`broken: ${code}`), { code })
/** 主会话收到的消息（被唤醒的投递与注入的通知），按到达顺序。 */
const mainInputs = (host: Host) => host.deliveries.mock.calls.map(([call]) => call)
  .filter(call => call.sessionId === host.runtime.masterId).map(call => call.text)
/** 主会话收到的流程错误通知，可按 error_code 收窄。 */
const errorNotices = (host: Host, code?: string) => mainInputs(host)
  .filter(text => text.includes('流程错误计数') && (code === undefined || text.includes(`error_code: ${code}`)))
/** 一张已派工的普通工单：它的 worker 会话就是要制造失败的那一个。 */
const working = async () => h!.acceptedTicket(feishu('1', '@bot 修一'))
/** 让 worker 的 turn 以 error 结束，与 DSH 上报失败的方式一致。 */
const failTurn = (sessionId: string, error: unknown) => { h!.ctx.emit('agent/error', { agent: h!.agents.get(sessionId), turn: 1, step: 1, error } as never) }
/** 等失败落成报告、转发效果跑完：failed 写在 background 的微任务里，不在 runtime.idle 的追踪范围。 */
const settle = async () => { await new Promise(resolve => setTimeout(resolve, 0)); await h!.runtime.idle() }

it('counts one class of process error and hands it to the main Session only on the third occurrence', async () => {
  h = await startRuntime()
  const one = await working()
  failTurn(one.sessionId, broken('BROKEN_TOOL'))
  failTurn(one.sessionId, broken('BROKEN_TOOL'))
  await settle()
  // 少于 3 次是偶发异常，不是流程故障：不通知。
  expect(errorNotices(h, 'BROKEN_TOOL')).toHaveLength(0)
  failTurn(one.sessionId, broken('BROKEN_TOOL'))
  await settle()
  const notices = errorNotices(h, 'BROKEN_TOOL')
  expect(notices).toHaveLength(1)
  // 主会话读到的就够它行动：类别、次数、最近一次的时间与工单、下一步用哪个工具。
  expect(notices[0]).toContain('3')
  expect(notices[0]).toContain('orchestrator_maintenance')
  expect(notices[0]).toContain(one.ticket.id)
  expect(notices[0]).toContain('broken: BROKEN_TOOL')
  // 通知之后同一类再犯不重复：下一条要再满 3 次。
  failTurn(one.sessionId, broken('BROKEN_TOOL'))
  failTurn(one.sessionId, broken('BROKEN_TOOL'))
  await settle()
  expect(errorNotices(h, 'BROKEN_TOOL')).toHaveLength(1)
  failTurn(one.sessionId, broken('BROKEN_TOOL'))
  await settle()
  // 被忽略的通知在同类再满 3 次时回来一次，不是每次失败都重发。
  expect(errorNotices(h, 'BROKEN_TOOL')).toHaveLength(2)
})

it('counts each error class independently', async () => {
  h = await startRuntime()
  const one = await working()
  failTurn(one.sessionId, broken('CLASS_A'))
  failTurn(one.sessionId, broken('CLASS_A'))
  failTurn(one.sessionId, broken('CLASS_B'))
  failTurn(one.sessionId, broken('CLASS_B'))
  await settle()
  expect(errorNotices(h)).toHaveLength(0)
  // B 先满 3 次：只通知 B 这一类。
  failTurn(one.sessionId, broken('CLASS_B'))
  await settle()
  expect(errorNotices(h, 'CLASS_B')).toHaveLength(1)
  expect(errorNotices(h, 'CLASS_A')).toHaveLength(0)
})

it('stays quiet while a maintenance ticket of the same class is live, and counts afresh once it closes', async () => {
  h = await startRuntime()
  const one = await working()
  const filed = await h.runTool(h.runtime.masterId, 'orchestrator_maintenance',
    { error_code: 'BROKEN_TOOL', error_detail: 'the tool failed on every turn', occurrences: 3 }) as { ticket_id: string }
  await settle()
  for (let turn = 0; turn < 4; turn++) failTurn(one.sessionId, broken('BROKEN_TOOL'))
  await settle()
  // 已有在办维修单：再犯也只是同一张单的事，不再通知主会话。
  expect(errorNotices(h, 'BROKEN_TOOL')).toHaveLength(0)
  await h.runTool(`worker-${filed.ticket_id}`, 'orchestrator_report', { state: 'ready', summary: 'Fixed the tool.' })
  await settle()
  await h.runTool(h.runtime.masterId, 'orchestrator_maintenance_close', { ticket_id: filed.ticket_id, recheck: 'the tool answers now' })
  await settle()
  // 关单即修复成立：下一次同类错误从 1 起算，不带着旧账。
  failTurn(one.sessionId, broken('BROKEN_TOOL'))
  failTurn(one.sessionId, broken('BROKEN_TOOL'))
  await settle()
  expect(errorNotices(h, 'BROKEN_TOOL')).toHaveLength(0)
  failTurn(one.sessionId, broken('BROKEN_TOOL'))
  await settle()
  expect(errorNotices(h, 'BROKEN_TOOL')).toHaveLength(1)
})

it('starts the count afresh when a repair ends without a new occurrence during it', async () => {
  h = await startRuntime()
  const one = await working()
  for (let turn = 0; turn < 3; turn++) failTurn(one.sessionId, broken('BROKEN_TOOL'))
  await settle()
  expect(errorNotices(h, 'BROKEN_TOOL')).toHaveLength(1)
  // 维修单在计数满额后开、关，期间没有同类错误：记录因此从未被任何一次 occurrence 关联到它。
  const filed = await h.runTool(h.runtime.masterId, 'orchestrator_maintenance',
    { error_code: 'BROKEN_TOOL', error_detail: 'the tool failed on every turn', occurrences: 3 }) as { ticket_id: string }
  await settle()
  expect(h.runtime.store.get(KV.processErrors.occurrences('BROKEN_TOOL'))?.ticket).toBeUndefined()
  await h.runTool(`worker-${filed.ticket_id}`, 'orchestrator_report', { state: 'ready', summary: 'Fixed the tool.' })
  await settle()
  await h.runTool(h.runtime.masterId, 'orchestrator_maintenance_close', { ticket_id: filed.ticket_id, recheck: 'the tool answers now' })
  await settle()
  // 关单即这一轮结束：下一条错误从 1 起算，不带着旧账。
  expect(h.runtime.store.get(KV.processErrors.occurrences('BROKEN_TOOL'))).toBeUndefined()
  failTurn(one.sessionId, broken('BROKEN_TOOL'))
  await settle()
  expect(h.runtime.store.get(KV.processErrors.occurrences('BROKEN_TOOL'))?.count).toBe(1)
})

it('does not count a worker report that names its failure in free text', async () => {
  h = await startRuntime()
  const one = await working()
  for (let turn = 0; turn < 3; turn++) {
    await h.runTool(one.sessionId, 'orchestrator_report', { state: 'failed', summary: `Something broke at step ${turn}` })
    await settle()
  }
  // 自由文本每次都不同，不能当 code：它去了工单的 review 层，没有走计数。
  expect(errorNotices(h)).toHaveLength(0)
})

it('classes an error by its machine fields, preferring the innermost cause', () => {
  // 外层包装常是通用的「turn failed」：按它归并会把不同原因并成一类，所以取最内层的 code。
  const wrapped = Object.assign(new Error('turn failed'), { code: 'TURN_FAILED',
    cause: Object.assign(new Error('provider said no'), { code: 'RATE_LIMITED' }) })
  expect(processErrorCode(wrapped)).toBe('RATE_LIMITED')
  expect(processErrorCode(Object.assign(new Error('x'), { status: 429 }))).toBe('Error:429')
  expect(processErrorCode(new Error('plain'))).toBe('Error')
  expect(processErrorCode('not an error')).toBe('Error')
})

it('classes the error objects the host really produces', () => {
  // 真实样本（原样来源见本工单 evidence/session-errors.txt 与 evidence/host-log-error-shapes.txt）：
  // turn/end 持久化的是 LlmFailure 事实（样本里是 message + code；类型上还有可选
  // status/providerRetryAfterMs/requestId/offloadImages，name/cause 不在它上面），工具结果是 {name, code}，
  // agent.failed 日志里是 LlmError（name + code + cause）。三类都没有自由文本参与分类。
  expect(processErrorCode({ message: 'All Antigravity accounts are unavailable: no account can serve anthropic right now (1 in cooldown) (earliest reset in 35105s). Add an account, wait for reset, or run /agy clear-cooldown.', code: 'AGY_ERROR' }))
    .toBe('AGY_ERROR')
  expect(processErrorCode({ name: 'ToolTimeoutError', code: 'TOOL_TIMEOUT' })).toBe('TOOL_TIMEOUT')
  expect(processErrorCode({ name: 'TypeError', message: 'x is not a function', stack: 'TypeError: x is not a function' }))
    .toBe('TypeError')
  // cause 是普通 Error、没有 code：类别仍取外层的 LlmError code，不被无码的 cause 盖掉。
  expect(processErrorCode({
    name: 'LlmError',
    message: 'Cannot switch to opencode-go/subq-savant-1.4-free: context compaction failed',
    stack: 'LlmError: Cannot switch ...',
    code: 'MODEL_SWITCH_COMPACTION_FAILED',
    cause: { name: 'Error', message: 'compaction-basic: context window exhausted', stack: 'Error: compaction-basic: ...' },
  })).toBe('MODEL_SWITCH_COMPACTION_FAILED')
})

it('keeps an over-long error code within the 120-character maintenance limit', () => {
  // orchestrator_maintenance 的 error_code 是 z.string().trim().min(1).max(120)（src/app/tools/main.ts:321）。
  expect(processErrorCode({ code: 'A'.repeat(200) })).toBe('A'.repeat(120))
  expect(processErrorCode({ code: 'A'.repeat(120) })).toBe('A'.repeat(120))
  expect(processErrorCode({ code: 'A'.repeat(119) })).toBe('A'.repeat(119))
})

it('never splits a surrogate pair when truncating an error code', () => {
  // 第 120 个 UTF-16 单元是 emoji 的高代理项：整对留下，结果短一个单元。
  const split = processErrorCode({ code: 'A'.repeat(119) + '😀' + 'B' })
  expect(split.length).toBeLessThanOrEqual(120)
  expect(split).toBe('A'.repeat(119))
  // 截断点正好落在完整的一对之后：emoji 保留。
  const whole = processErrorCode({ code: 'A'.repeat(118) + '😀' + 'B' })
  expect(whole.length).toBe(120)
  expect(whole).toBe('A'.repeat(118) + '😀')
})

it('derives the same truncated code for the same failure every time', () => {
  const error = { code: 'B'.repeat(150) }
  expect(processErrorCode(error)).toBe(processErrorCode(error))
  expect(processErrorCode({ code: 'B'.repeat(150) })).toBe(processErrorCode(error))
})

it('counts an over-long failure class under the same truncated code the notice shows', async () => {
  h = await startRuntime()
  const one = await working()
  const long = `OVERLONG_${'x'.repeat(200)}`
  const truncated = long.slice(0, 120)
  for (let turn = 0; turn < 3; turn++) failTurn(one.sessionId, broken(long))
  await settle()
  const notices = errorNotices(h)
  expect(notices).toHaveLength(1)
  // 通知正文里的就是 KV 键与在办单比较用的那一个值：主会话原样复制回 orchestrator_maintenance 能通过 schema。
  expect(notices[0]).toContain(`error_code: ${truncated}\n`)
  expect(h.runtime.store.get(KV.processErrors.occurrences(truncated))?.count).toBe(3)
  expect(h.runtime.store.get(KV.processErrors.occurrences(long))).toBeUndefined()
})

it('records the health check\'s fixed error class on the failed report it writes', async () => {
  h = await startRuntime()
  const one = await working()
  const ticket = () => h!.runtime.store.tickets.get(one.ticket.id)!
  // 工单四小时没更新，running Assignment 还没有报告（仍欠着活）：健康检查判它卡死。
  h.runtime.store.tickets.save({ ...ticket(), updatedAt: new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString() })
  h.runtime.engine.assignmentHealth()
  await settle()
  expect(latestAssignment(ticket())?.report).toMatchObject({ state: 'failed', code: 'worker-stale' })
})

it('counts one event once and keeps its count across a plugin reload', async () => {
  h = await startRuntime()
  const relay = vi.fn()
  const event = { code: 'RELOADED', detail: 'the same failure', ticketId: 'ticket-1', assignmentId: 'assignment-1', at: '2026-12-08T00:00:00.000Z' }
  const first = new ProcessErrors({ store: h.runtime.store, relay })
  // 同一事件被重放（同一 assignment、同一报告时刻）只计一次。
  first.record(event)
  first.record(event)
  expect(h.runtime.store.get(KV.processErrors.occurrences('RELOADED'))?.count).toBe(1)
  // 插件重载：新实例、同一份 KV。计数不丢，也不从 1 重新开始。
  const reloaded = new ProcessErrors({ store: h.runtime.store, relay })
  reloaded.record({ ...event, assignmentId: 'assignment-2', at: '2026-12-08T00:01:00.000Z' })
  reloaded.record({ ...event, assignmentId: 'assignment-3', at: '2026-12-08T00:02:00.000Z' })
  expect(h.runtime.store.get(KV.processErrors.occurrences('RELOADED'))?.count).toBe(3)
  expect(relay).toHaveBeenCalledTimes(1)
})

it('drops a full count whose repair cycle already ended', async () => {
  h = await startRuntime()
  const at = '2026-12-08T00:00:00.000Z'
  const repair = (id: string, code: string): Ticket => ({ id, title: id, decisionId: 'd', channels: [], assignments: [], inputs: [], undelivered: [],
    createdAt: at, updatedAt: at, origin: { triggerId: 'e1', triggerIds: ['e1'] },
    mandate: { strength: 'explicit', policyVersion: 'v', basis: { via: 'maintenance' }, actor: { source: 'maintenance', id: 'ops' }, scope: '' },
    maintenance: { problem: { code, detail: 'x' }, occurrences: 3, at },
    ended: { at: '2026-12-08T02:00:00.000Z', by: 'executor', outcome: 'completed' } })
  // 记录指向已结束的维修单。
  h.runtime.store.tickets.save(repair('repair-linked', 'LINKED'))
  h.runtime.store.set(KV.processErrors.occurrences('LINKED'), { count: 3, firstAt: at, lastAt: '2026-12-08T01:00:00.000Z', ticket: 'repair-linked' })
  // 旧记录没有 ticket 字段：同类维修单在最后一次错误之后结束。
  h.runtime.store.tickets.save(repair('repair-legacy', 'LEGACY'))
  h.runtime.store.set(KV.processErrors.occurrences('LEGACY'), { count: 3, firstAt: at, lastAt: '2026-12-08T01:00:00.000Z' })
  // 没有维修单接过的一轮保持原样。
  h.runtime.store.set(KV.processErrors.occurrences('OPEN'), { count: 3, firstAt: at, lastAt: '2026-12-08T01:00:00.000Z' })
  new ProcessErrors({ store: h.runtime.store, relay: vi.fn() }).reconcile()
  expect(h.runtime.store.get(KV.processErrors.occurrences('LINKED'))).toBeUndefined()
  expect(h.runtime.store.get(KV.processErrors.occurrences('LEGACY'))).toBeUndefined()
  expect(h.runtime.store.get(KV.processErrors.occurrences('OPEN'))?.count).toBe(3)
})
