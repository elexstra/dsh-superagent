import { afterEach, describe, expect, it, vi } from 'vitest'
import { malformed, retryAfterMs, routeUnavailable, transient } from '../src/executor/dsh.ts'
import { latestAssignment } from '../src/core/index.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

// 2026-11-16 主人：review 层补自动续接。review-fc638 的 turn 10 停在 MALFORMED_RESPONSE
// （工具参数 JSON 尾逗号），review 没有 Assignment 可重启，需要按「可重试错误」判据补发。
// 这里锁的是判据本身：MALFORMED_RESPONSE 必须算可重试，且不影响 worker 的 transient 判定。
describe('review retry: malformed tool-call JSON counts as passing', () => {
    it('recognizes the error code', () => {
        expect(malformed({ code: 'MALFORMED_RESPONSE' })).toBe(true)
    })

    it('recognizes the message text', () => {
        expect(malformed(new Error('Tool call "web_search": Expected double-quoted property name in JSON at position 89'))).toBe(false)
        expect(malformed(new Error('MALFORMED_RESPONSE: invalid arguments'))).toBe(true)
    })

    it('leaves ordinary failures alone', () => {
        expect(malformed(new Error('boom'))).toBe(false)
        expect(malformed(undefined)).toBe(false)
    })

    it('does not widen the worker transient judgement', () => {
        expect(transient(new Error('MALFORMED_RESPONSE'))).toBe(false)
        expect(transient({ status: 503 })).toBe(true)
    })
})

// 2026-11-25：review 连续 429 时不再按 15/30/60 秒空烧。判据本身要能认出「路由根本不可用」和「提供方要求等多久」，
// 这两条决定重钉角色模型与直接停一次的先后。
describe('review routing failures: which errors re-pin, and how long a provider asked to wait', () => {
    it('recognizes the model-switch failure by code or by message', () => {
        expect(routeUnavailable({ code: 'MODEL_SWITCH_COMPACTION_FAILED' })).toBe(true)
        expect(routeUnavailable(new Error('Cannot switch to omniroute/auto/best-coding: context compaction failed: 429'))).toBe(false)
        expect(routeUnavailable(Object.assign(new Error('boom'), { code: 'MODEL_SWITCH_COMPACTION_FAILED' }))).toBe(true)
        expect(routeUnavailable(new Error('MODEL_SWITCH_COMPACTION_FAILED'))).toBe(true)
        expect(routeUnavailable({ status: 429 })).toBe(false)
        expect(routeUnavailable(undefined)).toBe(false)
    })

    it('reads the wait from DSH\'s field, an HTTP header, or the message', () => {
        expect(retryAfterMs({ providerRetryAfterMs: 120_000 })).toBe(120_000)
        expect(retryAfterMs({ retryAfterMs: 5_000 })).toBe(5_000)
        expect(retryAfterMs({ retryAfter: 2 })).toBe(2000)
        expect(retryAfterMs({ status: 429, headers: { 'retry-after': '30' } })).toBe(30_000)
        expect(retryAfterMs(new Error('429: Retry-After: 7 seconds'))).toBe(7000)
        expect(retryAfterMs(Object.assign(new Error('switched'), { cause: { providerRetryAfterMs: 9_000 } }))).toBe(9000)
        expect(retryAfterMs(new Error('Rate limit exceeded.'))).toBeUndefined()
        expect(retryAfterMs(undefined)).toBeUndefined()
    })

    it('leaves the cause chain without a cycle spinning', () => {
        const looped: { message: string; cause?: unknown } = { message: '429' }
        looped.cause = looped
        expect(retryAfterMs(looped)).toBeUndefined()
    })
})

// 换模型续跑（工单 773f46d5）：review 会话的模型路由失效时，不无限重钉同一个模型，而是沿兜底链推进并续跑同一轮。
let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })
const compaction = (): unknown => Object.assign(
  new Error('Cannot switch to primary/one: context compaction failed: 429'),
  { code: 'MODEL_SWITCH_COMPACTION_FAILED' })
it('moves a review Session to the next model of the chain and resumes it', async () => {
    h = await startRuntime()
    const settings = h.runtime.store.settings()
    h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor,
      model: { provider: 'primary', model: 'one' }, modelFallbacks: [{ provider: 'fallback', model: 'two' }] } })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const review = `review-${one.ticket.id}`
    // 这个 review 会话当前跑在链首的模型上（真实宿主里这条选择记在会话历史里）。
    h.persisted.set(review, [...(h.persisted.get(review) ?? []), { type: 'model/selection', data: { provider: 'primary', model: 'one' } }])
    h.ctx.emit('agent/error', { agent: h.agents.get(review), turn: 1, step: 1, error: compaction() } as never)
    await vi.waitFor(() => expect(h!.controller.agents.selectForNextRequest)
      .toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ provider: 'fallback', model: 'two' })))
    const notes = h.agents.get(review)!.inject.mock.calls
      .flatMap(([message]) => message.content.flatMap(block => block.type === 'text' ? [block.text] : []))
    expect(notes.some(text => text.includes('fallback/two'))).toBe(true)
})
it('writes a failed report naming the whole chain when no model is left', async () => {
    h = await startRuntime()
    const settings = h.runtime.store.settings()
    h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, model: { provider: 'primary', model: 'one' } } })
    const one = await h.acceptedTicket(feishu('2', '@bot 修二'))
    const review = `review-${one.ticket.id}`
    h.persisted.set(review, [...(h.persisted.get(review) ?? []), { type: 'model/selection', data: { provider: 'primary', model: 'one' } }])
    h.ctx.emit('agent/error', { agent: h.agents.get(review), turn: 1, step: 1, error: compaction() } as never)
    const report = () => latestAssignment(h!.runtime.store.tickets.get(one.ticket.id)!)?.report as { state?: string; summary?: string; by?: string } | undefined
    await vi.waitFor(() => expect(report()).toMatchObject({ state: 'failed', by: 'review' }))
    expect(report()?.summary).toContain('primary/one')
    expect(report()?.summary).toContain('exhausted')
})
