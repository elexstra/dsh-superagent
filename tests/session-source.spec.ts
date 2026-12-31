import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { KV } from '../src/kv.ts'
import { apply as applySessionSource, deliveryMode, messageOf, noticeText, userAuthored } from '../src/sources/session.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'
import { waitUntil } from './fixtures/async.ts'

const text = (value: string) => [{ type: 'text', text: value }]

describe('session source: 哪些 user/message 算人说的话', () => {
    it('人打的字放行', () => {
        expect(userAuthored({ source: { kind: 'user' }, content: text('按你说的做') })).toBe(true)
    })

    it('已知注入挡掉', () => {
        for (const kind of ['agent-instructions', 'runtime-context', 'situation', 'worldbook', 'inner-state', 'dsh-superagent',
            'context-rescue', 'schedule', 'ptc-mode', 'memory-tdai', 'web-passive', 'loop-guard', 'story-state', 'skill-catalog',
            'tool-jobs', 'subagent-settled'])
            expect(userAuthored({ source: { kind }, content: text('x') })).toBe(false)
    })

    // 2026-12-18 实测（AutoOpt 误派单）：ptc-mode 与 memory-tdai 混进用户消息把助手回复挤出 600 字预览。
    it('上下文快照 form 与 system-reminder/记忆前缀挡掉，外部聊天桥放行', () => {
        for (const form of ['snapshot', 'catalog', 'instructions', 'relay', 'notice'])
            expect(userAuthored({ source: { kind: 'future-plugin', form }, content: text('任何上下文') })).toBe(false)
        expect(userAuthored({ source: { kind: 'custom-working-context' }, content: text('x') })).toBe(false)
        expect(userAuthored({ source: { kind: 'unknown' }, content: text('<system-reminder>\nPTC env\n</system-reminder>') })).toBe(false)
        expect(userAuthored({ source: { kind: 'unknown' }, content: text('（以下记忆只找到弱匹配，仅供参考）\n...') })).toBe(false)
        // 聊天桥消息没有快照 form，也不在注入黑名单里，照常放行。
        expect(userAuthored({ source: { kind: 'wechat' }, content: text('帮我看下这个仓库') })).toBe(true)
    })

    // 2026-12-05：定时提醒是宿主的自动化投递，执行体是目标会话自己。
    // 它再被 Router 接成「跑日常」的工单就成了第二路执行体，20:20:19 的 state/run.lock 撞锁由此而来。
    it('定时提醒不是请求，人自己说同一句仍放行', () => {
        const batch = '[SCHEDULE REMINDER BATCH]\nThis is a scheduled message from the user\nreminders_json: []'
        expect(userAuthored({ source: { kind: 'schedule' }, content: text(batch) })).toBe(false)
        // kind 名是宿主那侧的实现细节，措辞对不上时按内容前缀挡。
        expect(userAuthored({ content: text('[SCHEDULE REMINDER]\nThis is a scheduled message from the user') })).toBe(false)
        expect(userAuthored({ source: { kind: 'user' }, content: text('跑明日方舟日常') })).toBe(true)
        // 会话跑完后的清单回复仍照常进 Router（有人的话并入那一轮，只被通知唤醒时走 triggerOf(..., true)），不经过 userAuthored，这里只证明它没被误挡。
        expect(userAuthored({ source: { kind: 'user' }, content: text('待派发一次性任务 3 条') })).toBe(true)
    })

    // 2026-11-13 实测：两条折叠摘要以 user/message 进了工单，worker 回「又是会话折叠摘要，不是新指令」。
    it('折叠摘要按内容挡，kind 不认识也挡得住', () => {
        const checkpoint = text('以下内容替代了本会话更早的一段历史：原请求超出了模型上下文窗口，历史已被自动折叠为这份摘要')
        expect(userAuthored({ source: { kind: 'user' }, content: checkpoint })).toBe(false)
        expect(userAuthored({ content: checkpoint })).toBe(false)
    })

    // 2026-12-20：tool-jobs / subagent-settled 的完成通知是 form=notice 的 user/message，不是人说的话。
    // 漏挡时它们会在下一轮被并入 Trigger，一次派发会裂成真请求 + 通知回声两张候选卡/两张单。
    it('工具与子代理的完成通知不是人的消息', () => {
        const job = 'background job pwsh-123 (pwsh: pnpm test) finished [status: completed, exit code: 0]. Read its output with job_output.'
        const child = 'Background subagent worker finished and will do no further work unless you send it more.'
        expect(userAuthored({ source: { kind: 'tool-jobs', form: 'notice' }, content: text(job) })).toBe(false)
        expect(userAuthored({ source: { kind: 'subagent-settled', form: 'notice' }, content: text(child) })).toBe(false)
        expect(userAuthored({ source: { kind: 'model-selection', form: 'notice' }, content: text('model changed') })).toBe(false)
        // kind 缺席或被改写时，按完成通知的正文前缀兜底。
        expect(userAuthored({ content: text(job) })).toBe(false)
        expect(userAuthored({ content: text(child) })).toBe(false)
        // 真人的话即使提到 background job 这几个字，只要不是以通知开头就照常放行。
        expect(userAuthored({ source: { kind: 'user' }, content: text('看看这个 background job 为什么失败') })).toBe(true)
    })

    it('没有 kind 的普通消息放行', () => {
        expect(userAuthored({ content: text('hello') })).toBe(true)
    })
})

