/**
 * The maintenance loop's own tests: every probe category with a clean and a mismatched case, stable fingerprints,
 * the repair bridge's dedup/cool-down/re-green gates, and the RSI proposal ledger.
 *
 * They run on a real Store in a temporary directory with injected files, clock and tax measurement, so a probe reads
 * exactly what the Runtime would give it without starting a host.
 */
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import type { MainSessionPreset } from '../src/app/sessions.ts'
import { SettingsSchema } from '../src/policy.ts'
import { KV } from '../src/kv.ts'
import { LIMITS } from '../src/limits.ts'
import { FOLLOWUP_BACKLOG, TAX_PRESSURE } from '../src/maintenance/thresholds.ts'
import { liveMaintenance, MAINTENANCE_OCCURRENCES, type Ticket, type Trigger } from '../src/core/index.ts'
import type { ProcessErrorOccurrences } from '../src/app/process-errors.ts'
import { inspect, pluginMounts, PROBES, reverify, type FileAccess, type InspectorDeps, type Probe } from '../src/maintenance/inspector.ts'
import type { PrefixMeasure } from '../src/app/tax.ts'
import { RepairBridge } from '../src/maintenance/repair-bridge.ts'
import { Rsi } from '../src/maintenance/rsi.ts'
import { Maintenance, MAINTENANCE_INTERVAL_MS } from '../src/maintenance/service.ts'
import type { MaintenanceProbeFinding, MaintenanceProposalView } from '../src/app/views/maintenance.ts'
import type { ViewHost } from '../src/app/views/records.ts'

let directory: string
let store: Store
const NOW = '2026-12-19T12:00:00.000Z'
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'dsh-superagent-maintenance-')); store = new Store(join(directory, 'orchestrator.sqlite')) })
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })

const ticket = (id: string, extra: Partial<Ticket> = {}): Ticket => ({ id, title: id, decisionId: 'd', channels: [], assignments: [], inputs: [],
  undelivered: [], createdAt: NOW, updatedAt: NOW, origin: { triggerId: 'e1', triggerIds: ['e1'] },
  mandate: { strength: 'explicit', policyVersion: 'v', basis: { via: 'listed' }, actor: { source: 'feishu', id: 'ou_a' }, scope: '' }, ...extra })
const trigger = (id: string, at: string, text = 'hello', extra: Partial<Trigger> = {}): Trigger => ({ id, source: 'feishu', threads: [{ source: 'feishu', id: 'oc_1:om_1' }],
  actor: { source: 'feishu', id: 'ou_a' }, human: true, at, text, meta: {}, ...extra })
/** File seams over maps keyed by the exact path the probe joins; hashes and sizes can be given per path. */
function fakeFiles(entries: Record<string, string> = {}, listings: Record<string, string[]> = {}, hashes: Record<string, string> = {},
  sizes: Record<string, number> = {}): Partial<FileAccess> {
  return { read: async path => entries[path], list: async dir => listings[dir] ?? [],
    hash: async path => hashes[path] ?? createHash('sha256').update(entries[path] ?? '').digest('hex').toUpperCase(),
    size: async path => sizes[path] ?? 0 }
}
/** A Source registry with the Session kind only: `frontSession` resolves `replySessionId` through it, as the Runtime does. */
const frontSources = (defaultReply = ''): SourceRegistry => {
  const registry = new SourceRegistry(() => store.settings())
  registry.register({ kind: 'session', title: { zh: '会话', en: 'Session' }, description: { zh: '', en: '' },
    schema: z.object({ replySessionId: z.string().default(defaultReply) }).passthrough(), fields: [], health: [] })
  return registry
}
const deps = (overrides: Partial<InspectorDeps> = {}): InspectorDeps => ({ store, settings: () => store.settings(),
  sources: frontSources(), machine: { stateDir: directory }, now: () => new Date(NOW), ...overrides })
const of = (findings: MaintenanceProbeFinding[], category: MaintenanceProbeFinding['category']) => findings.filter(item => item.category === category)

