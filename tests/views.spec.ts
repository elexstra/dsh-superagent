import { mkdtempSync, rmSync } from 'node:fs'
import { z } from 'zod'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { SettingsSchema } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { feishuKind } from '../src/sources/feishu.ts'
import { githubKind } from '../src/sources/github.ts'
import { decisionView, snapshot, threadSummary, ticketSummary, triggerView } from '../src/app/views/records.ts'
import type { ChannelLink } from '../src/sources/kind.ts'
import { basisFacts, executorLoad, ticketDetail, ticketList, ticketRow } from '../src/app/views/tickets.ts'
import { threadDetail } from '../src/app/views/threads.ts'
import { droppedReplies, sourcesStatus } from '../src/app/views/sources.ts'
import { overview, ticketQueue } from '../src/app/views/overview.ts'
import { markdown, plain } from '../src/app/views/text.ts'
import { policyHistory } from '../src/app/settings-history.ts'
import { KV } from '../src/kv.ts'
import { feishuLink } from '../src/sources/feishu-channel.ts'
import { feishuChannel, feishuTriggerId } from '../src/sources/feishu-trigger.ts'
import { githubLink } from '../src/sources/github-channel.ts'
import { githubChannel } from '../src/sources/github-trigger.ts'
import { followupOwners, type ChannelRef, type ContractEnvelope, type Decision, type Ticket } from '../src/core/index.ts'
import { MAINTENANCE_AXES, axisViews, componentsView, contractInbox, maintenanceView } from '../src/app/views/maintenance.ts'

let directory: string
let store: Store
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'dsh-superagent-views-'))
  store = new Store(join(directory, 'orchestrator.sqlite'))
})
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })
const links = (channel: ChannelRef): ChannelLink => channel.source === 'session'
  ? { url: '', label: { zh: 'DSH 会话', en: 'DSH session' }, ...channel.address.sessionId ? { sessionId: channel.address.sessionId } : {} }
  : (channel.source === 'feishu' ? feishuLink : githubLink)(channel.address, {})
const drop = (id: string, channel: ChannelRef, ticketId?: string) => {
  const message = { id, channel, text: id, kind: 'reply' as const, ...ticketId ? { ticketId } : {} }
  store.receipts.add(message)
  store.receipts.settle(message, 'channelGone')
}

it('names the Thread of each dropped message: the one of the Trigger its Channel answers, or the Channel\'s own', () => {
  // A Feishu Channel names its chat; the message it answers belongs to the Thread of the topic's root message.
  store.triggers.save({ id: feishuTriggerId('om_reply'), source: 'feishu', threads: [{ source: 'feishu', id: 'oc_1:om_root' }],
    actor: { source: 'feishu', id: 'ou_a' }, human: true, at: new Date().toISOString(), text: 'please', meta: {} })
  store.threads.save({ key: 'github:42', ref: { source: 'github', id: '42' }, createdAt: '', subscriptions: [], correlated: [], pending: [],
    meta: {} })
  drop('a', feishuChannel('oc_1', 'om_reply'))
  drop('b', githubChannel(42))
  // A message whose Trigger and Thread the store no longer has links nowhere.
  drop('c', feishuChannel('oc_2', 'om_gone'))
  expect(Object.fromEntries(droppedReplies({ store, links }).map(item => [item.id, item.thread])))
    .toEqual({ a: 'feishu:oc_1:om_root', b: 'github:42', c: undefined })
})

function views() {
  store.saveSettings(SettingsSchema.parse({ policy: { sources: { feishu: { allowed: [{ id: 'ou_alice', name: 'Alice' }] },
    github: { allowed: [{ id: 'alice' }] } },
    rules: [{ id: 'copy', name: 'Copy fixes', enabled: true, instruction: 'Fix copy' }] } }))
  const sources = new SourceRegistry(() => store.settings())
  sources.register(feishuKind); sources.register(githubKind)
  return { store, sources, links }
}
/** 配好 Session 来源（回复集中到 `replySessionId`）与主会话 id 的视图宿主：无渠道的 attention 工单据此回落到前厅会话。 */
function frontViews(replySessionId = '') {
  const host = views()
  host.sources.register({ kind: 'session', title: { zh: 'DSH 会话', en: 'DSH session' }, description: { zh: '', en: '' },
    schema: z.object({ replySessionId: z.string().default('') }).passthrough(), fields: [], health: [] })
  store.saveSettings({ ...store.settings(), sources: { ...store.settings().sources,
    session: { enabled: true, config: replySessionId ? { replySessionId } : {} } } })
  return { ...host, masterId: 'master' }
}
const at = new Date().toISOString()
/** A live ticket with no Assignment, as a follow-up's owner needs one. */
const live = (id: string) => store.tickets.save({ id, title: id, decisionId: 'd', channels: [], undelivered: [], createdAt: at,
  updatedAt: at,
  mandate: { strength: 'explicit', policyVersion: 'v', basis: { via: 'listed' }, actor: { source: 'feishu', id: 'ou_alice' }, scope: '' },
  origin: { triggerId: 'e0', triggerIds: ['e0'] }, assignments: [], inputs: [] })
const message = (id: string, actor: { source: string; id: string }, human = true) => ({ id, source: actor.source,
  threads: [{ source: 'feishu', id: 'oc_1:om_root' }], actor, human, at, text: `message ${id}`, meta: {} })

it('names each sender as the Policy lists it, by its id where the id is readable, and as its kind names one it does not list', () => {
  const view = snapshot(views())
  expect([view.actor({ source: 'feishu', id: 'OU_ALICE' }), view.actor({ source: 'github', id: 'alice' }), view.actor({ source: 'github',
    id: 'bob' }),
    view.actor({ source: 'feishu', id: 'ou_bob' }), view.actor({ source: 'feishu', id: 'ou_bot' }, false), view.actor({ source: 'feishu',
      id: '' })])
    .toEqual([{ source: 'feishu', id: 'OU_ALICE', name: { zh: 'Alice', en: 'Alice' } }, { source: 'github', id: 'alice',
      name: { zh: 'alice', en: 'alice' } },
      { source: 'github', id: 'bob', name: { zh: 'bob', en: 'bob' } }, { source: 'feishu', id: 'ou_bob',
        name: feishuKind.policy!.unnamed!.person },
      { source: 'feishu', id: 'ou_bot', name: feishuKind.policy!.unnamed!.bot }, { source: 'feishu', id: '' }])
  expect(view.rule('copy')).toEqual({ id: 'copy', name: 'Copy fixes' })
  expect(view.rule('gone')).toEqual({ id: 'gone', name: 'gone' })
})

