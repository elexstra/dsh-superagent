/**
 * 关停预算：在途 turn 不落定也不能把 stop() 拖过宿主 3s 优雅窗口。
 * 00:32 的 last-run.log 里宿主对 dsh-superagent 超时，正是因为 shutdown 先无界等待 agent.whenIdle()。
 */
import { afterEach, expect, it, vi } from 'vitest'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })

it('bounds the pre-shutdown drain when a running turn never goes idle', async () => {
  h = await startRuntime()
  const master = h.agents.get(h.runtime.masterId)! as unknown as { status: string; whenIdle: () => Promise<void> }
  master.status = 'running'
  master.whenIdle = () => new Promise(() => {})
  const started = Date.now()
  await h.stop()
  expect(Date.now() - started).toBeLessThan(3_000)
})

it('leaves the review turn a reload resumed while the shutdown stops background work', async () => {
  h = await startRuntime()
  const host = h
  const settings = host.runtime.store.settings()
  host.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, swarm: true } })
  const one = await host.acceptedTicket(feishu('1', '@bot 修一'))
  const other = await host.acceptedTicket(feishu('2', '@bot 修二'))
  const review = host.agents.get(`review-${one.ticket.id}`)!
  const slow = `review-${other.ticket.id}`
  review.status = 'idle'
  // 关停停在另一张单的背景工作呼叫上：这一张的 review 那一步先结束（它此刻空闲）。
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  host.subagents.service.listDescendants.mockImplementation(async (id: string) => {
    if (id === slow) await held
    return []
  })
  const stopping = host.runtime.executor.shutdown()
  await vi.waitFor(() => expect(host.subagents.service.listDescendants).toHaveBeenCalledWith(`review-${one.ticket.id}`))
  await new Promise(resolve => setTimeout(resolve, 10))
  // 重载后的新实例在关停还没走完时续接了这张单的 review：这一轮起于关停开始之后，不属于旧实例的关停。
  review.status = 'running'
  release()
  await stopping
  expect(review.cancel).not.toHaveBeenCalled()
})

it('does not cancel a review turn that started after the shutdown began', async () => {
  h = await startRuntime()
  const host = h
  const settings = host.runtime.store.settings()
  host.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, swarm: true } })
  const one = await host.acceptedTicket(feishu('1', '@bot 修一'))
  const other = await host.acceptedTicket(feishu('2', '@bot 修二'))
  const review = host.agents.get(`review-${one.ticket.id}`)!
  const slow = `review-${other.ticket.id}`
  // 关停开始时这一轮在跑（turn 4）；关停的清理在后台继续时，重载后的新实例续接了 turn 5。
  review.status = 'running'
  const history = host.persisted.get(review.id) ?? []
  history.push({ type: 'turn/start', data: { turn: 4 } })
  host.persisted.set(review.id, history)
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  host.subagents.service.listDescendants.mockImplementation(async (id: string) => {
    if (id === slow) await held
    return []
  })
  const stopping = host.runtime.executor.shutdown()
  await vi.waitFor(() => expect(host.subagents.service.listDescendants).toHaveBeenCalledWith(`review-${one.ticket.id}`))
  await new Promise(resolve => setTimeout(resolve, 10))
  history.push({ type: 'turn/end', data: { turn: 4, reason: { kind: 'aborted' } } }, { type: 'turn/start', data: { turn: 5 } })
  release()
  await stopping
  expect(review.cancel).not.toHaveBeenCalled()
})
