/**
 * 评估卡的 deadline 从卡真正进入主会话的一个 step 起算，而不是从投递调用返回起算：
 * 卡停在收件箱（maintenance、活动 abort、pre-step 拒绝、收件箱被清）时不过期；永远到不了的卡有界恢复；
 * 重启后按主会话历史对账，历史里的卡从原 step 的时间起算。
 */
import { afterEach, expect, it, vi } from 'vitest'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })

const followup = (id: string, text: string) => feishu(id, text, { mentions: [], root_id: 'om_1' })
/** Deliver one follow-up and return the Eval the main Session was asked to assess. */
async function assessing(host: Host): Promise<{ evalId: string; cardId: string }> {
  host.hooks.maintenance = true
  host.runtime.receive(followup('2', '补充一点'))
  await host.runtime.idle()
  const evaluation = host.runtime.store.threads.active().find(thread => thread.evaluating)!.evaluating!
  const card = host.deliveries.mock.calls.map(([call]) => call)
    .find(call => call.sessionId === host.runtime.masterId && call.text.includes('kind：candidate'))!
  return { evalId: evaluation.id, cardId: card.id }
}
/** The active Eval with `evalId`'s Thread, whether or not it still holds that Eval. */
const threadOf = (host: Host, evalId: string) => host.runtime.store.threads.active().find(thread => thread.evaluating?.id === evalId)

it('keeps a card waiting in maintenance from expiring, and counts its deadline from the step that takes it', async () => {
  h = await startRuntime()
  const { evalId } = await assessing(h)
  const holding = () => h!.runtime.store.threads.active().find(thread => thread.evaluating)!
  expect(holding().evaluating!.delivered).toBeUndefined()
  // 收件箱里的卡没有 deadline 可到期：把 deadline 推到过去也不过期。
  h.runtime.store.threads.save({ ...holding(), evaluating: { ...holding().evaluating!, deadline: '2000-01-01T00:00:00.000Z' } })
  await h.runtime.pump(); await h.runtime.idle()
  expect(holding().evaluating!.id).toBe(evalId)
  expect(holding().expired).toBeUndefined()
  // maintenance 结束，下一轮把卡 claim 进 step：deadline 从那条 user/message 的时间起算。
  h.hooks.maintenance = false
  const times: number[] = []
  h.ctx.on('session/event', (_session, event) => { if (event.type === 'user/message') times.push((event as { time: number }).time) })
  h.turn(h.runtime.masterId)
  await h.runtime.idle()
  expect(times).toHaveLength(1)
  expect(holding().evaluating!.delivered).toBe(new Date(times[0]!).toISOString())
  expect(Date.parse(holding().evaluating!.deadline)).toBe(times[0]! + 120_000)
})

it('requeues a card a refused step claimed instead of waiting forever', async () => {
  h = await startRuntime()
  const { evalId, cardId } = await assessing(h)
  const master = h.agents.get(h.runtime.masterId)!
  // pre-step 拒绝：DSH 在轮首 claim 走卡，再结束这一轮，卡不会再回来，也没有 user/message。
  h.turn(h.runtime.masterId, true)
  master.inbox.nextTurn.splice(master.inbox.nextTurn.findIndex(item => item.id === cardId), 1)
  h.ctx.emit('session/event', { id: h.runtime.masterId } as never, { type: 'turn/end', data: { turn: 1, reason: { kind: 'blocked' } } } as never)
  await h.runtime.idle()
  expect(threadOf(h, evalId)).toBeUndefined()
  expect(h.runtime.store.threads.get(h.runtime.store.threads.active()[0]!.key)!.expired).toBe(1)
})

it('requeues a card whose inbox was cleared instead of waiting forever', async () => {
  h = await startRuntime()
  const { evalId, cardId } = await assessing(h)
  const master = h.agents.get(h.runtime.masterId)!
  const message = master.inbox.nextTurn.find(item => item.id === cardId)!
  master.inbox.nextTurn.splice(master.inbox.nextTurn.findIndex(item => item.id === cardId), 1)
  h.ctx.emit('agent/inbox/discarded', { message } as never)
  await h.runtime.idle()
  expect(threadOf(h, evalId)).toBeUndefined()
  expect(h.runtime.store.threads.active()[0]!.expired).toBe(1)
})

it('does not requeue a card the running main Session may still take, and requeues it once it is idle', async () => {
  const persisted = new Map<string, unknown[]>()
  h = await startRuntime(undefined, { persisted })
  const { evalId, cardId } = await assessing(h)
  const masterId = h.runtime.masterId
  h.agents.get(masterId)!.inbox.nextTurn.splice(h.agents.get(masterId)!.inbox.nextTurn.findIndex(item => item.id === cardId), 1)
  const directory = h.directory
  await h.runtime.stop()
  vi.restoreAllMocks()
  // 热重载：新实例在主会话的一轮还没结束时启动，claimedCards 是空的，卡既不在 inbox 也不在历史。
  h = await startRuntime(undefined, { directory, persisted, running: masterId })
  await h.runtime.ready
  await h.runtime.idle()
  expect(threadOf(h, evalId)).toBeDefined()
  expect(h.runtime.store.threads.active().find(thread => thread.evaluating?.id === evalId)!.expired).toBeUndefined()
  // 这一轮结束、主会话 idle 之后，对账才判 lost 并重排队。
  const master = h.agents.get(masterId)!
  master.status = 'idle'
  h.ctx.emit('agent/status', { agent: master, status: 'idle' } as never)
  await h.runtime.idle()
  expect(threadOf(h, evalId)).toBeUndefined()
  expect(h.runtime.store.threads.active().find(thread => thread.expired === 1)).toBeDefined()
})

