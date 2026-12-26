/** Session tool registration, role-scoped resource reads, and routing/settings tool contracts. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TICKET_STATES } from '../src/app/cards.ts'
import { builtInBase, builtInParts, defaultPrompts } from '../src/app/prompts.ts'
import { KV } from '../src/kv.ts'
import { RESOURCES } from '../src/app/resources.ts'
import { CliError, Commands } from '../src/infra/commands.ts'
import { IM_WORDS, NOTE_WORDS } from '../src/infra/text.ts'
import { commentTrigger } from '../src/sources/github-trigger.ts'
import type { MaintenanceRsiBatchView } from '../src/app/views/maintenance.ts'
import { CHAT, feishu, startRuntime, type Host } from './fixtures/host.ts'
import { parseNotice } from './fixtures/notices.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })
const words = (count: number) => Array.from({ length: count }, () => 'word').join(' ')
const read = (resource: string, page: { offset?: number; limit?: number } = {}) =>
  h.runTool(h.runtime.masterId, 'orchestrator_read', { resource, ...page })

it('reads the lists, a ticket, a decision, the settings, the prompts and the models as resources', async () => {
  const { ticket, trigger } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.acceptedTicket(feishu('2', '@bot 再修一个'))
  const tickets = await read('tickets', { limit: 1 })
  expect(tickets).toEqual({ items: [expect.objectContaining({ ticket_id: expect.any(String), state: 'working' })], next_offset: 1 })
  expect(await read('tickets', { offset: 1 })).toMatchObject({ items: [expect.objectContaining({ ticket_id: ticket.id })], next_offset: null })
  const triggers = await read('triggers') as { items: { trigger_id: string }[] }
  expect(triggers.items.map(item => item.trigger_id)).toEqual([expect.any(String), trigger.id])
  expect(await read('threads')).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ tickets: [ticket.id] })]) })
  const decisions = await read('decisions') as { items: { decision_id: string; read: string }[] }
  const accepted = expect.objectContaining({ kind: 'accept', ticket_id: ticket.id, trigger_ids: [trigger.id], read: expect.stringMatching(/^decision\//) })
  expect(decisions.items).toContainEqual(accepted)
  expect(await read(decisions.items.at(-1)!.read)).toMatchObject({ kind: 'accept', ticket_id: ticket.id, mandate: { strength: 'explicit' } })
  expect(await read(`ticket/${ticket.id}`)).toMatchObject({ ticket_id: ticket.id, state: 'working', directory: ticket.execution!.directory,
    trigger_id: trigger.id, assignments: { items: [expect.objectContaining({ state: 'running' })] }, assignment: `ticket/${ticket.id}/assignment` })
  // The settings name each block's revision and hold the small blocks; a block reads whole by the name a save takes.
  const settings = await read('settings')
  expect(settings).toMatchObject({ eval: { value: { mode: 'auto' } }, policy: { revision: expect.any(Number), allowed: { feishu: 1, github: 1 }, read: 'settings/policy' },
    pause: { value: { paused: false } }, sources: expect.arrayContaining([expect.objectContaining({ id: 'github', read: 'settings/source:github' })]) })
  expect(JSON.stringify(settings)).not.toContain('ou_alice')
  for (const block of ['policy', 'eval', 'executor', 'pause', 'source:github']) {
    const page = await read(`settings/${block}`) as { text: string }
    expect(JSON.parse(page.text)).toEqual({ block, revision: h.runtime.store.blockRevision(block as 'policy'), value: h.runtime.settings.block(block).value })
  }
  expect(JSON.parse((await read('settings/policy') as { text: string }).text).value.sources.feishu.allowed).toEqual([{ id: 'ou_alice', name: 'Alice' }])
  await expect(read('settings/source:retired')).rejects.toThrow('Unknown settings block')
  const skills = { built_in: ['dsh-superagent-feishu', 'dsh-superagent-github'], team: [] }
  expect(await read('prompts')).toMatchObject({ revision: 0, read: 'prompts/0', skills, items: [expect.objectContaining({ revision: 0 })], next_offset: null })
  const models = [{ id: 'm1', name: 'One' }, { id: 'm2', name: 'Two' }]
  const catalog = { default: { provider: 'p', model: 'm1' }, groups: [{ id: 'p', name: 'Provider', models }], failures: [] }
  Object.assign(h.controller, { modelCatalog: vi.fn(async () => catalog) })
  expect(await read('models')).toMatchObject({ providers: [{ id: 'p', count: 2, read: 'models/p' }], roles: expect.any(Object) })
  expect(await read('models/p', { limit: 1 })).toEqual({ items: [models[0]], next_offset: 1 })
  await expect(read('ticket')).rejects.toThrow('Unknown context resource')
  // A list page holds at most 50 items, the prompt history too.
  const config = h.runtime.prompts.current().config
  for (let revision = 0; revision < 51; revision++) h.runtime.prompts.save({ ...config, scope: `Scope ${revision}.` }, revision, 'panel')
  expect(await read('prompts', { limit: 8000 })).toMatchObject({ items: expect.objectContaining({ length: 50 }), next_offset: 50 })
})

it('lists in prompts the built-in parts whose text changed since the team overrode them, and the built-in parts in prompts/defaults', async () => {
  const read = (resource: string, offset = 0) => h.runTool(h.runtime.masterId, 'orchestrator_read', { resource, offset, limit: 8000 })
  expect(await read('prompts')).not.toHaveProperty('default_changed')
  // An override edited from the built-in text of an earlier version.
  h.runtime.prompts.save({ ...defaultPrompts(), overrides: { 'runtime/dispatch': { text: '## dispatch\nOurs.', base: 'earlier' } } }, 0, 'panel')
  expect(await read('prompts')).toMatchObject({ default_changed: ['runtime/dispatch'] })
  // A text page at a time, which the whole text joins.
  let text = '', offset: number | null = 0
  while (offset !== null) {
    const page = await read('prompts/defaults', offset) as { text: string; next_offset: number | null }
    text += page.text; offset = page.next_offset
  }
  const defaults = JSON.parse(text) as { parts: Record<string, string> }
  expect(defaults.parts).toEqual(Object.fromEntries(Object.entries(builtInParts()).map(([key, part]) => [key, part.text])))
})

it('saves with the prompt save tool an override without its base, refuses a part no version has, and drops a removed one read back', async () => {
  const save = (overrides: Record<string, unknown>) => h.runTool(h.runtime.masterId, 'orchestrator_prompts_save',
    { config: { ...defaultPrompts(), overrides }, baseRevision: h.runtime.prompts.current().revision })
  // A tool failure is normalized at the registration boundary: the reason stays and the next step is appended, the
  // domain code becomes the machine-readable one (`Sessions.run`), so the host log can route on it.
  await expect(save({ constructor: { text: 'x' } })).rejects.toMatchObject({ message: expect.stringMatching(/^Unknown built-in prompt part constructor Next: /), code: 'UNKNOWN_PROMPT_PART' })
  await save({ 'runtime/dispatch': { text: '## dispatch\nOurs.' } })
  const dispatch = { text: '## dispatch\nOurs.', base: builtInBase(builtInParts()['runtime/dispatch'].text) }
  expect(h.runtime.prompts.current().config.overrides).toEqual({ 'runtime/dispatch': dispatch })
  // The saved version overrides a part this version no longer has: saving back the configuration as read drops it.
  const { revision } = h.runtime.prompts.current(), read = { ...defaultPrompts(), overrides: { 'runtime/dispatch': dispatch,
    'runtime/retired': { text: 'Old.', base: 'b' } } }
  h.runtime.store.set(KV.prompts.version(revision + 1), { revision: revision + 1, previousRevision: revision, savedAt: '', source: 'panel', config: read })
  h.runtime.store.set(KV.prompts.revision, revision + 1)
  await h.runTool(h.runtime.masterId, 'orchestrator_prompts_save', { config: read, baseRevision: revision + 1 })
  expect(h.runtime.prompts.current().config.overrides).toEqual({ 'runtime/dispatch': dispatch })
  // The tool describes the overrides once, in its schema.
  const tool = h.tools.get(h.runtime.masterId)!.get('orchestrator_prompts_save') as unknown as { description: string }
  expect(tool.description).not.toContain('overrides')
})

it('keeps the main Session\'s resources from an Executor Session, which lists only its own', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  for (const resource of ['tickets', 'triggers', 'threads', 'decisions', 'settings', 'prompts', 'models']) {
    await expect(h.runTool(sessionId, 'orchestrator_read', { resource })).rejects.toThrow('belongs to the main Session')
  }
  expect(await h.runTool(sessionId, 'orchestrator_read', { resource: `ticket/${ticket.id}` })).toMatchObject({ ticket_id: ticket.id })
  type Registered = { description: string; parameters: { properties: { resource: { description: string } } } }
  const registered = h.tools.get(sessionId)!.get('orchestrator_read') as unknown as Registered
  const offered = registered.description + registered.parameters.properties.resource.description
  for (const { name, executor } of RESOURCES) expect(offered.includes(`${name}:`), name).toBe(!!executor)
  expect(offered).not.toMatch(/preview/i)
})

it('answers every routing tool in one shape: the decision it recorded, why, and the ticket card', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const card = expect.objectContaining({ ticket_id: ticket.id })
  const run = (name: string, args: unknown) => h.runTool(h.runtime.masterId, name, args)
  const route = async (item: Record<string, unknown>) => ((await run('orchestrator_route', { decisions: [item] })).results as unknown[])[0]
  const other = feishu('3', '@bot 顺便看看这个')
  h.runtime.receive(other); await h.runtime.idle()
  expect(await route({ kind: 'attach', ticket_id: ticket.id, trigger_id: other.id })).toEqual({ trigger_id: other.id, kind: 'attach',
    reason: expect.any(String), ticket: card })
  const status = await run('orchestrator_ticket_request_status', { ticket_id: ticket.id })
  expect(status).toEqual({ reason: 'The worker is not waiting; nothing was sent', ticket: card })
  await h.runTool(sessionId, 'orchestrator_report', { state: 'failed', summary: 'The build broke.' })
  expect(await run('orchestrator_ticket_retry', { ticket_id: ticket.id })).toEqual({ reason: 'Started a new assignment', ticket: card })
  const chatter = feishu('4', '@bot 谢谢')
  h.runtime.receive(chatter); await h.runtime.idle()
  expect(await route({ kind: 'ignore', trigger_id: chatter.id, reason: 'thanks' })).toEqual({ trigger_id: chatter.id, kind: 'ignore', decision: 'ignore',
    reason: 'thanks' })
  // A stop needs the person's stop message, which the gate judges; the ticket keeps the reason given.
  await expect(run('orchestrator_route', { decisions: [{ kind: 'stop', ticket_id: ticket.id, reason: 'Not needed after all' }] })).rejects.toThrow()
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toBeUndefined()
  const request = feishu('5', '@bot 不用修了')
  h.runtime.receive(request); await h.runtime.idle()
  const stopped = await route({ kind: 'stop', ticket_id: ticket.id, trigger_id: request.id, reason: 'Not needed after all' }) as { ticket: { state: string } }
  const ended = expect.objectContaining({ by: 'human', reason: 'Not needed after all' })
  expect(stopped).toEqual({ trigger_id: request.id, kind: 'stop', decision: 'stop', reason: 'Not needed after all',
    ticket: expect.objectContaining({ ticket_id: ticket.id, state: 'stopped', ended }) })
  expect(TICKET_STATES).toContain(stopped.ticket.state)
})

it('interrupts a running ticket from the main Session, never from its review, and refuses what it cannot', async () => {
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const run = (args: Record<string, unknown>) => h.runTool(h.runtime.masterId, 'orchestrator_ticket_interrupt', args)
  // 只有主会话有它：review 层的工具面里没有，review 因此中断不了订单。
  expect(h.tools.get(h.runtime.masterId)!.has('orchestrator_ticket_interrupt')).toBe(true)
  expect(h.tools.get(`review-${ticket.id}`)!.has('orchestrator_ticket_interrupt')).toBe(false)
  expect(await run({ ticket_id: ticket.id, reason: '工人绕圈，先停下' })).toMatchObject({ reason: 'Interrupted the running assignment',
    ticket: { ticket_id: ticket.id } })
  const interrupted = h.runtime.store.tickets.get(ticket.id)!
  expect(interrupted.ended).toBeUndefined()
  expect(interrupted.assignments.at(-1)).toMatchObject({ state: 'ended', endedReason: 'interrupted', endedNote: '工人绕圈，先停下' })
  // 没有未结束的 Assignment 可中断。
  await expect(run({ ticket_id: ticket.id })).rejects.toThrow('no unfinished Assignment')
  // 未知单。
  await expect(run({ ticket_id: 'missing' })).rejects.toThrow('Unknown ticket')
  // 人停过的单：拒，且人的 stop 不被推翻。
  const second = await h.acceptedTicket(feishu('2', '@bot 再修一个'))
  h.runtime.engine.stopTicket(second.ticket.id, 'person said stop')
  await expect(run({ ticket_id: second.ticket.id })).rejects.toThrow('Ticket has ended')
  expect(h.runtime.store.tickets.get(second.ticket.id)!.ended).toMatchObject({ by: 'human', outcome: 'stopped' })
})

it('routes several triggers in one call, in order, and answers a refused or failed item without undoing the others', async () => {
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const thanks = feishu('2', '@bot 谢谢'), request = feishu('3', '@bot 另一个问题'), other = feishu('4', '@bot 顺便看看这个'), more = feishu('6', '@bot 还有这个')
  for (const trigger of [thanks, request, other, more]) h.runtime.receive(trigger)
  await h.runtime.idle()
  // One attach fails unexpectedly, as a busy database would.
  const attach = h.runtime.engine.attach.bind(h.runtime.engine)
  vi.spyOn(h.runtime.engine, 'attach').mockImplementation((ticketId, triggerId, note) => {
    if (triggerId === more.id) throw new Error('database is locked')
    return attach(ticketId, triggerId, note)
  })
  const { results } = await h.runTool(h.runtime.masterId, 'orchestrator_route', { decisions: [
    { kind: 'ignore', trigger_id: thanks.id, reason: 'Thanks only.' },
    // A stop without its ticket is refused, alone.
    { kind: 'stop', trigger_id: request.id },
    { kind: 'accept', trigger_id: request.id, title: 'Other', worktree_name: 'fix-other', acknowledgement: '收到。', facts: '无事实断言（纯指令）' },
    { kind: 'attach', trigger_id: other.id, ticket_id: 'no-such-ticket' },
    { kind: 'attach', trigger_id: more.id, ticket_id: ticket.id },
  ] }) as { results: Record<string, unknown>[] }
  expect(results).toEqual([
    { trigger_id: thanks.id, kind: 'ignore', decision: 'ignore', reason: 'Thanks only.' },
    { trigger_id: request.id, kind: 'stop', refused: 'stop needs ticket_id' },
    expect.objectContaining({ trigger_id: request.id, kind: 'accept', decision: 'accept', ticket: expect.objectContaining({ title: 'Other' }) }),
    { trigger_id: other.id, kind: 'attach', refused: 'Unknown ticket' },
    // An unexpected failure recorded nothing, which the item may be sent again for.
    { trigger_id: more.id, kind: 'attach', refused: 'Not recorded: database is locked; retry this item' },
  ])
  expect(h.runtime.store.tickets.list()).toHaveLength(2)
})

it('refuses alone an item that lacks a field its kind needs or breaks a field\'s limit, naming the field, and ignores unused fields', async () => {
  const triggers = ['2', '3', '4', '5', '6'].map(id => feishu(id, `@bot 请求 ${id}`))
  for (const trigger of triggers) h.runtime.receive(trigger)
  await h.runtime.idle()
  const [a, b, c, d, e] = triggers.map(trigger => trigger.id) as [string, string, string, string, string]
  const accept = { kind: 'accept', title: 'Fix', acknowledgement: '收到。', facts: '无事实断言（纯指令）' }
  const { results } = await h.runTool(h.runtime.masterId, 'orchestrator_route', { decisions: [
    { ...accept, trigger_id: a },
    { ...accept, trigger_id: b, worktree_name: 'one-two-three-four-five' },
    { ...accept, trigger_id: c, worktree_name: 'fix-c', note: words(NOTE_WORDS + 1) },
    { ...accept, trigger_id: d, worktree_name: 'fix-d', title: '' },
    // Fields of another kind, null or not, are left unread.
    { kind: 'ignore', trigger_id: e, reason: 'chat', ticket_id: null, title: null, note: null },
  ] }) as { results: Record<string, unknown>[] }
  expect(results).toEqual([
    { trigger_id: a, kind: 'accept', refused: 'accept needs worktree_name' },
    { trigger_id: b, kind: 'accept', refused: expect.stringMatching(/^worktree_name: /) },
    { trigger_id: c, kind: 'accept', refused: expect.stringMatching(new RegExp(`^note: .*${NOTE_WORDS} words`)) },
    { trigger_id: d, kind: 'accept', refused: 'accept needs title' },
    { trigger_id: e, kind: 'ignore', decision: 'ignore', reason: 'chat' },
  ])
  expect(h.runtime.store.tickets.list()).toEqual([])
})

it('refuses an accept with no fact check, and records the one it carries for review', async () => {
  const trigger = feishu('8', '@bot 修一下回归：标题被截断了')
  h.runtime.receive(trigger); await h.runtime.idle()
  const item = { kind: 'accept', trigger_id: trigger.id, title: 'Fix', worktree_name: 'fix-truncation', acknowledgement: '收到。' }
  await expect(h.route(item)).rejects.toThrow('accept needs facts')
  await expect(h.route({ ...item, facts: 'x'.repeat(701) })).rejects.toThrow(/^facts: /)
  expect(h.runtime.store.tickets.list()).toEqual([])
  // What the scope rests on is recorded on the ticket's mandate, and review reads it back with the decision.
  const facts = '标题被截断 → cmd:gh issue view 12 → 一致'
  await h.route({ ...item, facts })
  const ticket = h.runtime.store.tickets.list()[0]!
  expect(ticket.mandate.facts).toBe(facts)
  const details = await h.runTool(h.runtime.masterId, 'orchestrator_read', { resource: `decision/${ticket.decisionId}` }) as
    { mandate?: { facts?: string } }
  expect(details.mandate?.facts).toBe(facts)
})

it('opens one ticket for each separate request a routed message carries, and answers with their ticketIds', async () => {
  const list = feishu('1', '@bot 今天一次性任务清单：\n1. OS:tasks\n2. OS:store\n3. OS:first-clear\n4. 保全派驻:2026-11-16')
  h.runtime.receive(list); await h.runtime.idle()
  const requests = [
    { title: '跑 OS:tasks 活动任务', scope: 'OS:tasks 活动任务', worktree_name: 'os-tasks' },
    { title: '搬空 OS:store 商店', scope: 'OS:store 商店兑换', worktree_name: 'os-store' },
    { title: '过 OS:first-clear 首通', scope: 'OS:first-clear 首通', worktree_name: 'os-first-clear' },
    { title: '跑保全派驻', scope: '保全派驻 2026-11-16', worktree_name: 'security-station' },
  ]
  const sent = vi.spyOn(h.runtime.outbox, 'send')
  const item = { kind: 'accept', trigger_id: list.id, title: requests[0]!.title, worktree_name: requests[0]!.worktree_name,
    acknowledgement: '收到，四项各开一张。', facts: '无事实断言（纯指令）', split: requests }
  const { results } = await h.runTool(h.runtime.masterId, 'orchestrator_route', { decisions: [item] }) as
    { results: { decision?: string; ticket?: { ticket_id: string }; ticketIds?: string[]; reason: string }[] }
  const tickets = h.runtime.store.tickets.list().reverse()
  expect(tickets).toHaveLength(4)
  expect(results[0]!.decision).toBe('accept')
  expect(results[0]!.ticket!.ticket_id).toBe(tickets[0]!.id)
  expect(results[0]!.ticketIds).toEqual(tickets.map(ticket => ticket.id))
  expect(tickets.map(ticket => ticket.title)).toEqual(requests.map(request => request.title))
  for (const [index, ticket] of tickets.entries()) {
    expect(ticket.execution!.name.startsWith(`${requests[index]!.worktree_name}-`), ticket.title).toBe(true)
    expect(ticket.execution!.directory.endsWith(ticket.execution!.name)).toBe(true)
  }
  // The decision names all four tickets; each ticket's mandate keeps its own request's scope; the message's one
  // acknowledgement goes out with the first ticket.
  const decision = h.runtime.store.decisions.get(tickets[0]!.decisionId)!
  expect(decision.ticketIds).toEqual(tickets.map(ticket => ticket.id))
  expect(decision.mandate!.scope).toBe(requests[0]!.scope)
  expect(tickets.map(ticket => ticket.mandate.scope)).toEqual(requests.map(request => request.scope))
  // The review layer reads a ticket's own scope, not the first request's.
  const second = await h.runTool(h.runtime.masterId, 'orchestrator_read', { resource: `ticket/${tickets[1]!.id}` }) as
    { scope?: string; decision_id?: string }
  expect(second.scope).toBe(requests[1]!.scope)
  expect(second.decision_id).toBe(tickets[0]!.decisionId)
  expect(sent.mock.calls.filter(([message]) => message.kind === 'acknowledgement').map(([message]) => message.ticketId)).toEqual([tickets[0]!.id])
  // Deciding the same message again keeps the four tickets and answers with them.
  const again = await h.runTool(h.runtime.masterId, 'orchestrator_route', { decisions: [item] }) as { results: { ticketIds?: string[]; reason: string }[] }
  expect(again.results[0]).toMatchObject({ reason: `Already accepted as ${tickets[0]!.id}; title and acknowledgement unchanged`,
    ticketIds: tickets.map(ticket => ticket.id) })
})

it('opens one ticket for each request an accepted assessment carries', async () => {
  const proposal = feishu('2', '把副标题和按钮文案一起改掉', { mentions: [] })
  h.runtime.receive(proposal); await h.runtime.idle()
  await h.runTool(h.runtime.masterId, 'orchestrator_eval', { trigger_id: proposal.id })
  const { ticket: first } = await h.runTool(h.runtime.masterId, 'orchestrator_eval_decide', { trigger_id: proposal.id, decision: 'accept',
    title: '改副标题', worktree_name: 'subtitle-copy', scope: '副标题文案', reason: 'two copy changes', intent_evidence: '“一起改掉”', facts: '副标题与按钮文案一起改 → trigger:om_2 → 一致',
    acknowledgement: '收到，两项各开一张。',
    rule_assessments: [{ rule_id: 'copy', matched: true, reason: 'copy change' }, { rule_id: 'visual', matched: false, reason: 'not visual' }],
    direction: { implementation_requested: true, target_basis: 'specified', requires_design_decision: false, evidence: 'it names both texts' },
    split: [{ title: '改副标题', scope: '副标题文案', worktree_name: 'subtitle-copy' },
      { title: '改按钮文案', scope: '按钮文案', worktree_name: 'button-copy' }] }) as { ticket: { ticket_id: string } }
  const tickets = h.runtime.store.tickets.list().reverse()
  expect(tickets.map(ticket => ticket.title)).toEqual(['改副标题', '改按钮文案'])
  expect(tickets.map(ticket => ticket.mandate.scope)).toEqual(['副标题文案', '按钮文案'])
  expect(tickets.map(ticket => ticket.execution!.name)).toEqual([expect.stringMatching(/^subtitle-copy-/), expect.stringMatching(/^button-copy-/)])
  const decision = h.runtime.store.decisions.get(h.runtime.store.tickets.get(first.ticket_id)!.decisionId)!
  expect(decision.ticketIds).toEqual(tickets.map(ticket => ticket.id))
  expect(decision.mandate!.scope).toBe('副标题文案')
})

it('shows on a split decision the tickets it opened, and on a one-ticket accept only its ticket_id', async () => {
  const single = feishu('4', '@bot 只做一件小事'), list = feishu('5', '@bot 两件事：甲、乙')
  h.runtime.receive(single); h.runtime.receive(list); await h.runtime.idle()
  const accepted = await h.runTool(h.runtime.masterId, 'orchestrator_route', { decisions: [
    { kind: 'accept', trigger_id: single.id, title: '一件小事', worktree_name: 'small-task', acknowledgement: '收到。', facts: '无事实断言（纯指令）' },
    { kind: 'accept', trigger_id: list.id, title: '甲', worktree_name: 'task-a', acknowledgement: '收到，两件各开一张。', facts: '无事实断言（纯指令）',
      split: [{ title: '甲', scope: '甲', worktree_name: 'task-a' }, { title: '乙', scope: '乙', worktree_name: 'task-b' }] },
  ] }) as { results: { ticket?: { ticket_id: string }; ticketIds?: string[] }[] }
  const one = accepted.results[0]!.ticket!.ticket_id, splitTickets = accepted.results[1]!.ticketIds!
  expect(splitTickets).toHaveLength(2)
  const cards = (await h.runTool(h.runtime.masterId, 'orchestrator_read', { resource: 'decisions' })) as
    { items: Record<string, unknown>[] }
  const decisionOf = (ticketId: string) => h.runtime.store.tickets.get(ticketId)!.decisionId
  const splitCard = cards.items.find(card => card.decision_id === decisionOf(splitTickets[0]!))!
  expect(splitCard.ticket_ids).toEqual(splitTickets)
  const singleCard = cards.items.find(card => card.decision_id === decisionOf(one))!
  expect(singleCard.ticket_id).toBe(one)
  expect(singleCard).not.toHaveProperty('ticket_ids')
  const details = await h.runTool(h.runtime.masterId, 'orchestrator_read', { resource: `decision/${splitCard.decision_id}` }) as
    Record<string, unknown>
  expect(details.ticket_ids).toEqual(splitTickets)
  expect(details.mandate).toMatchObject({ scope: '甲' })
})

it('refuses a split that is not 2–6 complete requests before creating any ticket', async () => {
  const trigger = feishu('3', '@bot 这条消息里是好几件事')
  h.runtime.receive(trigger); await h.runtime.idle()
  const accept = { kind: 'accept', trigger_id: trigger.id, title: '第一项', worktree_name: 'first-item', acknowledgement: '收到。' }
  const entry = { title: '一项', scope: '一项', worktree_name: 'one-item' }
  const seven = Array.from({ length: 7 }, (_, index) => ({ title: `第 ${index} 项`, scope: `第 ${index} 项`, worktree_name: `item-${index}` }))
  const { results } = await h.runTool(h.runtime.masterId, 'orchestrator_route', { decisions: [
    { ...accept, split: [entry] },
    { ...accept, split: seven },
    { ...accept, split: [{ scope: '没有标题', worktree_name: 'no-title' }, entry] },
    { ...accept, split: [{ title: '没有范围', worktree_name: 'no-scope' }, entry] },
    { ...accept, split: [{ title: '没有名字', scope: '没有名字' }, entry] },
  ] }) as { results: { refused?: string }[] }
  for (const result of results) expect(result.refused).toMatch(/^split(\.\d+\.\w+)?: /)
  expect(results[2]!.refused).toContain('split.0.title')
  expect(results[3]!.refused).toContain('split.0.scope')
  expect(results[4]!.refused).toContain('split.0.worktree_name')
  expect(h.runtime.store.tickets.list()).toEqual([])
  expect(h.runtime.store.triggers.disposition(trigger.id)?.decisionId).toBeUndefined()
})

it('decides a candidate\'s batch with its card\'s trigger: a second accept keeps the first, and no other decision contradicts it', async () => {
  await h.runtime.settings.pause(true, 'panel')
  const first = feishu('1', '@bot 首页的标题'), second = feishu('2', '@bot 改成“浏览网页”', { root_id: 'om_1' })
  h.runtime.receive(first); h.runtime.receive(second)
  await h.runtime.settings.pause(false, 'panel')
  await h.runtime.pump(); await h.runtime.idle()
  const accept = { kind: 'accept', worktree_name: 'retitle', acknowledgement: '收到。', facts: '无事实断言（纯指令）' }
  const { results } = await h.runTool(h.runtime.masterId, 'orchestrator_route', { decisions: [
    { ...accept, trigger_id: first.id, title: 'Retitle' },
    { ...accept, trigger_id: second.id, title: 'Another title' },
    { kind: 'ignore', trigger_id: second.id, reason: 'chat' },
  ] }) as { results: { ticket?: { ticket_id: string } }[] }
  const ticketId = results[0]!.ticket!.ticket_id
  expect(results).toEqual([
    expect.objectContaining({ trigger_id: first.id, decision: 'accept' }),
    expect.objectContaining({ trigger_id: second.id, decision: 'accept', reason: `Already accepted as ${ticketId}; title and acknowledgement unchanged` }),
    { trigger_id: second.id, kind: 'ignore', refused: `Decided in this call with ${first.id}, whose Decision took its batch` },
  ])
  expect(h.runtime.store.tickets.get(ticketId)!.title).toBe('Retitle')
})

it('states each routing field\'s limit in its description, which the schema leaves to the item\'s check', () => {
  type Schema = { parameters: { properties: { decisions: { items: { properties: Record<string, { description?: string }> } } } } }
  const fields = (h.tools.get(h.runtime.masterId)!.get('orchestrator_route') as unknown as Schema).parameters.properties.decisions.items.properties
  const limits: Record<string, string[]> = { title: ['200 characters'], worktree_name: ['kebab-case', '32 characters'],
    split: ['2–6 entries', 'worktree_name'],
    acknowledgement: [`${IM_WORDS} words`], facts: ['700 characters', '断言 → 来源 → 结论'], note: [`${NOTE_WORDS} words`, 'Never add implementation instructions'], reason: ['500 characters'] }
  for (const [field, phrases] of Object.entries(limits)) for (const phrase of phrases) expect(fields[field]!.description, field).toContain(phrase)
})

it('stops one follow-up for each ticket it reached, in one call', async () => {
  const one = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const two = await h.acceptedTicket(feishu('3', '@bot 另一件事'))
  // The second ticket follows the first's thread too, so a person's stop there reaches both.
  h.runtime.engine.bindThread(two.ticket.id, { source: 'feishu', id: `${CHAT}:om_1` }, false)
  const stop = feishu('7', '都先停一下', { mentions: [], root_id: 'om_1' })
  h.runtime.receive(stop); await h.runtime.idle()
  const { results } = await h.runTool(h.runtime.masterId, 'orchestrator_route', { decisions: [
    { kind: 'stop', trigger_id: stop.id, ticket_id: one.ticket.id }, { kind: 'stop', trigger_id: stop.id, ticket_id: two.ticket.id }] }) as
    { results: Record<string, unknown>[] }
  expect(results.map(result => result.decision)).toEqual(['stop', 'stop'])
  expect([one, two].map(item => h.runtime.store.tickets.get(item.ticket.id)!.ended?.outcome)).toEqual(['stopped', 'stopped'])
})

it('ignores a proactive candidate from its card beside other decisions, marked so, and leaves accepting one to an assessment', async () => {
  const chat = feishu('2', '中午吃什么', { mentions: [] }), thanks = feishu('3', '@bot 谢谢'), proposal = feishu('4', '把标题改短一点', { mentions: [] })
  for (const trigger of [chat, thanks, proposal]) h.runtime.receive(trigger)
  await h.runtime.pump(); await h.runtime.idle()
  const { results } = await h.runTool(h.runtime.masterId, 'orchestrator_route', { decisions: [
    { kind: 'ignore', trigger_id: chat.id, reason: 'Lunch chat.' },
    { kind: 'ignore', trigger_id: thanks.id, reason: 'Thanks only.' },
    { kind: 'accept', trigger_id: proposal.id, title: 'Shorter title', worktree_name: 'short-title', acknowledgement: '收到。', facts: '无事实断言（纯指令）' },
  ] }) as { results: Record<string, unknown>[] }
  expect(results).toEqual([
    { trigger_id: chat.id, kind: 'ignore', decision: 'ignore', reason: 'Ignored from its card, without a rule assessment; Lunch chat.' },
    { trigger_id: thanks.id, kind: 'ignore', decision: 'ignore', reason: 'Thanks only.' },
    { trigger_id: proposal.id, kind: 'accept', refused: expect.stringContaining('assess proactive candidates with orchestrator_eval') },
  ])
})

it('returns where a reply stands: sent, or still pending while its conversation cannot receive it yet', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done.' })
  const reply = (text: string) => h.runTool(h.runtime.masterId, 'orchestrator_reply', { ticket_id: ticket.id, purpose: 'result', text })
  expect(await reply('修好了。')).toEqual({ status: 'sent' })
  vi.mocked(Commands.prototype.lark).mockRejectedValue(new CliError('the message was withdrawn', 230011))
  // A conversation that can no longer receive the message no longer drops it (outbox.ts): the receipt stays pending and the
  // reply effect retries, so a later reply conversation can still take it.
  expect(await reply('修好了，请看 PR。')).toEqual({ status: 'pending' })
})

it('checks an acknowledgement against the IM word limit, not a character count', async () => {
  const trigger = feishu('1', '@bot 修一下回归')
  h.runtime.receive(trigger); await h.runtime.idle()
  const accept = (acknowledgement: string) => h.route({ kind: 'accept', trigger_id: trigger.id, title: 'Fix', worktree_name: 'fix-regression', acknowledgement, facts: '无事实断言（纯指令）' })
  await expect(accept(words(IM_WORDS + 1))).rejects.toThrow(`at most ${IM_WORDS} words`)
  expect(await accept(words(IM_WORDS))).toMatchObject({ decision: 'accept', ticket: { title: 'Fix' } })
})

it('saves a settings block by name, a Source\'s block with the Source\'s id', async () => {
  const save = (args: Record<string, unknown>) => h.runTool(h.runtime.masterId, 'orchestrator_settings_save', args)
  const github = { config: h.runtime.store.settings().sources.github!.config, revision: h.runtime.store.blockRevision('source:github') }
  const off = { enabled: false, config: github.config }
  await expect(save({ block: 'source', value: off, revision: github.revision })).rejects.toThrow('source names the Source')
  await expect(save({ block: 'source:github', value: off, revision: github.revision })).rejects.toThrow()
  expect(await save({ block: 'source', source: 'github', value: off, revision: github.revision })).toMatchObject({ saved: true })
  expect(h.runtime.store.settings().sources.github?.enabled).toBe(false)
  expect(await save({ block: 'pause', value: { paused: true }, revision: 0 })).toEqual({ paused: true })
})

it('previews a prompt configuration without saving it, and saves one only against the revision it edits', async () => {
  const save = (args: Record<string, unknown>) => h.runTool(h.runtime.masterId, 'orchestrator_prompts_save', args)
  const config = { ...h.runtime.prompts.current().config, scope: 'Finish what was asked.' }
  const preview = await save({ config, preview: true }) as { previews: { role: string; read: string }[] }
  expect(preview.previews.map(item => item.role)).toEqual(['orchestrator', 'worker'])
  let text = '', offset: number | null = 0
  while (offset !== null) {
    const page = await read(preview.previews[1]!.read, { offset, limit: 8000 }) as { text: string; next_offset: number | null }
    text += page.text; offset = page.next_offset
  }
  expect(text).toContain('## Ticket scope\nFinish what was asked.')
  expect(h.runtime.prompts.current().revision).toBe(0)
  await expect(save({ config })).rejects.toThrow('baseRevision')
  expect(await save({ config, baseRevision: 0 })).toMatchObject({ revision: 1 })
})

it('releases the tools it registered for a Session once its agent is disposed, and leaves the other Sessions\' tools', async () => {
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const worker = `worker-${ticket.id}`
  expect(h.tools.get(worker)!.size).toBeGreaterThan(0)
  h.ctx.emit('agent/disposed', { agent: h.agents.get(worker) } as never)
  expect([h.tools.get(worker)!.size, h.tools.get(h.runtime.masterId)!.size > 0]).toEqual([0, true])
  // Releasing again, as at shutdown, finds nothing left of it.
  h.ctx.emit('agent/disposed', { agent: h.agents.get(worker) } as never)
  expect(h.tools.get(worker)!.size).toBe(0)
})

it('reads a thread by the key cards show: its label, tickets, latest decisions and triggers, newest first, also for its own worker', async () => {
  const { ticket, trigger, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const key = `feishu:${CHAT}:om_1`
  const threads = await read('threads') as { items: { thread: string; label: string; read: string }[] }
  expect(threads.items[0]).toMatchObject({ thread: key, label: '@bot 修一下回归', read: `thread/${key}` })
  const thread = await read(`thread/${key}`)
  expect(thread).toMatchObject({ thread: key, label: '@bot 修一下回归', tickets: [expect.objectContaining({ ticket_id: ticket.id })],
    decisions: [expect.objectContaining({ kind: 'accept', ticket_id: ticket.id })], items: [expect.objectContaining({ trigger_id: trigger.id, read: `trigger/${trigger.id}` })],
    next_offset: null })
  expect(await h.runTool(sessionId, 'orchestrator_read', { resource: `thread/${key}` })).toMatchObject({ thread: key })
  const elsewhere = feishu('5', '@bot 别的事', { chat_id: 'oc_other' })
  h.runtime.store.triggers.save(elsewhere)
  h.runtime.store.threads.save({ key: `feishu:oc_other:om_5`, ref: { source: 'feishu', id: 'oc_other:om_5' }, createdAt: '', subscriptions: [], correlated: [], pending: [], meta: {} })
  await expect(h.runTool(sessionId, 'orchestrator_read', { resource: 'thread/feishu:oc_other:om_5' }))
    .rejects.toThrow('Unknown or inaccessible thread Next: Read thread/<key> for a thread this ticket subscribes to or follows')
})

it('points a worker at the prompt revisions it may read when one is unknown', async () => {
  const { sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  // prompts/defaults is the main Session's; a worker is pointed at its own revision instead.
  await expect(h.runTool(sessionId, 'orchestrator_read', { resource: 'prompts/defaults' }))
    .rejects.toThrow('Unknown or inaccessible prompt version Next: Read prompts/current for the revision this Session runs')
})

it('reads a ticket with the ids it is tied to, its reports by assignment, and its assignments and inputs a page at a time, each by the name its line gives or by its id', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const stored = h.runtime.store.tickets.get(ticket.id)!
  const at = (n: number) => `2026-10-05T00:${String(n).padStart(2, '0')}:00.000Z`
  const report = (n: number) => ({ state: 'progress' as const, summary: `Report ${n}: ${'checked the config and the build. '.repeat(46)}`.slice(0, 1500), at: at(n) })
  const assignments = [1, 2, 3, 4, 5, 6, 7].map(n => ({ ...stored.assignments[0]!, id: `a${n}`, state: n < 7 ? 'ended' as const : 'running' as const, report: report(n), createdAt: at(n) }))
  const inputs = Array.from({ length: 24 }, (_, n) => n === 23 ? { id: 'text:long', kind: 'text' as const, text: `Note: ${'check the margin on mobile as well. '.repeat(4)}`, at: at(n) }
    : n % 2 ? { id: `text:${n}`, kind: 'text' as const, text: `Note ${n}: check the margin.`, at: at(n) }
    : { id: `trigger:${n}`, kind: 'trigger' as const, triggerId: `trigger-${n}`, at: at(n) })
  h.runtime.store.tickets.save({ ...stored, assignments, inputs: [...stored.inputs, ...inputs] })
  type Page = { items: { read?: string; report: { read: string } }[]; next_resource?: string; next_offset?: number }
  const details = await read(`ticket/${ticket.id}`) as { inputs: Page; assignments: Page }
  expect(details).toMatchObject({ trigger_id: ticket.origin.triggerId, decision_id: ticket.decisionId, threads: [{ thread: `feishu:${CHAT}:om_1` }],
    inputs: { next_resource: `ticket/${ticket.id}/inputs`, next_offset: 10 }, assignments: { next_resource: `ticket/${ticket.id}/assignments`, next_offset: 3 } })
  expect([details.inputs.items.length, details.assignments.items.length]).toEqual([10, 3])
  // The earlier assignments read on, so a worker reaches every report it continues from.
  const earlier = await read(details.assignments.next_resource!, { offset: details.assignments.next_offset! }) as Page
  expect([earlier.items.map(item => (item as { id?: string }).id), earlier.next_offset]).toEqual([['a4', 'a3', 'a2'], 6])
  expect(await read(details.assignments.next_resource!, { offset: 6 })).toEqual({ next_offset: null,
    items: [expect.objectContaining({ id: 'a1', report: expect.objectContaining({ read: `ticket/${ticket.id}/report/a1` }) })] })
  expect(await h.runTool(sessionId, 'orchestrator_read', { resource: `ticket/${ticket.id}/report/a1` })).toMatchObject({ text: report(1).summary })
  expect(JSON.stringify(details).length).toBeLessThan(3000)
  const page = await read(details.inputs.items[0]!.read!) as { text: string }
  expect(page.text).toContain('check the margin on mobile as well.')
  // An Input also reads by the id it has on the ticket.
  expect(await read(`ticket/${ticket.id}/input/text:long`)).toMatchObject({ text: page.text })
  // The dispatch's authorization instruction is one more Input after the 24 above, so the last page holds five.
  expect(await read(`ticket/${ticket.id}/inputs`, { offset: 20 })).toMatchObject({ items: expect.objectContaining({ length: 5 }), next_offset: null })
  expect(await read(details.assignments.items[0]!.report.read)).toMatchObject({ text: report(7).summary.slice(0, 4000) })
  h.persisted.set(`worker-${ticket.id}`, [{ type: 'assistant/message', data: { message: { role: 'assistant',
    content: [{ type: 'text', text: `I fixed the margin. ${'Details. '.repeat(20)}` }] } } }])
  const transcript = JSON.parse((await read(`ticket/${ticket.id}/transcript`) as { text: string }).text) as { preview: string; read: string }
  expect(transcript).toMatchObject({ preview: expect.stringMatching(/^I fixed the margin\./), read: `ticket/${ticket.id}/message/0` })
  expect(transcript.preview.length).toBeLessThanOrEqual(80)
})

it('reads a trigger once with the message it replies to and the messages around it on its thread, without the CI runs', async () => {
  const at = (minute: number) => `2026-10-06T00:0${minute}:00.000Z`
  const message = (id: string, minute: number, overrides: Record<string, unknown> = {}) => ({ ...feishu(id, `message ${id}`, { root_id: 'om_root', ...overrides }), at: at(minute) })
  const ci = (id: string, minute: number) => ({ ...message(id, minute), source: 'github', human: false, text: '{"check":"build"}', meta: { ci: true } })
  const asked = message('asked', 1), replying = message('reply', 3, { parent_id: 'om_asked' })
  for (const item of [message('root', 0, { root_id: undefined }), asked, ci('ci-1', 2), replying, ci('ci-2', 4), message('later', 5)]) h.runtime.store.triggers.save(item)
  const page = await read(`trigger/${replying.id}`)
  expect(page).toMatchObject({ trigger_id: replying.id, replied_to: { trigger_id: asked.id, read: `trigger/${asked.id}` },
    around: { before: { trigger_id: asked.id }, after: { trigger_id: feishu('later', '').id } }, text: 'message reply' })
  // The page holds the text once, and no pointer to itself.
  expect(page).not.toHaveProperty('preview')
  expect(page).not.toHaveProperty('read')
})

const relaysOf = (kind: string) => h.relays(h.runtime.masterId).filter(item => item.kind === kind)
const notices = () => h.agents.get(h.runtime.masterId)!.inject.mock.calls
  .map(([message]) => message.content.map(block => block.type === 'text' ? block.text : '').join(''))

it('shows a candidate with its thread\'s tickets open first, the tickets it reached, those its text names, and a short next step', async () => {
  const first = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const a = first.ticket
  // A message on its thread no longer reaches its worker by itself: the main Session attaches it first, and the worker hands
  // back what is not its own work; the attached ticket still shows as the ticket the message reached.
  const handBack = async (id: string) => {
    await h.route({ kind: 'attach', ticket_id: a.id, trigger_id: id })
    await h.runTool(first.sessionId, 'orchestrator_trigger_handback', { trigger_id: id, reason: 'Another change.' })
    await h.runtime.pump(); await h.runtime.idle()
  }
  const second = feishu('2', '@bot 另一个问题', { root_id: 'om_1' })
  h.runtime.receive(second); await h.runtime.idle()
  await handBack(second.id)
  const b = (await h.route({ kind: 'accept', trigger_id: second.id, title: 'Other', worktree_name: 'fix-other', acknowledgement: '收到。', facts: '无事实断言（纯指令）' })).ticket as
    { ticket_id: string }
  h.runtime.engine.stopTicket(b.ticket_id)
  // A follow-up is the ticket's once the main Session attaches it; handed back, its candidate shows where it went.
  const more = feishu('3', '@bot 还有按钮', { root_id: 'om_1' })
  h.runtime.receive(more); await h.runtime.idle()
  await handBack(more.id)
  const followup = relaysOf('candidate').at(-1)!
  expect((followup.related_tickets as { ticket_id: string }[]).map(card => card.ticket_id)).toEqual([a.id, b.ticket_id])
  expect(followup).toMatchObject({ tickets_total: 2, delivered_to: [a.id], thread: `feishu:${CHAT}:om_1` })
  expect(String(followup.next_action).length).toBeLessThanOrEqual(100)
  // A message elsewhere that names a pull request reads the tickets that follow it.
  const thread = { key: 'github:123', ref: { source: 'github', id: '123' }, createdAt: '', subscriptions: [a.id], correlated: [], pending: [], meta: {} }
  h.runtime.store.threads.save(thread)
  h.runtime.receive(feishu('4', '@bot 看看 #123 的进展')); await h.runtime.idle()
  expect(relaysOf('candidate').at(-1)).toMatchObject({ related_tickets: [], tickets_total: 0, referenced_tickets: [{ ticket_id: a.id }] })
})

it('marks a blocked review round for the orchestrator, and keeps a ready report inside the ticket chain', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  // 2026-11-16 主人定稿：worker 的提问先交 review（ticket.question），不直接 relay 主会话，也不直接设 attention。
  await h.runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'Needs a decision.', human_action: 'Desktop too?' })
  await h.runtime.idle()
  expect(relaysOf('worker_attention')).toEqual([])
  expect(h.runtime.store.tickets.get(ticket.id)!.attention).toBeUndefined()
  // 2026-12-20：review 决定不了时只标 blocked 回传 orchestrator，不再替订单设 attention 或转等人工。
  expect(await h.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: false, question: 'Desktop too?',
    attention_check: 'cmd:gh api /rate → 200 OK → 仍在' }))
    .toMatchObject({ ticket_id: ticket.id })
  await h.runtime.idle()
  expect(h.runtime.store.tickets.get(ticket.id)!.attention).toBeUndefined()
  expect(h.runtime.store.tickets.get(ticket.id)!.reviewState).toMatchObject({ state: 'blocked', summary: 'Desktop too?' })
  expect(h.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === h.runtime.masterId)
    .some(call => call.text.includes('review 报 blocked'))).toBe(true)
  // orchestrator 决定转人工：reply 把 review 的问题逐字落成 attention 并投递，自己不再收到 attention 的转达通知。
  expect(relaysOf('worker_attention')).toEqual([])
  await expect(h.runTool(h.runtime.masterId, 'orchestrator_reply', { ticket_id: ticket.id, purpose: 'attention',
    human_action: 'Desktop too? (改过)', text: '桌面端也改吗？' })).rejects.toThrow(/Attention relays only/)
  expect(h.runtime.store.tickets.get(ticket.id)!.attention).toBeUndefined()
  expect(await h.runTool(h.runtime.masterId, 'orchestrator_reply', { ticket_id: ticket.id, purpose: 'attention',
    human_action: 'Desktop too?', text: '桌面端也改吗？' })).toEqual({ status: 'sent' })
  expect(h.runtime.store.tickets.get(ticket.id)!.attention).toMatchObject({ question: 'Desktop too?' })
  expect(relaysOf('worker_attention')).toEqual([])
  const summary = 'Done. ' + 'Evidence. '.repeat(100)
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary })
  await h.runtime.idle()
  // A status report stays inside the ticket chain (notices.ts): the main Session gets no worker_report relay, and the ready
  // report leaves the ticket open for its review layer rather than ending it.
  expect(relaysOf('worker_report')).toEqual([])
  const reported = h.runtime.store.tickets.get(ticket.id)!
  expect(reported.assignments.at(-1)!.report).toMatchObject({ state: 'ready', summary })
  expect(reported.ended).toBeUndefined()
  // The review's pass is only a pre-close now: the orchestrator closes it, and the main Session hears only that decision.
  h.deliveries.mockClear()
  h.agents.get(h.runtime.masterId)!.inject.mockClear()
  expect(await h.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: true })).toMatchObject({ pending_close: true })
  expect(h.runtime.store.tickets.get(ticket.id)!.pendingClose).toMatchObject({ by: 'review' })
  await h.runtime.idle()
  // 没有 follow-up 就没有待核查的建单需求（2026-12-07）：除待关单决策外，主会话这一轮什么也不收，状态通报仍不进这条链。
  const masterCalls = h.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === h.runtime.masterId)
  expect(masterCalls.map(call => call.text).filter(text => !text.includes('待你正式关单'))).toEqual([])
  expect(h.agents.get(h.runtime.masterId)!.inject.mock.calls).toEqual([])
})

it('records which Session submitted a pre-close: the review layer or the main Session', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'done' })
  await h.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: true })
  expect(h.runtime.store.tickets.get(ticket.id)!.pendingClose).toMatchObject({ by: 'review' })
  // 退回续收尾后由主会话交卷：来源记 orchestrator，不是 review。
  await h.runTool(h.runtime.masterId, 'orchestrator_authorize', { ticket_id: ticket.id, instruction: '补收尾', to_review: true })
  await h.runTool(h.runtime.masterId, 'orchestrator_review_result', { ticket_id: ticket.id, passed: true })
  expect(h.runtime.store.tickets.get(ticket.id)!.pendingClose).toMatchObject({ by: 'orchestrator' })
})

it('refuses a question for a person without a real-time attention check, at the tool schema and through the engine', async () => {
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const review = `review-${ticket.id}`
  const args = (extra: Record<string, unknown>) => ({ ticket_id: ticket.id, passed: false, ...extra })
  const ask = (extra: Record<string, unknown>) => h.runTool(review, 'orchestrator_review_result', args(extra))
  // 工具 schema 先拦（工单 53888c1c）：提问没带 attention_check、结论不是 → 仍在/→ 无阻塞、只带 check 没有 question 都过不了。
  await expect(ask({ question: 'Desktop too?' })).rejects.toThrow('needs attention_check')
  await expect(ask({ question: 'Desktop too?', attention_check: 'cmd:gh api /rate → 403 → 已解除' })).rejects.toThrow('no longer holds')
  await expect(ask({ question: 'Desktop too?', attention_check: 'cmd:gh api /rate → 403' })).rejects.toThrow('must end with')
  await expect(ask({ attention_check: 'cmd:gh api /rate → 403 → 仍在' })).rejects.toThrow('refused without question')
  expect(h.runtime.store.tickets.get(ticket.id)!.attention).toBeUndefined()
  // 合法的一条通过并标 blocked：断言 → 一手来源 → 结论，最后一行结论是 → 仍在。2026-12-20：review 不再落 attention，
  // 只把这一轮的状态与一手依据记下来，交 orchestrator 决定是否转人工。
  expect(await ask({ question: 'Desktop too?', attention_check: 'cmd:gh api /rate → 403 → 仍在' })).toMatchObject({ ticket_id: ticket.id })
  const marked = h.runtime.store.tickets.get(ticket.id)!
  expect(marked.attention).toBeUndefined()
  expect(marked.reviewState).toMatchObject({ state: 'blocked', summary: 'Desktop too?', check: 'cmd:gh api /rate → 403 → 仍在' })
  // 引擎这一层同样拒（来自别处的调用不必经工具 schema），拒了不改已落的标记。
  expect(() => h.runtime.engine.reviewResult(ticket.id, false, undefined, undefined, 'Which size?')).toThrow('attention_check')
  expect(() => h.runtime.engine.reviewResult(ticket.id, false, undefined, undefined, 'Which size?', 'cmd:gh api /rate → 403 → 已解除'))
    .toThrow('must not be handed to a person')
  expect(h.runtime.store.tickets.get(ticket.id)!.reviewState).toMatchObject({ summary: 'Desktop too?', check: 'cmd:gh api /rate → 403 → 仍在' })
})

it('tells the main Session of the settings, prompts, requeues and unsubscriptions others made, never of its own', async () => {
  const save = (args: Record<string, unknown>) => h.runTool(h.runtime.masterId, 'orchestrator_settings_save', args)
  const evaluation = h.runtime.store.settings().eval
  await h.runtime.settings.save('eval', { ...evaluation, mode: 'observe' }, h.runtime.store.blockRevision('eval'), 'panel')
  await h.runtime.idle()
  expect(notices().at(-1)).toContain('settings_saved：eval')
  expect(notices().at(-1)).toContain('eval.mode')
  const before = notices().length
  expect(await save({ block: 'eval', value: { ...evaluation, mode: 'auto' }, revision: h.runtime.store.blockRevision('eval') })).not.toHaveProperty('context_delivery')
  const config = { ...h.runtime.prompts.current().config, scope: 'Finish what was asked.' }
  expect(await h.runTool(h.runtime.masterId, 'orchestrator_prompts_save', { config, baseRevision: 0 })).not.toHaveProperty('context_delivery')
  await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const thanks = feishu('5', '@bot 谢谢')
  h.runtime.receive(thanks); await h.runtime.idle()
  await h.route({ kind: 'ignore', trigger_id: thanks.id, reason: 'thanks' })
  expect(await h.runTool(h.runtime.masterId, 'orchestrator_trigger_requeue', { trigger_id: thanks.id })).toEqual({ queued: true })
  expect(await h.runTool(h.runtime.masterId, 'orchestrator_thread_unsubscribe', { thread: `feishu:${CHAT}:om_1` })).toEqual({ removed: true, thread: `feishu:${CHAT}:om_1` })
  await h.runtime.idle()
  // 建票与结束都不再是主会话的通知（notices.ts）：这一段里主会话收到 0 条通知。
  expect(notices().slice(before)).toEqual([])
})

it('answers a policy sync with the counts and what changed, not the whole list', async () => {
  vi.mocked(Commands.prototype.lark).mockResolvedValue({ users: [{ member_id: 'ou_alice', name: 'Alice' }, { member_id: 'ou_bob', name: 'Bob' }], has_more: false })
  expect(await h.runTool(h.runtime.masterId, 'orchestrator_policy_sync', { source: 'feishu' })).toEqual({ source: 'feishu', allowed: 2, added: ['Bob'], removed: [] })
})

it('shows an Executor Session no id it cannot read: no Decision, no other ticket, no Trigger its ticket did not reach', async () => {
  const { ticket, trigger, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const another = feishu('2', '@bot 再修一个', { root_id: 'om_1' })
  h.runtime.receive(another); await h.runtime.idle()
  // The message needs an explicit attach to reach this ticket at all, which is what lets its worker hand it back.
  await h.route({ kind: 'attach', ticket_id: ticket.id, trigger_id: another.id })
  await h.runTool(sessionId, 'orchestrator_trigger_handback', { trigger_id: another.id, reason: 'Another fix.' })
  const other = await h.acceptedTicket(another)
  const worker = (resource: string) => h.runTool(sessionId, 'orchestrator_read', { resource })
  const thread = await worker(`thread/feishu:${CHAT}:om_1`)
  expect(thread).not.toHaveProperty('tickets')
  expect(thread).not.toHaveProperty('decisions')
  for (const page of [thread, await worker(`ticket/${ticket.id}`), await worker(`trigger/${trigger.id}`)]) {
    const shown = JSON.stringify(page)
    expect(shown).not.toContain(ticket.decisionId)
    expect(shown).not.toContain(other.ticket.id)
  }
  expect(await read(`thread/feishu:${CHAT}:om_1`)).toMatchObject({ tickets: expect.arrayContaining([expect.objectContaining({ ticket_id: other.ticket.id })]),
    decisions: expect.arrayContaining([expect.objectContaining({ decision_id: ticket.decisionId })]) })
  expect(await read(`ticket/${ticket.id}`)).toMatchObject({ decision_id: ticket.decisionId })
})

it('marks the threads a worker follows for context apart from those a Source bound its ticket to', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  h.runtime.engine.bindThread(ticket.id, { source: 'github', id: '12' }, true)
  await h.runTool(sessionId, 'orchestrator_thread_follow', { thread: 'github:9', reason: 'The Issue it fixes.' })
  const { threads } = await read(`ticket/${ticket.id}`) as { threads: { thread: string }[] }
  expect(threads).toEqual(expect.arrayContaining([{ thread: `feishu:${CHAT}:om_1` }, { thread: 'github:12', bound: true }, { thread: 'github:9', context: true }]))
  expect(threads).toHaveLength(3)
})

it('refuses an empty thread key at the schema, naming the tool and the field', async () => {
  const { sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const call = h.runTool(sessionId, 'orchestrator_thread_follow', { thread: '', reason: 'The Issue it fixes.' })
  await expect(call).rejects.toMatchObject({ name: 'ToolArgsError', code: 'INVALID_ARGS' })
  await expect(call).rejects.toThrow(/orchestrator_thread_follow: thread/)
})

it('gives a worker the other messages of the request its ticket was accepted from, in its first message and on its ticket', async () => {
  // Pause while receiving two messages so they are evaluated as a single batch.
  await h.runtime.settings.pause(true, 'panel')
  const first = feishu('1', '@bot 首页的标题'), second = feishu('2', '@bot 改成“浏览网页”', { root_id: 'om_1' })
  await h.runtime.receive(first); await h.runtime.receive(second)
  await h.runtime.settings.pause(false, 'panel')
  await h.runtime.pump(); await h.runtime.idle()
  const accepted = await h.route({ kind: 'accept', trigger_id: second.id, title: 'Retitle', worktree_name: 'retitle', acknowledgement: '收到。', facts: '无事实断言（纯指令）' })
  await h.runtime.idle()
  const ticket = h.runtime.store.tickets.get((accepted.ticket as { ticket_id: string }).ticket_id)!
  const other = ticket.origin.triggerIds.find(id => id !== ticket.origin.triggerId)!
  expect(ticket.origin.triggerIds).toHaveLength(2)
  // The review layer dispatches the ticket; the worker's first message carries the rest of the batch the ticket was accepted from.
  await h.dispatch(ticket.id)
  // Its first message is the launch one, in the plain text every delivery is written in; the dispatch's authorization
  // instruction reaches the worker after it as plain text too.
  const launch = h.deliveries.mock.calls.map(([call]) => call).find(call => call.sessionId === `worker-${ticket.id}` && call.text.includes('ticket_id：'))!
  const message = parseNotice(launch.text)
  expect(message.batch).toEqual([expect.objectContaining({ trigger_id: other, preview: expect.any(String), read: `trigger/${other}` })])
  const page = await h.runTool(`worker-${ticket.id}`, 'orchestrator_read', { resource: `ticket/${ticket.id}` })
  expect(page).toMatchObject({ batch: [{ trigger_id: other, read: `trigger/${other}` }] })
  expect(await h.runTool(`worker-${ticket.id}`, 'orchestrator_read', { resource: `trigger/${other}` })).toMatchObject({ trigger_id: other })
})

it('records the execution oracle a ready report of file work carries, and shows it to review', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const report = (args: Record<string, unknown>) => h.runTool(sessionId, 'orchestrator_report', args)
  // A ready report that says it touched code or files must carry the command and its actual output; without it nothing is recorded.
  await expect(report({ state: 'ready', summary: '修好了', changed_files: true })).rejects.toThrow('verification')
  expect(h.runtime.store.tickets.get(ticket.id)!.assignments.at(-1)!.report).toBeUndefined()
  await report({ state: 'ready', summary: '修好了', changed_files: true,
    verification: { command: 'pnpm exec vitest run tests/a.spec.ts', output: 'Tests 3 passed' } })
  const result = await h.runTool(sessionId, 'orchestrator_read', { resource: `ticket/${ticket.id}/result`, offset: 0 }) as { text: string }
  expect(result.text).toContain('命令：pnpm exec vitest run tests/a.spec.ts')
  expect(result.text).toContain('Tests 3 passed')
  const reportPage = await h.runTool(sessionId, 'orchestrator_read',
    { resource: `ticket/${ticket.id}/report/${h.runtime.store.tickets.get(ticket.id)!.assignments.at(-1)!.id}`, offset: 0 }) as { text: string }
  expect(reportPage.text).toContain('Tests 3 passed')
})

it('lets a ready report say it touched no code or files instead of naming an oracle', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: '只回答了问题，没有改文件', changed_files: false })
  const result = await h.runTool(sessionId, 'orchestrator_read', { resource: `ticket/${ticket.id}/result`, offset: 0 }) as { text: string }
  expect(result.text).toContain('没动代码或文件')
})

it('reports and binds a PR in the repository its ticket came from, not the anchor repository', async () => {
  const trigger = commentTrigger({ id: 1, body: '@agent-bot please fix', user: { login: 'alice', type: 'User' },
    html_url: 'https://github.com/acme/gadgets/issues/70#issuecomment-1', created_at: '2026-09-09T00:00:00Z', updated_at: '2026-09-09T00:00:00Z' },
  { repository: 'acme/gadgets', number: 70, isPr: false }, 'conversation', 'agent-bot')
  const { ticket, sessionId } = await h.acceptedTicket(trigger)
  const reads: string[] = []
  vi.mocked(Commands.prototype.gh).mockImplementation(async args => {
    reads.push(args[1] ?? '')
    if (args[1] === 'repos/acme/gadgets/pulls/9') return { number: 9, title: 'Gadget fix', state: 'open',
      body: '## Related\n\n- https://github.com/acme/gadgets/issues/1',
      html_url: 'https://github.com/acme/gadgets/pull/9', user: { login: 'agent-bot' },
      head: { sha: 'abc', ref: `agent/${ticket.execution!.name}`, repo: { full_name: 'acme/gadgets' } } }
    if (args[1] === 'repos/acme/widgets/pulls/9') return { number: 9, title: 'Widget fix', state: 'open',
      html_url: 'https://github.com/acme/widgets/pull/9', user: { login: 'carol' },
      head: { sha: 'def', ref: 'fix', repo: { full_name: 'acme/widgets' } } }
    return { default_branch: 'master', permissions: { push: true } }
  })
  expect(await h.runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'pr open', pr_number: 9 })).toMatchObject({ reported: true })
  expect(reads).toContain('repos/acme/gadgets/pulls/9')
  expect(reads).not.toContain('repos/acme/widgets/pulls/9')
  expect(h.runtime.store.tickets.get(ticket.id)!.follows).toEqual([{ thread: 'github:acme/gadgets#9', own: true }])
  expect(h.runtime.store.threads.get('github:acme/gadgets#9')?.subscriptions).toEqual([ticket.id])
})

/** An RSI assessment waiting for the front hall, as the maintenance loop stores it. */
const pendingRsi = (batchId: string, fingerprints: string[] = ['probe:one']): MaintenanceRsiBatchView => ({
  batchId, seq: 1, at: '2026-12-20T05:33:07.166Z', status: 'pending_main_review', sheetIds: [], baselineMetrics: {}, expectedDelta: '下降', risk: 'high',
  paths: fingerprints.map(fingerprint => ({ fingerprint, area: 'config', symptom: `${fingerprint} 症状`, evidence: `${fingerprint} 证据`,
    suggestedPath: 'src/policy.ts', severity: 'mismatch', occurrences: 1, sheets: [], risk: 'high' })),
})