describe('inspection probes', () => {
  it('config: reads plugin mounts of a layered profile and reports a plugin mounted twice in one layer', async () => {
    const profile = join(directory, 'profile'), layer = join(profile, 'cordis.yml')
    const mount = (body: string): Partial<InspectorDeps> => ({ profileDir: profile,
      files: fakeFiles({ [layer]: body }, { [profile]: [layer] }) })
    const single = ['- insert:', '    - id: dsh-superagent', "      name: dsh-superagent-general", '    - id: tool-jobs', "      name: '@deepseek-ai/dsh-tool-jobs'"].join('\n')
    const findings = of(await inspect(deps(mount(single))), 'config')
    expect(findings.filter(item => item.probeId === 'config.duplicate-mount').map(item => item.severity)).toEqual(['ok'])
    const doubled = ['- insert:', '    - id: tool-jobs', "      name: '@deepseek-ai/dsh-tool-jobs'", '    - id: tool-jobs-again',
      "      name: '@deepseek-ai/dsh-tool-jobs'"].join('\n')
    const [mismatch] = of(await inspect(deps(mount(doubled))), 'config').filter(item => item.probeId === 'config.duplicate-mount')
    expect(mismatch).toMatchObject({ severity: 'mismatch', category: 'config' })
    expect(mismatch!.evidence).toContain('tool-jobs')
    expect(mismatch!.evidence).toContain(':3,5')
    // Mounts in different presets are different layers, so the same plugin there is not a double mount.
    const presets = ['    - id: p1', '      plugins:', "        - id: persona", "          name: '@deepseek-ai/dsh-persona'", '    - id: p2',
      '      plugins:', "        - id: persona", "          name: '@deepseek-ai/dsh-persona'"].join('\n')
    expect(pluginMounts(layer, presets).map(item => item.layer)).toEqual(['cordis.yml#p1', 'cordis.yml#p2'])
  })

  it('config: compares the deployment ledger with the shared lib, and the settings revision with the live settings', async () => {
    const shared = join(directory, 'shared'), lib = join(shared, 'lib'), index = join(lib, 'index.js')
    const ledger = join(shared, '.git', 'superagent-deploy', 'ledger.jsonl')
    const line = JSON.stringify({ at: '2026-12-18T00:00:00Z', ticket: '259f326e', build: { commit: 'abcdef1234567' }, files: { 'index.js': 'KNOWN' } })
    const base = { sharedDir: shared, files: fakeFiles({ [ledger]: `${line}\n` }, { [lib]: [index] }, { [index]: 'KNOWN' }) }
    expect(of(await inspect(deps(base)), 'config').filter(item => item.probeId === 'config.lib-ledger').map(item => item.severity)).toEqual(['ok'])
    const drifted = { ...base, files: fakeFiles({ [ledger]: `${line}\n` }, { [lib]: [index] }, { [index]: 'CHANGED' }) }
    const [mismatch] = of(await inspect(deps(drifted)), 'config').filter(item => item.probeId === 'config.lib-ledger')
    expect(mismatch).toMatchObject({ severity: 'mismatch', fingerprint: 'config:lib-ledger' })
    expect(mismatch!.evidence).toContain('index.js: 台账 KNOWN → 现在 CHANGED')
    // A revision number without its snapshot is a drift the panel would show but nothing could resolve.
    store.set(KV.settings.revision, 7)
    const [drift] = of(await inspect(deps()), 'config').filter(item => item.probeId === 'config.settings-drift')
    expect(drift).toMatchObject({ severity: 'mismatch' })
    expect(drift!.evidence).toContain('settings-version:7')
  })

  it('session: reports a silent open ticket without hold and a leftover assignment of an ended one', async () => {
    store.saveSettings(SettingsSchema.parse({}))
    store.tickets.save(ticket('fresh'))
    // stale-ticket, dead-hold and leftover-archive each report one ok.
    expect(of(await inspect(deps()), 'session').map(item => item.severity)).toEqual(['ok', 'ok', 'ok'])
    store.tickets.save(ticket('stuck', { updatedAt: '2026-12-17T12:00:00.000Z', assignments: [{ id: 'a1', state: 'running', createdAt: NOW }] }))
    const stuck = of(await inspect(deps()), 'session').filter(item => item.severity === 'mismatch')
    expect(stuck).toHaveLength(1)
    expect(stuck[0]!.evidence).toContain('ticket stuck')
    expect(stuck[0]!.evidence).toContain('48.0h')
    expect(stuck[0]!.evidence).toContain('a1 状态 running')
    // A hold or a question to a person is a legitimate wait while the prerequisite it names is open; an unconditional
    // wait is dead under the 2026-12-27 prerequisite-only hold rule.
    store.tickets.save(ticket('held', { updatedAt: '2026-12-17T12:00:00.000Z',
      hold: { at: NOW, reason: 'waiting', kind: 'waiting_tickets', watchTickets: ['fresh'] } }))
    expect(of(await inspect(deps()), 'session').filter(item => item.severity === 'mismatch')).toHaveLength(1)
    // An ended ticket with a running assignment is a Session the end did not archive.
    store.tickets.save(ticket('ended', { ended: { at: '2026-12-18T00:00:00.000Z', by: 'executor', outcome: 'completed' },
      assignments: [{ id: 'a2', state: 'running', createdAt: NOW }] }))
    const leftover = of(await inspect(deps()), 'session').find(item => item.probeId === 'session.leftover-archive')
    expect(leftover).toMatchObject({ severity: 'mismatch' })
    expect(leftover!.evidence).toContain('a2=running')
  })

  it('session: keeps a silent ticket whose executor Session is live and still reports one whose executors are not', async () => {
    store.saveSettings(SettingsSchema.parse({}))
    store.tickets.save(ticket('working', { updatedAt: '2026-12-19T09:00:00.000Z', assignments: [{ id: 'a1', state: 'pending', createdAt: NOW }] }))
    const stale = async (overrides: Partial<InspectorDeps> = {}) => of(await inspect(deps(overrides)), 'session')
      .find(item => item.probeId === 'session.stale-ticket')
    // Three hours of silence with a pending Assignment is a stall while the live set is unknown.
    expect(await stale()).toMatchObject({ severity: 'mismatch', fingerprint: 'session:stale-ticket:working' })
    expect((await stale())!.evidence).toContain('判据 Assignment 推断（宿主未提供活会话集合）')
    // The worker Session is running: the executor works in its worktree without writing the ticket row.
    const running = await stale({ liveSessions: () => new Set(['worker-working']), executorSessions: id => [`worker-${id}`, `review-${id}`] })
    expect(running).toMatchObject({ severity: 'ok' })
    expect(running!.evidence).toContain('判据 活会话集合')
    // A readable live set without this ticket's executors is still a stall, not a silent pass.
    const dead = await stale({ liveSessions: () => new Set(['worker-other']), executorSessions: id => [`worker-${id}`] })
    expect(dead).toMatchObject({ severity: 'mismatch' })
    expect(dead!.evidence).toContain('在跑 0 个')
  })

  it('session: keeps the Assignment judgement when the live set is unreadable or the executor list is empty', async () => {
    store.saveSettings(SettingsSchema.parse({}))
    store.tickets.save(ticket('working', { updatedAt: '2026-12-19T09:00:00.000Z', assignments: [{ id: 'a1', state: 'pending', createdAt: NOW }] }))
    const stale = async (overrides: Partial<InspectorDeps> = {}) => of(await inspect(deps(overrides)), 'session')
      .find(item => item.probeId === 'session.stale-ticket')
    // An unreadable live table is not "no Session is alive": the Assignment judgement stays.
    const unreadable = await stale({ liveSessions: () => undefined, executorSessions: id => [`worker-${id}`] })
    expect(unreadable).toMatchObject({ severity: 'mismatch' })
    expect(unreadable!.evidence).toContain('判据 Assignment 推断（宿主未提供活会话集合）')
    // A live set without the executor list cannot tell which Session belongs to the ticket.
    const noList = await stale({ liveSessions: () => new Set(['worker-working']) })
    expect(noList).toMatchObject({ severity: 'mismatch' })
    expect(noList!.evidence).toContain('判据 Assignment 推断（无执行体会话列表）')
  })

  it('session: judges the main Session preset generation and skips when nothing is readable', async () => {
    const generation = {}
    const main = (overrides: Partial<MainSessionPreset> = {}): MainSessionPreset => ({ sessionId: 'orchestrator-1',
      recorded: 'dsh-superagent-router', running: 'dsh-superagent-router', listed: true, boundParent: generation, currentGeneration: generation, ...overrides })
    const probe = async (value?: Partial<MainSessionPreset>) => (await inspect(deps(value ? { mainPreset: main(value) } : {})))
      .filter(item => item.probeId === 'session.retired-preset')
    expect((await inspect(deps())).filter(item => item.probeId === 'session.retired-preset')).toEqual([])
    // No seam, or too little to judge: the probe is skipped rather than reporting a made-up ok.
    expect(await probe({ listed: undefined })).toEqual([])
    expect(await probe({ boundParent: undefined, currentGeneration: undefined })).toEqual([])
    expect((await probe({})).map(item => item.severity)).toEqual(['ok'])
    // An unreadable running preset is neither drift nor ok; a read answer of "nothing bound" is drift.
    expect(await probe({ running: undefined })).toEqual([])
    const unbound = await probe({ running: null })
    expect(unbound[0]).toMatchObject({ severity: 'mismatch' })
    expect(unbound[0]!.evidence).toContain('运行态 未绑定')
    const retired = await probe({ listed: false })
    expect(retired).toHaveLength(1)
    expect(retired[0]).toMatchObject({ severity: 'mismatch', category: 'session', fingerprint: 'session:retired-preset:orchestrator-1' })
    expect(retired[0]!.evidence).toContain('dsh-superagent-router')
    expect(retired[0]!.evidence).toContain('不在册')
    expect((await probe({ refused: true }))[0]).toMatchObject({ severity: 'mismatch' })
    const old = await probe({ currentGeneration: {} })
    expect(old[0]!.severity).toBe('mismatch')
    expect(old[0]!.evidence).toContain('仍绑旧代际')
    const drifted = await probe({ running: 'other' })
    expect(drifted[0]!.severity).toBe('mismatch')
    expect(drifted[0]!.evidence).toContain('运行态 other')
    // The same problem keeps one fingerprint, and the clock never enters it.
    expect((await probe({ listed: false, running: 'other' }))[0]!.fingerprint).toBe(retired[0]!.fingerprint)
  })

  it('channel: reports double-sent triggers, leaked injection blocks, and a failing outbox', async () => {
    store.triggers.save(trigger('t1', '2026-12-19T00:00:00.000Z'))
    store.triggers.save(trigger('t2', '2026-12-19T00:00:00.500Z'))
    store.triggers.save(trigger('t3', '2026-12-19T00:00:00.700Z', 'hello'))
    const doubled = of(await inspect(deps()), 'channel').filter(item => item.probeId === 'channel.double-send' && item.severity === 'mismatch')
    // t1/t2 and t2/t3 share one fingerprint: one problem, one finding.
    expect(doubled).toHaveLength(1)
    expect(doubled[0]!.evidence).toContain('t1')
    store.triggers.save(trigger('slow', '2026-12-19T00:00:05.000Z'))
    store.triggers.save(trigger('injected', '2026-12-19T00:01:00.000Z', 'x <system-reminder>hidden</system-reminder>'))
    const injected = of(await inspect(deps()), 'channel').find(item => item.probeId === 'channel.injected-block')
    expect(injected).toMatchObject({ severity: 'mismatch' })
    expect(injected!.evidence).toContain('<system-reminder>')
    const insert = store.db.prepare("INSERT INTO effect (kind, key, value, seq, attempts, error, due, since) VALUES ('reply', ?, '{}', ?, ?, ?, 0, ?)")
    for (let index = 0; index < 20; index++) insert.run(`m${index}`, index, index === 19 ? 3 : 0, index === 19 ? 'boom' : '', NOW)
    const outbox = of(await inspect(deps()), 'channel').filter(item => item.probeId === 'channel.outbox')
    expect(outbox.map(item => item.severity).sort()).toEqual(['mismatch', 'warn'])
    expect(outbox.find(item => item.severity === 'mismatch')!.evidence).toContain('attempts=3')
  })

  /**
   * followup_tail 与 attention 都经契约总线送达前厅：同事项契约已存在时，发往前厅主会话的 outbox 纯文本是双发。
   * attention 按 receipt 对应的 attentionId 精确匹配，不误伤同工单后续全新 attention。
   * 扫的是已落 receipt 的全部状态：待发（pending）与已发（sent）都算，sent 才是真双发发生的那一刻。
   */
  it('channel: flags front-hall followup/attention duplicates when the same-matter contract exists (exact attention match)', async () => {
    store.set(KV.runtime.masterId, 'master')
    store.saveSettings({ ...store.settings(), sources: { session: { enabled: true, config: { replySessionId: 'front' } } } })
    // Same matter contracts exist (the contract bus already carries them).
    store.contracts.save({ id: 'c1', dedupeKey: 'followup-tail:ticket-1', kind: 'followup_tail', status: 'open',
      sourceTicketId: 'ticket-1', summary: 'tail', facts: 'f', createdAt: NOW })
    store.contracts.save({ id: 'c2', dedupeKey: 'attention:ticket-1:att-1', kind: 'attention', status: 'open',
      sourceTicketId: 'ticket-1', summary: 'ask', facts: 'f', createdAt: NOW })
    const probe = async () => of(await inspect(deps()), 'channel').filter(item => item.probeId === 'channel.front-contract-duplicate')
    // 还没出门的 followup_tail：同样算双发风险。
    const pending = { id: 'r1', channel: { source: 'session', thread: 'front', address: { sessionId: 'front' } },
      text: 'dup', kind: 'reply' as const, ticketId: 'ticket-1', status: 'pending' as const, purpose: 'followup' as const }
    store.receipts.add(pending)
    // attention ask 已经出门：同一 attentionId 的契约已存在，属于前厅双发。
    const sent = { id: 'r2', channel: { source: 'session', thread: 'front', address: { sessionId: 'front' } },
      text: 'dup2', kind: 'reply' as const, ticketId: 'ticket-1', status: 'pending' as const, purpose: 'attention' as const, attentionId: 'att-1' }
    store.receipts.add(sent)
    store.receipts.settle(sent, 'sent')
    // 同工单后续全新 attention（不同 attentionId）不被旧契约误伤。
    const fresh = { id: 'r4', channel: { source: 'session', thread: 'front', address: { sessionId: 'front' } },
      text: 'fresh', kind: 'reply' as const, ticketId: 'ticket-1', status: 'pending' as const, purpose: 'attention' as const, attentionId: 'att-2' }
    store.receipts.add(fresh)
    // 非前厅会话（独立 session）即使契约在也不是双发。
    const side = { id: 'r3', channel: { source: 'session', thread: 'session-side', address: { sessionId: 'session-side' } },
      text: 'side', kind: 'reply' as const, ticketId: 'ticket-1', status: 'pending' as const, purpose: 'followup' as const }
    store.receipts.add(side)
    const bad = await probe()
    expect(bad.map(item => item.fingerprint).sort()).toEqual(['channel:front-contract-duplicate:r1', 'channel:front-contract-duplicate:r2'])
    const byId = Object.fromEntries(bad.map(item => [item.fingerprint, item]))
    expect(byId['channel:front-contract-duplicate:r1']).toMatchObject({ severity: 'mismatch' })
    expect(byId['channel:front-contract-duplicate:r1']!.evidence).toContain('status=pending')
    expect(byId['channel:front-contract-duplicate:r1']!.evidence).toContain('ticket=ticket-1')
    expect(byId['channel:front-contract-duplicate:r2']!.evidence).toContain('purpose=attention')
    expect(byId['channel:front-contract-duplicate:r2']!.evidence).toContain('同事项 attention 契约已存在')
  })

  it('channel: does not report the duplicate its own gate blocked, nor one whose contract is gone', async () => {
    store.set(KV.runtime.masterId, 'master')
    store.saveSettings({ ...store.settings(), sources: { session: { enabled: true, config: { replySessionId: 'front' } } } })
    const probe = async () => of(await inspect(deps()), 'channel').filter(item => item.probeId === 'channel.front-contract-duplicate')
    const blocked = { id: 'r1', channel: { source: 'session', thread: 'front', address: { sessionId: 'front' } },
      text: 'blocked', kind: 'reply' as const, ticketId: 'ticket-1', status: 'pending' as const, purpose: 'followup' as const }
    store.receipts.add(blocked)
    // 闸门正确拦下的那条正是这道闸的产物：dropped + contractBusDuplicate 不是双发。
    store.receipts.settle(blocked, 'contractBusDuplicate')
    expect(await probe()).toMatchObject([{ severity: 'ok' }])
    // 同事项契约不存在：那条 outbox 纯文本不是重复（例如 2026-12-24 之前的存量、或契约已被前厅处理掉）。
    store.contracts.save({ id: 'c1', dedupeKey: 'followup-tail:other', kind: 'followup_tail', status: 'open',
      sourceTicketId: 'ticket-other', summary: 'tail', facts: 'f', createdAt: NOW })
    const unrelated = { id: 'r2', channel: { source: 'session', thread: 'front', address: { sessionId: 'front' } },
      text: 'ok', kind: 'reply' as const, ticketId: 'ticket-1', status: 'pending' as const, purpose: 'followup' as const }
    store.receipts.add(unrelated)
    store.receipts.settle(unrelated, 'sent')
    expect(await probe()).toMatchObject([{ severity: 'ok' }])
  })

  it('channel: counts only the main Session as the front hall when no replySessionId is configured', async () => {
    store.set(KV.runtime.masterId, 'master')
    store.contracts.save({ id: 'c1', dedupeKey: 'followup-tail:ticket-1', kind: 'followup_tail', status: 'open',
      sourceTicketId: 'ticket-1', summary: 'tail', facts: 'f', createdAt: NOW })
    const receipt = (id: string, sessionId: string) => ({ id, channel: { source: 'session', thread: sessionId, address: { sessionId } },
      text: id, kind: 'reply' as const, ticketId: 'ticket-1', status: 'pending' as const, purpose: 'followup' as const })
    store.receipts.add(receipt('r1', 'master'))
    store.receipts.add(receipt('r2', 'front'))
    const bad = of(await inspect(deps()), 'channel').filter(item => item.probeId === 'channel.front-contract-duplicate')
    expect(bad.map(item => item.fingerprint)).toEqual(['channel:front-contract-duplicate:r1'])
  })

  it('channel: skips the front-contract probe when the host gives it no Source registry', async () => {
    store.set(KV.runtime.masterId, 'master')
    const findings = of(await inspect(deps({ sources: undefined })), 'channel')
      .filter(item => item.probeId === 'channel.front-contract-duplicate')
    expect(findings).toEqual([])
  })

  it('channel: resolves the front reply Session through the Source registry, not the raw settings', async () => {
    store.set(KV.runtime.masterId, 'master')
    store.saveSettings({ ...store.settings(), sources: { session: { enabled: true, config: {} } } })
    store.contracts.save({ id: 'c1', dedupeKey: 'followup-tail:ticket-1', kind: 'followup_tail', status: 'open',
      sourceTicketId: 'ticket-1', summary: 'tail', facts: 'f', createdAt: NOW })
    const dup = { id: 'r1', channel: { source: 'session', thread: 'front', address: { sessionId: 'front' } },
      text: 'dup', kind: 'reply' as const, ticketId: 'ticket-1', status: 'pending' as const, purpose: 'followup' as const }
    store.receipts.add(dup)
    const bad = of(await inspect(deps({ sources: frontSources('front') })), 'channel')
      .filter(item => item.probeId === 'channel.front-contract-duplicate')
    expect(bad.map(item => item.fingerprint)).toEqual(['channel:front-contract-duplicate:r1'])
  })

  // 2026-12-19（工单 0d507abc）：同一批历史 trigger 每轮巡检都被重报，冷却过后又是一张新维修单。
  it('channel: reports a leaked injection once, keeps it while its repair is live, and stops after it ends', async () => {
    store.triggers.save(trigger('injected', '2026-12-19T00:01:00.000Z', 'x <system-reminder>hidden</system-reminder>'))
    const probe = async () => of(await inspect(deps()), 'channel').find(item => item.probeId === 'channel.injected-block')
    expect(await probe()).toMatchObject({ severity: 'mismatch', fingerprint: 'channel:injected-block:injected' })
    // 维修单在办：同一份证据仍要报，探针不能替在办的维修单判复绿。
    store.set(KV.maintenance.mismatch('channel:injected-block:injected'), { probeId: 'channel.injected-block',
      code: 'maintenance.probe.channel.injected-block.mismatch', severity: 'mismatch', count: 1, firstAt: NOW, lastAt: NOW,
      evidence: 'trigger injected', ticketId: 'repair' })
    store.tickets.save(ticket('repair', { maintenance: { problem: { code: 'maintenance.probe.channel.injected-block.mismatch', detail: 'x' }, occurrences: 3, at: NOW } }))
    expect(await probe()).toMatchObject({ severity: 'mismatch' })
    // 工单结束：trigger 正文不可变，同一指纹不再重报。
    store.tickets.save({ ...store.tickets.get('repair')!, ended: { at: NOW, by: 'executor', outcome: 'completed' } })
    expect(await probe()).toMatchObject({ severity: 'ok' })
    // 新的一条注入仍被抓住：抑制只针对已入案的指纹。
    store.triggers.save(trigger('injected-2', '2026-12-19T00:02:00.000Z', '<system-reminder>again</system-reminder>'))
    expect(await probe()).toMatchObject({ severity: 'mismatch', fingerprint: 'channel:injected-block:injected-2' })
  })

  // 2026-12-22（工单 d8e8a90f）：旧判据只查入站 trigger 同内容 2 秒双发；真实重复是跨窗口、正文不同：
  // review 交卷时独发窗送 close-request（id close-request:<单>:<proposedAt>），关单后旧钩子又送
  // followups:<单>:<endedAt> / verify:<单>:<endedAt>（同一批余项、不同请求 id）。close() 以 pending.at 结束工单
  // （core/tickets.ts 的 close），所以两条决策 id 的时间戳逐字相同：判据是同一 (工单, 时间戳) 上两种决策都送达过，
  // 不是一个拍出来的时间窗。
  it('channel: reports one ticket\'s close request and its follow-up or verification resend under the same timestamp', async () => {
    const P = '2026-12-19T10:00:00.000Z'
    const Q = '2026-12-19T10:30:00.000Z'
    const R = '2026-12-19T11:00:00.000Z'
    const delivered = (id: string, at: string): void => store.set(KV.runtime.decisionDelivered(id), at)
    const resends = async (): Promise<string[]> => of(await inspect(deps()), 'channel')
      .filter(item => item.probeId === 'channel.decision-resend' && item.severity === 'mismatch').map(item => item.fingerprint).sort()
    // 样张：同一单同一批余项先 close-request 后 followups，相隔一分钟、正文不同、请求 id 不同。
    store.tickets.save(ticket('t1', { ended: { at: P, by: 'orchestrator', outcome: 'completed' }, followups: ['收尾 A'] }))
    delivered(`close-request:t1:${P}`, '2026-12-19T10:00:01.000Z')
    delivered(`followups:t1:${P}`, '2026-12-19T10:01:00.000Z')
    const [hit] = of(await inspect(deps()), 'channel').filter(item => item.probeId === 'channel.decision-resend')
    expect(hit).toMatchObject({ severity: 'mismatch', fingerprint: `channel:decision-resend:t1:${P}` })
    expect(hit!.evidence).toContain(`close-request:t1:${P}`)
    expect(hit!.evidence).toContain(`followups:t1:${P}`)
    // 旧的 trigger 判据抓不到这个样张（没有入站 trigger 双发），但它自己仍然工作：2 秒内同内容的两条照旧命中。
    expect(of(await inspect(deps()), 'channel').find(item => item.probeId === 'channel.double-send')).toMatchObject({ severity: 'ok' })
    store.triggers.save(trigger('t1a', '2026-12-19T00:00:00.000Z'))
    store.triggers.save(trigger('t1b', '2026-12-19T00:00:00.500Z'))
    expect(of(await inspect(deps()), 'channel').find(item => item.probeId === 'channel.double-send')).toMatchObject({ severity: 'mismatch' })
    // close-request 之后跟核验决策，同样是重发。
    delivered(`close-request:t2:${Q}`, '2026-12-19T10:30:01.000Z')
    delivered(`verify:t2:${Q}`, '2026-12-19T10:31:00.000Z')
    expect(await resends()).toEqual([`channel:decision-resend:t1:${P}`, `channel:decision-resend:t2:${Q}`])
    // 两轮合法预结案：同一单的两个 proposedAt，没有重发就不命中（旧的提议不被新的提议连坐）。
    delivered(`close-request:t3:${P}`, '2026-12-19T10:00:02.000Z')
    delivered(`close-request:t3:${Q}`, '2026-12-19T10:30:02.000Z')
    // 不同的余项意味着不同的 proposedAt（tickets.ts：内容变了才算新一轮预结案），时间戳对不上就不算同一件事。
    delivered(`followups:t4:${Q}`, '2026-12-19T10:31:00.000Z')
    // 不同单：同一时间戳也不算。
    delivered(`close-request:t5:${R}`, '2026-12-19T11:00:01.000Z')
    delivered(`followups:t6:${R}`, '2026-12-19T11:01:00.000Z')
    // 正常核验：没有对应 close-request 的 verify 不命中；同一条 id 重复写也不多报。
    delivered(`verify:t7:${R}`, '2026-12-19T11:02:00.000Z')
    delivered(`verify:t2:${Q}`, '2026-12-19T11:03:00.000Z')
    // 24 小时外的是历史，不重报。
    delivered(`close-request:t8:2026-12-17T09:00:00.000Z`, '2026-12-17T09:00:01.000Z')
    delivered(`followups:t8:2026-12-17T09:00:00.000Z`, '2026-12-17T09:01:00.000Z')
    expect(await resends()).toEqual([`channel:decision-resend:t1:${P}`, `channel:decision-resend:t2:${Q}`])
  })

  it('channel: reports one ticket\'s close request and close-reminder resend under the same timestamp', async () => {
    const P = '2026-12-19T10:00:00.000Z'
    const delivered = (id: string, at: string): void => store.set(KV.runtime.decisionDelivered(id), at)
    const resends = async (): Promise<string[]> => of(await inspect(deps()), 'channel')
      .filter(item => item.probeId === 'channel.decision-resend' && item.severity === 'mismatch').map(item => item.fingerprint).sort()
    // close-request 已送达，随后同一 pendingClose.proposedAt 的 close-reminder 又送达：旧正则/配对不含 close-reminder 时漏检。
    store.tickets.save(ticket('t-remind', { ended: undefined, followups: ['收尾 A'] }))
    delivered(`close-request:t-remind:${P}`, '2026-12-19T10:00:01.000Z')
    delivered(`close-reminder:t-remind:${P}`, '2026-12-19T10:02:00.000Z')
    const [hit] = of(await inspect(deps()), 'channel').filter(item => item.probeId === 'channel.decision-resend')
    expect(hit).toMatchObject({ severity: 'mismatch', fingerprint: `channel:decision-resend:t-remind:${P}` })
    expect(hit!.evidence).toContain(`close-request:t-remind:${P}`)
    expect(hit!.evidence).toContain(`close-reminder:t-remind:${P}`)
    // 只有 close-reminder 自身（没有对应 close-request）不构成“close-request 后重发”。
    delivered(`close-reminder:t-remind-only:${P}`, '2026-12-19T10:03:00.000Z')
    expect(await resends()).toEqual([`channel:decision-resend:t-remind:${P}`])
  })

  // 交付记录不可变：同一 (工单, 时间戳) 报过一次，账本里的维修单结束之后不再重报（与 channel.injected-block 同一做法）。
  it('channel: keeps a resent decision reported while its repair is live and stops after it ends', async () => {
    const P = '2026-12-19T10:00:00.000Z'
    const fingerprint = `channel:decision-resend:t1:${P}`
    store.set(KV.runtime.decisionDelivered(`close-request:t1:${P}`), '2026-12-19T10:00:01.000Z')
    store.set(KV.runtime.decisionDelivered(`followups:t1:${P}`), '2026-12-19T10:01:00.000Z')
    const probe = async () => of(await inspect(deps()), 'channel').find(item => item.probeId === 'channel.decision-resend')
    expect(await probe()).toMatchObject({ severity: 'mismatch', fingerprint })
    // 维修单在办：同一份证据仍要报，探针不替在办的维修单判复绿。
    store.set(KV.maintenance.mismatch(fingerprint), { probeId: 'channel.decision-resend', code: 'maintenance.probe.channel.decision-resend.mismatch',
      severity: 'mismatch', count: 1, firstAt: NOW, lastAt: NOW, evidence: 'x', ticketId: 'repair' })
    store.tickets.save(ticket('repair', { maintenance: { problem: { code: 'maintenance.probe.channel.decision-resend.mismatch', detail: 'x' }, occurrences: 3, at: NOW } }))
    expect(await probe()).toMatchObject({ severity: 'mismatch' })
    store.tickets.save({ ...store.tickets.get('repair')!, ended: { at: NOW, by: 'executor', outcome: 'completed' } })
    expect(await probe()).toMatchObject({ severity: 'ok' })
  })

  it('budget: warns before the static-prefix red line and measures the database', async () => {
    const measured = (ratio: number): Record<'orchestrator' | 'worker' | 'review', PrefixMeasure> =>
      Object.fromEntries((['orchestrator', 'worker', 'review'] as const).map(role => [role, {
        chars: Math.round(LIMITS.staticPrefix[role].chars * ratio), bytes: 0, skills: { chars: 0, bytes: 0 }, tools: { chars: 0, bytes: 0 },
        prompts: { chars: 0, bytes: 0 } }])) as Record<'orchestrator' | 'worker' | 'review', PrefixMeasure>
    const database = join(directory, 'orchestrator.sqlite')
    expect(of(await inspect(deps({ tax: () => measured(0.5) })), 'budget').map(item => item.severity)).toEqual(['ok', 'ok', 'ok', 'ok'])
    // The warn boundary is the same share the RSI tax rule reads (`TAX_PRESSURE`), inclusive.
    expect(of(await inspect(deps({ tax: () => measured(TAX_PRESSURE) })), 'budget').filter(item => item.probeId === 'budget.static-prefix').map(item => item.severity))
      .toEqual(['warn', 'warn', 'warn'])
    const over = of(await inspect(deps({ tax: () => measured(1.2), files: fakeFiles({}, {}, {}, { [database]: 2 * 1024 * 1024 * 1024 }) })), 'budget')
    expect(over.filter(item => item.probeId === 'budget.static-prefix').map(item => item.severity)).toEqual(['mismatch', 'mismatch', 'mismatch'])
    expect(over.find(item => item.probeId === 'budget.database')).toMatchObject({ severity: 'mismatch' })
    expect(over.find(item => item.probeId === 'budget.database')!.evidence).toContain(database)
  })

  it('flow: reports a full process-error count without a live repair, and a source ticket that split into a burst', async () => {
    store.set(KV.processErrors.occurrences('missing_tool'), { count: MAINTENANCE_OCCURRENCES, firstAt: NOW, lastAt: NOW })
    const [error] = of(await inspect(deps()), 'flow').filter(item => item.probeId === 'flow.process-error')
    expect(error).toMatchObject({ severity: 'mismatch' })
    expect(error!.evidence).toContain('process-error:missing_tool')
    // A live maintenance ticket of that class owns it.
    store.tickets.save(ticket('repair', { maintenance: { problem: { code: 'missing_tool', detail: 'x' }, occurrences: 3, at: NOW } }))
    expect(of(await inspect(deps()), 'flow').find(item => item.probeId === 'flow.process-error')).toMatchObject({ severity: 'ok' })
    // Six children of one source within ten minutes are a burst; the fingerprint names the source only.
    store.tickets.save(ticket('parent'))
    for (let index = 0; index < 6; index++) store.tickets.save(ticket(`child-${index}`, { createdAt: `2026-12-19T00:0${index}:00.000Z`,
      origin: { triggerId: 'e1', triggerIds: ['e1'], followupOf: 'parent' } }))
    const burst = of(await inspect(deps()), 'flow').find(item => item.probeId === 'flow.split-burst')
    expect(burst).toMatchObject({ severity: 'mismatch', fingerprint: 'flow:split-burst:parent' })
    expect(burst!.evidence).toContain('6 张')
  })

  // 架构 §3.2（阶段一）：扫描历史表的探针只看 max(上次该类维修结案时间, now-24h) 之后的新记录。
  it('history probes: skip records older than the watermark or 24 hours, and report newer ones', async () => {
    const findingOf = async (probeId: string) => (await inspect(deps())).find(item => item.probeId === probeId)
    // Two-day-old 注入与裂变都是历史：已修复的旧账不再每轮复报。
    store.triggers.save(trigger('old-injected', '2026-12-17T06:00:00.000Z', 'x <system-reminder>old</system-reminder>'))
    store.tickets.save(ticket('old-parent'))
    for (let index = 0; index < 6; index++) store.tickets.save(ticket(`old-child-${index}`, { createdAt: `2026-12-17T06:0${index}:00.000Z`,
      origin: { triggerId: 'e1', triggerIds: ['e1'], followupOf: 'old-parent' } }))
    expect(await findingOf('channel.injected-block')).toMatchObject({ severity: 'ok' })
    expect(await findingOf('flow.split-burst')).toMatchObject({ severity: 'ok' })
    // 24 小时窗口内的新记录照常上报。
    store.triggers.save(trigger('recent-injected', '2026-12-18T20:00:00.000Z', 'x <system-reminder>recent</system-reminder>'))
    for (let index = 0; index < 6; index++) store.tickets.save(ticket(`new-child-${index}`, { createdAt: `2026-12-18T20:0${index}:00.000Z`,
      origin: { triggerId: 'e1', triggerIds: ['e1'], followupOf: 'old-parent' } }))
    expect(await findingOf('channel.injected-block')).toMatchObject({ fingerprint: 'channel:injected-block:recent-injected' })
    expect(await findingOf('flow.split-burst')).toMatchObject({ fingerprint: 'flow:split-burst:old-parent' })
    // 维修结案水位线比 24 小时更近时以水位线为准：结案前的旧记录不再触发。
    store.set(KV.maintenance.watermark('channel.injected-block'), { at: '2026-12-19T11:00:00.000Z', reason: 'closed', probeId: 'channel.injected-block' })
    store.triggers.save(trigger('between-injected', '2026-12-19T10:00:00.000Z', 'x <system-reminder>between</system-reminder>'))
    store.triggers.save(trigger('after-injected', '2026-12-19T11:30:00.000Z', 'x <system-reminder>after</system-reminder>'))
    expect(await findingOf('channel.injected-block')).toMatchObject({ fingerprint: 'channel:injected-block:after-injected' })
  })

  it('flow: reads a process-error count whose repair cycle ended as history, not as a waiting problem', async () => {
    const ended = { at: '2026-12-19T11:00:00.000Z', by: 'executor' as const, outcome: 'completed' as const }
    const repair = (id: string, code: string): Ticket => ticket(id, {
      maintenance: { problem: { code, detail: 'x' }, occurrences: MAINTENANCE_OCCURRENCES, at: '2026-12-19T09:30:00.000Z' }, ended })
    // 记录指向已结束的维修单：这一轮已经结束。
    store.tickets.save(repair('repair-a', 'missing_tool'))
    store.set(KV.processErrors.occurrences('missing_tool'), { count: MAINTENANCE_OCCURRENCES, firstAt: NOW, lastAt: '2026-12-19T09:00:00.000Z', ticket: 'repair-a' })
    // 旧记录没有 ticket 字段：同类维修单在最后一次错误之后结束，同样算这一轮结束。
    store.tickets.save(repair('repair-b', 'legacy_tool'))
    store.set(KV.processErrors.occurrences('legacy_tool'), { count: MAINTENANCE_OCCURRENCES, firstAt: NOW, lastAt: '2026-12-19T09:00:00.000Z' })
    expect(of(await inspect(deps()), 'flow').find(item => item.probeId === 'flow.process-error')).toMatchObject({ severity: 'ok' })
    // 维修单结束之后又犯错：仍是错配。
    store.set(KV.processErrors.occurrences('still_open'), { count: MAINTENANCE_OCCURRENCES, firstAt: NOW, lastAt: '2026-12-19T11:30:00.000Z' })
    const [again] = of(await inspect(deps()), 'flow').filter(item => item.probeId === 'flow.process-error')
    expect(again).toMatchObject({ severity: 'mismatch' })
    expect(again!.evidence).toContain('process-error:still_open')
  })

  it('flow: warns at the shared tail-pool threshold and stays ok one below it', async () => {
    const tailed = (count: number): Ticket => ticket('tailed', { ended: { at: NOW, by: 'executor', outcome: 'completed' },
      verification: { state: 'passed', at: NOW }, followups: Array.from({ length: count }, (_, index) => `tail ${index}`) })
    store.tickets.save(tailed(FOLLOWUP_BACKLOG - 1))
    expect(of(await inspect(deps()), 'flow').find(item => item.probeId === 'flow.tail-backlog')).toMatchObject({ severity: 'ok' })
    store.tickets.save(tailed(FOLLOWUP_BACKLOG))
    const backlog = of(await inspect(deps()), 'flow').find(item => item.probeId === 'flow.tail-backlog')
    expect(backlog).toMatchObject({ severity: 'warn' })
    expect(backlog!.evidence).toContain(`warn ${FOLLOWUP_BACKLOG}`)
  })

  it('keeps one finding per fingerprint and degrades a throwing probe to a warn finding', async () => {
    store.triggers.save(trigger('t1', '2026-12-19T00:00:00.000Z'))
    store.triggers.save(trigger('t2', '2026-12-19T00:00:00.100Z'))
    store.triggers.save(trigger('t3', '2026-12-19T00:00:00.200Z'))
    const findings = await inspect(deps({ profileDir: directory, sharedDir: directory,
      files: { read: () => { throw new Error('disk gone') }, list: () => { throw new Error('disk gone') } } }))
    expect(new Set(findings.map(item => item.fingerprint)).size).toBe(findings.length)
    const degraded = findings.filter(item => item.probeId.startsWith('config.'))
    // The probes that read files threw and were degraded; the settings probe read the Store and is ok.
    expect(degraded.filter(item => item.severity === 'warn').length).toBeGreaterThanOrEqual(2)
    expect(degraded.find(item => item.severity === 'warn')!.evidence).toContain('disk gone')
    // Fingerprints do not carry the clock, so the same problem keeps its identity across rounds.
    const later = await inspect(deps({ now: () => new Date('2026-12-19T13:00:00.000Z') }))
    expect(later.find(item => item.probeId === 'channel.double-send')!.fingerprint).toBe(findings.find(item => item.probeId === 'channel.double-send')!.fingerprint)
  })
})

