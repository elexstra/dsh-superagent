// @vitest-environment jsdom
// The swarm board block on a Ticket page.
import { expect, it } from 'vitest'
import { en, zh } from '../src/client/locales.ts'
import { all, at, click, mount, remount, text, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()
const openTicket = async () => {
  at({ page: 'execution', id: 't1' })
  await mount()
}

it('shows the swarm board read-only: seats and held tasks, the task states, pending approvals, head/wakes/paused', async () => {
  server.swarm = { ticketId: 't1', head: 'swarm:t1:host:task:9:12', events: 7, wakes: 3, paused: true, seats: [
    { seatId: 'seat-a', role: 'builder', model: 'model-a', state: 'busy', workspace: 'subdir',
      held: { taskId: 't2', title: '改 b', state: 'doing', rev: 'r2', at: 10 } },
    { seatId: 'seat-b', role: 'verifier', model: 'model-b', state: 'idle', workspace: 'worktree' }],
  tasks: { total: 3, counts: [{ state: 'open', count: 1 }, { state: 'doing', count: 1 }, { state: 'need', count: 1 },
    { state: 'done', count: 0 }, { state: 'failed', count: 0 }] },
  approvals: [{ approvalId: 'ap-1', taskId: 't2', seatId: 'seat-a', tier: 'owner', action: '删除用户数据',
    createdAt: '2026-12-19T02:00:00.000Z' }] }
  await openTicket()
  expect(all('.dt-section-title .dt-section-name').map(item => item.textContent)).toContain(zh.swarmBoard)
  expect(all('.dt-lv').map(item => item.textContent)).toEqual(expect.arrayContaining([`${zh.swarmWakes} 3`,
    expect.stringMatching(new RegExp(`^${zh.swarmHead} .*task:9:12$`))]))
  expect(text()).toContain(zh.swarmPaused)
  // One segment per non-empty state, in the board's own state order.
  expect(all('.dt-swarm-bar > span').map(segment => segment.getAttribute('data-state'))).toEqual(['open', 'doing', 'need'])
  expect(all('.dt-swarm-states .dt-tag').map(tag => tag.textContent)).toEqual([`${zh['swarmTask.open']} 1`,
    `${zh['swarmTask.doing']} 1`, `${zh['swarmTask.need']} 1`])
  expect(all('.dt-list .dt-row-title').map(title => title.textContent)).toEqual(expect.arrayContaining(['seat-a主写', 'seat-b复核独立 worktree']))
  expect(text()).toContain('改 b')
  expect(text()).toContain(zh['swarmTask.doing'])
  expect(text()).toContain(zh.swarmNoHeld)
  expect(text()).toContain(zh.swarmApprovals)
  expect(text()).toContain('ap-1 · 删除用户数据')
  expect(text()).toContain(zh['swarmTier.owner'])
  await remount(en)
  expect(text()).toContain(en.swarmBoard)
  expect(text()).toContain(en.swarmPaused)
  expect(text()).toContain(en['swarmTier.owner'])
})

it('leaves the block off a Ticket with no swarm record, still asking the read-only route', async () => {
  await openTicket()
  expect(all('.dt-section-title .dt-section-name').map(item => item.textContent)).not.toContain(zh.swarmBoard)
  expect(server.requests.some(request => request.path === 'tickets/t1/swarm' && request.method === 'GET')).toBe(true)
})
