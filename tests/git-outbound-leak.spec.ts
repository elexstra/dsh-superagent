/**
 * The 2026-12 leak: a public GitHub flow carried internal workflow out under a merged PR (Chinese receipts and a hidden
 * framework stamp). These tests reproduce each path through the real code, with a public repository and a private one as
 * the control that keeps its current delivery:
 * 1. a public source gets no accept acknowledgement and no review-end notice; a private one gets both;
 * 2. an attention ask on a public source lands in the main Session, not the repository;
 * 3. a follow-up layer the chain depth gates is said back to the main Session, not the repository;
 * 4. a follow-up ticket inherits no public GitHub channel (a private one it may keep);
 * 5. the outbound gate blocks internal words on GitHub, and the retry marker is opaque.
 */
import { afterEach, expect, it } from 'vitest'
import { startRuntime, tagged, type Host } from './fixtures/host.ts'
import { followupTailMatter, key, type ChannelRef, type Ticket } from '../src/core/index.ts'
import { sendGithub } from '../src/sources/github-channel.ts'
import { issueTrigger } from '../src/sources/github-trigger.ts'
import { githubKind } from '../src/sources/github.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })

/** A GitHub Issue Trigger; `privateRepo` is what the Source writes into the channel's address when it knows the repository. */
const issue = (number: number, privateRepo: boolean) => issueTrigger({ number, title: `Fix the margin ${number}`, body: '@agent-bot please fix',
  user: { login: 'alice', type: 'User' }, created_at: '2026-09-09T00:00:00Z', html_url: `https://github.com/acme/widgets/issues/${number}` },
'agent-bot', privateRepo ? { private: true } : {})
let acceptedCount = 0
/**
 * Accepts `trigger` with a clean title and acknowledgement, then dispatches its worker. `acceptedTicket` in the fixture
 * titles a ticket after its trigger id, which is an internal 32-hex id: the outbound gate would then block even a private
 * repository's notice, and the private control could not tell delivery from a leak block.
 */
async function accepted(host: Host, trigger: ReturnType<typeof issue>) {
  host.runtime.receive(trigger)
  await host.runtime.idle()
  acceptedCount += 1
  const result = await host.route({ kind: 'accept', trigger_id: trigger.id, title: `Fix the margin ${acceptedCount}`,
    worktree_name: `fix-regression-${acceptedCount}`, acknowledgement: '收到，修复回归。', facts: '无事实断言（纯指令）' })
  await host.runtime.idle()
  const ticket = host.runtime.store.tickets.get((result.ticket as { ticket_id: string }).ticket_id)!
  await host.dispatch(ticket.id)
  return { trigger, ticket, sessionId: `worker-${ticket.id}` }
}
/** The GitHub channel a ticket carries, which is where a leak would go. */
const githubChannel = (ticket: Ticket): ChannelRef => ticket.channels.find(channel => channel.source === 'github')!
/** The receipt a completed end owes a channel: the id is the one `reviewEndNotices` builds. */
const endReceipt = (host: Host, ticket: Ticket, channel: ChannelRef) =>
  host.runtime.store.receipts.get(key('review-end', ticket.id, ticket.ended!.at, channel.source, JSON.stringify(channel.address)))
/** Has review pass the ticket, the orchestrator close it, as a completed end. */
async function complete(host: Host, ticket: Ticket, sessionId: string): Promise<void> {
  await host.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Fixed it.' })
  await host.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: true })
  await host.runTool(host.runtime.masterId, 'orchestrator_verify', { ticket_id: ticket.id, close: true })
  await host.runtime.idle()
}
/** Ends `ticket` with one follow-up listed, verifies and closes it, then takes the follow-up up as a child ticket (if the chain allows). */
async function endWithFollowup(host: Host, ticket: Ticket, sessionId: string, item: string): Promise<Ticket | undefined> {
  await host.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done.' })
  await host.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: true, followups: tagged([item]) })
  await host.runtime.idle()
  await host.runTool(host.runtime.masterId, 'orchestrator_verify', { ticket_id: ticket.id, close: true })
  host.runtime.engine.verifyTicket(ticket.id, [{ items: [item], state: 'confirmed', facts: 'f → file:x:1 → 成立', reason: 'ok' }])
  await host.runtime.idle()
  const result = await host.runTool(host.runtime.masterId, 'orchestrator_followup', { ticket_id: ticket.id, followups: [item] }) as { ticket_id?: string }
  return result.ticket_id ? host.runtime.store.tickets.get(result.ticket_id) : undefined
}

