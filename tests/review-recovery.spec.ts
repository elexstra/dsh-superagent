/**
 * 2026-11-25 工单「检修 OpenCode Go 日常工单复核连续失败」：review 会话被人切到不可用路由后，失败要能自愈一次、
 * 一条 failed 后停住，并且这条 failed 不再投回同一个会话自己复燃。
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { latestAssignment } from '../src/core/index.ts'
import { modelChain, readCooldowns } from '../src/app/model-chain.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })

/** The failure DSH reports when the Session's selected route cannot take effect at all. */
const compaction = (): unknown => Object.assign(
  new Error('Cannot switch to omniroute/auto/best-coding: context compaction failed: 429: '
    + '{"type":"rate_limit_error","message":"Rate limit exceeded."}'),
  { code: 'MODEL_SWITCH_COMPACTION_FAILED' })
/** An ordinary passing provider failure, which keeps the person's own model selection. */
const busy = (): unknown => Object.assign(new Error('Service Unavailable'), { status: 503 })
/** A ticket accepted through its review layer, and the review Session that checks it. */
const accepted = async () => {
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  return { ...one, review: `review-${one.ticket.id}` }
}
/** Ends one turn of `sessionId` with `error`, as DSH reports a failed turn. */
const failTurn = (sessionId: string, error: unknown) => {
  h.ctx.emit('agent/error', { agent: h.agents.get(sessionId), turn: 1, step: 1, error } as never)
}
/** The prompts one Session got. */
const deliveries = (sessionId: string) => h.deliveries.mock.calls.map(([call]) => call)
  .filter(call => call.sessionId === sessionId)
/** The retry prompts a review Session got for a passing failure. */
const retries = (review: string) => deliveries(review).filter(call => call.text.includes('Continue the review where it stopped'))
/** The report prompts a review Session got for a failed report. */
const failedReports = (review: string) => deliveries(review).filter(call => call.text.includes('报 failed'))
/** The messages one Session was handed without waking it (the Session's own history notes). */
const injections = (sessionId: string) => h.agents.get(sessionId)!.inject.mock.calls.map(([message]) => message)
  .filter(message => message.content.some(part => part.type === 'text' && part.text.includes('re-pinned this Session')))
/** Whether the ticket's current report is a failed one. */
const failed = (ticketId: string) => latestAssignment(h.runtime.store.tickets.get(ticketId)!)?.report

it('writes one failed report for a review step that keeps failing, and never feeds it back to the same Session', async () => {
  const one = await accepted()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    // The retry budget is three resends (15 s, 30 s, 60 s); the fourth failure ends the step.
    for (const wait of [15_000, 30_000, 60_000]) {
      failTurn(one.review, compaction())
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(wait)
    }
    failTurn(one.review, compaction())
    await vi.advanceTimersByTimeAsync(0)
  } finally { vi.useRealTimers() }
  await vi.waitFor(() => expect(failed(one.ticket.id)).toMatchObject({ state: 'failed', by: 'review' }))
  const written = failed(one.ticket.id)?.at
  expect(retries(one.review)).toHaveLength(3)
  // The failed report stays in the ticket chain instead of going back to the Session that wrote it.
  expect(failedReports(one.review)).toEqual([])
  // The same step does not chase the failure again: no new retry and no second report.
  failTurn(one.review, compaction())
  await h.runtime.idle()
  expect(retries(one.review)).toHaveLength(3)
  expect(failed(one.ticket.id)?.at).toBe(written)
})

it('starts the review retry count over after a review turn ends as turns do', async () => {
  const one = await accepted()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    failTurn(one.review, busy()); await vi.advanceTimersByTimeAsync(15_000)
    failTurn(one.review, busy()); await vi.advanceTimersByTimeAsync(30_000)
    expect(retries(one.review)).toHaveLength(2)
    // 2026-11-25：此前 review 的计数按 ticket 累计、成功轮不清零，不同 step 的 429 共用一份预算。这一轮盖了章、正常收尾。
    h.called(one.review, 'orchestrator_review_result')
    h.agents.get(one.review)!.status = 'idle'
    h.ctx.emit('agent/status', { agent: h.agents.get(one.review), status: 'idle' } as never)
    await vi.advanceTimersByTimeAsync(0)
    // Three more passing failures fit in a fresh budget, so none of them writes a failed report.
    for (const wait of [15_000, 30_000, 60_000]) {
      failTurn(one.review, busy()); await vi.advanceTimersByTimeAsync(wait)
    }
    expect(retries(one.review)).toHaveLength(5)
  } finally { vi.useRealTimers() }
  expect(failed(one.ticket.id)?.state).not.toBe('failed')
})

