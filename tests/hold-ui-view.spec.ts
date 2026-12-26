/**
 * hold 面板展示（工单 b2d8fdf5 / 卷宗 fix-hold-rescheduler-and-wake-gaps 第 3 点）：
 * 列表行与详情都要把 hold 的 kind / nextCheckAt / wakeAt / watchTickets 交给前端，主人才看得见下一次自动复查时间。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Store } from '../src/app/store.ts'
import { SettingsSchema } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { feishuKind } from '../src/sources/feishu.ts'
import { githubKind } from '../src/sources/github.ts'
import { ticketDetail, ticketList } from '../src/app/views/tickets.ts'
import { feishuLink } from '../src/sources/feishu-channel.ts'
import { githubLink } from '../src/sources/github-channel.ts'
import type { ChannelRef, Ticket } from '../src/core/index.ts'

let directory: string
let store: Store
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'dsh-superagent-hold-ui-'))
  store = new Store(join(directory, 'orchestrator.sqlite'))
})
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })

const links = (channel: ChannelRef) => (channel.source === 'feishu' ? feishuLink : githubLink)(channel.address, {})
function host() {
  store.saveSettings(SettingsSchema.parse({ policy: { sources: { feishu: { allowed: [{ id: 'ou_alice', name: 'Alice' }] } } } }))
  const sources = new SourceRegistry(() => store.settings())
  sources.register(feishuKind); sources.register(githubKind)
  return { store, sources, links }
}
const at = '2026-12-24T12:00:00.000Z'
const base = (id: string, hold: Ticket['hold']): Ticket => ({ id, title: id, decisionId: 'd', channels: [], undelivered: [], createdAt: at,
  updatedAt: at,
  mandate: { strength: 'explicit', policyVersion: 'v', basis: { via: 'listed' }, actor: { source: 'feishu', id: 'ou_alice' }, scope: '' },
  origin: { triggerId: 'e0', triggerIds: ['e0'] }, assignments: [], inputs: [], ...hold ? { hold } : {} })

it('projects a waiting_external hold with its recheck schedule, and a waiting_tickets hold with the tickets it watches', () => {
  const h = host()
  store.tickets.save(base('ext', { at, sinceAt: at, reason: '等上游窗口', kind: 'waiting_external', recheckEveryMs: 7_200_000,
    lastCheckedAt: '2026-12-24T10:00:00.000Z', nextCheckAt: '2026-12-24T12:00:00.000Z' }))
  store.tickets.save(base('wat', { at, sinceAt: at, reason: '等前置单', kind: 'waiting_tickets', watchTickets: ['aaaa1111', 'bbbb2222'],
    wakeAt: '2026-12-24T13:00:00.000Z' }))
  const rows = Object.fromEntries(ticketList(h, 'open', 0, 20).items.map(item => [item.id, item.hold]))
  // 列表行与详情读的是同一份投影：字段逐个露出，缺的键不补空值。
  expect(rows.ext).toEqual({ kind: 'waiting_external', reason: '等上游窗口', watchTickets: [], recheckEveryMs: 7_200_000,
    lastCheckedAt: '2026-12-24T10:00:00.000Z', nextCheckAt: '2026-12-24T12:00:00.000Z' })
  expect(rows.wat).toEqual({ kind: 'waiting_tickets', reason: '等前置单', watchTickets: ['aaaa1111', 'bbbb2222'],
    wakeAt: '2026-12-24T13:00:00.000Z' })
  expect(ticketDetail(h, 'ext')).toMatchObject({ stage: 'idle', action: 'hold', hold: rows.ext })
  expect(ticketDetail(h, 'wat')).toMatchObject({ stage: 'idle', action: 'hold', hold: rows.wat })
})

it('shows no hold once a new Input moves the ticket on, and none for a ticket that was never held', () => {
  const h = host()
  const held = base('ext', { at, sinceAt: at, reason: '等上游窗口', kind: 'waiting_external', nextCheckAt: '2026-12-24T12:00:00.000Z' })
  store.tickets.save(held)
  store.tickets.save(base('plain', undefined))
  expect(ticketList(h, 'open', 0, 20).items.find(item => item.id === 'plain')).not.toHaveProperty('hold')
  store.tickets.save({ ...held, inputs: [{ id: 'i1', kind: 'trigger', triggerId: 'e1', at: '2026-12-24T12:05:00.000Z', human: true }] })
  const moved = ticketList(h, 'open', 0, 20).items.find(item => item.id === 'ext')!
  expect(moved).toMatchObject({ stage: 'working' })
  expect(moved).not.toHaveProperty('hold')
})