it('sends lifecycle receipts to a private GitHub source only: no accept ack, no review-end notice on a public one', async () => {
  h = await startRuntime()
  const pub = issue(7, false), priv = issue(8, true)
  const a = await accepted(h, pub)
  const b = await accepted(h, priv)
  // The accept acknowledgement is the chain's own start: the private repository gets it, the public one does not.
  expect(h.runtime.store.receipts.get(key('ack', pub.id))).toBeUndefined()
  expect(h.runtime.store.receipts.get(key('ack', priv.id))).toMatchObject({ kind: 'acknowledgement', channel: { source: 'github' } })
  await complete(h, a.ticket, a.sessionId)
  await complete(h, b.ticket, b.sessionId)
  const endedA = h.runtime.store.tickets.get(a.ticket.id)!, endedB = h.runtime.store.tickets.get(b.ticket.id)!
  expect(endedA.ended).toMatchObject({ outcome: 'completed' })
  expect(endedB.ended).toMatchObject({ outcome: 'completed' })
  expect(endReceipt(h, endedA, githubChannel(endedA))).toBeUndefined()
  const notice = endReceipt(h, endedB, githubChannel(endedB))
  expect(notice).toMatchObject({ kind: 'notice', ticketId: endedB.id })
  // The private repository's notice is actually delivered, not blocked by the outbound gate.
  expect(notice!.status).not.toBe('dropped')
  // The text GitHub receives names no ticket and no internal term; the title and the worker's summary are what it says.
  expect(notice!.text).toContain(endedB.title)
  expect(notice!.text).toContain('Fixed it.')
  expect(notice!.text).not.toContain(endedB.id)
  expect(notice!.text).not.toContain('dsh-superagent')
})

it('delivers an attention ask for a public GitHub source to the front/main session, not to the public repository', async () => {
  h = await startRuntime()
  // The ask now goes through outbox to the front/main session (not dropped at contract gate); register a minimal session source for delivery.
  h.runtime.sources.register({ kind: 'session', title: { zh: '会话', en: 'Session' }, description: { zh: '', en: '' },
    schema: { parse: (v: unknown) => v, safeParse: (v: unknown) => ({ success: true as const, data: v }) },
    fields: [], health: [],
    channel: {
      async send(_host: unknown, message: { channel: { address: { sessionId?: string } }; id: string; text: string }) {
        const sessionId = message.channel.address.sessionId
        if (!sessionId) return 'gone' as const
        if (!h!.agents.get(sessionId)) return 'gone' as const
        h!.deliveries({ sessionId, mode: 'queue', id: message.id, text: message.text })
        return 'sent' as const
      },
      link(address: { sessionId?: string }) { return { url: '', label: { zh: 'DSH 会话', en: 'DSH session' }, ...address.sessionId ? { sessionId: address.sessionId } : {} } },
    } } as never)
  h.runtime.store.saveSettings({ ...h.runtime.store.settings(), sources: { ...h.runtime.store.settings().sources, session: { enabled: true, config: {} } } })
  const { ticket } = await accepted(h, issue(7, false))
  await h.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: false, question: 'Desktop too?',
    attention_check: 'cmd:x → 仍在' })
  await h.runtime.idle()
  // The orchestrator relays the blocked question as the ticket's attention: the contract bus records the attention,
  // and the ask itself is delivered to the front hall session (replySessionId, else masterId) — never to the public repo.
  const reply = await h.runTool(h.runtime.masterId, 'orchestrator_reply', { purpose: 'attention', ticket_id: ticket.id, human_action: 'Desktop too?', text: 'Desktop too?' }) as { status: string; reason?: string }
  await h.runtime.idle()
  const attention = h.runtime.store.tickets.get(ticket.id)!.attention!
  // Contract bus carries the attention contract (front inbox wake); the ask is a separate deliverable to the front session.
  expect(h.runtime.store.contracts.list().some(c => c.kind === 'attention' && c.sourceTicketId === ticket.id)).toBe(true)
  expect(reply.status).not.toBe('dropped')
  expect(reply.reason).not.toBe('contractBusDuplicate')
  const receipt = h.runtime.store.receipts.get(key('attention-reply', attention.id))
  expect(receipt).toMatchObject({ status: 'sent', purpose: 'attention', ticketId: ticket.id })
  expect(receipt?.channel.source).toBe('session')
  expect(receipt?.channel.address.sessionId).toBe(h.runtime.masterId)
  // Nothing reaches the public GitHub repository.
  expect(h.runtime.store.receipts.recent(100).filter(r => r.channel.source === 'github')).toEqual([])
})