it('re-pins the review Session to the configured role model only when the model switch itself failed', async () => {
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, model: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' } } })
  const one = await accepted()
  const session = (h.agents.get(one.review) as unknown as { session: { append: ReturnType<typeof vi.fn> } }).session
  const install = h.controller.agents.selectForNextRequest
  // DSH's own installer appends the durable event and makes the next request use it; the mock does the same so the test
  // sees the `model/selection` the plugin asked for.
  install.mockImplementation((agent: unknown, selection: unknown) => {
    (agent as { session: { append: (type: string, data: unknown) => void } }).session.append('model/selection', selection)
  })
  failTurn(one.review, compaction())
  await vi.waitFor(() => expect(session.append).toHaveBeenCalledWith('model/selection', { provider: 'opencode-go', model: 'deepseek-v4.1-flash' }))
  // The re-pin is the Executor's decision, so the Session says so.
  await vi.waitFor(() => expect(injections(one.review)).toHaveLength(1))
  install.mockClear()
  session.append.mockClear()
  // Any other failure keeps the person's own selection.
  failTurn(one.review, busy())
  await h.runtime.idle()
  expect(install).not.toHaveBeenCalled()
  expect(session.append).not.toHaveBeenCalled()
})

it('falls back to a durable model/selection event when the host exposes no selection installer', async () => {
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, model: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' } } })
  const one = await accepted()
  const session = (h.agents.get(one.review) as unknown as { session: { append: ReturnType<typeof vi.fn> } }).session
  delete (h.controller as { agents?: unknown }).agents
  failTurn(one.review, compaction())
  await vi.waitFor(() => expect(session.append).toHaveBeenCalledWith('model/selection', { provider: 'opencode-go', model: 'deepseek-v4.1-flash' }))
})

it('cools the route that failed, not the one a re-pin just selected', async () => {
  const settings = h.runtime.store.settings()
  const head = { provider: 'primary', model: 'one' }
  const next = { provider: 'fallback', model: 'two' }
  h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, model: head, modelFallbacks: [next] } })
  const one = await accepted()
  const session = (h.agents.get(one.review) as unknown as {
    session: { append: ReturnType<typeof vi.fn>; requestHeader: () => unknown }
  }).session
  // 这个 review 会话最近一次真正发出去的请求跑在链首；重钉只追加 model/selection，不会改请求头。
  session.requestHeader = () => ({ config: head })
  const install = h.controller.agents.selectForNextRequest
  // DSH 的 selectForNextRequest 追加持久事件并让下一个请求使用它；这里照做（append 进会话历史），模拟真实宿主的重钉。
  install.mockImplementation((agent: unknown, selection: unknown) => {
    (agent as { session: { append: (type: string, data: unknown) => void } }).session.append('model/selection', selection)
    h.persisted.set(one.review, [...(h.persisted.get(one.review) ?? []), { type: 'model/selection', data: selection }])
  })
  const unknown = (): unknown => Object.assign(new Error('unknown model: primary/one'), { status: 404 })
  failTurn(one.review, unknown())
  await vi.waitFor(() => expect(injections(one.review)).toHaveLength(1))
  // 同一 step 的重试仍用 step 固定的旧 selection（新选择还没被请求消费），第二次失败仍是旧路由的失败。
  failTurn(one.review, unknown())
  await vi.waitFor(() => expect(failed(one.ticket.id)).toBeDefined())
  const chain = modelChain(h.runtime.store.settings().executor)
  // 只冷却真正失败过的链首；刚重钉、从未请求过的 fallback 不能背这个失败，否则整条链被判 exhausted。
  expect(Object.keys(readCooldowns(h.runtime.store, chain))).toEqual(['primary/one'])
  expect(failed(one.ticket.id)?.summary).not.toContain('exhausted')
})

it('stops at once when the provider asks for a wait beyond the retry budget', async () => {
  const one = await accepted()
  const error = Object.assign(new Error('Rate limit exceeded.'), { status: 429, providerRetryAfterMs: 300_000 })
  failTurn(one.review, error)
  await vi.waitFor(() => expect(failed(one.ticket.id)).toMatchObject({ state: 'failed', by: 'review' }))
  expect(retries(one.review)).toEqual([])
  expect(failed(one.ticket.id)?.summary).toContain('asked to wait')
})

it('waits the delay the provider named instead of the longer local backoff', async () => {
  const one = await accepted()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    failTurn(one.review, Object.assign(new Error('Rate limit exceeded.'), { status: 429, providerRetryAfterMs: 3000 }))
    await vi.advanceTimersByTimeAsync(2999)
    expect(retries(one.review)).toEqual([])
    await vi.advanceTimersByTimeAsync(2)
    expect(retries(one.review)).toHaveLength(1)
  } finally { vi.useRealTimers() }
})

it('lets the review retry again after a person\'s new input moved the step on', async () => {
  const one = await accepted()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    for (const wait of [15_000, 30_000, 60_000]) {
      failTurn(one.review, compaction())
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(wait)
    }
    failTurn(one.review, compaction())
    await vi.advanceTimersByTimeAsync(0)
  } finally { vi.useRealTimers() }
  await vi.waitFor(() => expect(failed(one.ticket.id)).toMatchObject({ state: 'failed', by: 'review' }))
  const retried = retries(one.review).length
  // A person's new message is a new step, so the review Session may be asked again.
  const answer = feishu('2', '再看一遍')
  h.runtime.receive(answer)
  await h.runtime.idle()
  h.runtime.engine.attach(one.ticket.id, answer.id)
  await h.runtime.idle()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    failTurn(one.review, busy())
    await vi.advanceTimersByTimeAsync(15_000)
  } finally { vi.useRealTimers() }
  expect(retries(one.review)).toHaveLength(retried + 1)
})