describe('repair bridge', () => {
  const mismatch = (overrides: Partial<MaintenanceProbeFinding> = {}): MaintenanceProbeFinding => ({ probeId: 'config.lib-ledger', category: 'config',
    severity: 'mismatch', code: 'maintenance.probe.config.lib-ledger.mismatch', summary: 'lib differs', evidence: 'index.js: 台账 A → 现在 B',
    fingerprint: 'config:lib-ledger', checkedAt: NOW, ...overrides })
  interface Log { notes: { ticket: string; text: string }[]; relayed: string[] }
  const bridgeOf = (clock: () => string): { bridge: RepairBridge; log: Log } => {
    const log: Log = { notes: [], relayed: [] }
    const engine = { note: (ticketId: string, text: string) => { log.notes.push({ ticket: ticketId, text }); return store.tickets.get(ticketId)! } }
    return { bridge: new RepairBridge({ store, engine, relay: (id, text) => { log.relayed.push(`${id}\n${text}`) }, now: () => new Date(clock()) }), log }
  }
  /** The orchestrator's half of the loop: it reads a request and opens one repair ticket for that error class. */
  const openRepair = (code: string): Ticket => {
    const running = liveMaintenance(store.tickets.list(), code)
    if (running) return running
    const id = `repair-${store.tickets.list().length + 1}`
    store.tickets.save(ticket(id, { maintenance: { problem: { code, detail: 'from the repair request' }, occurrences: 3, at: NOW } }))
    return store.tickets.get(id)!
  }
  const LIB_CODE = 'maintenance.probe.config.lib-ledger.mismatch'
  const INJECTED_CODE = 'maintenance.probe.channel.injected-block.mismatch'

  it('relays one standardized repair request per class and opens no ticket itself', () => {
    let clock = NOW
    const { bridge, log } = bridgeOf(() => clock)
    bridge.handle([mismatch()])
    // The bridge opened nothing: the orchestrator owns every repair ticket.
    expect(store.tickets.list()).toEqual([])
    expect(log.relayed).toHaveLength(1)
    const [request] = log.relayed
    expect(request).toContain(`【维修单请求】${LIB_CODE}`)
    expect(request).toContain('同类去重键（error_code）：' + LIB_CODE)
    expect(request).toContain('异常指纹（1 条）')
    expect(request).toContain('config:lib-ledger')
    // The orchestrator passes this parameter to orchestrator_maintenance verbatim.
    expect(request).toContain('指纹参数（orchestrator_maintenance 的 fingerprint）：config:lib-ledger')
    expect(request).toContain('一手证据：index.js: 台账 A → 现在 B')
    expect(request).toContain('orchestrator_maintenance')
    // Half an hour later the request is still in flight: the orchestrator may not have opened its ticket yet.
    clock = '2026-12-19T12:30:00.000Z'
    bridge.handle([mismatch({ checkedAt: clock })])
    expect(log.relayed).toHaveLength(1)
    // Past the grace, two fingerprints of one class are one package, not one request each.
    clock = '2026-12-19T14:00:00.000Z'
    bridge.handle([mismatch({ checkedAt: clock }), mismatch({ fingerprint: 'config:duplicate', evidence: 'tool-jobs twice', checkedAt: clock })])
    expect(log.relayed).toHaveLength(2)
    expect(log.relayed[1]).toContain('异常指纹（2 条）')
    expect(log.relayed[1]).toContain('tool-jobs twice')
    // Several fingerprints of one class are one request: the parameter names the first and says how many there are.
    expect(log.relayed[1]).toContain('指纹参数（orchestrator_maintenance 的 fingerprint）：config:lib-ledger（同类共 2 条指纹，取首个）')
  })

  it('links the ticket the orchestrator opened, appends evidence instead of a second request, and cools down after it closes', () => {
    let clock = NOW
    const { bridge, log } = bridgeOf(() => clock)
    // Re-green credentials are relays too; these assertions are about repair requests only.
    const requests = () => log.relayed.filter(item => item.startsWith('repair-request:'))
    bridge.handle([mismatch()])
    expect(requests()).toHaveLength(1)
    const repair = openRepair(LIB_CODE)
    // A recurrence with new evidence links the live ticket and appends to it.
    clock = '2026-12-19T12:30:00.000Z'
    bridge.handle([mismatch({ evidence: 'index.js: 台账 A → 现在 C', checkedAt: clock })])
    expect(requests()).toHaveLength(1)
    expect(log.notes.map(item => item.ticket)).toEqual([repair.id])
    expect(log.notes[0]!.text).toContain('现在 C')
    // Another fingerprint of the same class goes to the live ticket too, not a second request.
    bridge.handle([mismatch({ fingerprint: 'config:duplicate', evidence: 'tool-jobs twice', checkedAt: clock })])
    expect(requests()).toHaveLength(1)
    // Closing the ticket starts the six-hour cool-down and writes the closure back onto the fingerprint record.
    clock = '2026-12-19T13:00:00.000Z'
    store.tickets.save({ ...store.tickets.get(repair.id)!, ended: { at: clock, by: 'executor', outcome: 'completed' } })
    bridge.handle([mismatch({ checkedAt: clock })])
    expect(requests()).toHaveLength(1)
    expect(store.get(KV.maintenance.mismatch('config:lib-ledger'))).toMatchObject({ closedAt: clock })
    // Inside the cool-down nothing is requested; after it a new request goes out.
    clock = '2026-12-19T18:30:00.000Z'
    bridge.handle([mismatch({ checkedAt: clock })])
    expect(requests()).toHaveLength(1)
    clock = '2026-12-19T19:30:00.000Z'
    bridge.handle([mismatch({ checkedAt: clock })])
    expect(requests()).toHaveLength(2)
  })

  it('advances a history probe\'s watermark when its repair ticket closes', () => {
    let clock = NOW
    const { bridge } = bridgeOf(() => clock)
    const finding = mismatch({ probeId: 'flow.split-burst', category: 'flow', code: 'maintenance.probe.flow.split-burst.mismatch',
      fingerprint: 'flow:split-burst:parent' })
    bridge.handle([finding])
    const repair = openRepair('maintenance.probe.flow.split-burst.mismatch')
    // A round while the ticket is live links it to the fingerprint record.
    clock = '2026-12-19T12:30:00.000Z'
    bridge.handle([{ ...finding, checkedAt: clock }])
    clock = '2026-12-19T13:00:00.000Z'
    store.tickets.save({ ...store.tickets.get(repair.id)!, ended: { at: clock, by: 'orchestrator', outcome: 'completed' } })
    bridge.handle([{ ...finding, checkedAt: clock }])
    // The closure is the watermark: the next scan starts after it instead of re-reading repaired history.
    expect(store.get(KV.maintenance.watermark('flow.split-burst'))).toMatchObject({ at: clock, reason: 'closed',
      probeId: 'flow.split-burst', ticketId: repair.id })
  })

  // 2026-12-19（工单 0abc4360）：同一批历史注入几十条，探针每轮只报前 10 条，账本只入案报出来的那 10 条；
  // 关单后下一轮又报出同一批里未入案的 10 条，全是新指纹，于是又开一张单，几十条要分批开好几张。
  it('channel.injected-block: one historical batch is one repair request, not one per ten reported', async () => {
    for (let index = 0; index < 25; index++)
      store.triggers.save(trigger(`history-${index}`, `2026-12-19T06:07:${String(index).padStart(2, '0')}.483Z`,
        `人话 ${index} <system-reminder>hidden ${index}</system-reminder>`))
    let clock = NOW
    const { bridge, log } = bridgeOf(() => clock)
    const rounds: { reported: number; requested: number }[] = []
    const round = async () => {
      const findings = await inspect(deps({ now: () => new Date(clock) }))
      bridge.handle(findings)
      rounds.push({ reported: findings.filter(item => item.probeId === 'channel.injected-block' && item.severity === 'mismatch').length,
        requested: log.relayed.filter(item => item.startsWith('repair-request:')).length })
    }
    await round()
    // The orchestrator reads the request and opens the one ticket for that class, then closes it after the repair.
    const repair = openRepair(INJECTED_CODE)
    store.tickets.save({ ...repair, ended: { at: clock, by: 'executor', outcome: 'completed' } })
    clock = '2026-12-19T19:00:00.000Z' // 关单已过 6 小时冷却
    await round()
    clock = '2026-12-20T02:00:00.000Z'
    await round()
    // 同一批历史注入只该发一张维修请求；关单后再巡检既不重报，也不再发请求。
    expect(rounds).toEqual([{ reported: 25, requested: 1 }, { reported: 0, requested: 1 }, { reported: 0, requested: 1 }])
    // 界之后的新注入仍是新指纹，照常被抓、照常发请求。
    store.triggers.save(trigger('fresh', '2026-12-20T03:00:00.000Z', '新的一条 <system-reminder>new leak</system-reminder>'))
    clock = '2026-12-20T03:30:00.000Z'
    const fresh = await inspect(deps({ now: () => new Date(clock) }))
    expect(fresh.find(item => item.probeId === 'channel.injected-block')).toMatchObject({ severity: 'mismatch',
      fingerprint: 'channel:injected-block:fresh' })
    bridge.handle(fresh)
    expect(log.relayed.filter(item => item.startsWith('repair-request:'))).toHaveLength(2)
  })

  it('reconciles a repair ticket that ended without a new finding and re-greens it right after', () => {
    let clock = NOW
    const { bridge, log } = bridgeOf(() => clock)
    bridge.handle([mismatch()])
    const repair = openRepair(LIB_CODE)
    bridge.handle([mismatch({ checkedAt: '2026-12-19T12:10:00.000Z' })])
    clock = '2026-12-19T13:00:00.000Z'
    store.tickets.save({ ...store.tickets.get(repair.id)!, ended: { at: clock, by: 'orchestrator', outcome: 'completed' } })
    // 下一轮探针已复绿、不再上报：收口仍由工单表驱动，不等同一个 fingerprint 再出现。
    const outcome = bridge.handle([])
    expect(outcome.recheck).toEqual([{ ticketId: repair.id, fingerprint: 'config:lib-ledger', probeId: 'config.lib-ledger' }])
    expect(store.get(KV.maintenance.mismatch('config:lib-ledger'))!.ticketId).toBeUndefined()
    expect(store.get(KV.maintenance.mismatch('config:lib-ledger'))).toMatchObject({ closedAt: clock })
    expect(store.get(KV.maintenance.watermark('config.lib-ledger'))).toMatchObject({ at: clock })
    // 定向复测确认已复绿：凭据立刻推给 orchestrator，不等下一轮巡检。
    expect(bridge.regreenNow('config:lib-ledger', repair.id)).toBe(true)
    expect(log.relayed.filter(item => item.startsWith('maintenance-green:'))).toHaveLength(1)
    expect(log.notes.at(-1)!.text).toContain('复绿凭据')
    expect(store.get(KV.maintenance.mismatch('config:lib-ledger'))).toMatchObject({ greenAt: clock })
    // 同一条凭据只推一次。
    expect(bridge.regreenNow('config:lib-ledger', repair.id)).toBe(false)
    expect(log.relayed.filter(item => item.startsWith('maintenance-green:'))).toHaveLength(1)
  })

  // 2026-12-22（工单 2c4bf721，验证席位在阶段三实机验活里发现）：探针先转绿、维修单后结束时，下一轮不再报同一个
  // fingerprint，record.ticketId 因此从未关联；只按 ticketId 收口会让冷却、水位线、巡检单回写与复测凭据全部漏做。
  it('closes out a repair ticket that ended after its probe went green, matching the record by its relayed request', () => {
    let clock = NOW
    const { bridge, log } = bridgeOf(() => clock)
    bridge.handle([mismatch()])
    const repair = openRepair(LIB_CODE)
    const asked = store.get(KV.maintenance.mismatch('config:lib-ledger'))!
    expect(asked.requestId).toBe(`repair-request:${LIB_CODE}:${NOW}`)
    // The sheet that carried the request: its closure belongs on the same archived row.
    store.maintenance.sheets.add({ sheetId: 'insp-20261219-1200', seq: 1, startedAt: NOW, finishedAt: NOW, durationMs: 1, trigger: 'scheduled',
      health: 'mismatch', status: 'repair_dispatched', archivedAt: NOW,
      stallCheck: { scanned: 1, holds: 0, stuck: 1, woken: [], repairs: [], unresolved: [] }, findings: [mismatch()],
      optimizationPaths: [], repairRequestIds: [asked.requestId!], rsiBatchId: null, errors: [] })
    // A second record of the same error class, from an older request: another ticket's cycle, not this one's.
    store.set(KV.maintenance.mismatch('config:other'), { probeId: 'config.lib-ledger', code: LIB_CODE, severity: 'mismatch', count: 1,
      firstAt: NOW, lastAt: NOW, evidence: 'older request', requestedAt: '2026-12-19T11:00:00.000Z',
      requestId: `repair-request:${LIB_CODE}:2026-12-19T11:00:00.000Z` })
    // A re-green from an earlier cycle never certifies this request.
    store.set(KV.maintenance.mismatch('config:lib-ledger'), { ...asked, greenAt: '2026-12-18T00:00:00.000Z' })
    clock = '2026-12-19T13:00:00.000Z'
    const ended = store.tickets.get(repair.id)!
    store.tickets.save({ ...ended, ended: { at: clock, by: 'orchestrator', outcome: 'completed' },
      maintenance: { ...ended.maintenance!, closed: { at: clock, recheck: 'probe green at 12:50' } } })
    // The probe is green before any round links the ticket: the record keeps its request id and no ticketId.
    const outcome = bridge.handle([])
    expect(outcome.recheck).toEqual([{ ticketId: repair.id, fingerprint: 'config:lib-ledger', probeId: 'config.lib-ledger' }])
    expect(store.get(KV.maintenance.mismatch('config:lib-ledger'))).toMatchObject({ closedAt: clock })
    expect(store.get(KV.maintenance.mismatch('config:lib-ledger'))!.ticketId).toBeUndefined()
    // The stale re-green was cleared so the targeted re-test can certify this request.
    expect(store.get(KV.maintenance.mismatch('config:lib-ledger'))!.greenAt).toBeUndefined()
    expect(store.get(KV.maintenance.watermark('config.lib-ledger'))).toMatchObject({ at: clock, reason: 'closed', ticketId: repair.id })
    expect(store.get(KV.maintenance.cooldown('config:lib-ledger'))).toMatchObject({ at: clock, reason: 'closed' })
    expect(store.maintenance.sheets.get('insp-20261219-1200')).toMatchObject({ repairClosedTicketIds: [repair.id] })
    // The older request of the same class was not claimed, and the ticket claims nothing more on a repeated round.
    expect(store.get(KV.maintenance.mismatch('config:other'))!.closedAt).toBeUndefined()
    expect(store.get(KV.maintenance.cooldown('config:other'))).toBeUndefined()
    expect(bridge.handle([]).recheck).toEqual([])
    expect(store.get(KV.maintenance.mismatch('config:other'))!.closedAt).toBeUndefined()
    expect(store.get(KV.maintenance.watermark('config.lib-ledger'))).toMatchObject({ at: clock })
    // The targeted re-test re-greens it exactly once.
    expect(bridge.regreenNow('config:lib-ledger', repair.id)).toBe(true)
    expect(bridge.regreenNow('config:lib-ledger', repair.id)).toBe(false)
    expect(log.relayed.filter(item => item.startsWith('maintenance-green:'))).toHaveLength(1)
  })

  // 2026-12-22（本单）：只按「同 code + 建单前最新一次请求」认领是启发式的，同类 1 小时内多次请求时会认错（e1fix §7）。
  // 维修单的 detail 是 error_detail 原文，请求正文带着来源巡检单、请求 id 与指纹列表：完整出现的确定键优先。
  it('claims the records its detail names by request id or source sheet, not the newest request of the class', () => {
    const older = `repair-request:${LIB_CODE}:2026-12-19T12:00:00.000Z`
    const newer = `repair-request:${LIB_CODE}:2026-12-19T12:10:00.000Z`
    store.set(KV.maintenance.mismatch('config:lib-ledger'), { probeId: 'config.lib-ledger', code: LIB_CODE, severity: 'mismatch', count: 1,
      firstAt: NOW, lastAt: NOW, evidence: 'older request', requestedAt: '2026-12-19T12:00:00.000Z', requestId: older })
    store.set(KV.maintenance.mismatch('config:duplicate'), { probeId: 'config.duplicate-mount', code: LIB_CODE, severity: 'mismatch', count: 1,
      firstAt: NOW, lastAt: NOW, evidence: 'newer request', requestedAt: '2026-12-19T12:10:00.000Z', requestId: newer })
    store.maintenance.sheets.add({ sheetId: 'insp-20261219-1200', seq: 1, startedAt: NOW, finishedAt: NOW, durationMs: 1, trigger: 'scheduled',
      health: 'mismatch', status: 'repair_dispatched', archivedAt: NOW,
      stallCheck: { scanned: 1, holds: 0, stuck: 1, woken: [], repairs: [], unresolved: [] }, findings: [],
      optimizationPaths: [], repairRequestIds: [older], rsiBatchId: null, errors: [] })
    // 单是两次请求之后才开的，detail 用巡检单号与请求 id 点名较早那次。
    store.tickets.save(ticket('repair-named', { maintenance: { problem: { code: LIB_CODE,
      detail: `来源巡检单：insp-20261219-1200\n请求 id：${older}\n一手证据：index.js A → B` }, occurrences: 3, at: '2026-12-19T12:40:00.000Z' } }))
    store.tickets.save({ ...store.tickets.get('repair-named')!, ended: { at: '2026-12-19T13:00:00.000Z', by: 'orchestrator', outcome: 'completed' },
      maintenance: { ...store.tickets.get('repair-named')!.maintenance!, closed: { at: '2026-12-19T13:00:00.000Z', recheck: 'probe green' } } })
    const { bridge } = bridgeOf(() => '2026-12-19T13:05:00.000Z')
    const outcome = bridge.handle([])
    expect(outcome.recheck.map(item => item.fingerprint)).toEqual(['config:lib-ledger'])
    expect(store.get(KV.maintenance.mismatch('config:lib-ledger'))!.closedAt).toBe('2026-12-19T13:00:00.000Z')
    // 较新的那次请求属于别的周期，一条都不动。
    expect(store.get(KV.maintenance.mismatch('config:duplicate'))!.closedAt).toBeUndefined()
    expect(store.get(KV.maintenance.cooldown('config:duplicate'))).toBeUndefined()
  })

  it('claims the record named by a fingerprint in its detail list', () => {
    const older = `repair-request:${LIB_CODE}:2026-12-19T12:00:00.000Z`
    const newer = `repair-request:${LIB_CODE}:2026-12-19T12:10:00.000Z`
    store.set(KV.maintenance.mismatch('config:lib-ledger'), { probeId: 'config.lib-ledger', code: LIB_CODE, severity: 'mismatch', count: 1,
      firstAt: NOW, lastAt: NOW, evidence: 'older request', requestedAt: '2026-12-19T12:00:00.000Z', requestId: older })
    store.set(KV.maintenance.mismatch('config:duplicate'), { probeId: 'config.duplicate-mount', code: LIB_CODE, severity: 'mismatch', count: 1,
      firstAt: NOW, lastAt: NOW, evidence: 'newer request', requestedAt: '2026-12-19T12:10:00.000Z', requestId: newer })
    store.tickets.save(ticket('repair-named', { maintenance: { problem: { code: LIB_CODE,
      detail: '异常指纹（2 条）：\n- config:lib-ledger：lib differs｜一手证据：index.js A → B\n- …其余 1 条指纹见维护页对应记录' },
      occurrences: 3, at: '2026-12-19T12:40:00.000Z' } }))
    store.tickets.save({ ...store.tickets.get('repair-named')!, ended: { at: '2026-12-19T13:00:00.000Z', by: 'orchestrator', outcome: 'completed' },
      maintenance: { ...store.tickets.get('repair-named')!.maintenance!, closed: { at: '2026-12-19T13:00:00.000Z', recheck: 'probe green' } } })
    const { bridge } = bridgeOf(() => '2026-12-19T13:05:00.000Z')
    expect(bridge.handle([]).recheck.map(item => item.fingerprint)).toEqual(['config:lib-ledger'])
    expect(store.get(KV.maintenance.mismatch('config:lib-ledger'))!.closedAt).toBe('2026-12-19T13:00:00.000Z')
    expect(store.get(KV.maintenance.mismatch('config:duplicate'))!.closedAt).toBeUndefined()
  })

  // 两张同 code 的维修单、1 小时内两次请求：只认最新的启发式会把两张单的请求对调（先处理的单拿走新请求，
  // 后处理的单回头认领旧请求）。detail 点名的确定键让每张单只收口自己那次，第二轮幂等。
  it('gives two tickets of one class their own request, once each, and a second round changes nothing', () => {
    const first = `repair-request:${LIB_CODE}:2026-12-19T12:00:00.000Z`
    const second = `repair-request:${LIB_CODE}:2026-12-19T12:10:00.000Z`
    store.set(KV.maintenance.mismatch('config:lib-ledger'), { probeId: 'config.lib-ledger', code: LIB_CODE, severity: 'mismatch', count: 1,
      firstAt: NOW, lastAt: NOW, evidence: 'first request', requestedAt: '2026-12-19T12:00:00.000Z', requestId: first })
    store.set(KV.maintenance.mismatch('config:duplicate'), { probeId: 'config.duplicate-mount', code: LIB_CODE, severity: 'mismatch', count: 1,
      firstAt: NOW, lastAt: NOW, evidence: 'second request', requestedAt: '2026-12-19T12:10:00.000Z', requestId: second })
    store.tickets.save(ticket('repair-first', { maintenance: { problem: { code: LIB_CODE, detail: `请求 id：${first}` },
      occurrences: 3, at: '2026-12-19T12:40:00.000Z' } }))
    store.tickets.save(ticket('repair-second', { maintenance: { problem: { code: LIB_CODE, detail: `请求 id：${second}` },
      occurrences: 3, at: '2026-12-19T12:50:00.000Z' } }))
    store.tickets.save({ ...store.tickets.get('repair-first')!, ended: { at: '2026-12-19T13:05:00.000Z', by: 'orchestrator', outcome: 'completed' },
      maintenance: { ...store.tickets.get('repair-first')!.maintenance!, closed: { at: '2026-12-19T13:05:00.000Z', recheck: 'probe green' } } })
    store.tickets.save({ ...store.tickets.get('repair-second')!, ended: { at: '2026-12-19T13:06:00.000Z', by: 'orchestrator', outcome: 'completed' },
      maintenance: { ...store.tickets.get('repair-second')!.maintenance!, closed: { at: '2026-12-19T13:06:00.000Z', recheck: 'probe green' } } })
    const { bridge } = bridgeOf(() => '2026-12-19T13:10:00.000Z')
    const outcome = bridge.handle([])
    expect(store.get(KV.maintenance.mismatch('config:lib-ledger'))!.closedAt).toBe('2026-12-19T13:05:00.000Z')
    expect(store.get(KV.maintenance.mismatch('config:duplicate'))!.closedAt).toBe('2026-12-19T13:06:00.000Z')
    expect(outcome.closed.sort()).toEqual(['repair-first', 'repair-second'])
    const again = bridge.handle([])
    expect(again.closed).toEqual([])
    expect(again.recheck).toEqual([])
  })

  it('counts transient findings to the maintenance threshold before requesting anything', () => {
    const { bridge, log } = bridgeOf(() => NOW)
    const transient = mismatch({ probeId: 'flow.tail-backlog', category: 'flow', code: 'maintenance.probe.flow.tail-backlog.mismatch',
      fingerprint: 'flow:tail-backlog' })
    bridge.handle([transient])
    bridge.handle([{ ...transient, checkedAt: '2026-12-19T12:30:00.000Z' }])
    expect(log.relayed).toEqual([])
    bridge.handle([{ ...transient, checkedAt: '2026-12-19T13:00:00.000Z' }])
    expect(log.relayed).toHaveLength(1)
  })

  it('pushes a re-green credential once when the probe reports the problem gone, and opens no follow-up', () => {
    const { bridge, log } = bridgeOf(() => NOW)
    bridge.handle([mismatch()])
    const repair = openRepair(LIB_CODE)
    bridge.handle([mismatch()])
    expect(repair.followups).toBeUndefined()
    expect(repair.origin.followupOf).toBeUndefined()
    bridge.handle([{ ...mismatch(), severity: 'ok', evidence: 'lib matches the ledger again', fingerprint: 'config.lib-ledger:ok' }])
    const green = log.relayed.filter(item => item.startsWith('maintenance-green:'))
    expect(green).toHaveLength(1)
    expect(green[0]).toContain('orchestrator_maintenance_close')
    expect(log.notes.at(-1)!.text).toContain('复绿凭据')
    // The same green is not reported twice.
    bridge.handle([{ ...mismatch(), severity: 'ok', evidence: 'still fine', fingerprint: 'config.lib-ledger:ok' }])
    expect(log.relayed.filter(item => item.startsWith('maintenance-green:'))).toHaveLength(1)
  })
})