describe('session source: 事件 data 归一成消息体', () => {
    it('user/message 的 data 就是消息体', () => {
        const message = { id: 'm1', role: 'user', content: text('在'), source: { kind: 'user' } }
        expect(messageOf({ type: 'user/message', data: message })).toBe(message)
    })

    // 2026-11-13 实测：assistant/message 的 data 是 { turn, step, message, usage, stream }，消息体在 data.message。
    // 旧代码把 data 当消息体，id 取到 undefined，agent 回复在 `if (!id) return` 处被整条丢掉，agent_reply 从未产生。
    it('assistant/message 的消息体在 data.message 里', () => {
        const message = { id: 'm2', role: 'assistant', content: text('那就再递一嗓子'), source: { kind: 'model' } }
        const event = { type: 'assistant/message', data: { turn: 23, step: 1, message, usage: {}, stream: false } }
        expect(messageOf(event)).toBe(message)
        expect(messageOf(event).id).toBe('m2')
    })

    it('data 缺失时给空对象，不抛', () => {
        expect(messageOf({ type: 'assistant/message' })).toEqual({})
        expect(messageOf({})).toEqual({})
    })
})

// 2026-11-15 主人决策：三类消息（工单创建/工单完成/需要决策）一律显性 message 并唤醒，
// 不再按配置静默注入。旧行为（默认 notice 不唤醒）的断言随之作废。
describe('session source: 投进会话的形态', () => {
    it('三类消息都走队列并唤醒，不看配置', () => {
        for (const kind of ['acknowledgement', 'reply', 'notice'] as const) {
            for (const delivery of [undefined, 'notice', 'message'] as const) {
                expect(deliveryMode(kind, delivery)).toBe('queue')
            }
        }
    })

    // 2026-11-15 复发：分界与唤醒曾绑在同一个 `mode` 上，选「消息（唤醒）」就一起丢了分界。
    // 这条断言盯住源码形态：投递正文不再按 mode 分叉。
    it('分界与唤醒解耦：正文不按 mode 分叉', () => {
        const source = readFileSync(new URL('../src/sources/session.ts', import.meta.url), 'utf8')
        expect(source).toContain('const text = noticeText(message.text)')
        expect(source).not.toContain("typeof mode === 'object' ? noticeText")
    })
})

// 通知首行是可配置引导语（settings 主通道，env 兜底，默认中性前缀）。
describe('session source: 通知正文的引导语', () => {
    it('首行是引导语，说明这不是会话里人的原话', () => {
        const body = noticeText('收到：我会在 state/ 下建一个文件。')
        expect(body.startsWith('系统通知：\n')).toBe(true)
        expect(body.endsWith('收到：我会在 state/ 下建一个文件。')).toBe(true)
    })

    it('正文照录，不因用途改写', () => {
        expect(noticeText('x')).toContain('x')
    })
})