it('writes the front hall RSI verdict only through Maintenance.reviewAssessment', async () => {
  h.runtime.store.maintenance.rsiBatches.save(pendingRsi('rsi-tools-1', ['probe:one', 'probe:two']))
  expect(h.tools.get(h.runtime.masterId)!.has('orchestrator_rsi_review')).toBe(true)
  const review = vi.spyOn(h.runtime.maintenance, 'reviewAssessment')
  const result = await h.runTool(h.runtime.masterId, 'orchestrator_rsi_review',
    { assessment_id: 'rsi-tools-1', verdict: 'rejected', anchor: 'msg-9', reason: '证据过期' }) as { assessment: MaintenanceRsiBatchView }
  // The tool only shapes the request: one call into the maintenance service, no second state machine.
  expect(review).toHaveBeenCalledTimes(1)
  expect(review).toHaveBeenCalledWith('rsi-tools-1', { verdict: 'rejected', anchor: 'msg-9', reason: '证据过期' })
  expect(result.assessment).toMatchObject({ batchId: 'rsi-tools-1', status: 'rejected', review: { verdict: 'rejected', anchor: 'msg-9' } })
  expect(h.runtime.store.maintenance.rsiBatches.get('rsi-tools-1')).toMatchObject({ status: 'rejected', review: { verdict: 'rejected' } })
  // Every rejected path is cooling down.
  for (const fingerprint of ['probe:one', 'probe:two']) expect(h.runtime.store.get(KV.maintenance.proposalCooldown(fingerprint))).toMatchObject({ reason: 'rejected' })
})