describe('RSI proposals', () => {
  const proposal = (overrides: Partial<MaintenanceProposalView> = {}): Omit<MaintenanceProposalView, 'createdAt' | 'status'> => ({
    proposalId: 'p1', fingerprint: 'fp-1', target: 'src/app/passes.ts', hypothesis: 'the pass runs too often', evidence: 'triggers 10 → 30',
    expectedDelta: 'triggers per pass down', risk: 'low', baselineMetrics: { triggers: 10 }, ...overrides })
  const rsiOf = () => { const relayed: string[] = []; const rsi = new Rsi({ store, relay: (id, text) => relayed.push(`${id}\n${text}`),
    now: () => new Date(NOW) }); return { rsi, relayed } }

  it('stores the contract view only, dispatches idempotently, and dismisses with a 14-day cool-down', () => {
    const { rsi, relayed } = rsiOf()
    const stored = rsi.add(proposal())!
    expect(Object.keys(stored).sort()).toEqual(['baselineMetrics', 'createdAt', 'evidence', 'expectedDelta', 'fingerprint', 'hypothesis', 'proposalId', 'risk',
      'status', 'target'].sort())
    expect(rsi.dispatch('p1')).toMatchObject({ status: 'sent' })
    expect(rsi.dispatch('p1')).toMatchObject({ status: 'sent' })
    // A replay of the dispatch carries the same request id and sends nothing a second time.
    expect(relayed).toHaveLength(1)
    expect(relayed[0]).toContain('rsi-proposal:p1')
    expect(rsi.dismiss('p1')).toMatchObject({ status: 'dismissed' })
    expect(store.get(KV.maintenance.proposalCooldown('fp-1'))).toMatchObject({ reason: 'dismissed', until: '2027-01-02T12:00:00.000Z' })
    // A dismissed fingerprint is not proposed again inside the cool-down.
    expect(rsi.add(proposal({ proposalId: 'p2' }))).toBeUndefined()
    expect(rsi.dispatch('unknown')).toBeUndefined()
  })

  it('verifies against the baseline metrics after the observation window and warns on a regression', async () => {
    const { rsi, relayed } = rsiOf()
    const ticketId = 't-done'
    store.tickets.save(ticket('t-done', { ended: { at: '2026-12-01T00:00:00.000Z', by: 'executor', outcome: 'completed' } }))
    // The baseline window (11-25..11-30) is fully collected: one row per day, with collection running before it.
    for (let at = Date.parse('2026-11-24T00:00:00.000Z'); at <= Date.parse('2026-11-30T00:00:00.000Z'); at += 86_400_000) {
      const date = new Date(at).toISOString().slice(0, 10)
      store.maintenance.metrics.save({ date, metrics: date === '2026-11-30' ? { triggers: 10 } : {} })
    }
    // The post window (12-02..12-07) needs a row per day as well: an uncollected day is not a 0 reading.
    for (const date of ['2026-12-04', '2026-12-05', '2026-12-06', '2026-12-07'])
      store.maintenance.metrics.save({ date, metrics: {} })
    store.maintenance.metrics.save({ date: '2026-12-02', metrics: { triggers: 4 } })
    store.maintenance.metrics.save({ date: '2026-12-03', metrics: { triggers: 1 } })
    rsi.add({ ...proposal(), ticketId })
    rsi.dispatch('p1')
    // The window ends seven days after the linked ticket completed, so NOW is past it.
    const verified = (await rsi.evaluate()).find(item => item.proposalId === 'p1')
    expect(verified).toMatchObject({ status: 'verified_regress', postMetrics: { triggers: 5 } })
    expect(relayed.at(-1)).toContain('rsi-regress:p1')
    expect(relayed.at(-1)).toContain('triggers 10 → 5')
    // A gain is the other side of the same comparison, with no alert.
    store.maintenance.metrics.save({ date: '2026-12-04', metrics: { triggers: 20 } })
    rsi.add({ ...proposal({ proposalId: 'p2', fingerprint: 'fp-2' }), ticketId })
    rsi.dispatch('p2')
    expect((await rsi.evaluate()).find(item => item.proposalId === 'p2')).toMatchObject({ status: 'verified_gain' })
    expect(relayed.filter(item => item.startsWith('rsi-regress:p2'))).toEqual([])
  })
})

