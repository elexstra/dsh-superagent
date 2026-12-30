/**
 * 2026-12-23（维修单 0bddc694，来源巡检 insp-20261224-0059）：预结案交出去之后，执行体的完成通知
 * 不该再让戳门槛向 review 讨一个 verdict。实机：工单 0db6d5b3 的 review 在 14:44:29 交预结案，
 * 14:45:08 deploy 席的完成通知到达，门槛随即打回；review 用 orchestrator_authorize 盖了戳，
 * 而 authorize 会撤掉 pendingClose，工单随后被 stale-ticket 探针压成 mismatch。
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })
/** The prompts a Session got for ending a turn without a successful stamping call. */
const bounces = (sessionId: string) => h.deliveries.mock.calls.map(([call]) => call)
  .filter(call => call.sessionId === sessionId && call.text.includes('ended without'))
/** The host reports a subagent settled: the notice reaches the review Session and records a verdict debt. */
const settled = (ticketId: string) => {
  h.ctx.emit('session/event', { id: 'review-' + ticketId } as never, { type: 'user/message', data: { id: 'settled-' + ticketId, role: 'user',
    content: [{ type: 'text', text: 'Subagent deploy-exec settled' }], source: { kind: 'subagent-settled', form: 'notice' } } } as never)
}
/** A new turn starts and ends, as DSH says: the stamp gate counts the tools of one turn only. */
const turn = (sessionId: string) => {
  const agent = h.agents.get(sessionId)!
  agent.status = 'running'
  h.ctx.emit('agent/status', { agent, status: 'running' } as never)
  agent.status = 'idle'
  h.ctx.emit('agent/status', { agent, status: 'idle' } as never)
}

it('does not chase a review that already submitted its pre-close when an executor settles afterwards', async () => {
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const review = 'review-' + one.ticket.id
  const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
  await h.runTool(review, 'orchestrator_review_result', { ticket_id: one.ticket.id, passed: true })
  expect(ticket().pendingClose).toBeDefined()
  settled(one.ticket.id)
  turn(review)
  await h.runtime.idle()
  expect(bounces(review)).toEqual([])
  expect(ticket().pendingClose).toBeDefined()
})

it('allows pure-local feishu changed-files ticket when own-repo env is configured', async () => {
  const prev = process.env.DSH_SUPERAGENT_GITHUB_REPOSITORY
  process.env.DSH_SUPERAGENT_GITHUB_REPOSITORY = 'elexstra/dsh-upgrade-center'
  try {
    const one = await h.acceptedTicket(feishu('2', '@bot 整理本地文档'))
    const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
    const t = ticket()
    const a = t.assignments[t.assignments.length - 1] as any
    if (a) {
      a.report = { state: 'ready', summary: 'done', at: new Date().toISOString(), changedFiles: true, verification: { command: 'echo ok', output: 'ok' } }
      h.runtime.store.tickets.save(t)
    }
    const review = 'review-' + one.ticket.id
    await expect(h.runTool(review, 'orchestrator_review_result', { ticket_id: one.ticket.id, passed: true })).resolves.toMatchObject({ pending_close: true })
    expect(ticket().pendingClose).toBeDefined()
  } finally {
    if (prev === undefined) delete process.env.DSH_SUPERAGENT_GITHUB_REPOSITORY
    else process.env.DSH_SUPERAGENT_GITHUB_REPOSITORY = prev
  }
})

