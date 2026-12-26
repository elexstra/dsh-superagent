/**
 * 回合末防空喊守卫（架构卷宗 §2.2，工单 13dd04b8 的 t-9 / t-29）：后台 orchestrator 无人值守，正文里
 * 「你说开我就开」没有人会回答。主会话一轮结束时，若这一轮没有**成功**调用上行 / 派单工具、最后一条正文又在
 * 显性等回复，补投一次纠偏提醒；同一轮最多一次。只记账 / 只配置的工具与失败的调用都不算动过手。
 */
import { afterEach, expect, it, vi } from 'vitest'
import { startRuntime, type Host } from './fixtures/host.ts'

const started: Host[] = []
afterEach(async () => { for (const host of started.splice(0)) await host.stop() })
async function host(): Promise<Host> {
  const h = await startRuntime()
  started.push(h)
  return h
}

/** One Session event of the main Session, as the host emits it. */
const event = (h: Host, type: string, data: Record<string, unknown>) =>
  h.ctx.emit('session/event', { id: h.runtime.masterId } as never, { type, data } as never)
const start = (h: Host, turn: number) => event(h, 'turn/start', { turn })
const said = (h: Host, text: string) => event(h, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text }] } })
/** A tool call and, unless `result` is 'none', its result: a successful one, or an errored one for 'failed'. */
const called = (h: Host, name: string, result: 'ok' | 'failed' | 'none' = 'ok') => {
  const callId = `call-${name}`
  event(h, 'tool/call', { name, callId, turn: 1, step: 1 })
  if (result === 'none') return
  event(h, 'tool/result', { message: { id: `result-${name}`, role: 'tool', content: [], source: { kind: 'tool', callId }, toolCallId: callId,
    ...result === 'failed' ? { isError: true } : {} } })
}
const end = (h: Host, turn: number) => event(h, 'turn/end', { turn, reason: { kind: 'completed' } })
/** The correction messages the guard sent to the main Session. */
const corrections = (h: Host) => h.deliveries.mock.calls.map(([call]) => call)
  .filter(call => call.sessionId === h.runtime.masterId && call.text.includes('没有人会回你'))

it('corrects one turn that ends waiting for a reply, once, and leaves only successful acting calls alone', async () => {
  const h = await host()
  const warn = vi.spyOn(h.ctx.logger, 'warn')
  // 对空气提问：没调任何工具，最后一条正文在等回复。
  start(h, 1); said(h, '这个缺口要不要开单？你说开我就开。'); end(h, 1)
  await vi.waitFor(() => expect(corrections(h)).toHaveLength(1))
  expect(corrections(h)[0]!.text).toContain('dragon_report')
  expect(warn.mock.calls.some(([message]) => String(message).includes('asking for a reply nobody will send'))).toBe(true)
  // 同一轮再收一次 turn/end：不重复补投。
  end(h, 1)
  await h.runtime.idle()
  expect(corrections(h)).toHaveLength(1)
  // 成功的 dragon_report / 派单：不误伤。
  start(h, 2); called(h, 'dragon_report'); said(h, '已上报前厅，等你确认。'); end(h, 2)
  await h.runtime.idle()
  start(h, 3); called(h, 'orchestrator_route'); said(h, '派下去了，请确认后我再继续。'); end(h, 3)
  await h.runtime.idle()
  expect(corrections(h)).toHaveLength(1)
  // 只记账 / 只配置的工具不算动过手：settings 保存、ticket note、status request 之后仍要纠偏。
  for (const [turn, name] of [[4, 'orchestrator_settings_save'], [5, 'orchestrator_ticket_note'], [6, 'orchestrator_ticket_request_status']] as const) {
    start(h, turn); called(h, name); said(h, '办完了，等你确认。'); end(h, turn)
    await vi.waitFor(() => expect(corrections(h)).toHaveLength(turn - 2))
  }
  // 工具调用失败不算动过手：dragon_report 报错之后仍要纠偏。
  start(h, 7); called(h, 'dragon_report', 'failed'); said(h, '已上报，等你拍板。'); end(h, 7)
  await vi.waitFor(() => expect(corrections(h)).toHaveLength(5))
  // 没等回复的轮不触发。
  start(h, 8); said(h, '本轮无事，已结束。'); end(h, 8)
  await h.runtime.idle()
  expect(corrections(h)).toHaveLength(5)
})
