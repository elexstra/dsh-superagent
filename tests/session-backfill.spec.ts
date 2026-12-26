/**
 * WP4（2026-12-21，trigger 2723f13a 追加的需求）：会话来源跨热重载不漏听。
 *
 * 判据：读游标持久化、跨重载续读；重载空窗里落盘的消息在重启后恰好处理一次；重复回扫不重复入账；
 * 首次安装没有游标时不回放旧对话；拿不到历史 API 时如实报错并降级为实时监听。
 * 事件带 `seq`（真实宿主里 `SessionEvent.seq` 就是持久化日志的序号），夹具的 `persisted` 就是那份日志。
 */
import { afterEach, expect, it, vi } from 'vitest'
import { apply as applySessionSource } from '../src/sources/session.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

const SESSION = 'session-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const CURSOR = `session-cursor:${SESSION}`

const started: Host[] = []
afterEach(async () => { for (const host of started.splice(0)) await host.stop() })

/** 会话来源监听 `SESSION`、允许发送者 `user` 发起工作。设置先写、来源后挂：回扫在 runSession 启动时就要读到配置。 */
function configure(host: Host): void {
  const settings = host.runtime.store.settings()
  host.runtime.store.saveSettings({ ...settings,
    sources: { ...settings.sources, session: { enabled: true, config: { sessionIds: [{ id: SESSION }] } } },
    policy: { ...settings.policy, sources: { ...settings.policy.sources, session: { allowed: [{ id: 'user' }] } } } })
}

/**
 * 打开一个宿主并挂上会话来源，返回每次交给 `Runtime.receive` 的 Trigger id。
 * `directory` / `persisted` 交给夹具，用来模拟同一状态目录上的下一次重载：游标在 Store 里，历史在 `persisted` 里，都跨实例保留。
 */
async function open(options: { directory?: string; persisted?: Map<string, unknown[]> } = {}): Promise<{ host: Host; received: string[] }> {
  const host = await startRuntime(undefined, { ...options })
  await host.controller.create({ sessionId: SESSION })
  // 夹具的假 Session 没有 `header`；`Sessions.decorate` 读它判断顶层会话还是子会话（真实 DSH 的会话都有）。
  ;(host.agents.get(SESSION) as unknown as { session: { header?: Record<string, unknown> } }).session.header = {}
  configure(host)
  // 来源经 SourceContext 的 receive 交给 `Passes.receive`：包一层记下每次处理，断言「恰好一次」。
  const received: string[] = []
  const passes = host.runtime.passes
  const receive = passes.receive.bind(passes)
  vi.spyOn(passes, 'receive').mockImplementation(trigger => { received.push(trigger.id); return receive(trigger) })
  applySessionSource(host.ctx)
  // `runSession` 等 `context.ready` 之后才回扫：等它的继续执行先跑完，再发事件。
  await new Promise(resolve => setTimeout(resolve, 0))
  return { host, received }
}

const session = { id: SESSION } as never
const blocks = (text: string) => [{ type: 'text', text }]
type Event = { seq: number; type: string; data: unknown }
const userEvent = (seq: number, id: string, text: string): Event =>
  ({ seq, type: 'user/message', data: { id, role: 'user', content: blocks(text), source: { kind: 'user' } } })
const endEvent = (seq: number, turn: number): Event => ({ seq, type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
const emit = (host: Host, event: Event) => { host.ctx.emit('session/event', session, event as never) }

it('重载空窗里写入的消息在重启后恰好处理一次，重复回扫不重复入账', async () => {
  const persisted = new Map<string, unknown[]>()
  const first = await open({ persisted })
  // 第一轮实时跑过：游标在 turn/end 之后推进。
  emit(first.host, userEvent(0, 'message-1', '第一轮的话。'))
  emit(first.host, endEvent(1, 1))
  await first.host.runtime.idle()
  expect(first.received).toEqual(['message-1'])

  // 重载：Runtime 停下，状态目录与会话日志留给下一个实例。
  await first.host.reload()
  // 空窗：插件停着的时候，会话又写了一轮并落盘。
  persisted.set(SESSION, [
    userEvent(0, 'message-1', '第一轮的话。'), endEvent(1, 1),
    userEvent(2, 'message-2', '空窗里说的话。'), endEvent(3, 2),
  ])
  const second = await open({ directory: first.host.directory, persisted })
  await vi.waitFor(() => expect(second.host.runtime.store.get(CURSOR)).toMatchObject({ seq: 4 }), { timeout: 10_000 })
  // 空窗那一轮恰好一次；游标之前的第一轮不重放。
  expect(second.received).toEqual(['message-2'])

  // 再重载一次：游标已在末尾，重复回扫没有新入账。
  await second.host.reload()
  const third = await open({ directory: first.host.directory, persisted })
  started.push(third.host)
  await new Promise(resolve => setTimeout(resolve, 100))
  expect(third.received).toEqual([])
})

it('首次安装没有游标时只定初始游标，不回放旧对话', async () => {
  const persisted = new Map<string, unknown[]>([[SESSION, [
    userEvent(0, 'old-1', '很久以前的话。'), endEvent(1, 1),
    userEvent(2, 'old-2', '又一旧话。'), endEvent(3, 2),
  ]]])
  const { host, received } = await open({ persisted })
  started.push(host)
  await new Promise(resolve => setTimeout(resolve, 100))
  expect(received).toEqual([])
  // 初始游标定在末尾之后：新的实时消息照常处理。
  emit(host, userEvent(4, 'message-new', '新的一句。'))
  emit(host, endEvent(5, 1))
  await host.runtime.idle()
  expect(received).toEqual(['message-new'])
})

it('拿不到历史 API 时如实报错，实时监听照常', async () => {
  const h = await startRuntime()
  started.push(h)
  await h.controller.create({ sessionId: SESSION })
  ;(h.agents.get(SESSION) as unknown as { session: { header?: Record<string, unknown> } }).session.header = {}
  configure(h)
  h.persistence.stat.mockRejectedValueOnce(new Error('history unavailable'))
  applySessionSource(h.ctx)
  await new Promise(resolve => setTimeout(resolve, 0))
  const entry = h.runtime.sources.healthEntries(['session-delivery']).get('session-delivery')
  await vi.waitFor(() => expect(entry?.get()?.state).toBe('error'))
  expect(String(entry?.get()?.detail)).toContain('回扫失败')
  // 降级：实时事件照常处理。
  emit(h, userEvent(0, 'message-live', '实时说的话。'))
  emit(h, endEvent(1, 1))
  await h.runtime.idle()
  expect(h.runtime.store.triggers.get('message-live')).toBeDefined()
})