it('blocks swarm decided own-repo ticket without PR follow for non-default repo', async () => {
  const prev = process.env.DSH_SUPERAGENT_GITHUB_REPOSITORY
  process.env.DSH_SUPERAGENT_GITHUB_REPOSITORY = 'elexstra/dsh-upgrade-center'
  try {
    const s = h.runtime.store.settings() as any
    const gh = (s.sources?.github ?? {}) as any
    h.runtime.store.saveSettings({ ...s, sources: { ...s.sources, github: { ...gh, config: { ...(gh.config ?? {}), repository: 'elexstra/dsh-upgrade-center', repositories: ['elexstra/dsh-upgrade-center', 'elexstra/dsh-superagent', 'elexstra/dsh-worldbook', 'elexstra/opencode-go-quota-pool'] } } } } as any)
    const one = await h.acceptedTicket(feishu('3', '@bot 修五'))
    const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
    const trigger = h.runtime.store.triggers.get(ticket().origin.triggerId)!
    ;(trigger as any).source = 'maintenance'
    ;(trigger as any).meta = { ...(trigger as any).meta, repository: 'elexstra/dsh-superagent' }
    h.runtime.store.triggers.save(trigger)
    const t = ticket()
    for (const a of t.assignments as any[]) { delete a.report; a.state = 'ended'; a.endedReason = 'decided'; a.endedAt = new Date().toISOString() }
    h.runtime.store.tickets.save(t)
    const review = 'review-' + one.ticket.id
    await expect(h.runTool(review, 'orchestrator_review_result', { ticket_id: one.ticket.id, passed: true })).rejects.toThrow(/no PR follow is bound/)
    expect(ticket().pendingClose).toBeUndefined()
  } finally {
    if (prev === undefined) delete process.env.DSH_SUPERAGENT_GITHUB_REPOSITORY
    else process.env.DSH_SUPERAGENT_GITHUB_REPOSITORY = prev
  }
})

it('allows own-repo changed-files ticket when PR follow is bound', async () => {
  const prev = process.env.DSH_SUPERAGENT_GITHUB_REPOSITORY
  process.env.DSH_SUPERAGENT_GITHUB_REPOSITORY = 'elexstra/dsh-upgrade-center'
  try {
    const s = h.runtime.store.settings() as any
    const gh = (s.sources?.github ?? {}) as any
    h.runtime.store.saveSettings({ ...s, sources: { ...s.sources, github: { ...gh, config: { ...(gh.config ?? {}), repository: 'elexstra/dsh-upgrade-center', repositories: ['elexstra/dsh-upgrade-center', 'elexstra/dsh-superagent', 'elexstra/dsh-worldbook', 'elexstra/opencode-go-quota-pool'] } } } } as any)
    const one = await h.acceptedTicket(feishu('4', '@bot 修六'))
    const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
    const trigger = h.runtime.store.triggers.get(ticket().origin.triggerId)!
    ;(trigger as any).source = 'maintenance'
    ;(trigger as any).meta = { ...(trigger as any).meta, repository: 'elexstra/dsh-superagent' }
    h.runtime.store.triggers.save(trigger)
    const t = ticket()
    const a = t.assignments[t.assignments.length - 1] as any
    if (a) {
      a.report = { state: 'ready', summary: 'done', at: new Date().toISOString(), changedFiles: true, verification: { command: 'echo ok', output: 'ok' } }
      t.follows = [...(t.follows ?? []), { thread: 'github:elexstra/dsh-superagent#11', own: true }]
      h.runtime.store.tickets.save(t)
    }
    const review = 'review-' + one.ticket.id
    await expect(h.runTool(review, 'orchestrator_review_result', { ticket_id: one.ticket.id, passed: true })).resolves.toMatchObject({ pending_close: true })
    expect(ticket().pendingClose).toBeDefined()
  } finally {
    if (prev === undefined) delete process.env.DSH_SUPERAGENT_GITHUB_REPOSITORY
    else process.env.DSH_SUPERAGENT_GITHUB_REPOSITORY = prev
  }
})

function makeGitRepo(origin: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'gate-repo-'))
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['remote', 'add', 'origin', origin], { cwd: dir, stdio: 'ignore' })
  return dir
}