it('passes the selected fingerprints of a partial RSI verdict and returns the rest', async () => {
  h.runtime.store.maintenance.rsiBatches.save(pendingRsi('rsi-tools-2', ['probe:keep', 'probe:back']))
  const review = vi.spyOn(h.runtime.maintenance, 'reviewAssessment').mockReturnValue({ ...pendingRsi('rsi-tools-2'), status: 'approved',
    review: { verdict: 'partial', at: 'now', anchor: 'panel:now', returned: [{ fingerprint: 'probe:back', reason: '先落这条' }] } })
  const result = await h.runTool(h.runtime.masterId, 'orchestrator_rsi_review',
    { assessment_id: 'rsi-tools-2', verdict: 'partial', path_fingerprints: ['probe:keep'], reason: '先落这条' }) as { assessment: MaintenanceRsiBatchView }
  expect(review).toHaveBeenCalledWith('rsi-tools-2', { verdict: 'partial', anchor: expect.stringMatching(/^main-session:/),
    pathFingerprints: ['probe:keep'], reason: '先落这条' })
  expect(result.assessment.review).toMatchObject({ verdict: 'partial', returned: [{ fingerprint: 'probe:back', reason: '先落这条' }] })
})

it('refuses an RSI verdict on an unknown or already decided assessment in plain words', async () => {
  h.runtime.store.maintenance.rsiBatches.save({ ...pendingRsi('rsi-tools-3'), status: 'rejected' })
  await expect(h.runTool(h.runtime.masterId, 'orchestrator_rsi_review', { assessment_id: 'rsi-missing', verdict: 'approved' }))
    .rejects.toThrow('No RSI assessment rsi-missing is waiting for review')
  await expect(h.runTool(h.runtime.masterId, 'orchestrator_rsi_review', { assessment_id: 'rsi-tools-3', verdict: 'approved' }))
    .rejects.toThrow('No RSI assessment rsi-tools-3 is waiting for review')
})