describe('inspection scheduling', () => {
  /** One finding per fingerprint, keeping the worst severity, which is the shape `inspect` returns. */
  const worstOf = (items: readonly MaintenanceProbeFinding[]): Record<string, string> => {
    const rank = { ok: 0, warn: 1, mismatch: 2 }
    const worst: Record<string, string> = {}
    for (const item of items) if (rank[item.severity] > rank[(worst[item.fingerprint] ?? 'ok') as keyof typeof rank]) worst[item.fingerprint] = item.severity
    return worst
  }

  it('lets the event loop run between probes, so a queued timer fires while the round is still running', async () => {
    let firedAt = 0
    const timer = setTimeout(() => { firedAt = performance.now() }, 0)
    const started = performance.now()
    await inspect(deps())
    const finished = performance.now()
    clearTimeout(timer)
    // A round that never yields can only let the timer run after it returned; this one must fire between two probes.
    expect(firedAt).toBeGreaterThan(started)
    expect(firedAt).toBeLessThan(finished)
  })

  it('produces the same findings when the probes yield between stages as when they run back to back', async () => {
    store.saveSettings(SettingsSchema.parse({}))
    store.tickets.save(ticket('stalled', { updatedAt: '2026-12-17T12:00:00.000Z' }))
    store.tickets.save(ticket('ended-tail', { ended: { at: NOW, by: 'executor', outcome: 'completed' }, followups: ['补一条回归测试'] }))
    store.tickets.save(ticket('took-it-up', { origin: { triggerId: 'e1', triggerIds: ['e1'], followupOf: 'ended-tail' },
      mandate: { strength: 'explicit', policyVersion: 'v', basis: { via: 'listed' }, actor: { source: 'feishu', id: 'ou_a' }, scope: '补一条回归测试' } }))
    store.triggers.save(trigger('t1', '2026-12-19T00:00:00.000Z'))
    store.triggers.save(trigger('t2', '2026-12-19T00:00:00.100Z'))
    store.set(KV.processErrors.occurrences('missing_tool'), { count: MAINTENANCE_OCCURRENCES, firstAt: NOW, lastAt: NOW })
    // The old shape of a round: every probe back to back with no yield, deduplicated by fingerprint.
    const synchronous: MaintenanceProbeFinding[] = []
    for (const probe of PROBES) synchronous.push(...(await probe.run(deps(), NOW)) ?? [])
    expect(worstOf(await inspect(deps()))).toEqual(worstOf(synchronous))
  })
})

