/**
 * Releasing a Session on `agent/disposed` when its agent scope was already unwound.
 * The host emits the event after scoped-registration unwind (asar: @deepseek-ai/dsh-agent API catalog,
 * "AgentLoop emits this after driver quiescence and scoped-registration unwind"), so an inject scope
 * registered from `agent.ctx` is already released by then and its disposer no longer returns a Promise.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })

it('releases a Session whose agent scope was already unwound, without a TypeError', async () => {
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const agent = h.agents.get(`worker-${ticket.id}`)!
  const logger = (h.ctx as unknown as { logger: { warn: (...args: unknown[]) => void } }).logger
  const warn = vi.spyOn(logger, 'warn')
  await (agent as unknown as { ctx: { fiber: { dispose: () => Promise<void> } } }).ctx.fiber.dispose()
  h.ctx.emit('agent/disposed', { agent } as never)
  expect(warn.mock.calls.map(args => args.map(String).join(' ')).filter(line => line.includes("reading 'catch'"))).toEqual([])
})