/**
 * 阶段二同轮防重（卷宗 §2.3 第 3 条、§四.4）：前厅会话的一轮里调过 `dragon_decide` / `dragon_command`，
 * 这一轮的纯文本就不再经 `receive` 变成候选；`dragon_inbox` 只读，不算交办。
 * 端到端跑真正的 runSession：事件按 DSH 的顺序落进 session/event，读的是引擎里存下的 Trigger。
 */
const FRONT = 'session-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const started: Host[] = []
afterEach(async () => { for (const host of started.splice(0)) await host.stop() })

/** A runtime whose Session Source watches `FRONT` and concentrates replies on it: the front hall in production. */
async function frontSource(): Promise<Host> {
    const h = await startRuntime()
    started.push(h)
    applySessionSource(h.ctx)
    await h.controller.create({ sessionId: FRONT })
    ;(h.agents.get(FRONT) as unknown as { session: { header?: Record<string, unknown> } }).session.header = {}
    const settings = h.runtime.store.settings()
    h.runtime.store.saveSettings({ ...settings, sources: { ...settings.sources,
        session: { enabled: true, config: { sessionIds: [{ id: FRONT }], replySessionId: FRONT } } } })
    // 首次安装的游标写完才说明回扫结束、订阅已生效（订阅在回扫之前就挂上，事件不会丢）。
    await waitUntil(() => h.runtime.store.get(KV.sessions.cursor(FRONT)) !== undefined)
    return h
}

const emit = (h: Host, event: Record<string, unknown>, session = FRONT) =>
    h.ctx.emit('session/event', { id: session } as never, event as never)

/** One front-hall turn in DSH's event order: the person's words, the last reply, the tools the turn called, then its end. */
function turn(h: Host, n: number, options: { human: string; reply?: string; tools?: string[] }, session = FRONT): void {
    emit(h, { type: 'user/message', data: { id: `u${n}`, content: text(options.human), source: { kind: 'user' } } }, session)
    if (options.reply) emit(h, { type: 'assistant/message', data: { turn: n, step: 1, message: { id: `a${n}`, content: text(options.reply) } } }, session)
    for (const [index, name] of (options.tools ?? []).entries()) emit(h, { type: 'tool/call', data: { name, callId: `c${n}-${index}`, turn: n, step: 1 } }, session)
    emit(h, { type: 'turn/end', data: { turn: n, reason: 'completed' } }, session)
}

const received = (h: Host) => h.runtime.store.read.recentTriggers(0, 50).filter(trigger => trigger.source === 'session')

describe('session source: 同一轮已结构化交办就不再建候选', () => {
    it('调过 dragon_decide 的回合跳过纯文本 receive，下一轮普通回合照常建', async () => {
        const h = await frontSource()
        turn(h, 1, { human: '这件事已经交给后台了', reply: '已交办。', tools: ['dragon_decide'] })
        // 哨兵轮：它建出候选就证明来源确实在处理事件，而不是我们读得太早。
        turn(h, 2, { human: '这一轮是普通台词', reply: '好。' })
        await waitUntil(() => received(h).some(trigger => trigger.text.includes('这一轮是普通台词')))
        expect(received(h).some(trigger => trigger.text.includes('这件事已经交给后台了'))).toBe(false)
    })

    it('调过 dragon_command 的回合同样跳过', async () => {
        const h = await frontSource()
        turn(h, 1, { human: '这活交给后台', reply: '已下达。', tools: ['dragon_command'] })
        turn(h, 2, { human: '哨兵台词', reply: '好。' })
        await waitUntil(() => received(h).some(trigger => trigger.text.includes('哨兵台词')))
        expect(received(h).some(trigger => trigger.text.includes('这活交给后台'))).toBe(false)
    })

    it('只调 dragon_inbox 的回合照常建候选（只读不算交办）', async () => {
        const h = await frontSource()
        turn(h, 1, { human: '看看信箱里有什么', reply: '两件。', tools: ['dragon_inbox'] })
        await waitUntil(() => received(h).length > 0)
        expect(received(h)[0]!.text).toContain('看看信箱里有什么')
    })

    it('普通回合照常建候选', async () => {
        const h = await frontSource()
        turn(h, 1, { human: '帮我看看这个回归', reply: '在看。' })
        await waitUntil(() => received(h).length > 0)
        expect(received(h)[0]!.text).toContain('帮我看看这个回归')
    })
})