describe('maintenance service', () => {
  it('stores each round, exposes the page view, and dispatches or dismisses proposals through one entry', async () => {
    const relayed: string[] = []
    const service = new Maintenance({ store, machine: { stateDir: directory }, settings: () => store.settings(),
      engine: { note: () => { throw new Error('no repair in this test') } },
      sessions: { relay: (id, text) => relayed.push(`${id}\n${text}`), executorSessions: () => [], liveSessions: () => undefined },
      views: () => ({ store, sources: { kind: () => undefined }, links: () => () => ({ url: '', label: { zh: '', en: '' } }) }) as unknown as ViewHost,
      now: () => new Date(NOW), closing: () => false })
    const round = await service.inspect({ autoRepair: false })
    expect(round).toMatchObject({ at: NOW, health: 'ok' })
    expect(store.maintenance.inspections.latest()).toMatchObject({ at: NOW })
    const view = service.view(0, 10)
    expect(view.inspection.at).toBe(NOW)
    expect(view.telemetry.days.at(-1)?.date).toBe('2026-12-19')
    expect(view.tickets.total).toBe(0)
    service.rsi.add({ proposalId: 'p1', fingerprint: 'f1', target: 'x', hypothesis: 'h', evidence: 'e', expectedDelta: 'd', risk: 'low',
      baselineMetrics: {} })
    expect((await service.evaluate()).proposals.map(item => item.proposalId)).toEqual(['p1'])
    expect(service.dispatch('p1')).toMatchObject({ status: 'sent' })
    expect(relayed[0]).toContain('rsi-proposal:p1')
    expect(service.dismiss('p1')).toMatchObject({ status: 'dismissed' })
    await service.stop()
  })
})