it('classifies a Thread by what it is doing, and offers a filtered Trigger of a person to Eval again', () => {
  const host = views()
  store.threads.save({ key: 'feishu:oc_1:om_root', ref: { source: 'feishu', id: 'oc_1:om_root' }, createdAt: at, subscriptions: [],
    correlated: [],
    pending: ['e2'], meta: {} })
  store.triggers.save(message('e1', { source: 'feishu', id: 'ou_alice' }))
  store.triggers.save(message('e2', { source: 'feishu', id: 'ou_bob' }))
  store.triggers.save(message('e3', { source: 'feishu', id: 'ou_bot' }, false))
  for (const id of ['e1', 'e3']) store.triggers.saveDisposition(id, { filtered: { code: 'not_a_member' }, fanout: [], at })
  const view = snapshot(host)
  expect(threadSummary(view, store.threads.get('feishu:oc_1:om_root')!).stage).toBe('queued')
  const rows = ['e1', 'e2', 'e3'].map(id => triggerView(view, store.triggers.get(id)!))
  // A queued Trigger waits for Eval already, and an automated one is not offered.
  expect(rows.map(row => row.actions.requeue)).toEqual([true, false, false])
  expect(rows[0]!.actor.name).toEqual({ zh: 'Alice', en: 'Alice' })
})

it('states each Source by the first state that holds', () => {
  const host = views()
  const states = (setup: Parameters<typeof sourcesStatus>[2], health: Parameters<typeof sourcesStatus>[1] = {}) =>
    Object.fromEntries(sourcesStatus(host, health, setup).map(source => [source.id, source.state]))
  expect(states({})).toEqual({ feishu: 'starting', github: 'starting' })
  expect(states({}, { feishu: { state: 'ready', detail: '' }, history: { state: 'paused', detail: '' }, github: { state: 'error',
    detail: 'x' } }))
    .toEqual({ feishu: 'paused', github: 'error' })
  const problem = { place: 'deployment', code: 'stateDirUnset', values: {}, detail: '' } as never
  expect(states({ problem }, { feishu: { state: 'ready', detail: '' }, history: { state: 'ready', detail: '' }, github: { state: 'ready',
    detail: '' } }))
    .toEqual({ feishu: 'setup', github: 'setup' })
})

it('follows the Ticket\'s stage: a blocked Ticket waits on its review layer, and a person\'s message or an authorization returns it to work', () => {
  const host = views()
  const blocked = { state: 'blocked' as const, summary: 'Needs the design file', at: '2026-09-22T00:01:00Z' }
  const ticket = { id: 't1', title: 'Fix', decisionId: 'd', channels: [], undelivered: [], createdAt: at, updatedAt: at,
    mandate: { strength: 'explicit' as const, policyVersion: 'v', basis: { via: 'listed' as const }, actor: { source: 'feishu',
      id: 'ou_alice' }, scope: '' },
    origin: { triggerId: 'e1', triggerIds: ['e1'] }, assignments: [{ id: 'a1', state: 'running' as const, createdAt: at, startedAt: at,
      report: blocked }],
    inputs: [] as { id: string; kind: 'trigger'; triggerId: string; at: string; human?: true }[] }
  store.tickets.save(ticket)
  const row = ticketSummary(store.tickets.get('t1')!, store.tickets.list())
  // 2026-11-24：blocked 报告先到 review，工单不再显示成等人，但遇阻原因仍留在这一行的说明里。
  expect(row).toMatchObject({ stage: 'idle', actions: { retry: true }, note: { text: 'Needs the design file', error: false } })
  expect(ticketDetail(host, 't1')!.assignments[0]).toMatchObject({ turnEndedAt: blocked.at })
  // Review took the ticket on with an instruction: the worker is back at work and the stale note falls away.
  store.tickets.save({ ...ticket, authorizedAt: '2026-09-22T00:02:00Z' })
  const authorized = ticketSummary(store.tickets.get('t1')!, store.tickets.list())
  expect(authorized).toMatchObject({ stage: 'working', actions: { retry: false } })
  expect(authorized).not.toHaveProperty('note')
  store.tickets.save({ ...ticket, inputs: [{ id: 'i1', kind: 'trigger', triggerId: 'e2', at: '2026-09-22T00:02:00Z', human: true }] })
  const answered = ticketSummary(store.tickets.get('t1')!, store.tickets.list())
  expect(answered).toMatchObject({ stage: 'working', actions: { retry: false } })
  expect(answered).not.toHaveProperty('note')
  expect(ticketDetail(host, 't1')!.assignments[0]).not.toHaveProperty('turnEndedAt')
})