describe('session source: 前厅会话的人话确定性挂到唯一的 attention 工单', () => {
    const OTHER = 'session-cccccccc-cccc-cccc-cccc-cccccccccccc'
    const header = (h: Host, id: string) => {
        ;(h.agents.get(id) as unknown as { session: { header?: Record<string, unknown> } }).session.header = {}
    }
    /**
     * 前厅会话 FRONT 作回复集中目标；会话发送者准入、算作直接对话（未挂载的人话照旧成 Eval 候选）；蜂群模式
     * （生产默认，review 授权过的工单最新 Assignment 已 ended/decided）。
     */
    async function answerHost(watched: string[] = [FRONT]): Promise<Host> {
        const h = await startRuntime()
        started.push(h)
        applySessionSource(h.ctx)
        // 先落配置再建会话：会话来源的 runner 在注册后异步起跑，配置早一步到位，首次安装的游标才会写到每个被监听会话上。
        const settings = h.runtime.store.settings()
        h.runtime.store.saveSettings({ ...settings,
            executor: { ...settings.executor, swarm: true },
            sources: { ...settings.sources, session: { enabled: true, config: {
                sessionIds: watched.map(id => ({ id })), replySessionId: FRONT, addressed: 'direct' } } },
            policy: { ...settings.policy, sources: { ...settings.policy.sources, session: { allowed: [{ id: 'user' }] } } } })
        for (const id of new Set([...watched, FRONT])) {
            await h.controller.create({ sessionId: id })
            header(h, id)
        }
        // 首次安装的游标写完才说明回扫结束、订阅已生效。
        await waitUntil(() => watched.every(id => h.runtime.store.get(KV.sessions.cursor(id)) !== undefined))
        return h
    }
    /** A ticket whose review layer is already running on the default swarm path, with an open question for a person. */
    async function askingTicket(h: Host, n = 1) {
        const { ticket } = await h.acceptedTicket(feishu(String(n), `@bot 修${n}`))
        h.runtime.engine.attention(ticket.id, `第 ${n} 张单在等人回答？`)
        await h.runtime.idle()
        expect(h.runtime.store.tickets.get(ticket.id)!.attention).toBeDefined()
        return ticket
    }
    const inputs = (h: Host, ticketId: string) => h.runtime.store.tickets.get(ticketId)!.inputs
        .filter(input => input.kind === 'trigger' && input.triggerId === 'u1')
    const reviewGets = (h: Host, ticketId: string, needle: string) => h.deliveries.mock.calls.map(([call]) => call)
        .filter(call => call.sessionId === `review-${ticketId}` && call.text.includes(needle))

    it('恰有一张 attention 工单时人话挂到该工单、review 层收到 Input，不再进 Eval', async () => {
        const h = await answerHost()
        const ticket = await askingTicket(h)
        h.deliveries.mockClear()

        turn(h, 1, { human: '按这个方向做。', reply: '收到。' })
        await waitUntil(() => inputs(h, ticket.id).length === 1)
        await h.runtime.idle()

        const stored = h.runtime.store.tickets.get(ticket.id)!
        expect(inputs(h, ticket.id)).toEqual([expect.objectContaining({ human: true })])
        expect(h.runtime.store.triggers.get('u1')).toMatchObject({ human: true, source: 'session' })
        // The ticket is now the one the message reached, and the trigger is no longer an Eval candidate on its Thread.
        expect(h.runtime.store.triggers.disposition('u1')!.fanout).toEqual([ticket.id])
        const thread = h.runtime.store.threads.get(`session:${FRONT}`)!
        expect(thread.pending).not.toContain('u1')
        expect(thread.evaluating?.triggerIds ?? []).not.toContain('u1')
        expect(h.candidates()).not.toContain('u1')
        // The ticket's review layer has the answer in its deliveries (a person's Input goes to review).
        expect(reviewGets(h, ticket.id, '按这个方向做。')).toHaveLength(1)
        // The open question stays until the review acts on the answer; this rule does not settle it.
        expect(stored.attention).toBeDefined()
    })

    it('重放同一轮事件是幂等的：不重复挂、不重复投递', async () => {
        const h = await answerHost()
        const ticket = await askingTicket(h)
        turn(h, 1, { human: '按这个方向做。', reply: '收到。' })
        await waitUntil(() => inputs(h, ticket.id).length === 1)
        await h.runtime.idle()
        h.deliveries.mockClear()

        // The same events again: same trigger id, same answer, same turn.
        turn(h, 1, { human: '按这个方向做。', reply: '收到。' })
        await h.runtime.idle()

        expect(inputs(h, ticket.id)).toHaveLength(1)
        expect(h.runtime.store.triggers.disposition('u1')!.fanout).toEqual([ticket.id])
        expect(h.runtime.store.threads.get(`session:${FRONT}`)!.pending).not.toContain('u1')
        expect(reviewGets(h, ticket.id, '按这个方向做。')).toEqual([])
    })

    it('没有 attention 工单时照旧进 Eval', async () => {
        const h = await answerHost()
        const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一'))
        turn(h, 1, { human: '这是一句普通的话。', reply: '好。' })
        await waitUntil(() => h.candidates().includes('u1'))
        await h.runtime.idle()

        expect(inputs(h, ticket.id)).toEqual([])
        expect(h.runtime.store.triggers.disposition('u1')?.fanout ?? []).not.toContain(ticket.id)
        expect(reviewGets(h, ticket.id, '这是一句普通的话。')).toEqual([])
    })

    it('两张 attention 工单时不猜是哪一张，照旧进 Eval', async () => {
        const h = await answerHost()
        const first = await askingTicket(h, 1)
        const second = await askingTicket(h, 2)
        h.deliveries.mockClear()
        turn(h, 1, { human: '同时问着两件事，说不清回哪张。', reply: '好。' })
        await waitUntil(() => h.candidates().includes('u1'))
        await h.runtime.idle()

        expect(inputs(h, first.id)).toEqual([])
        expect(inputs(h, second.id)).toEqual([])
        expect((h.runtime.store.triggers.disposition('u1')?.fanout ?? [])).toEqual([])
        expect(reviewGets(h, first.id, '说不清回哪张')).toEqual([])
        expect(reviewGets(h, second.id, '说不清回哪张')).toEqual([])
    })

    it('本轮调过 dragon_decide 时即使有一张 attention 工单也照旧跳过', async () => {
        const h = await answerHost()
        const ticket = await askingTicket(h)
        turn(h, 1, { human: '这活交给后台', reply: '已下达。', tools: ['dragon_decide'] })
        // 哨兵轮：它挂到 attention 工单就证明来源确实在处理事件，而不是我们读得太早。
        turn(h, 2, { human: '这一轮是普通台词', reply: '好。' })
        await waitUntil(() => h.runtime.store.triggers.get('u2') !== undefined)

        expect(h.runtime.store.triggers.get('u1')).toBeUndefined()
        expect(inputs(h, ticket.id)).toEqual([])
    })

    it('非前厅会话（只监听、不是 replySessionId）里的人话不变，照旧进 Eval', async () => {
        const h = await answerHost([OTHER])
        const ticket = await askingTicket(h)
        turn(h, 1, { human: '在另一个会话里说的话。', reply: '好。' }, OTHER)
        await waitUntil(() => h.candidates().includes('u1'))
        await h.runtime.idle()

        expect(inputs(h, ticket.id)).toEqual([])
        expect(h.runtime.store.triggers.disposition('u1')?.fanout ?? []).not.toContain(ticket.id)
        expect(reviewGets(h, ticket.id, '在另一个会话里说的话。')).toEqual([])
    })
})

describe('session source: 渠道链接', () => {
    it('link 带出 sessionId 供面板打开会话，url 仍为空；地址没有会话时不给 sessionId', async () => {
        const h = await startRuntime()
        started.push(h)
        applySessionSource(h.ctx)
        const channel = h.runtime.sources.kind('session')!.channel!
        expect(channel.link({ sessionId: 'session-1' }, {})).toEqual({ url: '', label: { zh: 'DSH 会话', en: 'DSH session' },
            sessionId: 'session-1' })
        expect(channel.link({}, {})).toEqual({ url: '', label: { zh: 'DSH 会话', en: 'DSH session' } })
    })
})