it('after a restart reads a card already in the main Session history as seen at its own step, not at the restart', async () => {
  const persisted = new Map<string, unknown[]>()
  h = await startRuntime(undefined, { persisted })
  const { evalId } = await assessing(h)
  h.hooks.maintenance = false
  h.turn(h.runtime.masterId)
  await h.runtime.idle()
  const enteredAt = (persisted.get(h.runtime.masterId)!.at(-1) as { time: number }).time
  // 崩溃发生在 delivered 落库之前：历史里有卡，Evaluation 上却没有起点。
  const thread = threadOf(h, evalId)!
  h.runtime.store.threads.save({ ...thread, evaluating: { ...thread.evaluating!, delivered: undefined, deadline: thread.evaluating!.startedAt } })
  const directory = h.directory
  await h.runtime.stop()
  vi.restoreAllMocks()
  h = await startRuntime(undefined, { directory, persisted })
  await h.runtime.ready
  await h.runtime.idle()
  const reconciled = h.runtime.store.threads.get(thread.key)!.evaluating!
  expect(reconciled.id).toBe(evalId)
  expect(reconciled.delivered).toBe(new Date(enteredAt).toISOString())
  expect(Date.parse(reconciled.deadline)).toBe(enteredAt + 120_000)
})

it('after a restart recovers a card that is neither in the main Session history nor in its inbox', async () => {
  const persisted = new Map<string, unknown[]>()
  h = await startRuntime(undefined, { persisted })
  const { evalId, cardId } = await assessing(h)
  const master = h.agents.get(h.runtime.masterId)!
  master.inbox.nextTurn.splice(master.inbox.nextTurn.findIndex(item => item.id === cardId), 1)
  const directory = h.directory
  await h.runtime.stop()
  vi.restoreAllMocks()
  h = await startRuntime(undefined, { directory, persisted })
  await h.runtime.ready
  await h.runtime.idle()
  // 有界恢复：原 Eval 被重排队，Thread 记一次过期，随后开新的 Eval。
  expect(threadOf(h, evalId)).toBeUndefined()
  const recovered = h.runtime.store.threads.active().find(thread => thread.expired === 1)
  expect(recovered?.evaluating?.id).not.toBe(evalId)
})

it('requeues a card a failed turn took into its history but ended without assessing', async () => {
  h = await startRuntime()
  const { evalId } = await assessing(h)
  h.hooks.maintenance = false
  h.turn(h.runtime.masterId)
  await h.runtime.idle()
  expect(threadOf(h, evalId)!.evaluating!.delivered).toBeDefined()
  // 这一轮把卡取进历史后以模型错误结束（429/451/账号池不可用）：卡不会再被这一轮的后续步骤处理，
  // 立刻重排队，而不是让 deadline 再空等 600 秒。
  h.ctx.emit('session/event', { id: h.runtime.masterId } as never, { type: 'turn/end', data: { turn: 2, reason: { kind: 'error' } } } as never)
  await h.runtime.idle()
  expect(threadOf(h, evalId)).toBeUndefined()
  const recovered = h.runtime.store.threads.active().find(thread => thread.expired === 1)
  expect(recovered?.evaluating?.id).not.toBe(evalId)
})

it('keeps a card a completed turn left for a later turn', async () => {
  h = await startRuntime()
  const { evalId } = await assessing(h)
  h.hooks.maintenance = false
  h.turn(h.runtime.masterId)
  await h.runtime.idle()
  h.ctx.emit('session/event', { id: h.runtime.masterId } as never, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } } as never)
  await h.runtime.idle()
  // 正常结束的一轮可能只是还没轮到卡：deadline 照旧，不重排队。
  expect(threadOf(h, evalId)!.evaluating!.delivered).toBeDefined()
  expect(h.runtime.store.threads.active().find(thread => thread.expired === 1)).toBeUndefined()
})

it('delivers the card of an Eval an older version left without one, so its deadline starts', async () => {
  const actor = { source: 'feishu', id: 'ou_alice' }
  h = await startRuntime(store => {
    store.triggers.save({ id: 'om_9', source: 'feishu', threads: [{ source: 'feishu', id: 'oc_team:om_9' }], actor, human: true,
      at: '2026-09-01T00:00:00Z', text: '修一下', meta: {} })
    store.threads.save({ key: 'feishu:oc_team:om_9', ref: { source: 'feishu', id: 'oc_team:om_9' }, createdAt: '', subscriptions: [], correlated: [],
      pending: [], meta: {}, evaluating: { id: 'e9', threadKey: 'feishu:oc_team:om_9', triggerIds: ['om_9'], strength: 'explicit', actor,
        policyVersion: 'v1', startedAt: '1', deadline: '2', basis: { via: 'listed' } } })
  })
  await h.runtime.idle()
  // 旧版本留下的评估没有卡也没有 effect：启动对账补一条，卡投递后 deadline 从它进入主会话起算。
  const evaluating = h.runtime.store.threads.get('feishu:oc_team:om_9')!.evaluating!
  expect(evaluating.card).toBeDefined()
  expect(evaluating.delivered).toBeDefined()
  expect(Date.parse(evaluating.deadline)).toBe(Date.parse(evaluating.delivered!) + 120_000)
})