it('shows a held Ticket as on hold with the reason its review recorded, until an Input moves it on', () => {
  const host = views()
  const blocked = { state: 'blocked' as const, summary: '等日常跑完再来', at: '2026-09-22T00:01:00Z' }
  const ticket = { id: 't1', title: 'Fix', decisionId: 'd', channels: [], undelivered: [], createdAt: at, updatedAt: at,
    mandate: { strength: 'explicit' as const, policyVersion: 'v', basis: { via: 'listed' as const }, actor: { source: 'feishu',
      id: 'ou_alice' }, scope: '' },
    origin: { triggerId: 'e1', triggerIds: ['e1'] }, assignments: [{ id: 'a1', state: 'running' as const, createdAt: at, startedAt: at,
      report: blocked }],
    hold: { at: '2026-09-22T00:02:00Z', reason: '等已订阅的日常完成' },
    inputs: [] as { id: string; kind: 'trigger'; triggerId: string; at: string; human?: true }[] }
  store.tickets.save(ticket)
  // 挂起的说明是 review 落下的原因，不是遇阻报告里的旧摘要。
  const row = ticketSummary(store.tickets.get('t1')!, store.tickets.list())
  expect(row).toMatchObject({ stage: 'idle', action: 'hold', note: { text: '等已订阅的日常完成', error: false } })
  expect(ticketDetail(host, 't1')).toMatchObject({ stage: 'idle', action: 'hold' })
  // 一条新 Input 推进了工单：hold 不再覆盖，说明随之消失。
  store.tickets.save({ ...ticket, inputs: [{ id: 'i1', kind: 'trigger', triggerId: 'e2', at: '2026-09-22T00:03:00Z', human: true }] })
  const moved = ticketSummary(store.tickets.get('t1')!, store.tickets.list())
  expect(moved).toMatchObject({ stage: 'working' })
  expect(moved).not.toHaveProperty('action')
  expect(moved).not.toHaveProperty('note')
})

it('counts the tickets a swarm still owes an input, where a pending Assignment is the chain record review owns', () => {
  const pending = { id: 't1', title: 'Fix', decisionId: 'd', channels: [], undelivered: ['i1'], createdAt: at, updatedAt: at,
    mandate: { strength: 'explicit' as const, policyVersion: 'v', basis: { via: 'listed' as const }, actor: { source: 'feishu', id: 'ou_alice' }, scope: '' },
    origin: { triggerId: 'e1', triggerIds: ['e1'] }, assignments: [{ id: 'a1', state: 'pending' as const, createdAt: at }], inputs: [] }
  store.tickets.save(pending)
  expect(executorLoad(store, 0, false)).toEqual({ running: 0, queued: 1 })
  // 蜂群里 Assignment 恒为 pending（review 与它的席位自己派活，不走 worker）：按它统计会把在跑的单也算进排队，
  // 所以排队只数还在等投递的输入，running 仍是调用方给的 activeCount。
  expect(executorLoad(store, 0, true)).toEqual({ running: 0, queued: 1 })
  expect(executorLoad(store, 3, true)).toEqual({ running: 3, queued: 1 })
  // 输入都已投出、或工单在等人 / 被挂起 / 已交预结案：都不算排队。
  store.tickets.save({ ...pending, undelivered: [] })
  expect(executorLoad(store, 0, true)).toEqual({ running: 0, queued: 0 })
  store.tickets.save({ ...pending, hold: { at, reason: '等日常跑完' } })
  expect(executorLoad(store, 0, true)).toEqual({ running: 0, queued: 0 })
  store.tickets.save({ ...pending, hold: undefined, attention: { id: 'a', question: 'Which page?', askedAt: at } })
  expect(executorLoad(store, 0, true)).toEqual({ running: 0, queued: 0 })
  store.tickets.save({ ...pending, attention: undefined, pendingClose: { at, proposedAt: at, by: 'review' as const, outcome: 'completed' as const, summary: 'done' } })
  expect(executorLoad(store, 0, true)).toEqual({ running: 0, queued: 0 })
})

it('names the source Ticket of a follow-up, and only a follow-up carries that field', () => {
  const host = views()
  live('t0')
  live('t1')
  const followup = store.tickets.get('t1')!
  store.tickets.save({ ...followup, origin: { ...followup.origin, followupOf: 't0' } })
  // The detail reads the source from `origin`, the same field the model's Ticket card uses, not from the first Input.
  expect(ticketDetail(host, 't1')).toMatchObject({ followupOf: 't0' })
  expect(ticketDetail(host, 't0')!).not.toHaveProperty('followupOf')
})

it('does not show a follow-up that reached a ticket as waiting for an Eval, though an older version queued it', () => {
  const host = views()
  live('t1')
  store.triggers.save(message('f1', { source: 'feishu', id: 'ou_alice' }))
  store.triggers.saveDisposition('f1', { fanout: ['t1'], at })
  store.triggers.save(message('f2', { source: 'feishu', id: 'ou_bob' }))
  store.triggers.saveDisposition('f2', { fanout: ['t1'], requeued: true, at })
  store.threads.save({ key: 'feishu:oc_1:om_root', ref: { source: 'feishu', id: 'oc_1:om_root' }, createdAt: at, subscriptions: ['t1'],
    correlated: [],
    pending: ['f1'], meta: {} })
  const view = snapshot(host)
  expect(threadSummary(view, store.threads.get('feishu:oc_1:om_root')!)).toMatchObject({ stage: 'subscribed', pending: 0 })
  expect(triggerView(view, store.triggers.get('f1')!).disposition.queued).toBe(false)
  // One a person sent to Eval again waits for it.
  store.threads.save({ ...store.threads.get('feishu:oc_1:om_root')!, pending: ['f1', 'f2'] })
  expect(threadSummary(snapshot(host), store.threads.get('feishu:oc_1:om_root')!)).toMatchObject({ stage: 'queued', pending: 1 })
})

const load = { running: 0, queued: 0 }
const problems = (host: ReturnType<typeof views>, health: Parameters<typeof overview>[1] = {}) =>
  overview(host, health, 'v1', load).problems

