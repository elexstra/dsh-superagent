/**
 * 2026-12-06 工单：会话来源的接入从「用户消息一到就送、turn/end 再把 agent 回复单独送」收成「一轮对话一条 Trigger」。
 * 判据：一个 DSH turn 只产生一张候选卡、只评估一次；正文是人的话在前、这一轮助手最后一条回复在后，原文照录；
 * 同一轮多人消息按到达顺序并入，不同轮次不跨轮合并；没有回复的轮次只送人那半；`replies:false` 时不并回复；
 * 只被 superagent 通知唤醒、本轮没有用户消息的轮次，回复仍走 `agent_reply`；通知本身不成为候选。
 * 这里走真实的事件序列（`user/message` → `assistant/message` → `turn/end`）与真实的 Router 投递，只看候选卡正文。
 */
import { afterEach, expect, it } from 'vitest'
import { apply as applySessionSource } from '../src/sources/session.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

const SESSION = 'session-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const NOTICE = '系统通知：工单 8e237895 已完成，结论见工单结果。'

const started: Host[] = []
afterEach(async () => { for (const host of started.splice(0)) await host.stop() })

/** 会话来源监听 `SESSION`；`replies: false` 时关闭「把回复并进同一轮输入」。 */
async function sessionHost(config: { replies?: boolean; addressed?: 'auto' | 'direct' } = {}) {
  const host = await startRuntime()
  started.push(host)
  applySessionSource(host.ctx)
  await host.controller.create({ sessionId: SESSION })
  // 夹具的假 Session 没有 `header`；`Sessions.decorate` 会读它判断顶层会话还是子会话（真实 DSH 的会话都有）。
  ;(host.agents.get(SESSION) as unknown as { session: { header?: Record<string, unknown> } }).session.header = {}
  const settings = host.runtime.store.settings()
  host.runtime.store.saveSettings({ ...settings,
    sources: { ...settings.sources, session: { enabled: true,
      config: { sessionIds: [{ id: SESSION }], ...config.replies === false ? { replies: false } : {}, ...config.addressed ? { addressed: config.addressed } : {} } } },
    policy: { ...settings.policy, sources: { ...settings.policy.sources, session: { allowed: [{ id: 'user' }] } } } })
  // `runSession` 等 `context.ready` 之后才挂监听：等它的继续执行先跑完，再发事件。
  await new Promise(resolve => setTimeout(resolve, 0))
  return host
}

const session = { id: SESSION } as never
const blocks = (text: string) => [{ type: 'text', text }]
/** 一条 `user/message`；`kind` 默认是人打的字，`dsh-superagent` 是 Router 自己投回的通知。 */
const user = (host: Host, id: string, text: string, kind = 'user', form?: string) => {
  host.ctx.emit('session/event', session, { type: 'user/message',
    data: { id, role: 'user', content: blocks(text), source: { kind, ...(form ? { form } : {}) } } } as never)
}
/** 一条 `assistant/message`：DSH 的形状是 `{ turn, step, message }`，正文在 `message` 里。 */
const reply = (host: Host, id: string, turn: number, text: string) => {
  host.ctx.emit('session/event', session, { type: 'assistant/message',
    data: { turn, step: 1, message: { id, role: 'assistant', content: blocks(text), source: { kind: 'model' } } } } as never)
}
const end = (host: Host, turn: number, reason = 'completed') => {
  host.ctx.emit('session/event', session, { type: 'turn/end', data: { turn, reason: { kind: reason } } } as never)
}
/** 主会话收到的通知按条拆开后的原文，拆批口径与夹具 `relays` 一致。 */
function items(host: Host): string[] {
  return host.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === host.runtime.masterId)
    .flatMap(({ text }) => text.startsWith('这一批有 ')
      ? text.slice(text.indexOf('\n\n') + 2).split(/\n\n【\d+】/).map(item => item.replace(/^【\d+】/, '')
        .split('\n').map((line, index) => index ? line.replace(/^ {3}/, '') : line).join('\n'))
      : [text])
}
/**
 * 主会话收到的候选卡原文。合并正文里的「用户消息：」「助手回复：」会被 `parseNotice` 当成字段，
 * 读不回完整卡片，所以这里按 `noticeText` 渲染后的原文断言：卡片带 `trigger_id：`。
 */
const cards = (host: Host) => items(host).filter(text => text.includes('trigger_id：'))
const cardIds = (host: Host) => cards(host).map(text => /trigger_id：(\S+)/.exec(text)![1])
/** 发完事件后等评估派发跑完；候选卡在 pass 里投到主会话。 */
const settle = async (host: Host) => { await host.runtime.idle() }

