// @vitest-environment jsdom
// hold 面板展示（工单 b2d8fdf5 / 卷宗第 3 点）：详情页与列表行都要显示 hold 类型、等待的工单与下一次自动复查时间。
import { expect, it } from 'vitest'
import { zh } from '../src/client/locales.ts'
import { usePanel, mount, click, all } from './fixtures/panel.tsx'
import { server, ticketSummary } from './fixtures/panel-server.ts'

usePanel()

const HOLD = { at: '2026-09-22T00:02:00Z', sinceAt: '2026-09-22T00:02:00Z', reason: '等前置单', kind: 'waiting_tickets' as const,
  watchTickets: ['aaaa1111'], wakeAt: '2026-12-24T13:00:00.000Z', nextCheckAt: '2026-12-24T12:00:00.000Z',
  lastCheckedAt: '2026-12-24T10:00:00.000Z', recheckEveryMs: 7_200_000 }

it('shows a held Ticket\'s hold kind, watched tickets, wake time and next recheck on its row and its page', async () => {
  const held = { stage: 'idle' as const, action: 'hold' as const }
  server.tickets.open = [ticketSummary({ id: 't5', title: '挂起的工单', hold: HOLD }, held)]
  server.ticketDetails.t5 = { ...server.ticketDetails.t1!, id: 't5', title: '挂起的工单', ...held, hold: HOLD,
    note: { text: '等前置单', error: false } }
  await mount()
  await click(zh['tab.execution'])
  const row = all('.dt-ticket-meta').map(item => item.textContent).find(item => item?.includes(zh.holdKindLabel))
  expect(row).toContain(zh['holdKind.waiting_tickets'])
  expect(row).toContain(zh.holdWatchTickets)
  expect(row).toContain('aaaa1111')
  expect(row).toContain(zh.holdWakeAt)
  expect(row).toContain(zh.holdNextCheckAt)
  // 详情页给出同一批字段，并保留 review 落下的原因那一句。
  await click('挂起的工单')
  const banner = document.querySelector('.dt-banner')?.textContent ?? ''
  expect(banner).toContain(zh.holdKindLabel)
  expect(banner).toContain(zh['holdKind.waiting_tickets'])
  expect(banner).toContain('aaaa1111')
  expect(banner).toContain(zh.holdWakeAt)
  expect(banner).toContain(zh.holdNextCheckAt)
  expect(banner).toContain(zh.holdLastCheckedAt)
  expect(banner).toContain(zh.holdRecheckEvery)
  expect(banner).toContain('2h')
  expect(banner).toContain('等前置单')
})