it('lists an Eval past its deadline, and as dsh-superagent\'s own errors only parts no Source or Policy sync reports', () => {
  const host = views()
  const evaluating = { id: 'e1', threadKey: 'github:1', triggerIds: ['t1'], strength: 'explicit' as const, actor: { source: 'github',
    id: 'alice' },
    basis: { via: 'addressed' as const, addressed: 'mention' as const }, policyVersion: 'v1', startedAt: '2026-01-01T00:00:00Z',
    delivered: '2026-01-01T00:00:30Z', deadline: '2026-01-01T00:02:00Z' }
  store.threads.save({ key: 'github:1', ref: { source: 'github', id: '1' }, createdAt: at, subscriptions: [], correlated: [], pending: [],
    evaluating, meta: {} })
  const error = (detail: string) => ({ state: 'error' as const, detail })
  const health = { relay: error('relay failing'), reply: error('reply failing'), feishu: error('socket closed'),
    history: error('read failed'),
    'sync:feishu': error('sync failed'), evals: error('unavailable'), launch: { state: 'ready' as const, detail: '' } }
  const found = problems(host, health)
  expect(found).toContainEqual({ kind: 'eval-overdue', thread: expect.objectContaining({ key: 'github:1', stage: 'evaluating' }) })
  // Effects are dsh-superagent's own; a Source shows its parts and its Policy sync, and the Evals are listed one by one.
  expect(found.filter(item => item.kind === 'runtime-error')).toEqual([{ kind: 'runtime-error', name: 'relay', detail: 'relay failing' },
    { kind: 'runtime-error', name: 'reply', detail: 'reply failing' }])
  expect(found.filter(item => item.kind === 'source-error').map(item => item.source.health.name)).toEqual(['feishu', 'history'])
})

it('says no Source runs when every Source is off, and states a Source missing or off', () => {
  const host = views()
  expect(problems(host).map(item => item.kind)).not.toContain('no-source')
  const settings = store.settings()
  store.saveSettings({ ...settings, sources: { feishu: { enabled: false, config: {} }, github: { enabled: false, config: {} },
    jira: { enabled: true, config: { site: 'acme' } } } })
  expect(problems(host).map(item => item.kind)).toContain('no-source')
  expect(Object.fromEntries(sourcesStatus(host, {}, {}).map(source => [source.id, [source.state, source.installed]])))
    .toEqual({ feishu: ['off', true], github: ['off', true], jira: ['missing', false] })
})

it('sends text without HTML, entity-encoded tags included, and with images named', () => {
  const text = '<div>Hello <b>there</b></div> &lt;script&gt;alert(1)&lt;/script&gt; <!-- note --> ![shot](https://x/y.png) [Image: diagram]'
  expect(plain(text)).toBe('Hello there alert(1) [image] [image]')
  expect(markdown(`**Fix** ${text}\n\n- one`)).toBe('**Fix** Hello there alert(1)  [image] [image]\n\n- one')
  expect(plain('[the docs](https://example.com) and `code` &amp; more')).toBe('the docs and code & more')
})

it('words each settings save by what it changed from the one before, and nothing after a gap in the history', () => {
  const host = views()
  const first = store.settings()
  const allowed = (entries: { id: string; name?: string }[]) => ({ ...first.policy, sources: { ...first.policy.sources,
    feishu: { ...first.policy.sources.feishu!, allowed: entries } } })
  const alice = { id: 'ou_alice', name: 'Alice Liu' }, bob = { id: 'ou_bob', name: 'Bob' }
  store.saveSettings({ ...first, policy: allowed([alice, bob, { id: 'ou_carol' }]), paused: true,
    sources: { ...first.sources, feishu: { enabled: false, config: {} } },
    executor: { ...first.executor, directory: '/srv/work', prepare: 'npm ci', blockedCommands: ['rm', 'curl'] } })
  const second = store.settings()
  store.saveSettings({ ...second, policy: allowed([alice, { id: 'ou_carol' }]), paused: false, sources: { ...second.sources,
    feishu: { enabled: true, config: {} } } })
  const changes = (revision: number) => policyHistory(store, host.sources, 'v').items.find(item => item.revision === revision)!.changes
  const revision = store.get(KV.settings.revision)!
  expect(changes(revision - 1)).toEqual([
    { code: 'sourceRowsAdded', source: 'feishu', part: true, field: 'allowed', items: ['Bob', 'ou_carol'] },
    { code: 'sourceRowsChanged', source: 'feishu', part: true, field: 'allowed', items: ['Alice Liu'] },
    { code: 'paused' }, { code: 'executionDirectory', from: '', to: '/srv/work' }, { code: 'prepareCommand' },
    { code: 'blockedCommands', from: '', to: 'rm curl' }, { code: 'sourceDisabled', source: 'feishu' }])
  expect(changes(revision)).toEqual([{ code: 'sourceRowsRemoved', source: 'feishu', part: true, field: 'allowed', items: ['Bob'] },
    { code: 'resumed' }, { code: 'sourceEnabled', source: 'feishu' }])
  // A save whose predecessor is missing from the history has nothing to compare with.
  store.delete(KV.settings.version(revision))
  store.saveSettings({ ...store.settings(), paused: true })
  expect(changes(revision + 1)).toBeNull()
})

it('names a listed bot as the Policy lists it, and gives a bot\'s Mandate a basis fact of its own', () => {
  store.saveSettings(SettingsSchema.parse({ policy: { sources: { feishu: { allowed: [], bots: [{ id: 'cli_review', name: '评审机器人' }] } } } }))
  const sources = new SourceRegistry(() => store.settings())
  sources.register(feishuKind)
  const view = snapshot({ store, sources, links })
  expect(view.actor({ source: 'feishu', id: 'cli_review' }, false).name).toEqual({ zh: '评审机器人', en: '评审机器人' })
  expect(basisFacts({ via: 'bot', sender: '评审机器人', addressed: 'mention', observation: { mode: 'auto' } }, view.rule).facts)
    .toEqual([{ name: 'sender', value: '评审机器人' }, { name: 'bot' }, { name: 'addressed', value: 'mention' }, { name: 'mode', value: 'auto' }])
})

it('shows a review follow-up as taking up its source ticket\'s follow-ups, not as a follow-up in a Thread', () => {
  store.saveSettings(SettingsSchema.parse({ policy: { sources: { feishu: { allowed: [{ id: 'ou_alice', name: 'Alice' }] } } } }))
  const sources = new SourceRegistry(() => store.settings())
  sources.register(feishuKind)
  const view = snapshot({ store, sources, links })
  // The acceptance the source ticket carried is shown; the follow-up itself has no route of its own to show.
  expect(basisFacts({ via: 'review-followup', sender: 'Alice' }, view.rule)).toEqual({
    facts: [{ name: 'sender', value: 'Alice' }, { name: 'reviewFollowup' }], legacy: false })
  expect(basisFacts({ via: 'review-followup' }, view.rule)).toEqual({ facts: [{ name: 'reviewFollowup' }], legacy: false })
})

