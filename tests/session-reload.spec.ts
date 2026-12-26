/**
 * A hot reload of the plugin disposes the old instance first: its per-Session tools, restrict masks and guards all go,
 * and the new instance re-registers them. That re-registration must not wait for `Setup.run()` (CLI probes and
 * environment verification), or every orchestrator call made in between resolves as an unknown tool.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Runtime } from '../src/app/runtime.ts'
import { testMachine } from './fixtures/deployment.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })

it('restores the review Session tools as soon as the reloaded plugin exists, not after setup', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const review = `review-${ticket.id}`
  expect(h.tools.get(review)?.has('orchestrator_authorize')).toBe(true)
  // The old instance is disposed as a reload does: registrations unwind with it.
  await h.runtime.stop()
  expect(h.tools.get(review)?.has('orchestrator_authorize')).toBe(false)
  // The replacement is constructed in the same process; initialize() runs synchronously up to its first await, so the
  // assertion below reads the state a Session mid-turn would see right after the reload. The isolated scope stands in
  // for the fresh plugin fiber a reload creates, which owns its own `orchestrator` service instead of the disposed one.
  const next = new Runtime(h.ctx.isolate('orchestrator'), testMachine({ stateDir: h.directory }), vi.fn())
  expect(h.tools.get(review)?.has('orchestrator_authorize')).toBe(true)
  // A worker's surface reads the deployment, so it is completed by the pass after setup instead.
  await next.ready
  expect(h.tools.get(sessionId)?.has('orchestrator_report')).toBe(true)
  await next.stop()
})

/** Flip the executor's swarm switch the way the panel writes it (the host fixture seeds it off for the worker-path suites). */
const swarm = (on: boolean) => {
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, swarm: on } })
}

/** A seat as DSH creates it (as tests/swarm-host.spec.ts does): a Session under the review layer's, which the plugin decorates. */
async function startSeat(ticketId: string, id = 'seat-1'): Promise<string> {
  const create = h.controller.create as (options: { sessionId: string }) => Promise<void>
  await create({ sessionId: id })
  const agent = h.agents.get(id)! as unknown as { session: { header: { parentSession?: string } } }
  agent.session.header = { parentSession: `review-${ticketId}` }
  h.ctx.emit('agent/created', { agent } as never)
  await vi.waitFor(() => expect(h.tools.get(id)?.has('swarm_board'), `swarm tools for ${id}`).toBe(true))
  return id
}

it('restores the main, review, seat, board and approval tools before ready, and the worker\'s after it', async () => {
  swarm(true)
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const review = `review-${ticket.id}`
  const seat = await startSeat(ticket.id)
  await h.runtime.stop()
  const next = new Runtime(h.ctx.isolate('orchestrator'), testMachine({ stateDir: h.directory }), vi.fn())
  // 后继 Runtime 构造后、await ready 之前：不依赖部署的那几面已经重新挂上。
  // review：结论与派工工具，以及批复席位的审批工具。
  expect(h.tools.get(review)?.has('orchestrator_authorize')).toBe(true)
  expect(h.tools.get(review)?.has('swarm_decide')).toBe(true)
  // 席位：看板、平级通信与审批包三只工具，都注册在席位自己的 scope。
  for (const name of ['swarm_board', 'swarm_peer', 'swarm_ask']) expect(h.tools.get(seat)?.has(name), name).toBe(true)
  // 主会话的装饰在 skill scope 之后完成，但仍早于 ready。
  await vi.waitFor(() => expect(h.tools.get(h.runtime.masterId)?.has('orchestrator_route')).toBe(true))
  await next.ready
  await next.stop()
})

/**
 * 真实重载里 cordis 在 dispose 阶段对未注入的属性会抛错（`node_modules/@deepseek-ai/cordis/src/reflect.ts:152`，
 * 2026-12-21 的实机日志：`cannot get property "root" without inject at Runtime.hostExiting`）。若判据在 dispose
 * 期才读 `ctx.root`，shutdown 会在这里抛出，`finally` 释放状态目录锁的那段就不执行：后继实例拿到
 * `Lock file is already being held`，插件重载失败（实机 06:51:32 的 `failed to reload plugin`）。
 * 这条钉住：判据读不到时 shutdown 仍要正常结束并放锁，后继实例能在同一目录上开起来。
 */
it('releases the state directory lock when the root fiber cannot be read while disposing', async () => {
  const host = await startRuntime(undefined, { pluginFiber: true })
  const pluginCtx = host.fiber!.ctx
  // 只在 dispose 阶段读 `root` 时抛：上下文活动时它照常可用，与真实宿主一致。
  Object.defineProperty(pluginCtx, 'root', { configurable: true,
    get() { throw new Error('cannot get property "root" without inject') } })
  try {
    await expect(host.runtime.stop()).resolves.toBeUndefined()
    // 锁已释放：后继实例在同一 state 目录上能拿到锁（泄漏时 lockSync 抛 "Lock file is already being held"）。
    const next = new Runtime(host.ctx.isolate('orchestrator'), testMachine({ stateDir: host.directory }), vi.fn())
    await next.ready
    await next.stop()
  } finally {
    delete (pluginCtx as { root?: unknown }).root
    // 判据失效时 stop() 会带着同一个拒绝再来一次；这里不让清理掩盖测试自己的失败。
    await host.stop().catch(() => {})
  }
})