describe('re-verification before a repair request', () => {
  const mismatch = (overrides: Partial<MaintenanceProbeFinding> = {}): MaintenanceProbeFinding => ({ probeId: 'probe.fake', category: 'config',
    severity: 'mismatch', code: 'maintenance.probe.probe.fake.mismatch', summary: 'fake problem', evidence: 'still there',
    fingerprint: 'fake:problem', checkedAt: NOW, ...overrides })
  /** A probe whose answer changes between rounds, like a problem that heals between the inspection and the request. */
  const scripted = (answers: (MaintenanceProbeFinding[] | undefined)[]): { probe: Probe; calls: () => number } => {
    let round = 0
    return { probe: { id: 'probe.fake', category: 'config', run: () => answers[Math.min(round++, answers.length - 1)] }, calls: () => round }
  }

  it('re-runs only the probes that reported a mismatch and drops a fingerprint that no longer reports', async () => {
    const { probe, calls } = scripted([[mismatch()], [{ ...mismatch(), severity: 'ok', fingerprint: 'fake:problem:ok', evidence: 'gone' }]])
    const first = await inspect(deps({ probes: [probe] }))
    expect(first.map(item => item.fingerprint)).toEqual(['fake:problem'])
    const verified = await reverify(deps({ probes: [probe] }), first)
    // The fingerprint is gone from the re-run: the request is written off instead of sent for a healed problem.
    expect(verified.healed).toEqual(['fake:problem'])
    expect(verified.findings.map(item => item.fingerprint)).toEqual(['fake:problem:ok'])
    expect(calls()).toBe(2)
  })

  it('keeps a fingerprint that still reports and never re-runs a probe that was ok', async () => {
    const broken = scripted([[mismatch()], [mismatch({ evidence: 'again' })]])
    const first = await inspect(deps({ probes: [broken.probe] }))
    const verified = await reverify(deps({ probes: [broken.probe] }), first)
    expect(verified.healed).toEqual([])
    expect(verified.findings.find(item => item.fingerprint === 'fake:problem')!.evidence).toBe('again')
    // An ok fingerprint is not a repair candidate: its probe is not run a second time.
    const healthy = scripted([[{ ...mismatch(), severity: 'ok', fingerprint: 'fake:problem:ok' }]])
    const okRound = await inspect(deps({ probes: [healthy.probe] }))
    await reverify(deps({ probes: [healthy.probe] }), okRound)
    expect(healthy.calls()).toBe(1)
  })

  it('does not relay a repair request for a fingerprint re-verified as healed', () => {
    const relayed: string[] = []
    const bridge = new RepairBridge({ store, engine: { note: () => {} }, relay: (id, text) => relayed.push(`${id}\n${text}`), now: () => new Date(NOW) })
    const live = mismatch({ probeId: 'config.lib-ledger', fingerprint: 'config:lib-ledger' })
    bridge.handle([live], { healed: new Set(['config:lib-ledger']) })
    expect(relayed).toEqual([])
    // A still-broken fingerprint of the same class is requested as usual.
    bridge.handle([{ ...live, checkedAt: '2026-12-19T12:30:00.000Z' }])
    expect(relayed.filter(item => item.startsWith('repair-request:'))).toHaveLength(1)
  })

  it('re-checks one fingerprint for the orchestrator before it opens a repair ticket', async () => {
    const { probe } = scripted([[mismatch()], [mismatch()], [{ ...mismatch(), severity: 'ok', fingerprint: 'fake:problem:ok' }]])
    const service = new Maintenance({ store, machine: { stateDir: directory }, settings: () => store.settings(),
      engine: { note: () => { throw new Error('no repair in this test') } },
      sessions: { relay: () => {}, executorSessions: () => [], liveSessions: () => undefined },
      views: () => ({ store, sources: { kind: () => undefined }, links: () => () => ({ url: '', label: { zh: '', en: '' } }) }) as unknown as ViewHost,
      probes: [probe], now: () => new Date(NOW), closing: () => false })
    store.set(KV.maintenance.mismatch('fake:problem'), { probeId: 'probe.fake', code: 'maintenance.probe.probe.fake.mismatch',
      severity: 'mismatch', count: 1, firstAt: NOW, lastAt: NOW, evidence: 'still there' })
    expect(await service.recheck('fake:problem')).toMatchObject({ status: 'live' })
    // A live repair ticket covers the fingerprint: no second ticket is asked for.
    store.tickets.save(ticket('repair-fake', { maintenance: { problem: { code: 'maintenance.probe.probe.fake.mismatch', detail: 'from the request' },
      occurrences: 3, at: NOW } }))
    expect(await service.recheck('fake:problem')).toMatchObject({ status: 'covered' })
    store.tickets.save({ ...store.tickets.get('repair-fake')!, ended: { at: NOW, by: 'orchestrator', outcome: 'completed' } })
    // The probe now reports the problem gone: the orchestrator is told to write it off.
    expect(await service.recheck('fake:problem')).toMatchObject({ status: 'healed' })
    await service.stop()
  })

  it('re-tests a repaired fingerprint right after its ticket ends and pushes the re-green credential', async () => {
    const relayed: string[] = []
    const green: Probe = { id: 'probe.fake', category: 'config', run: () => [{ probeId: 'probe.fake', category: 'config', severity: 'ok',
      code: 'maintenance.probe.probe.fake.ok', summary: 'gone', evidence: 'gone', fingerprint: 'fake:problem:ok', checkedAt: NOW }] }
    const service = new Maintenance({ store, machine: { stateDir: directory }, settings: () => store.settings(),
      engine: { note: ticketId => store.tickets.get(ticketId)! }, sessions: { relay: (id, text) => relayed.push(`${id}\n${text}`), executorSessions: () => [], liveSessions: () => undefined },
      views: () => ({ store, sources: { kind: () => undefined }, links: () => () => ({ url: '', label: { zh: '', en: '' } }) }) as unknown as ViewHost,
      probes: [green], now: () => new Date(NOW), closing: () => false })
    store.set(KV.maintenance.mismatch('fake:problem'), { probeId: 'probe.fake', code: 'maintenance.probe.probe.fake.mismatch',
      severity: 'mismatch', count: 1, firstAt: NOW, lastAt: NOW, evidence: 'still there', ticketId: 'repair-fake' })
    store.tickets.save(ticket('repair-fake', { maintenance: { problem: { code: 'maintenance.probe.probe.fake.mismatch', detail: 'x' },
      occurrences: 3, at: NOW }, ended: { at: NOW, by: 'orchestrator', outcome: 'completed' } }))
    await service.inspect({ autoRepair: true })
    // The repair ended and the targeted probe is green: the credential goes out in this round, not the next one.
    expect(relayed.some(item => item.startsWith('maintenance-green:repair-fake'))).toBe(true)
    expect(relayed.find(item => item.startsWith('maintenance-green:'))).toContain('orchestrator_maintenance_close')
    expect(store.get(KV.maintenance.mismatch('fake:problem'))).toMatchObject({ greenAt: NOW })
    expect(store.maintenance.sheets.latest()?.repairTicketIds).toEqual(['repair-fake'])
    await service.stop()
  })
})