it('shows a follow-up that reached a ticket as delivered, the tickets that handed a Trigger back with why, and the Threads a ticket follows for context', () => {
  const host = views()
  live('t1')
  store.threads.save({ key: 'feishu:oc_1:om_root', ref: { source: 'feishu', id: 'oc_1:om_root' }, createdAt: at, subscriptions: ['t1'],
    correlated: [],
    pending: [], meta: {} })
  store.triggers.save(message('f1', { source: 'feishu', id: 'ou_alice' }))
  store.triggers.saveDisposition('f1', { fanout: ['t1'], at })
  store.triggers.save(message('f2', { source: 'feishu', id: 'ou_alice' }))
  store.triggers.saveDisposition('f2', { fanout: ['t1'], requeued: true, handbacks: [{ ticketId: 't1', reason: 'Asks for a new feature', at }], at })
  const view = snapshot(host)
  expect(triggerView(view, store.triggers.get('f1')!).disposition).toMatchObject({ delivered: true, queued: false, handbacks: [] })
  // A Trigger handed back goes to Eval as any message on its Thread; the Ticket that handed it back is named by its title once it has one.
  expect(triggerView(view, store.triggers.get('f2')!).disposition).toMatchObject({ delivered: false,
    handbacks: [{ ticketId: 't1', title: 't1', reason: 'Asks for a new feature' }] })
  store.threads.save({ key: 'github:7', ref: { source: 'github', id: '7' }, createdAt: at, subscriptions: ['t1'], context: ['t1'],
    correlated: [], pending: [], meta: {} })
  expect(threadDetail(host, 'github:7', undefined, 50)?.context).toEqual(['t1'])
  store.tickets.save({ id: 't1', title: 'Fix', decisionId: 'd', channels: [], undelivered: [], createdAt: at, updatedAt: at,
    mandate: { strength: 'explicit', policyVersion: 'v', basis: { via: 'listed' }, actor: { source: 'feishu', id: 'ou_alice' }, scope: '' },
    origin: { triggerId: 'e1', triggerIds: ['e1'] }, assignments: [],
    inputs: [{ id: 'i1', kind: 'trigger', triggerId: 'f1', at }, { id: 'i2', kind: 'trigger', triggerId: 'f2', at }] })
  const page = ticketDetail(host, 't1')!
  expect(Object.fromEntries(page.threads.map(thread => [thread.key, !!thread.context]))).toEqual({ 'feishu:oc_1:om_root': false,
    'github:7': true })
  expect(page.inputs.map(input => input.kind === 'trigger' && input.trigger?.handback)).toEqual([{ reason: 'Asks for a new feature', at },
    undefined])
  expect(triggerView(snapshot(host), store.triggers.get('f2')!).disposition.handbacks[0]?.title).toBe('Fix')
})

it('names a bot\'s Mandate as a bot once the Policy no longer lists it', () => {
  const host = views()
  const mandate = { strength: 'inferred' as const, policyVersion: 'v', basis: { via: 'bot' as const,
    observation: { mode: 'auto' as const } },
    actor: { source: 'feishu', id: 'cli_removed' }, scope: '' }
  store.tickets.save({ id: 't1', title: 'Fix', decisionId: 'd', channels: [], undelivered: [], createdAt: at, updatedAt: at, mandate,
    origin: { triggerId: 'e1', triggerIds: ['e1'] }, assignments: [], inputs: [] })
  expect(ticketDetail(host, 't1')!.mandate.actor).toEqual({ source: 'feishu', id: 'cli_removed', name: feishuKind.policy!.unnamed!.bot })
})

it('offers a person to send a follow-up to Eval while a ticket decides it, or once nothing did', () => {
  const host = views()
  live('t1')
  store.threads.save({ key: 'feishu:oc_1:om_root', ref: { source: 'feishu', id: 'oc_1:om_root' }, createdAt: at, subscriptions: ['t1'],
    correlated: [],
    pending: [], meta: {} })
  store.triggers.save(message('f1', { source: 'feishu', id: 'ou_alice' }))
  store.triggers.saveDisposition('f1', { fanout: ['t1'], at })
  const row = () => triggerView(snapshot(host), store.triggers.get('f1')!)
  expect(row()).toMatchObject({ actions: { requeue: true }, disposition: { delivered: true } })
  // A ticket that ended after its worker had it leaves it to nobody: a person may still send it to Eval.
  store.tickets.save({ ...store.tickets.get('t1')!, ended: { at, by: 'executor', reason: 'done', outcome: 'completed' } })
  expect(row()).toMatchObject({ actions: { requeue: true }, disposition: { delivered: false } })
  // Not once its worker acknowledged it, which took it up; a stop on it decided only the ticket's work.
  store.triggers.saveDisposition('f1', { fanout: ['t1'], acked: ['t1'], at })
  expect(row().actions.requeue).toBe(false)
  store.decisions.save({ id: 'stop', evalId: 'e', threadKey: 'feishu:oc_1:om_root', triggerIds: ['f1'], policyVersion: 'v', at, kind: 'stop',
    reason: [{ code: 'humanStop' }], strength: 'explicit', ticketId: 't1' })
  store.triggers.saveDisposition('f1', { fanout: ['t1'], decisionId: 'stop', at })
  expect(row().actions.requeue).toBe(true)
  // So once the stop ended the ticket, which let go of the message, as the Engine records it.
  store.triggers.saveDisposition('f1', { fanout: [], decisionId: 'stop', at })
  expect(row().actions.requeue).toBe(true)
  // Once sent, it waits for the Eval.
  store.threads.save({ ...store.threads.get('feishu:oc_1:om_root')!, pending: ['f1'] })
  store.triggers.saveDisposition('f1', { fanout: ['t1'], requeued: true, at })
  expect(row()).toMatchObject({ actions: { requeue: false }, disposition: { queued: true } })
})