/** Ends an open follow-up ticket the way a passing review would, without a review Session: pre-close with one follow-up, verdict, close. */
function passByHand(host: Host, ticket: Ticket, item: string): void {
  const at = new Date().toISOString()
  const record = host.runtime.store.tickets.get(ticket.id)!
  record.pendingClose = { at, by: 'review', outcome: 'completed', summary: 'Done.', followups: [{ text: item, tags: ['测试'] }], proposedAt: at }
  record.followups = [item]
  host.runtime.store.tickets.save(record)
  host.runtime.engine.verifyTicket(ticket.id, [{ items: [item], state: 'confirmed', facts: 'f → file:x:1 → 成立', reason: 'ok' }])
  host.runtime.engine.closeTicket(ticket.id)
}

it('reports a chain-depth-gated follow-up layer to the contract bus and blocks duplicate plain-text to the front main session', async () => {
  h = await startRuntime()
  const first = await accepted(h, issue(7, false))
  // The root runs a real review pass; its child and grandchild are ended through the same Ticket APIs a review would use,
  // so the third layer is really gated by FOLLOWUP_CHAIN_DEPTH (2, the root counting 0).
  const child = await endWithFollowup(h, first.ticket, first.sessionId, 'layer 1')
  passByHand(h, child!, 'layer 2')
  const grandchild = h.runtime.engine.followupTicket(child!.id, ['layer 2']) as Ticket
  passByHand(h, grandchild, 'layer 3')
  const gated = h.runtime.engine.followupTicket(grandchild.id, ['layer 3'])
  expect('needsReply' in gated).toBe(true)
  const record = h.runtime.store.tickets.get(grandchild.id)!
  expect(record.followupNeedsReply).toMatchObject({ depth: 3, limit: 2 })
  expect(followupTailMatter(record)).toBeDefined()
  // The runtime already reported this as a followup_tail contract (contract bus → front inbox).
  expect(h.runtime.store.contracts.list().some(c => c.kind === 'followup_tail' && c.sourceTicketId === record.id)).toBe(true)
  const text = '这一层说回去：还差两处没核，按上面的判据定。'
  const reply = await h.runTool(h.runtime.masterId, 'orchestrator_reply', { purpose: 'followup', ticket_id: record.id, text }) as { status: string; reason?: string }
  await h.runtime.idle()
  // Duplicate plain-text to the front main session is hard-blocked; nothing reaches the public repository of the chain root.
  expect(reply).toMatchObject({ status: 'dropped', reason: 'contractBusDuplicate' })
  expect(h.runtime.store.receipts.get(key('reply', record.id, text))).toBeUndefined()
})

it('opens a follow-up ticket without the source\'s public GitHub channel, keeping a private one', async () => {
  h = await startRuntime()
  for (const [trigger, expected] of [[issue(7, false), 0], [issue(8, true), 1]] as const) {
    const { ticket, sessionId } = await accepted(h, trigger)
    const child = await endWithFollowup(h, ticket, sessionId, `follow-up of ${trigger.id}`)
    expect(child!.channels.filter(channel => channel.source === 'github')).toHaveLength(expected)
  }
})

it('blocks a GitHub body naming internal workflow, and posts only an opaque retry marker', async () => {
  h = await startRuntime()
  const context = h.runtime.context(githubKind)
  const channel: ChannelRef = { source: 'github', thread: 'github:7', address: { number: '7' } }
  // The Source's notify is the real enqueue path into the Outbox: a leaking notice is recorded as dropped, not delivered.
  context.notify({ id: 'leak-1', channel, text: '工单 abc 已开始', kind: 'notice' })
  expect(h.runtime.store.receipts.get('leak-1')).toMatchObject({ status: 'dropped', dropped: { reason: 'leakBlocked' } })
  context.notify({ id: 'clean-1', channel, text: 'Fixed the margin.', kind: 'notice' })
  expect(h.runtime.store.receipts.get('clean-1')?.status).not.toBe('dropped')
  // The posted body carries a digest of the message id, never the framework name or the id itself.
  const posted: string[][] = []
  const commands = { deployment: { repository: 'acme/widgets', github: { login: 'agent-bot' } }, at: () => commands,
    pages: async () => [], api: async (_schema: unknown, _path: string, ...args: string[]) => { posted.push(args); return {} } }
  const id = 'reply-7-0123456789abcdef0123456789abcdef'
  await sendGithub({ commands: commands as never }, { id, channel, text: 'Fixed it.', kind: 'reply' })
  await sendGithub({ commands: commands as never }, { id, channel: { ...channel, address: { ...channel.address, review: 'APPROVE', commit: 'abc' } },
    text: 'Looks good.', kind: 'reply' })
  expect(posted).toHaveLength(2)
  for (const args of posted) {
    const body = args.find(part => part.startsWith('body='))!
    expect(body).not.toContain('dsh-superagent')
    expect(body).not.toContain(id)
    expect(/<!-- (.*?) -->/.exec(body)?.[1]).toMatch(/^[0-9a-f]{16}$/)
  }
})