it('把一轮的用户消息与助手回复合成同一张候选卡，只评估一次', async () => {
  const h = await sessionHost()
  user(h, 'message-1', '明天几点开会？')
  reply(h, 'reply-1', 1, '十点，在三楼会议室。')
  end(h, 1)
  await settle(h)

  expect(cards(h)).toHaveLength(1)
  const card = cards(h)[0]!
  expect(cardIds(h)).toEqual(['message-1'])
  expect(card).toContain('from：user')
  expect(card).toContain('strength：inferred')
  // 两半都在同一张卡里，人的话在前、回复在后，各自原文照录。
  expect(card).toContain('明天几点开会？')
  expect(card).toContain('十点，在三楼会议室。')
  expect(card.indexOf('明天几点开会？')).toBeLessThan(card.indexOf('十点，在三楼会议室。'))
  // 正文已含两半，不再用 `replies_to` 指回被回复的消息。
  expect(card).not.toContain('replies_to')
  // 有用户消息的一轮不是「只有回复的触发」，不套用 agent_reply 的判法。
  expect(card).not.toContain('This reply is its own trigger')
  expect(h.runtime.store.triggers.get('message-1')!.meta).not.toHaveProperty('replyTo')
  // 一轮只落一条 Trigger：回复不再单独入库。
  expect(h.runtime.store.triggers.get('reply-1')).toBeUndefined()
})

it('同一轮的人连发多条并入同一张卡，按到达顺序；不同轮次各一张，不跨轮合并', async () => {
  const h = await sessionHost()
  user(h, 'message-1', '第一轮先问一句。')
  user(h, 'message-2', '同一轮再补一句。')
  reply(h, 'reply-1', 1, '第一轮一并回答。')
  end(h, 1)
  await settle(h)

  // 同一线程的候选逐轮评估：第一轮没判定之前，第二轮不会另起一张卡。
  expect(cardIds(h)).toEqual(['message-1'])
  const first = cards(h)[0]!
  expect(first).toContain('第一轮先问一句。')
  expect(first).toContain('同一轮再补一句。')
  expect(first.indexOf('第一轮先问一句。')).toBeLessThan(first.indexOf('同一轮再补一句。'))
  expect(first).not.toContain('第二轮换个问题。')
  expect(first).toContain('第一轮一并回答。')
  // 同一轮的第二条人消息也并进这一条，不另落一条 Trigger。
  expect(h.runtime.store.triggers.get('message-2')).toBeUndefined()
  // 第一轮按非请求忽略后，第二轮照常成为自己的候选。
  await h.route({ kind: 'ignore', trigger_id: 'message-1', reason: '第一轮只是问答' })
  await h.runtime.idle()
  user(h, 'message-3', '第二轮换个问题。')
  reply(h, 'reply-2', 2, '第二轮的答复。')
  end(h, 2)
  await settle(h)

  expect(cardIds(h)).toEqual(['message-1', 'message-3'])
  const second = cards(h)[1]!
  expect(second).toContain('第二轮换个问题。')
  expect(second).toContain('第二轮的答复。')
  expect(second).not.toContain('第一轮一并回答。')
})

it('blocked/error/aborted 的轮次只送人那半，不把已记下的过程文本当回复', async () => {
  for (const reason of ['blocked', 'error', 'aborted']) {
    const h = await sessionHost()
    user(h, 'message-1', '这句必须送到评估，别丢。')
    // 这一轮确实有 assistant/message（过程稿），但 turn/end 说明没有最终回复。
    reply(h, 'reply-1', 1, '我先查一下，稍等。')
    end(h, 1, reason)
    await settle(h)

    expect(cards(h), reason).toHaveLength(1)
    expect(cardIds(h), reason).toEqual(['message-1'])
    expect(cards(h)[0], reason).toContain('这句必须送到评估，别丢。')
    expect(cards(h)[0], reason).not.toContain('我先查一下，稍等。')
    expect(cards(h)[0], reason).not.toContain('助手回复：')
  }
})

it('replies:false 时不把回复并进同一轮，人的话照旧送出', async () => {
  const h = await sessionHost({ replies: false })
  user(h, 'message-1', '关闭回复合并时的用户消息。')
  reply(h, 'reply-1', 1, '这条回复不该进候选。')
  end(h, 1)
  await settle(h)

  expect(cards(h)).toHaveLength(1)
  expect(cardIds(h)).toEqual(['message-1'])
  expect(cards(h)[0]).toContain('关闭回复合并时的用户消息。')
  expect(cards(h)[0]).not.toContain('这条回复不该进候选。')
})