it('names every ticket a split decision opened on its decision row, and only the first when one ticket was opened', () => {
  const host = views()
  const ticketOf = (id: string, title: string) => host.store.tickets.save({ id, title, decisionId: 'd1', channels: [], undelivered: [],
    createdAt: at, updatedAt: at,
    mandate: { strength: 'explicit', policyVersion: 'v', basis: { via: 'listed' }, actor: { source: 'feishu', id: 'ou_alice' }, scope: title },
    origin: { triggerId: 'e1', triggerIds: ['e1'] }, assignments: [], inputs: [] })
  ticketOf('t1', '改副标题'); ticketOf('t2', '改按钮文案')
  const decision: Decision = { id: 'd1', evalId: 'e1', threadKey: 'feishu:oc_1:om_root', triggerIds: ['e1'], policyVersion: 'v', at,
    kind: 'accept', reason: [], strength: 'explicit', ticketId: 't1', ticketIds: ['t1', 't2'], audit: { matches: [] } }
  const view = snapshot(host)
  // The panel row names all of them from `tickets`, while `ticketId`/`ticketTitle` still point at the first.
  expect(decisionView(view, decision)).toMatchObject({ ticketId: 't1', ticketTitle: '改副标题',
    tickets: [{ id: 't1', title: '改副标题' }, { id: 't2', title: '改按钮文案' }] })
  expect(decisionView(view, { ...decision, ticketIds: undefined })).not.toHaveProperty('tickets')
})

it('reads each ticket a page\'s follow-ups reached once, and nothing for a message no ticket can decide', () => {
  const host = views()
  live('t1')
  store.threads.save({ key: 'feishu:oc_1:om_root', ref: { source: 'feishu', id: 'oc_1:om_root' }, createdAt: at, subscriptions: ['t1'],
    correlated: [], pending: [], meta: {} })
  for (const id of ['f1', 'f2', 'f3']) {
    store.triggers.save(message(id, { source: 'feishu', id: 'ou_alice' }))
    store.triggers.saveDisposition(id, { fanout: ['t1'], at })
  }
  const view = snapshot(host)
  const tickets = vi.spyOn(store.tickets, 'get')
  expect(['f1', 'f2', 'f3'].map(id => triggerView(view, store.triggers.get(id)!).disposition.delivered)).toEqual([true, true, true])
  expect(tickets).toHaveBeenCalledOnce()
  tickets.mockRestore()
  // A message the ticket handed back is decided by no ticket, which needs no read.
  store.triggers.saveDisposition('f3', { fanout: ['t1'], handbacks: [{ ticketId: 't1', reason: 'Another change', at }], at })
  const records = { tickets: { get: vi.fn() }, threads: { get: vi.fn() }, triggers: store.triggers }
  expect(followupOwners(store.triggers.get('f3')!, records)).toEqual([])
  expect([records.tickets.get, records.threads.get].map(read => read.mock.calls.length)).toEqual([0, 0])
})

// 2026-12-06 主人定稿：已完成但 followup 还没人接手的工单进在办（绿色「已完成」），接手或关掉后回到白色；待核验与维修
// 记录只出现在已结束里。
it('lists a completed Ticket whose follow-ups nobody took up under Open, and the ended records apart', () => {
  const host = views()
  live('t0')
  const base = store.tickets.get('t0')!
  const save = (id: string, overrides: Partial<Ticket>) => store.tickets.save({ ...base, id, ...overrides })
  const listed = (stage: 'open' | 'ended', includeMaintenance = false) => ticketList(host, stage, 0, 20, includeMaintenance).items.map(item => [item.id, item.stage])
  const done = { at, by: 'executor' as const, outcome: 'completed' as const }
  save('t1', { ended: done, followups: ['ship the docs'],
    // 池里的条目都核过（2026-12-07）：核死的、没核的都不再算「还有 follow-up 没人接」。
    followupVerdicts: [{ at, state: 'confirmed', items: ['ship the docs'], facts: '断言 → file:prompts/review.md:1 → 读得到',
      reason: '成立，进池。' }] })
  expect(listed('open')).toContainEqual(['t1', 'followup'])
  expect(listed('ended').map(([id]) => id)).not.toContain('t1')
  // 子单按条目原样接手后，这张单回到白色的「已完成」，只留在已结束里。
  save('t2', { origin: { triggerId: 'e0', triggerIds: ['e0'], followupOf: 't1' },
    mandate: { ...base.mandate, basis: { via: 'review-followup' }, scope: 'ship the docs' } })
  expect(listed('open').map(([id]) => id)).not.toContain('t1')
  expect(listed('ended')).toContainEqual(['t1', 'ended'])
  // 待核查（紫）：completed 结束、review 列的条目还没判过（2026-12-07，判据是 `unjudgedFollowups`）。
  save('v1', { ended: done, followups: ['ship the docs'] })
  save('m1', { ended: done, maintenance: { problem: { code: 'process-error:boom', detail: 'boom at src/app/passes.ts:1' },
    occurrences: 3, at }, mandate: { ...base.mandate, basis: { source: 'maintenance', sender: 'ops', via: 'addressed',
    addressed: 'direct' } } })
  // 维修记录默认从执行页拆出（架构 §1.2）：只有显式 includeMaintenance 才出现，且仍读红色「维修」。
  expect(listed('ended')).toEqual(expect.arrayContaining([['v1', 'verifying']]))
  expect(listed('ended').map(([id]) => id)).not.toContain('m1')
  expect(listed('ended', true)).toEqual(expect.arrayContaining([['v1', 'verifying'], ['m1', 'maintenance']]))
  // 维修记录随行投影，直接来自 Ticket.maintenance：维修单带着完整的记录，业务单没有这个键。
  const row = (id: string) => ticketList(host, 'ended', 0, 20, true).items.find(item => item.id === id)!
  expect(row('m1').maintenance).toEqual({ problem: { code: 'process-error:boom', detail: 'boom at src/app/passes.ts:1' },
    occurrences: 3, at })
  expect(row('v1')).not.toHaveProperty('maintenance')
  expect(listed('open').map(([id]) => id)).not.toContain('v1')
  expect(listed('open', true).map(([id]) => id)).not.toContain('m1')
})

