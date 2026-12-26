/**
 * 候选卡与 review 唤醒的投递方式跟着目标会话的状态走：running 时 steer 进当前轮的下一个 step，
 * idle（宿主把 maintenance 也报成 idle）或状态不明时 followup。判据与「为什么 followup 才确定唤醒」见
 * `src/executor/dsh.ts` 的 `deliveryMode` 注释。这里断言实际投递方式与落点：fixture 把 queue 落到
 * next-turn、steer 落到 next-step（见 `tests/fixtures/host.ts` 的 deliver）。
 */
import { afterEach, expect, it, vi } from 'vitest'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })

const followup = (id: string, text: string) => feishu(id, text, { mentions: [], root_id: 'om_1' })
/** Deliveries to `sessionId`, oldest first. */
const deliveries = (host: Host, sessionId: string) => host.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === sessionId)
/** The candidate card delivered to the main Session, if any. */
const card = (host: Host) => deliveries(host, host.runtime.masterId).find(call => call.text.includes('kind：candidate'))
/** The ready wake delivered to a ticket's review layer, if any. */
const wake = (host: Host, review: string) => deliveries(host, review).find(call => call.text.includes('报 ready 待验收'))

/** Clears what a Session's inbox kept from earlier work, so a test reads only its own delivery. */
const empty = (agent: { inbox: { nextTurn: unknown[]; nextStep: unknown[] } }) => {
  agent.inbox.nextTurn.length = 0
  agent.inbox.nextStep.length = 0
}

it('queues a candidate card for an idle main Session', async () => {
  h = await startRuntime()
  const master = h.agents.get(h.runtime.masterId)!
  master.status = 'idle'
  empty(master)
  h.deliveries.mockClear()
  h.runtime.receive(followup('2', '补充一点'))
  await h.runtime.idle()
  expect(card(h)).toMatchObject({ mode: 'queue' })
  expect(master.inbox.nextTurn).toHaveLength(1)
  expect(master.inbox.nextStep).toHaveLength(0)
})

it('steers a candidate card into a running main Session', async () => {
  h = await startRuntime()
  const master = h.agents.get(h.runtime.masterId)!
  master.status = 'running'
  empty(master)
  h.deliveries.mockClear()
  h.runtime.receive(followup('2', '补充一点'))
  await h.runtime.idle()
  expect(card(h)).toMatchObject({ mode: 'steer' })
  expect(master.inbox.nextStep).toHaveLength(1)
  expect(master.inbox.nextTurn).toHaveLength(0)
})

it('reads the main Session\'s status when the card leaves, not when it arrives', async () => {
  h = await startRuntime()
  const master = h.agents.get(h.runtime.masterId)!
  master.status = 'idle'
  empty(master)
  h.deliveries.mockClear()
  h.runtime.receive(followup('2', '补充一点'))
  // The card waits for its window in the inbox; by the time it leaves the Session is busy.
  await vi.waitFor(() => expect((h!.runtime as unknown as { inbox: Map<string, unknown> }).inbox.size).toBe(1))
  master.status = 'running'
  await h.runtime.idle()
  expect(card(h)).toMatchObject({ mode: 'steer' })
})

it('queues a wake for an idle review layer', async () => {
  h = await startRuntime()
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const review = h.agents.get(`review-${one.ticket.id}`)!
  review.status = 'idle'
  empty(review)
  h.deliveries.mockClear()
  await h.runTool(one.sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  await vi.waitFor(() => expect(wake(h!, `review-${one.ticket.id}`)).toBeDefined())
  expect(wake(h, `review-${one.ticket.id}`)).toMatchObject({ mode: 'queue' })
  expect(review.inbox.nextTurn).toHaveLength(1)
  expect(review.inbox.nextStep).toHaveLength(0)
})

it('steers a wake into a running review layer', async () => {
  h = await startRuntime()
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const review = h.agents.get(`review-${one.ticket.id}`)!
  review.status = 'running'
  empty(review)
  h.deliveries.mockClear()
  await h.runTool(one.sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  await vi.waitFor(() => expect(wake(h!, `review-${one.ticket.id}`)).toBeDefined())
  expect(wake(h, `review-${one.ticket.id}`)).toMatchObject({ mode: 'steer' })
  expect(review.inbox.nextStep).toHaveLength(1)
  expect(review.inbox.nextTurn).toHaveLength(0)
})