it('只被通知唤醒、本轮没有用户消息的轮次，回复仍按 agent_reply 成为候选，且不再另送一条', async () => {
  const h = await sessionHost()
  user(h, 'notice-1', NOTICE, 'dsh-superagent')
  reply(h, 'reply-1', 1, '收到，工单已结。')
  end(h, 1)
  await settle(h)

  expect(cards(h)).toHaveLength(1)
  expect(cardIds(h)).toEqual(['reply-1'])
  expect(cards(h)[0]).toContain('收到，工单已结。')
  // 只被通知唤醒、没有用户消息的轮次，仍是「回复即触发」。
  expect(cards(h)[0]).toContain('This reply is its own trigger')
  // 通知原文只是这段回复的上下文，不进候选正文。
  expect(cards(h)[0]).not.toContain('系统通知：')
})

it('superagent 自己的通知不成为候选，也不单独在 turn/end 冒出一张', async () => {
  const h = await sessionHost()
  user(h, 'notice-1', NOTICE, 'dsh-superagent')
  end(h, 1)
  await settle(h)
  expect(cards(h)).toEqual([])
})

it('addressed: direct 时合并触发仍按配置带上直接对话', async () => {
  const h = await sessionHost({ addressed: 'direct' })
  user(h, 'message-1', '直接问的一句。')
  reply(h, 'reply-1', 1, '直接答的一句。')
  end(h, 1)
  await settle(h)

  expect(cards(h)).toHaveLength(1)
  expect(cardIds(h)).toEqual(['message-1'])
  expect(cards(h)[0]).toContain('strength：explicit')
  expect(cards(h)[0]).toContain('直接问的一句。')
  expect(cards(h)[0]).toContain('直接答的一句。')
})

// 2026-12-18 回归（AutoOpt 误派单 a5970d2f）：同一轮夹进 ptc-mode 与 memory-tdai 注入块，
// 不应拼进用户消息，也不应把助手的否决答复挤出候选卡。
it('同轮混入 ptc-mode 与 memory-tdai 注入块时被过滤，助手否决答复完整留在候选卡里', async () => {
  const h = await sessionHost({ addressed: 'direct' })
  user(h, 'message-1', '我给你肩上的那头龙弄了个进化模块，你觉得能用吗？\nhttps://github.com/eBay/AutoOpt')
  user(h, 'ptc-1', '<system-reminder>\nThis session has a fresh persistent PTC environment.\n</system-reminder>', 'ptc-mode')
  user(h, 'mem-1', `（以下记忆只找到弱匹配，仅供参考）\n\n${'历史弱匹配记忆内容。'.repeat(120)}`, 'memory-tdai', 'snapshot')
  reply(h, 'reply-1', 1, '用不上，这两头压根接不着。这套是六年前停更的 PyTorch 优化器。')
  end(h, 1)
  await settle(h)

  expect(cards(h)).toHaveLength(1)
  expect(cardIds(h)).toEqual(['message-1'])
  const card = cards(h)[0]!
  expect(card).toContain('AutoOpt')
  expect(card).toContain('助手回复：')
  expect(card).toContain('用不上，这两头压根接不着')
  expect(card).not.toContain('system-reminder')
  expect(card).not.toContain('以下记忆只找到弱匹配')
})

it('用户消息本身超长时，截断后的候选卡仍保留助手回复，不再整段裁掉', async () => {
  const h = await sessionHost({ addressed: 'direct' })
  user(h, 'message-1', `我贴一段很长的上下文请你看看：${'日志背景信息。'.repeat(130)}`)
  reply(h, 'reply-1', 1, '查过了，已经过期用不上，不需要再开单处理。')
  end(h, 1)
  await settle(h)

  expect(cards(h)).toHaveLength(1)
  const card = cards(h)[0]!
  expect(card).toContain('chars：')
  expect(card).toContain('read：trigger/message-1')
  expect(card).toContain('用户消息：')
  expect(card).toContain('助手回复：')
  expect(card).toContain('查过了，已经过期用不上，不需要再开单处理。')
})