it('projects the contract mailbox read-only: every envelope field, grouped by status in lifecycle order, with narrowing and a limit', () => {
  const host = views()
  const envelope = (dedupeKey: string, overrides: Partial<ContractEnvelope> = {}): ContractEnvelope => ({ id: `contract:${dedupeKey}`,
    dedupeKey, kind: 'attention', status: 'open', summary: `摘要 ${dedupeKey}`, facts: `cmd → ${dedupeKey}`,
    createdAt: '2026-12-23T00:00:00.000Z', ...overrides })
  const saved = (dedupeKey: string, overrides: Partial<ContractEnvelope> = {}) => store.contracts.save(envelope(dedupeKey, overrides)).contract
  const open = saved('a', { sourceTicketId: 't1', assessmentId: 'rsi-1', options: ['开单', '关掉'], proposedSpecPath: 'state/a.md' })
  const awaiting = saved('b', { kind: 'new_ticket_proposal', status: 'awaiting_owner', createdAt: '2026-12-23T00:01:00.000Z' })
  const answered = saved('c', { kind: 'rsi_review', status: 'answered', createdAt: '2026-12-23T00:02:00.000Z',
    answeredAt: '2026-12-23T00:03:00.000Z', resolution: { verdict: 'open_ticket', instruction: '照卷宗开一张普通单',
      specPath: 'state/c.md', ownerApproved: true, resultTicketId: 't9' } })
  const expired = saved('d', { status: 'expired', createdAt: '2026-12-23T00:04:00.000Z' })
  const superseded = saved('e', { status: 'superseded', createdAt: '2026-12-23T00:05:00.000Z' })
  const inbox = contractInbox(host)
  // 状态组按生命周期顺序排列，空组也保留；每组里是完整的契约件（全字段），不是摘要。
  expect(inbox.groups.map(group => group.status)).toEqual(['open', 'awaiting_owner', 'answered', 'expired', 'superseded'])
  expect(inbox.groups.map(group => group.items.map(item => item.id)))
    .toEqual([[open.id], [awaiting.id], [answered.id], [expired.id], [superseded.id]])
  expect(inbox.groups[0]!.items[0]).toEqual(open)
  expect(inbox.groups[2]!.items[0]).toEqual(answered)
  expect(inbox).toMatchObject({ total: 5, limit: 50 })
  expect(inbox).not.toHaveProperty('status')
  // 状态收窄交给 store 的那次读取；上限同样生效。
  const narrowed = contractInbox(host, { status: 'answered' })
  expect(narrowed).toMatchObject({ status: 'answered', total: 1 })
  expect(narrowed.groups.filter(group => group.items.length).map(group => group.status)).toEqual(['answered'])
  expect(contractInbox(host, { limit: 2 }).total).toBe(2)
  // 只读：投影不改任何一行，状态与裁决原样留在库里。
  expect(store.contracts.get(answered.id)).toEqual(answered)
  expect(store.contracts.list().map(item => item.status).sort())
    .toEqual(['answered', 'awaiting_owner', 'expired', 'open', 'superseded'])
})


it('projects the ticket queue: every open ticket, running or waiting, with the prerequisite ticket it waits under', () => {
  const host = views()
  live('a'); live('b'); live('c')
  const future = new Date(Date.now() + 1000).toISOString()
  const holdOn = (id: string, watch: string) => store.tickets.save({ ...store.tickets.get(id)!,
    hold: { at: future, sinceAt: future, reason: `等 ${watch}`, kind: 'waiting_tickets', watchTickets: [watch] } })
  store.tickets.save({ ...store.tickets.get('a')!, assignments: [{ id: 'asg', state: 'running', createdAt: at }] })
  holdOn('b', 'a'); holdOn('c', 'b')
  const view = snapshot(host)
  const queue = ticketQueue(view, store.tickets.open())
  expect(queue.map(item => [item.ticket.id, item.phase, item.parent as string | null]))
    .toEqual([['a', 'running', null], ['b', 'waiting', 'a'], ['c', 'waiting', 'b']])
  // A cycle in prerequisite links never hides a ticket: every member falls back to a root.
  store.tickets.save({ ...store.tickets.get('a')!,
    hold: { at: future, sinceAt: future, reason: '等 c', kind: 'waiting_tickets', watchTickets: ['c'] } })
  expect(ticketQueue(snapshot(host), store.tickets.open()).map(item => [item.ticket.id, item.parent as string | null]))
    .toEqual([['a', null], ['b', null], ['c', null]])
  // A hold the ticket moved past (a newer report) no longer nests it under the old prerequisite.
  const past = new Date(Date.now() - 1000).toISOString()
  store.tickets.save({ ...store.tickets.get('b')!,
    hold: { at: past, sinceAt: past, reason: '等 a', kind: 'waiting_tickets', watchTickets: ['a'] },
    assignments: [{ id: 'asg2', state: 'running', createdAt: at,
      report: { state: 'progress', summary: 'moved', at: new Date().toISOString() } }],
    updatedAt: new Date().toISOString() })
  expect(ticketQueue(snapshot(host), store.tickets.open()).find(item => item.ticket.id === 'b')!.parent).toBeNull()
})

it('points a Ticket with no Channel and an attention at the front-hall conversation in its row and detail', () => {
  const host = frontViews('session-front')
  live('t1')
  store.tickets.save({ ...store.tickets.get('t1')!, attention: { id: 'a1', question: '需要回答吗？', askedAt: at } })
  const front = { source: 'session', url: '', label: { zh: 'DSH 会话', en: 'DSH session' }, sessionId: 'session-front' }
  // 配置了「回复集中到」：前厅就是它。
  expect(ticketRow(snapshot(host), store.tickets.get('t1')!)).toMatchObject({ stage: 'person', action: 'answer', reply: front })
  expect(ticketDetail(host, 't1')).toMatchObject({ reply: front })
  // 没配置时回落到主会话（masterId）。
  store.saveSettings({ ...store.settings(), sources: { ...store.settings().sources, session: { enabled: true, config: {} } } })
  const main = { ...front, sessionId: 'master' }
  expect(ticketRow(snapshot(host), store.tickets.get('t1')!)).toMatchObject({ reply: main })
  expect(ticketDetail(host, 't1')).toMatchObject({ reply: main })
})