/** The fixture's subprocess mock returns empty stdout for unknown commands; answer the git-remote probe so tests can exercise it. */
function wireGitRemoteProbe() {
  const spawn = (h.subprocess as any).spawn
  const original = spawn.getMockImplementation()!
  spawn.mockImplementation((spec: any) => {
    const argv = [...(spec.argv as string[])]
    const clean = argv.filter((a: string) => a !== 'env' && !/^[A-Z_]+=/.test(a))
    if (clean[0] === 'git' && clean.includes('config') && clean.includes('--get') && clean.includes('remote.origin.url')) {
      const dir = clean[2]
      const reader = (t: string) => ({ readFrom: () => ({ text: t, nextOffset: t.length, lossy: false }) })
      try {
        const text = execFileSync('git', clean.slice(1) as string[], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
        return { done: Promise.resolve({ exitCode: 0, signal: null }), collected: { stdout: reader(text), stderr: reader('') } }
      } catch {
        return { done: Promise.resolve({ exitCode: 1, signal: null }), collected: { stdout: reader(''), stderr: reader('') } }
      }
    }
    return original(spec)
  })
}

it('blocks non-github changed-files ticket when worktree remote points to own repo (no trigger repo meta)', async () => {
  wireGitRemoteProbe()
  const prev = process.env.DSH_SUPERAGENT_GITHUB_REPOSITORY
  process.env.DSH_SUPERAGENT_GITHUB_REPOSITORY = 'elexstra/dsh-upgrade-center'
  const dir = makeGitRepo('https://github.com/elexstra/dsh-superagent.git')
  try {
    const s = h.runtime.store.settings() as any
    const gh = (s.sources?.github ?? {}) as any
    h.runtime.store.saveSettings({ ...s, sources: { ...s.sources, github: { ...gh, config: { ...(gh.config ?? {}), repository: 'elexstra/dsh-upgrade-center', repositories: ['elexstra/dsh-upgrade-center', 'elexstra/dsh-superagent'] } } } } as any)
    const one = await h.acceptedTicket(feishu('10', '@bot 修十'))
    const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
    const trigger = h.runtime.store.triggers.get(ticket().origin.triggerId)!
    ;(trigger as any).source = 'maintenance'
    delete (trigger as any).meta.repository
    h.runtime.store.triggers.save(trigger)
    const t = ticket() as any
    t.execution = { ...(t.execution ?? {}), directory: dir, workspace: t.execution?.workspace ?? 'maintenance', name: t.execution?.name ?? 'fix-a' }
    const a = t.assignments[t.assignments.length - 1]
    if (a) a.report = { state: 'ready', summary: 'done', at: new Date().toISOString(), changedFiles: true, verification: { command: 'echo ok', output: 'ok' } }
    h.runtime.store.tickets.save(t)
    const review = 'review-' + one.ticket.id
    await expect(h.runTool(review, 'orchestrator_review_result', { ticket_id: one.ticket.id, passed: true })).rejects.toThrow(/no PR follow is bound/)
    expect(ticket().pendingClose).toBeUndefined()
  } finally {
    rmSync(dir, { recursive: true, force: true })
    if (prev === undefined) delete process.env.DSH_SUPERAGENT_GITHUB_REPOSITORY
    else process.env.DSH_SUPERAGENT_GITHUB_REPOSITORY = prev
  }
})

it('blocks when bare PR follow points to anchor repo different from target own repo (no trigger repo meta)', async () => {
  wireGitRemoteProbe()
  const prev = process.env.DSH_SUPERAGENT_GITHUB_REPOSITORY
  process.env.DSH_SUPERAGENT_GITHUB_REPOSITORY = 'elexstra/dsh-upgrade-center'
  const dir = makeGitRepo('https://github.com/elexstra/dsh-superagent.git')
  try {
    const s = h.runtime.store.settings() as any
    const gh = (s.sources?.github ?? {}) as any
    h.runtime.store.saveSettings({ ...s, sources: { ...s.sources, github: { ...gh, config: { ...(gh.config ?? {}), repository: 'elexstra/dsh-upgrade-center', repositories: ['elexstra/dsh-upgrade-center', 'elexstra/dsh-superagent'] } } } } as any)
    const one = await h.acceptedTicket(feishu('11', '@bot 修十一'))
    const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
    const trigger = h.runtime.store.triggers.get(ticket().origin.triggerId)!
    ;(trigger as any).source = 'maintenance'
    delete (trigger as any).meta.repository
    h.runtime.store.triggers.save(trigger)
    const t = ticket() as any
    t.execution = { ...(t.execution ?? {}), directory: dir, workspace: t.execution?.workspace ?? 'maintenance', name: t.execution?.name ?? 'fix-a' }
    const a = t.assignments[t.assignments.length - 1]
    if (a) a.report = { state: 'ready', summary: 'done', at: new Date().toISOString(), changedFiles: true, verification: { command: 'echo ok', output: 'ok' } }
    t.follows = [...(t.follows ?? []), { thread: 'github:11', own: true }]
    h.runtime.store.tickets.save(t)
    const review = 'review-' + one.ticket.id
    await expect(h.runTool(review, 'orchestrator_review_result', { ticket_id: one.ticket.id, passed: true })).rejects.toThrow(/no PR follow is bound/)
    expect(ticket().pendingClose).toBeUndefined()
  } finally {
    rmSync(dir, { recursive: true, force: true })
    if (prev === undefined) delete process.env.DSH_SUPERAGENT_GITHUB_REPOSITORY
    else process.env.DSH_SUPERAGENT_GITHUB_REPOSITORY = prev
  }
})

it('allows when explicit PR follow points to target own repo detected from worktree (no trigger repo meta)', async () => {
  wireGitRemoteProbe()
  const prev = process.env.DSH_SUPERAGENT_GITHUB_REPOSITORY
  process.env.DSH_SUPERAGENT_GITHUB_REPOSITORY = 'elexstra/dsh-upgrade-center'
  const dir = makeGitRepo('https://github.com/elexstra/dsh-superagent.git')
  try {
    const s = h.runtime.store.settings() as any
    const gh = (s.sources?.github ?? {}) as any
    h.runtime.store.saveSettings({ ...s, sources: { ...s.sources, github: { ...gh, config: { ...(gh.config ?? {}), repository: 'elexstra/dsh-upgrade-center', repositories: ['elexstra/dsh-upgrade-center', 'elexstra/dsh-superagent'] } } } } as any)
    const one = await h.acceptedTicket(feishu('12', '@bot 修十二'))
    const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
    const trigger = h.runtime.store.triggers.get(ticket().origin.triggerId)!
    ;(trigger as any).source = 'maintenance'
    delete (trigger as any).meta.repository
    h.runtime.store.triggers.save(trigger)
    const t = ticket() as any
    t.execution = { ...(t.execution ?? {}), directory: dir, workspace: t.execution?.workspace ?? 'maintenance', name: t.execution?.name ?? 'fix-a' }
    const a = t.assignments[t.assignments.length - 1]
    if (a) a.report = { state: 'ready', summary: 'done', at: new Date().toISOString(), changedFiles: true, verification: { command: 'echo ok', output: 'ok' } }
    t.follows = [...(t.follows ?? []), { thread: 'github:elexstra/dsh-superagent#11', own: true }]
    h.runtime.store.tickets.save(t)
    const review = 'review-' + one.ticket.id
    await expect(h.runTool(review, 'orchestrator_review_result', { ticket_id: one.ticket.id, passed: true })).resolves.toMatchObject({ pending_close: true })
    expect(ticket().pendingClose).toBeDefined()
  } finally {
    rmSync(dir, { recursive: true, force: true })
    if (prev === undefined) delete process.env.DSH_SUPERAGENT_GITHUB_REPOSITORY
    else process.env.DSH_SUPERAGENT_GITHUB_REPOSITORY = prev
  }
})

it('rejects closed-unmerged PR follow but accepts merged follow for target own repo', async () => {
  wireGitRemoteProbe()
  const prev = process.env.DSH_SUPERAGENT_GITHUB_REPOSITORY
  process.env.DSH_SUPERAGENT_GITHUB_REPOSITORY = 'elexstra/dsh-upgrade-center'
  const dir = makeGitRepo('https://github.com/elexstra/dsh-superagent.git')
  try {
    const s = h.runtime.store.settings() as any
    const gh = (s.sources?.github ?? {}) as any
    h.runtime.store.saveSettings({ ...s, sources: { ...s.sources, github: { ...gh, config: { ...(gh.config ?? {}), repository: 'elexstra/dsh-upgrade-center', repositories: ['elexstra/dsh-upgrade-center', 'elexstra/dsh-superagent'] } } } } as any)
    const one = await h.acceptedTicket(feishu('13', '@bot 修十三'))
    const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
    const trigger = h.runtime.store.triggers.get(ticket().origin.triggerId)!
    ;(trigger as any).source = 'maintenance'
    delete (trigger as any).meta.repository
    h.runtime.store.triggers.save(trigger)
    const t = ticket() as any
    t.execution = { ...(t.execution ?? {}), directory: dir, workspace: t.execution?.workspace ?? 'maintenance', name: t.execution?.name ?? 'fix-a' }
    const a = t.assignments[t.assignments.length - 1]
    if (a) a.report = { state: 'ready', summary: 'done', at: new Date().toISOString(), changedFiles: true, verification: { command: 'echo ok', output: 'ok' } }
    t.follows = [{ thread: 'github:elexstra/dsh-superagent#11', own: true, closed: { at: new Date().toISOString(), outcome: 'closed' } }]
    h.runtime.store.tickets.save(t)
    const review = 'review-' + one.ticket.id
    await expect(h.runTool(review, 'orchestrator_review_result', { ticket_id: one.ticket.id, passed: true })).rejects.toThrow(/no PR follow is bound/)
    expect(ticket().pendingClose).toBeUndefined()

    const t2 = ticket() as any
    t2.follows = [{ thread: 'github:elexstra/dsh-superagent#11', own: true, closed: { at: new Date().toISOString(), outcome: 'merged' } }]
    h.runtime.store.tickets.save(t2)
    await expect(h.runTool(review, 'orchestrator_review_result', { ticket_id: one.ticket.id, passed: true })).resolves.toMatchObject({ pending_close: true })
    expect(ticket().pendingClose).toBeDefined()
  } finally {
    rmSync(dir, { recursive: true, force: true })
    if (prev === undefined) delete process.env.DSH_SUPERAGENT_GITHUB_REPOSITORY
    else process.env.DSH_SUPERAGENT_GITHUB_REPOSITORY = prev
  }
})

it('blocks swarm decided ticket when worktree remote points to own repo but no PR follow (no trigger repo meta)', async () => {
  wireGitRemoteProbe()
  const prev = process.env.DSH_SUPERAGENT_GITHUB_REPOSITORY
  process.env.DSH_SUPERAGENT_GITHUB_REPOSITORY = 'elexstra/dsh-upgrade-center'
  const dir = makeGitRepo('https://github.com/elexstra/dsh-superagent.git')
  try {
    const s = h.runtime.store.settings() as any
    const gh = (s.sources?.github ?? {}) as any
    h.runtime.store.saveSettings({ ...s, sources: { ...s.sources, github: { ...gh, config: { ...(gh.config ?? {}), repository: 'elexstra/dsh-upgrade-center', repositories: ['elexstra/dsh-upgrade-center', 'elexstra/dsh-superagent'] } } } } as any)
    const one = await h.acceptedTicket(feishu('14', '@bot 修十四'))
    const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
    const trigger = h.runtime.store.triggers.get(ticket().origin.triggerId)!
    ;(trigger as any).source = 'maintenance'
    delete (trigger as any).meta.repository
    h.runtime.store.triggers.save(trigger)
    const t = ticket() as any
    t.execution = { ...(t.execution ?? {}), directory: dir, workspace: t.execution?.workspace ?? 'maintenance', name: t.execution?.name ?? 'fix-a' }
    for (const a of t.assignments as any[]) { delete a.report; a.state = 'ended'; a.endedReason = 'decided'; a.endedAt = new Date().toISOString() }
    h.runtime.store.tickets.save(t)
    const review = 'review-' + one.ticket.id
    await expect(h.runTool(review, 'orchestrator_review_result', { ticket_id: one.ticket.id, passed: true })).rejects.toThrow(/no PR follow is bound/)
    expect(ticket().pendingClose).toBeUndefined()
  } finally {
    rmSync(dir, { recursive: true, force: true })
    if (prev === undefined) delete process.env.DSH_SUPERAGENT_GITHUB_REPOSITORY
    else process.env.DSH_SUPERAGENT_GITHUB_REPOSITORY = prev
  }
})

it('does not mis-block when worktree remote is non-own or execution directory is missing (no trigger repo meta)', async () => {
  wireGitRemoteProbe()
  const prev = process.env.DSH_SUPERAGENT_GITHUB_REPOSITORY
  process.env.DSH_SUPERAGENT_GITHUB_REPOSITORY = 'elexstra/dsh-upgrade-center'
  const dir = makeGitRepo('https://github.com/other/not-owned.git')
  try {
    const s = h.runtime.store.settings() as any
    const gh = (s.sources?.github ?? {}) as any
    h.runtime.store.saveSettings({ ...s, sources: { ...s.sources, github: { ...gh, config: { ...(gh.config ?? {}), repository: 'elexstra/dsh-upgrade-center', repositories: ['elexstra/dsh-upgrade-center', 'elexstra/dsh-superagent'] } } } } as any)

    // Case A: non-own repo remote => no positive evidence, do not block.
    const one = await h.acceptedTicket(feishu('15', '@bot 修十五'))
    const ticket1 = () => h.runtime.store.tickets.get(one.ticket.id)!
    const trigger1 = h.runtime.store.triggers.get(ticket1().origin.triggerId)!
    ;(trigger1 as any).source = 'maintenance'
    delete (trigger1 as any).meta.repository
    h.runtime.store.triggers.save(trigger1)
    const t1 = ticket1() as any
    t1.execution = { ...(t1.execution ?? {}), directory: dir, workspace: t1.execution?.workspace ?? 'maintenance', name: t1.execution?.name ?? 'fix-a' }
    const a1 = t1.assignments[t1.assignments.length - 1]
    if (a1) a1.report = { state: 'ready', summary: 'done', at: new Date().toISOString(), changedFiles: true, verification: { command: 'echo ok', output: 'ok' } }
    h.runtime.store.tickets.save(t1)
    const review1 = 'review-' + one.ticket.id
    await expect(h.runTool(review1, 'orchestrator_review_result', { ticket_id: one.ticket.id, passed: true })).resolves.toMatchObject({ pending_close: true })

    // Case B: no execution.directory / no git evidence => do not block.
    const two = await h.acceptedTicket(feishu('16', '@bot 修十六'))
    const ticket2 = () => h.runtime.store.tickets.get(two.ticket.id)!
    const trigger2 = h.runtime.store.triggers.get(ticket2().origin.triggerId)!
    ;(trigger2 as any).source = 'maintenance'
    delete (trigger2 as any).meta.repository
    h.runtime.store.triggers.save(trigger2)
    const t2 = ticket2() as any
    t2.execution = { ...(t2.execution ?? {}), workspace: t2.execution?.workspace ?? 'maintenance', name: t2.execution?.name ?? 'fix-b' }
    delete t2.execution.directory
    const a2 = t2.assignments[t2.assignments.length - 1]
    if (a2) a2.report = { state: 'ready', summary: 'done', at: new Date().toISOString(), changedFiles: true, verification: { command: 'echo ok', output: 'ok' } }
    h.runtime.store.tickets.save(t2)
    const review2 = 'review-' + two.ticket.id
    await expect(h.runTool(review2, 'orchestrator_review_result', { ticket_id: two.ticket.id, passed: true })).resolves.toMatchObject({ pending_close: true })
  } finally {
    rmSync(dir, { recursive: true, force: true })
    if (prev === undefined) delete process.env.DSH_SUPERAGENT_GITHUB_REPOSITORY
    else process.env.DSH_SUPERAGENT_GITHUB_REPOSITORY = prev
  }
})