it('仅被通知唤醒且夹带 ptc-mode 注入的轮次，仍按 agent_reply 处理，不伪装成用户消息', async () => {
  const h = await sessionHost()
  user(h, 'notice-1', NOTICE, 'dsh-superagent')
  user(h, 'ptc-1', '<system-reminder>\nThis session has a fresh persistent PTC environment.\n</system-reminder>', 'ptc-mode')
  reply(h, 'reply-1', 1, '这件已经核完收口了。')
  end(h, 1)
  await settle(h)

  expect(cards(h)).toHaveLength(1)
  expect(cardIds(h)).toEqual(['reply-1'])
  expect(cards(h)[0]).toContain('This reply is its own trigger')
  expect(cards(h)[0]).toContain('这件已经核完收口了。')
  expect(cards(h)[0]).not.toContain('system-reminder')
})

// 2026-12-20：派发时自己起的后台作业结束后，宿主把 form=notice 的完成通知投回本会话；
// 这不是人的新请求，不能另成一张候选卡/另一张单，否则一次派发会出现两张单、两条通知。
it('后台作业与子代理的完成通知不成为人的消息，不另出候选卡', async () => {
  const h = await sessionHost()
  user(h, 'message-1', '跑一遍回归测试，完事把结果告诉我。')
  reply(h, 'reply-1', 1, '好，放到后台跑，完成后我看输出。')
  end(h, 1)
  await settle(h)
  expect(cardIds(h)).toEqual(['message-1'])

  // 作业完成：宿主投回的通知（与被派发子代理结束的回执同形），随后助手接着汇报。
  user(h, 'job-notice-1', 'background job pwsh-abc (pwsh: pnpm test) finished [status: completed, exit code: 0]. Read its output with job_output.', 'tool-jobs', 'notice')
  reply(h, 'reply-2', 2, '回归过了，可以交付。')
  end(h, 2)
  await settle(h)
  expect(h.runtime.store.triggers.get('job-notice-1')).toBeUndefined()

  user(h, 'child-notice-1', 'Background subagent worker finished and will do no further work unless you send it more.', 'subagent-settled', 'notice')
  reply(h, 'reply-3', 3, '子代理收工了。')
  end(h, 3)
  await settle(h)
  expect(h.runtime.store.triggers.get('child-notice-1')).toBeUndefined()

  // 首个真实请求先忽略后，也没有通知回声变成的第二个候选。
  await h.route({ kind: 'ignore', trigger_id: 'message-1', reason: '测试结束' })
  await h.runtime.idle()
  expect(cardIds(h)).toEqual(['message-1'])
})

// 同一轮先收到 SuperAgent 转达、又夹进工具完成回执时，relay 仍是这一轮的来由：主人对 relay 的表态不能被当收尾噪声吞掉。
it('relay 与工具回执同轮时仍发送 agent_reply 候选（两种到达顺序）', async () => {
  for (const relayFirst of [true, false]) {
    const h = await sessionHost()
    if (relayFirst) user(h, 'notice-1', NOTICE, 'dsh-superagent')
    user(h, 'job-1', 'background job pwsh-abc (pwsh: pnpm test) finished [status: completed, exit code: 0].', 'tool-jobs', 'notice')
    if (!relayFirst) user(h, 'notice-1', NOTICE, 'dsh-superagent')
    reply(h, 'reply-1', 1, '这条我同意，按这个办。')
    end(h, 1)
    await settle(h)
    expect(cardIds(h), relayFirst ? 'relay 先到' : 'relay 后到').toEqual(['reply-1'])
    expect(cards(h)[0]).toContain('This reply is its own trigger')
    expect(cards(h)[0]).toContain('这条我同意，按这个办。')
  }
})

// 定时提醒叫醒会话执行日常，其间也有后台作业结束：日常的完成回复仍要按 agent_reply 交付，不能被内部回执吞掉。
it('定时提醒与工具回执同轮时仍发送 agent_reply 候选', async () => {
  const h = await sessionHost()
  user(h, 'schedule-1', '[SCHEDULE REMINDER BATCH]\nThis is a scheduled message from the user\nreminders_json: []', 'schedule')
  user(h, 'job-1', 'background job pwsh-abc (pwsh: node daily.mjs) finished [status: completed, exit code: 0].', 'tool-jobs', 'notice')
  reply(h, 'reply-1', 1, '今天的日常已跑完，日志与台账都落盘了。')
  end(h, 1)
  await settle(h)
  expect(h.runtime.store.triggers.get('job-1')).toBeUndefined()
  expect(h.runtime.store.triggers.get('schedule-1')).toBeUndefined()
  expect(cardIds(h)).toEqual(['reply-1'])
  expect(cards(h)[0]).toContain('This reply is its own trigger')
  expect(cards(h)[0]).toContain('今天的日常已跑完')
})
