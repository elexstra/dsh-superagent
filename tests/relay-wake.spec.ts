/**
 * relay 的投递方式跟着主会话的状态走：running 时 steer 进当前轮的下一个 step；idle（宿主把
 * maintenance 也报成 idle）或状态不明时 followup。判据与「为什么 followup 才确定唤醒」见
 * `src/executor/dsh.ts` 的 `deliveryMode` 注释。
 */
import { afterEach, expect, it } from 'vitest'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { startRuntime, type Host } from './fixtures/host.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })

it('delivers an idle main Session\'s relay as a followup', async () => {
  h = await startRuntime()
  const master = h.agents.get(h.runtime.masterId)!
  master.status = 'idle'
  h.runtime.sessions.relay('relay:idle', '空闲时的 relay')
  await h.runtime.idle()
  expect(master.followup).toHaveBeenCalledOnce()
  expect(master.steer).not.toHaveBeenCalled()
  // The fixture lands a followup in next-turn and a steer in next-step, so the mode shows the inbox it chose.
  expect(h.deliveries.mock.calls.map(([request]) => ({ mode: request.mode, text: request.text })))
    .toEqual([{ mode: 'queue', text: '空闲时的 relay' }])
})

it('delivers a running main Session\'s relay as a steer', async () => {
  h = await startRuntime()
  const master = h.agents.get(h.runtime.masterId)!
  master.status = 'running'
  h.runtime.sessions.relay('relay:running', '运行中的 relay')
  await h.runtime.idle()
  expect(master.steer).toHaveBeenCalledOnce()
  expect(master.followup).not.toHaveBeenCalled()
  expect(h.deliveries.mock.calls.map(([request]) => ({ mode: request.mode, text: request.text })))
    .toEqual([{ mode: 'steer', text: '运行中的 relay' }])
})

it('consumes interleaved relays in the order they were enqueued', async () => {
  h = await startRuntime()
  const master = h.agents.get(h.runtime.masterId)!
  const claimed: string[] = []
  h.ctx.on('agent/inbox/claimed', ({ message }) => { claimed.push(message.content.map(block => block.type === 'text' ? block.text : '').join('')) })
  // 宿主在 maintenance 中 status 仍报 idle、只把唤醒 latch 到维护结束；夹具的投递在 idle 时会立刻开轮并 claim，
  // 这里用非 idle 状态停住轮次，模拟「relay 已进 next-turn、还没有被消费」。
  master.status = 'maintenance'
  h.runtime.sessions.relay('relay:first', '第一条 relay')
  await h.runtime.idle()
  // 轮次已经在跑：第二条若 steer 进 next-step，宿主的下一次 claim 会先取它。
  master.status = 'running'
  h.runtime.sessions.relay('relay:second', '第二条 relay')
  await h.runtime.idle()
  // 两个轮次边界：idle 的 relay 拉起轮次，宿主的 claim 先取全部 next-step，再取一条 next-turn。
  master.status = 'idle'
  h.runtime.sessions.relay('relay:third', '第三条 relay')
  await h.runtime.idle()
  master.status = 'idle'
  h.runtime.sessions.relay('relay:fourth', '第四条 relay')
  await h.runtime.idle()
  expect(claimed).toEqual(['第一条 relay', '第二条 relay'])
})

it('keeps a relay behind a legacy relay that has no form', async () => {
  h = await startRuntime()
  const master = h.agents.get(h.runtime.masterId)!
  const claimed: string[] = []
  h.ctx.on('agent/inbox/claimed', ({ message }) => { claimed.push(message.content.map(block => block.type === 'text' ? block.text : '').join('')) })
  // 旧版产者遗留的 relay 没有 form；用非 idle 状态让它停在 next-turn。
  master.status = 'maintenance'
  const legacy = JSON.parse(JSON.stringify({ id: 'dsh-superagent:legacy', role: 'user', content: [{ type: 'text', text: 'legacy relay' }],
    source: { kind: 'plugin', plugin: 'dsh-superagent' } })) as UserMessage
  master.inbox.nextTurn.push(legacy)
  // 轮次已在跑：第二条 relay 若 steer 进 next-step，宿主的下一次 claim 会先取它。
  master.status = 'running'
  h.runtime.sessions.relay('relay:second', '第二条 relay')
  await h.runtime.idle()
  expect(h.deliveries.mock.calls.map(([request]) => request.mode)).toEqual(['queue'])
  // 两个轮次边界：按宿主语义 claim，断言消费顺序等于入队顺序。
  master.status = 'idle'
  h.runtime.sessions.relay('relay:third', '第三条 relay')
  await h.runtime.idle()
  master.status = 'idle'
  h.runtime.sessions.relay('relay:fourth', '第四条 relay')
  await h.runtime.idle()
  expect(claimed).toEqual(['legacy relay', '第二条 relay'])
})