it('attributes a verdict without an anchor to the main Session, not to a panel click', async () => {
  h.runtime.store.maintenance.rsiBatches.save(pendingRsi('rsi-tools-4'))
  const result = await h.runTool(h.runtime.masterId, 'orchestrator_rsi_review', { assessment_id: 'rsi-tools-4', verdict: 'revise' }) as { assessment: MaintenanceRsiBatchView }
  expect(result.assessment.review).toMatchObject({ verdict: 'revise', anchor: expect.stringMatching(/^main-session:/) })
  expect(h.runtime.store.maintenance.rsiBatches.get('rsi-tools-4')!.review!.anchor).toMatch(/^main-session:/)
})

it('gives a top-level speaking Session the approval and RSI verdict tools in its own scope, a child Session neither, and no other role the RSI tool', async () => {
  // A Session the DSH controller opened is decorated by `Sessions.decorate`: a top-level one speaks for the person, a
  // subagent of it decides nothing.
  const create = h.controller.create as (options: { sessionId: string }) => Promise<void>
  const open = async (sessionId: string, header: Record<string, unknown>) => {
    await create({ sessionId })
    ;(h.agents.get(sessionId) as unknown as { session: { header: Record<string, unknown> } }).session.header = header
    await h.ctx.parallel('agent/created', { agent: h.agents.get(sessionId) } as never)
    return h.tools.get(sessionId)!
  }
  const speaking = await open('speaking-1', {})
  expect(speaking.has('orchestrator_authorize')).toBe(true)
  expect(speaking.has('orchestrator_rsi_review')).toBe(true)
  const child = await open('speaking-child-1', { parentSession: 'speaking-1' })
  expect(child.has('orchestrator_authorize')).toBe(false)
  expect(child.has('orchestrator_rsi_review')).toBe(false)
  // The main Session already had the RSI tool (and keeps it); review and worker do not gain it from this.
  const { ticket, sessionId } = await h.acceptedTicket(feishu('60', '@bot 修一下回归'))
  expect(h.tools.get(h.runtime.masterId)!.has('orchestrator_rsi_review')).toBe(true)
  expect(h.tools.get(`review-${ticket.id}`)!.has('orchestrator_rsi_review')).toBe(false)
  expect(h.tools.get(sessionId)!.has('orchestrator_rsi_review')).toBe(false)
})