it('keeps the first Channel as the reply target when the Ticket has one', () => {
  const host = frontViews('session-front')
  live('t1')
  store.tickets.save({ ...store.tickets.get('t1')!, channels: [feishuChannel('oc_1', 'om_1')],
    attention: { id: 'a1', question: '需要回答吗？', askedAt: at } })
  // 有渠道的工单一律回它问的地方，不因前厅配置而改道。
  expect(ticketRow(snapshot(host), store.tickets.get('t1')!).reply).toMatchObject({ source: 'feishu',
    url: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_1' })
  expect(ticketDetail(host, 't1')!.reply).toMatchObject({ source: 'feishu' })
})

it('projects the component health and the four axes from the stored snapshot and proposal metadata', () => {
  const snapshot = componentsView({ at: '2026-12-23T12:00:00.000Z', sourceFiles: 10, sourceLines: 100, maxModuleLines: 20,
    largeModules: 0, duplicateGroups: 0, growthStreak: 0, componentsTotal: 3, deadExports: 4, orphanFiles: 2, unusedBundles: 1,
    truncated: true, orphanFileSamples: ['src/lonely.ts'], unusedBundleSamples: ['@local/old'], netLineDelta: -5,
    components: [{ name: 'kernel', repoClass: 'own_public', files: 2, lines: 50, maxModuleLines: 30, deadExports: 4, orphanFiles: 2 }] })
  expect(snapshot).toMatchObject({ total: 3, deadExports: 4, orphanFiles: 2, unusedBundles: 1, truncated: true, netLineDelta: -5 })
  expect(snapshot!.items[0]).toMatchObject({ name: 'kernel', repoClass: 'own_public' })
  expect(componentsView(undefined)).toBeUndefined()
  // Order reads severity x over-line x component weight x saving yield; only open proposals are red lines.
  const base = { target: 'x', hypothesis: 'h', evidence: 'e', expectedDelta: 'd', risk: 'low' as const, baselineMetrics: {},
    createdAt: '2026-12-23T12:00:00.000Z' }
  const axes = axisViews([
    { ...base, proposalId: 'p1', fingerprint: 'arch:a', status: 'sent', axis: 'anti_bloat', priorityScore: 9, targetComponent: 'kernel' },
    { ...base, proposalId: 'p2', fingerprint: 'arch:b', status: 'draft', axis: 'anti_bloat', priorityScore: 4 },
    { ...base, proposalId: 'p3', fingerprint: 'perf:a', status: 'verified_gain', axis: 'perf_cost', priorityScore: 6 },
    { ...base, proposalId: 'p4', fingerprint: 'flow:a', status: 'dismissed', axis: 'flow_waste' },
    { ...base, proposalId: 'p5', fingerprint: 'old:x', status: 'sent' },
  ])
  expect(axes.map(view => view.axis)).toEqual([...MAINTENANCE_AXES])
  const anti = axes.find(view => view.axis === 'anti_bloat')!
  expect(anti).toMatchObject({ proposals: 2, open: 2, verifiedGain: 0, verifiedRegress: 0 })
  expect(anti.redLines.map(line => line.fingerprint)).toEqual(['arch:a', 'arch:b'])
  expect(anti.redLines[0]).toMatchObject({ priorityScore: 9, targetComponent: 'kernel', risk: 'low' })
  expect(axes.find(view => view.axis === 'perf_cost')).toMatchObject({ proposals: 1, open: 0, verifiedGain: 1 })
  expect(axes.find(view => view.axis === 'flow_waste')).toMatchObject({ proposals: 1, open: 0 })
  // A proposal without an axis belongs to none of the four (older rows are not guessed into an axis).
  expect(axes.reduce((sum, view) => sum + view.proposals, 0)).toBe(4)
})

it('carries the components, axes and surface projections on the maintenance view, omitting absent sources', () => {
  const host = { store, sources: { kind: () => undefined }, links: () => () => ({ url: '', label: { zh: '', en: '' } }) } as never
  const base = { target: 'x', hypothesis: 'h', evidence: 'e', expectedDelta: 'd', risk: 'low' as const, baselineMetrics: {},
    createdAt: '2026-12-23T12:00:00.000Z' }
  const withData = maintenanceView(host, { proposals: [{ ...base, proposalId: 'p1', fingerprint: 'arch:a', status: 'sent', axis: 'anti_bloat' }],
    days: [], architecture: { at: '2026-12-23T12:00:00.000Z', sourceFiles: 1, sourceLines: 10, maxModuleLines: 10, largeModules: 0,
      duplicateGroups: 0, growthStreak: 0, deadExports: 0, orphanFiles: 0, components: [] },
    surface: { at: '2026-12-23T12:00:00.000Z', windowDays: 30, tools: 2, skills: 1, zeroCallTools: ['cold-tool'], zeroCallSkills: [] } }, 0, 20)
  expect(withData.components).toMatchObject({ total: 0, deadExports: 0, orphanFiles: 0 })
  expect(withData.axes!.find(view => view.axis === 'anti_bloat')).toMatchObject({ proposals: 1, open: 1 })
  expect(withData.surface).toMatchObject({ zeroCallTools: ['cold-tool'], windowDays: 30 })
  const bare = maintenanceView(host, { proposals: [], days: [] }, 0, 20)
  expect(bare.components).toBeUndefined()
  expect(bare.surface).toBeUndefined()
  expect(bare.axes!.map(view => view.axis)).toEqual([...MAINTENANCE_AXES])
})
