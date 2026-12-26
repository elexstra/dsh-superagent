/**
 * 2026-12-01 复核退回第 1 项：ready 唤醒 review 的消息必须带上报告正文（执行 oracle 的命令与实际输出）。
 * review 会话的工具面没有 `orchestrator_read`（见 `src/app/sessions.ts` 的 review 分支），只把 oracle 写进
 * `ticket/<id>/result` 时 review 根本读不到；这里断言的是 review 真正收到的唤醒消息，而不是资源页。
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })

/** The prompts the ticket's review Session received, in delivery order. */
const wakes = (review: string) => h.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === review)
const ready = (review: string) => wakes(review).find(call => call.text.includes('报 ready 待验收'))

it('hands the review layer the execution oracle in the wake message itself', async () => {
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  await h.runTool(one.sessionId, 'orchestrator_report', {
    state: 'ready', summary: '补上固定前缀上限', changed_files: true,
    verification: { command: 'pnpm exec vitest run tests/tax.spec.ts', output: 'Tests  1 passed (1)' },
  })
  await vi.waitFor(() => expect(ready(`review-${one.ticket.id}`)).toBeDefined())
  const message = ready(`review-${one.ticket.id}`)!.text
  expect(message).toContain('命令：pnpm exec vitest run tests/tax.spec.ts')
  expect(message).toContain('实际输出：\nTests  1 passed (1)')
})

it('wakes the review layer with the no-files declaration instead of an oracle it never sent', async () => {
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  await h.runTool(one.sessionId, 'orchestrator_report', { state: 'ready', summary: '只更新了台账', changed_files: false })
  await vi.waitFor(() => expect(ready(`review-${one.ticket.id}`)).toBeDefined())
  const message = ready(`review-${one.ticket.id}`)!.text
  expect(message).toContain('本次没动代码或文件（changed_files: false）')
  expect(message).not.toContain('## 执行 oracle')
})