describe('fast channel', () => {
  const hosted = (overrides: { fastDebounceMs?: number; intervalMs?: number; probes?: Probe[] } = {}) => {
    const relayed: string[] = []
    const service = new Maintenance({ store, machine: { stateDir: directory }, settings: () => store.settings(),
      engine: { note: ticketId => store.tickets.get(ticketId)! }, sessions: { relay: (id, text) => relayed.push(`${id}\n${text}`), executorSessions: () => [], liveSessions: () => undefined },
      views: () => ({ store, sources: { kind: () => undefined }, links: () => () => ({ url: '', label: { zh: '', en: '' } }) }) as unknown as ViewHost,
      now: () => new Date(NOW), closing: () => false, ...overrides })
    return { service, relayed }
  }

  it('runs one debounced fast round per burst, thaws a fake hold, and leaves the slow anchor, sheet and inspection row alone', async () => {
    store.saveSettings(SettingsSchema.parse({}))
    store.tickets.save(ticket('held', { updatedAt: '2026-12-19T09:00:00.000Z',
      hold: { at: '2026-12-19T09:00:00.000Z', reason: '等执行体', kind: 'waiting_workers' } }))
    const { service, relayed } = hosted({ fastDebounceMs: 1 })
    const anchor = store.get(KV.maintenance.schedule)
    // A burst of events is one round: the debounce collapses them.
    service.onEvent('ticket-ended')
    service.onEvent('process-error')
    service.onEvent('executor-settled')
    await vi.waitFor(() => expect(store.tickets.get('held')!.hold).toBeUndefined())
    expect(relayed.filter(item => item.startsWith('hold-thaw:'))).toHaveLength(1)
    // The fast round is not a slow round: no sheet, no inspection row, no anchor move, no RSI cycle.
    expect(store.maintenance.sheets.list()).toEqual([])
    expect(store.maintenance.inspections.list()).toEqual([])
    expect(store.get(KV.maintenance.schedule)).toEqual(anchor)
    await service.stop()
  })

  it('runs only the event-driven probe subset in a fast round', async () => {
    let slowCalls = 0, fastCalls = 0
    const slow: Probe = { id: 'session.stale-ticket', category: 'session', run: () => { slowCalls++; return undefined } }
    const quick: Probe = { id: 'session.dead-hold', category: 'session', run: () => { fastCalls++; return undefined } }
    const { service } = hosted({ fastDebounceMs: 1, probes: [slow, quick] })
    service.onEvent('ticket-ended')
    await vi.waitFor(() => expect(fastCalls).toBe(1))
    expect(slowCalls).toBe(0)
    // A slow round still runs everything.
    await service.inspect({ autoRepair: false })
    expect(slowCalls).toBe(1)
    await service.stop()
  })

  it('starts a fast round after a reload of an existing installation, but not on a first boot', async () => {
    let calls = 0
    const probe: Probe = { id: 'session.dead-hold', category: 'session', run: () => { calls++; return undefined } }
    const fresh = hosted({ fastDebounceMs: 1, probes: [probe] })
    fresh.service.onStart()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(calls).toBe(0)
    await fresh.service.stop()
    // A persisted anchor is the mark of a reload: a fast round follows it without waiting for the slow interval.
    store.set(KV.maintenance.schedule, { lastRunAt: NOW, nextRunAt: NOW })
    const reloaded = hosted({ fastDebounceMs: 1, probes: [probe] })
    reloaded.service.onStart()
    await vi.waitFor(() => expect(calls).toBe(1))
    await reloaded.service.stop()
  })

  it('clears the pending debounce on stop', async () => {
    let calls = 0
    const probe: Probe = { id: 'session.dead-hold', category: 'session', run: () => { calls++; return undefined } }
    const { service } = hosted({ fastDebounceMs: 5, probes: [probe] })
    service.onEvent('ticket-ended')
    await service.stop()
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(calls).toBe(0)
  })

  it('schedules the next slow round 15 minutes out by default, and a configured interval instead', async () => {
    expect(MAINTENANCE_INTERVAL_MS).toBe(15 * 60_000)
    const { service } = hosted()
    await service.inspect({ autoRepair: false })
    expect(store.get(KV.maintenance.schedule)?.nextRunAt).toBe('2026-12-19T12:15:00.000Z')
    await service.stop()
    const { service: tuned } = hosted({ intervalMs: 60_000 })
    await tuned.inspect({ autoRepair: false })
    expect(store.get(KV.maintenance.schedule)?.nextRunAt).toBe('2026-12-19T12:01:00.000Z')
    await tuned.stop()
  })
})
