/**
 * Ticket-end archiving: a finished ticket's review and worker Sessions go into the archive set and the Workspace
 * registration that grouped them is dropped, so the sidebar sheds it; resuming the ticket puts both back. The end gate
 * lives in `Sessions.prompt`: a delivery to an ended ticket's Session is skipped before it resolves or unarchives
 * anything — logged; if this path did a system unarchive it forces a putBack, while a user manual unarchive is preserved (2026-12-27 7cef2475) — and never sent, so the Executor's own late prompts
 * (review-start, worker and review retries, a re-pin, job ended and killed notes, stamp bounces) cannot revive the
 * ticket. `Sessions.ensure` refuses an ended ticket's Session before its `restore`, so a late `ensure` no longer
 * flashes it back into the sidebar either, and `Sessions.putBack` is the one place the archive is put back. A failure
 * is reported on the `archive` health entry rather than swallowed: a finished ticket that stays in the sidebar looked
 * exactly like archiving that never ran (2026-11-27). A review wake a report started outside any pass must not undo
 * that archive once the ticket ended: its restore and its delivery are held after the end in the last two tests, so no
 * load can make them hide it. What still runs for a Session is collected before its archive (2026-12-01): the host's own
 * stop kills those jobs with no waiter, and the settlement it announces reaches an archived Session, where the gate ends
 * it as an empty `blocked` turn — one 0-step turn per finished ticket, twice measured (turn 3, turn 6).
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { latestAssignment } from '../src/core/index.ts'
import { samePath, workspacePath } from '../src/app/sessions/shared.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })

/** Accepts a ticket through its review layer, then ends it with a passing review; returns it with its two Session ids. */
async function ended() {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  await h.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: true })
  // 2026-12-20：review 通过只交预结案，工单由 orchestrator 正式关单后才归档。
  await h.runTool(h.runtime.masterId, 'orchestrator_verify', { ticket_id: ticket.id, close: true })
  const sessions = [`review-${ticket.id}`, sessionId]
  // The ready report starts a review wake, which the runtime tracks but no archive condition covers: one still between
  // its checks when the end lands re-archives the review Session and drops a registration rebuilt afterwards through
  // `Sessions.putBack` (2026-12-06: the user-unarchive test failed on a wake that landed after its own prune). Drain it
  // before anything the end archived is put back by hand.
  await h!.runtime.idle()
  // The end path archives and then drops the registration in the background: wait for both to have happened.
  await vi.waitFor(() => {
    expect(h!.workspaceRegistry.archivedSessionIds).toEqual(expect.arrayContaining(sessions))
    expect(h!.workspaces.has(ticket.execution!.directory)).toBe(false)
  })
  return { ticket, sessions }
}

/** The stored ticket, re-read because an ended ticket is mutated in place. */
const stored = (ticketId: string) => h!.runtime.store.tickets.get(ticketId)!
/** The calls the fixture delivered into a Session's inbox. */
const handled = (sessionId: string) => h!.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === sessionId)
/** The text a Session was handed without waking it (`mode: inject`). */
const injected = (sessionId: string) => h!.agents.get(sessionId)!.inject.mock.calls
  .flatMap(([message]) => message.content.flatMap(block => block.type === 'text' ? [block.text] : []))
/** Ends the ticket as its review layer's passing verdict would: review submits the pre-close, the orchestrator closes it. */
const endTicket = (ticketId: string) => { h!.runtime.engine.reviewResult(ticketId, true); h!.runtime.engine.closeTicket(ticketId) }
/** Waits for the end path to have archived `sessions`. */
const archived = (sessions: readonly string[]) => vi.waitFor(() =>
  expect(h!.workspaceRegistry.archivedSessionIds).toEqual(expect.arrayContaining([...sessions])))
/** The turn of a Session's agent ends, and DSH says so. */
const finishTurn = (sessionId: string) => {
  const agent = h!.agents.get(sessionId)!
  agent.status = 'idle'
  h!.ctx.emit('agent/status', { agent, status: 'idle' } as never)
}
/** An ordinary passing provider failure, which the Executor retries. */
const busy = () => Object.assign(new Error('Service Unavailable'), { status: 503 })
/** The failure DSH reports when a Session's selected route cannot take effect. */
const compaction = () => Object.assign(new Error('Cannot switch: context compaction failed: 429'), { code: 'MODEL_SWITCH_COMPACTION_FAILED' })
/** The messages a Session was woken with or handed without waking it: what a job's end arrives as. */
const woken = (sessionId: string) => [h!.agents.get(sessionId)!.followup, h!.agents.get(sessionId)!.inject]
  .flatMap(mock => mock.mock.calls.flatMap(([message]) => message.content.flatMap(block => block.type === 'text' ? [block.text] : [])))

/**
 * Holds each `Sessions.prompt` whose text contains `marker` until `release()`, so a test can end the ticket while the
 * call site is between its own last check and the delivery; the real prompt still runs on release and meets the gate.
 */
function holdPrompt(marker: string) {
  const gate = Promise.withResolvers<void>()
  const held = Promise.withResolvers<void>()
  const through = Promise.withResolvers<void>()
  const prompt = h!.runtime.sessions.prompt.bind(h!.runtime.sessions)
  vi.spyOn(h!.runtime.sessions, 'prompt').mockImplementation(async (sessionId: string, requestId: string, text: string,
    mode: 'queue' | 'steer' | { inject: string }, authorize?: () => void, accepted?: () => void) => {
    if (!text.includes(marker)) return prompt(sessionId, requestId, text, mode, authorize, accepted)
    held.resolve()
    await gate.promise
    try { return await prompt(sessionId, requestId, text, mode, authorize, accepted) } finally { through.resolve() }
  })
  return { held: held.promise, through: through.promise, release: () => gate.resolve() }
}

/**
 * Gives the ticket one swarm seat Session and returns its id. `executorSessions` reads the board's `seatOrder`, and a
 * spawned seat's Session sticks to the ticket's registration the way `attachSession` does for any Session created in
 * that directory — the shape that left a finished ticket's folder empty in the sidebar (2026-12-24, b6082fa28e53).
 */
function seatOf(ticketId: string, seat = 'session-22222222-2222-2222-2222-222222222222'): string {
  const swarm = (h!.runtime.executor as unknown as { host: { swarm: Record<string, unknown> } }).host.swarm
  const real = (swarm.board as (id: string) => unknown).bind(swarm)
  vi.spyOn(swarm as { board: (id: string) => unknown }, 'board').mockImplementation((id: string) => id === ticketId
    ? { ticketId: id, events: [], state: { seatOrder: [seat], seats: { [seat]: { seatId: seat } } } }
    : real(id))
  return seat
}

it('archives both Sessions when a ticket ends and drops the Workspace registration that grouped them', async () => {
  const { ticket, sessions } = await ended()
  expect(stored(ticket.id).ended).toMatchObject({ outcome: 'completed' })
  expect(h!.workspaceRegistry.archivedSessionIds).toEqual(expect.arrayContaining(sessions))
  expect(h!.workspaces.has(ticket.execution!.directory)).toBe(false)
  expect(h!.runtime.health.archive).toMatchObject({ state: 'ready' })
})

it('restores the archived Sessions and their Workspace registration when the ticket resumes', async () => {
  const { ticket, sessions } = await ended()
  // 2026-12-20：重开已结束的工单要带原因；受控重开恢复归档会话与工作区注册。
  await h!.runTool(h!.runtime.masterId, 'orchestrator_authorize', { ticket_id: ticket.id, instruction: '继续修', reopen_reason: 'rework' })
  await h!.runtime.idle()
  // The worker's launch restores its Session before anything runs; the review Session's next prompt does the same.
  await vi.waitFor(() => expect(h!.workspaceRegistry.archivedSessionIds).not.toContain(sessions[1]))
  expect(h!.workspaces.get(ticket.execution!.directory)?.sessionIds).toContain(sessions[1])
})

it('re-archives both Sessions on a normal end after resume/reopen (system restore must not be mistaken for user unarchive)', async () => {
  // 2026-12-27（7cef2475 review 回归）：end -> reopen(resume) 会走系统 restore() unarchive；archiveSeen 必须在系统 restore 时清除，
  // 否则下一次正常 end/archiveTicket() 会把它误判成“用户手动 unarchive”而跳过重归档。
  const { ticket, sessions } = await ended()
  const [review, worker] = sessions
  await h!.runTool(h!.runtime.masterId, 'orchestrator_authorize', { ticket_id: ticket.id, instruction: '继续修', reopen_reason: 'rework' })
  await h!.runtime.idle()
  await vi.waitFor(() => expect(h!.workspaceRegistry.archivedSessionIds).not.toContain(worker))
  // 系统 restore 已解除归档；再次正常 archiveTicket() 必须把两者重新归档（不是用户 unarchive）。
  await h!.runtime.sessions.archiveTicket(ticket.id, ticket.execution!.directory)
  expect(h!.workspaceRegistry.archivedSessionIds).toEqual(expect.arrayContaining(sessions))
  // 注册按正常路径清理（不再残留空壳）。
  expect(h!.workspaces.has(ticket.execution!.directory)).toBe(false)
})

it('re-archives both Sessions on archiveTicket after restoreTicket() (system restore path)', async () => {
  // 2026-12-27（7cef2475 review 回归）：restoreTicket() 走 restore() 系统 unarchive；不得留下 archiveSeen 导致后续 archiveTicket 跳过。
  const { ticket, sessions } = await ended()
  const [review, worker] = sessions
  await h!.runtime.sessions.restoreTicket(ticket.id, ticket.execution!.directory)
  expect(h!.workspaceRegistry.archivedSessionIds).not.toContain(review)
  expect(h!.workspaceRegistry.archivedSessionIds).not.toContain(worker)
  await h!.runtime.sessions.archiveTicket(ticket.id, ticket.execution!.directory)
  expect(h!.workspaceRegistry.archivedSessionIds).toEqual(expect.arrayContaining(sessions))
  expect(h!.workspaces.has(ticket.execution!.directory)).toBe(false)
})

it('skips a delivery to an ended ticket\'s Session without unarchiving it or sending it', async () => {
  const { ticket, sessions } = await ended()
  const log = vi.spyOn(h!.ctx.logger, 'info')
  await h!.runtime.sessions.prompt(sessions[1]!, 'archive:skip', 'hello', 'steer')
  expect(handled(sessions[1]!).filter(call => call.text === 'hello')).toEqual([])
  expect(h!.workspaceRegistry.archivedSessionIds).toEqual(expect.arrayContaining(sessions))
  expect(h!.workspaces.has(ticket.execution!.directory)).toBe(false)
  expect(h!.runtime.health.archive).toMatchObject({ state: 'ready' })
  expect(log.mock.calls.some(([, requestId]) => requestId === 'archive:skip')).toBe(true)
})

it('archives twice without harm, and drops a registration whose record accounts no Session at all', async () => {
  const { ticket, sessions } = await ended()
  await h!.runtime.sessions.archiveTicket(ticket.id, ticket.execution!.directory)
  expect(new Set(h!.workspaceRegistry.archivedSessionIds).size).toBe(h!.workspaceRegistry.archivedSessionIds.length)
  expect(h!.runtime.health.archive).toMatchObject({ state: 'ready' })
  // An empty record is the one case where the ticket's own directory decides: nothing else belongs to that folder.
  await h!.workspaceRegistry.create(ticket.execution!.directory)
  await h!.runtime.sessions.archiveTicket(ticket.id, ticket.execution!.directory)
  expect(h!.workspaces.has(ticket.execution!.directory)).toBe(false)
  expect(h!.workspaceRegistry.archivedSessionIds).toEqual(expect.arrayContaining(sessions))
})

it('keeps a registration whose record still names another Session that the visible getter hides', async () => {
  const { ticket } = await ended()
  // The record is the ownership account: a Session whose stored header no longer resolves is filtered out of
  // `sessionIds`, yet its folder must not be dropped and its Session orphaned. The main Session's own folder and a
  // shared worktree are the same case with a live Session.
  await h!.workspaceRegistry.create(ticket.execution!.directory)
  const workspace = h!.workspaces.get(ticket.execution!.directory)!
  workspace.record.sessionIds.push('session-without-a-resolving-header')
  expect(workspace.sessionIds).not.toContain('session-without-a-resolving-header')
  await h!.runtime.sessions.archiveTicket(ticket.id, ticket.execution!.directory)
  expect(h!.workspaces.has(ticket.execution!.directory)).toBe(true)
})

it('reports an archive failure on the archive health entry instead of swallowing it', async () => {
  const { ticket } = await ended()
  h!.workspaceRegistry.archiveSession.mockRejectedValueOnce(new Error('session log is locked'))
  await h!.runtime.sessions.archiveTicket(ticket.id, ticket.execution!.directory)
  expect(h!.runtime.health.archive).toMatchObject({ state: 'error', detail: expect.stringContaining('session log is locked') })
})

it('keeps an ended ticket\'s Sessions archived when the review wake reaches its restore only after the end', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const review = `review-${ticket.id}`
  /** What the review Session has received: its start prompt is its own, a wake past the end adds nothing. */
  const reviewInputs = () => h!.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === review)
  const start = reviewInputs()
  // A report wakes the review layer outside any pass. Hold that wake where it restores the review Session — after the
  // report was raised, before the end — so the end and its archive happen first, then let the wake continue.
  const gate = Promise.withResolvers<void>()
  const held = Promise.withResolvers<void>()
  const restored = Promise.withResolvers<void>()
  const ensure = h.runtime.sessions.ensure.bind(h.runtime.sessions)
  vi.spyOn(h.runtime.sessions, 'ensure').mockImplementation(async (id, ...rest) => {
    if (id !== review) return ensure(id, ...rest)
    held.resolve()
    await gate.promise
    try { return await ensure(id, ...rest) } finally { restored.resolve() }
  })
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  await held.promise
  await h.runTool(review, 'orchestrator_review_result', { ticket_id: ticket.id, passed: true })
  await h.runTool(h.runtime.masterId, 'orchestrator_verify', { ticket_id: ticket.id, close: true })
  await vi.waitFor(() => expect(h!.workspaceRegistry.archivedSessionIds).toEqual(expect.arrayContaining([review, sessionId])))
  gate.resolve()
  await restored.promise
  await h.runtime.idle()
  // The late wake neither leaves the ended ticket's Session out of the archive nor wakes its review layer.
  expect(h.workspaceRegistry.archivedSessionIds).toEqual(expect.arrayContaining([review, sessionId]))
  expect(reviewInputs()).toEqual(start)
  expect(h.workspaces.has(ticket.execution!.directory)).toBe(false)
})

it('does not deliver a review wake whose prompt starts only after its ticket ended', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const review = `review-${ticket.id}`
  /** What the review Session has received: its start prompt is its own, a wake past the end adds nothing. */
  const reviewInputs = () => h!.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === review)
  const start = reviewInputs()
  // Hold the wake where it delivers, after its restore: the ticket ends while the delivery is on its way.
  const gate = Promise.withResolvers<void>()
  const held = Promise.withResolvers<void>()
  const delivered = Promise.withResolvers<void>()
  const prompt = h.runtime.sessions.prompt.bind(h.runtime.sessions)
  vi.spyOn(h.runtime.sessions, 'prompt').mockImplementation(async (id, ...rest) => {
    if (id !== review) return prompt(id, ...rest)
    held.resolve()
    await gate.promise
    try { return await prompt(id, ...rest) } finally { delivered.resolve() }
  })
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  await held.promise
  await h.runTool(review, 'orchestrator_review_result', { ticket_id: ticket.id, passed: true })
  await h.runTool(h.runtime.masterId, 'orchestrator_verify', { ticket_id: ticket.id, close: true })
  await vi.waitFor(() => expect(h!.workspaceRegistry.archivedSessionIds).toEqual(expect.arrayContaining([review, sessionId])))
  gate.resolve()
  await delivered.promise
  await h.runtime.idle()
  expect(h.workspaceRegistry.archivedSessionIds).toEqual(expect.arrayContaining([review, sessionId]))
  expect(reviewInputs()).toEqual(start)
})

it('skips a delivery whose caller gate would refuse it, instead of turning the skip into a failure', async () => {
  const { ticket, sessions } = await ended()
  const authorize = vi.fn(() => { throw new Error('ticket ended; the late delivery is refused') })
  await expect(h!.runtime.sessions.prompt(sessions[1]!, 'archive:refused', 'hello', 'steer', authorize)).resolves.toBeUndefined()
  expect(authorize).not.toHaveBeenCalled()
  expect(h!.workspaceRegistry.archivedSessionIds).toEqual(expect.arrayContaining(sessions))
  expect(latestAssignment(stored(ticket.id))?.report?.state).not.toBe('failed')
})

it('keeps a user-unarchived ended-ticket Session unarchived on a skipped delivery, but force putBack restores it', async () => {
  const { sessions } = await ended()
  // 2026-12-27（7cef2475 scope-5，张力收敛）：手动 unarchive 在本路径里与“用户手动 unarchive”不可区分，且 prompt()
  // 的 ended-guard 本次并未做系统 unarchive，因此默认 preserve（不覆盖用户决定）。真正的系统 restore/ensure 竞态由
  // restore()/prompt() 的 unarchive 路径记录 unarchivedBySystem 并传 force 纠偏（见 ensure()/prompt()）。
  await h!.workspaceRegistry.unarchiveSession(sessions[1]!)
  await h!.runtime.sessions.prompt(sessions[1]!, 'archive:late-restore', 'hello', 'steer')
  // delivery 仍被跳过。
  expect(handled(sessions[1]!).filter(call => call.text === 'hello')).toEqual([])
  // ended-guard 未做系统 unarchive => 默认 preserve，用户 unarchive 保留。
  expect(h!.workspaceRegistry.archivedSessionIds).toContain(sessions[0])
  expect(h!.workspaceRegistry.archivedSessionIds).not.toContain(sessions[1])
  // 系统确实 unarchive 的纠偏路径（force）仍能放回。
  await h!.runtime.sessions.putBack(sessions[1]!, { preserveUnarchived: false })
  expect(h!.workspaceRegistry.archivedSessionIds).toEqual(expect.arrayContaining(sessions))
})

it('refuses a late ensure of an ended ticket\'s Session without unarchiving it', async () => {
  const { ticket, sessions } = await ended()
  await expect(h!.runtime.sessions.ensure(sessions[1]!, ticket.execution!.directory, ticket.title, 'worker'))
    .rejects.toThrow(/ended ticket/)
  expect(h!.workspaceRegistry.archivedSessionIds).toEqual(expect.arrayContaining(sessions))
  expect(h!.workspaces.has(ticket.execution!.directory)).toBe(false)
})

it('skips a review-start prompt when the ticket ends between ensuring its review Session and the delivery', async () => {
  h = await startRuntime()
  const trigger = feishu('1', '@bot 修一下回归')
  h.runtime.receive(trigger)
  await h.runtime.idle()
  const hold = holdPrompt('已创建：')
  const result = await h.route({ kind: 'accept', trigger_id: trigger.id, title: 'Fix', worktree_name: 'fix-regression', acknowledgement: '收到，修复回归。', facts: '无事实断言（纯指令）' })
  const ticket = h.runtime.store.tickets.get((result.ticket as { ticket_id: string }).ticket_id)!
  const review = `review-${ticket.id}`
  const idle = h.runtime.idle()
  await hold.held
  endTicket(ticket.id)
  hold.release()
  await idle
  expect(handled(review).filter(call => call.text.includes('已创建：'))).toEqual([])
  await archived([review])
  expect(h.workspaces.has(ticket.execution!.directory)).toBe(false)
  expect(latestAssignment(stored(ticket.id))?.report?.state).not.toBe('failed')
  expect(h.runtime.health.archive).toMatchObject({ state: 'ready' })
})

it('skips a worker\'s transient-retry prompt when its ticket ends before the delivery', async () => {
  h = await startRuntime()
  const one = await h!.acceptedTicket(feishu('1', '@bot 修一'))
  const hold = holdPrompt('Continue the assignment where it stopped')
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    h!.ctx.emit('agent/error', { agent: h!.agents.get(one.sessionId), turn: 1, step: 1, error: busy() } as never)
    await vi.advanceTimersByTimeAsync(15_000)
    await hold.held
    endTicket(one.ticket.id)
    hold.release()
    await vi.advanceTimersByTimeAsync(0)
  } finally { vi.useRealTimers() }
  await h!.runtime.idle()
  expect(handled(one.sessionId).filter(call => call.text.includes('Continue the assignment'))).toEqual([])
  await archived([one.sessionId])
  expect(latestAssignment(stored(one.ticket.id))?.report?.state).not.toBe('failed')
})

it('skips a review\'s transient-retry prompt when its ticket ends before the delivery', async () => {
  h = await startRuntime()
  const one = await h!.acceptedTicket(feishu('1', '@bot 修一'))
  const review = `review-${one.ticket.id}`
  const hold = holdPrompt('Continue the review where it stopped')
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    h!.ctx.emit('agent/error', { agent: h!.agents.get(review), turn: 1, step: 1, error: busy() } as never)
    await vi.advanceTimersByTimeAsync(15_000)
    await hold.held
    endTicket(one.ticket.id)
    hold.release()
    await vi.advanceTimersByTimeAsync(0)
  } finally { vi.useRealTimers() }
  await h!.runtime.idle()
  expect(handled(review).filter(call => call.text.includes('Continue the review'))).toEqual([])
  await archived([review, one.sessionId])
  expect(latestAssignment(stored(one.ticket.id))?.report?.state).not.toBe('failed')
})

it('skips the review re-pin note when its ticket ends before the note', async () => {
  h = await startRuntime()
  const settings = h!.runtime.store.settings()
  h!.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, model: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' } } })
  const one = await h!.acceptedTicket(feishu('1', '@bot 修一'))
  const review = `review-${one.ticket.id}`
  const hold = holdPrompt('re-pinned this Session')
  h!.ctx.emit('agent/error', { agent: h!.agents.get(review), turn: 1, step: 1, error: compaction() } as never)
  await hold.held
  endTicket(one.ticket.id)
  hold.release()
  await hold.through
  await h!.runtime.idle()
  expect(injected(review).filter(text => text.includes('re-pinned this Session'))).toEqual([])
  await archived([review, one.sessionId])
})

it('skips a background job\'s end note when the note reaches the gate after the ticket ended', async () => {
  h = await startRuntime()
  const one = await h!.acceptedTicket(feishu('1', '@bot 修一'))
  const job = h!.jobs.run(one.sessionId, 'pnpm dev')
  await h!.runTool(one.sessionId, 'orchestrator_report', { state: 'blocked', summary: 'Which color?' })
  await h!.runtime.idle()
  finishTurn(one.sessionId)
  await vi.waitFor(() => expect(h!.jobs.service.wait).toHaveBeenCalledWith(job, expect.any(Number), one.sessionId, expect.anything()))
  // The real Executor path: the job's end resolves the collector, and the ticket ends before its continuation delivers.
  const prompt = vi.spyOn(h!.runtime.sessions, 'prompt')
  h!.jobs.end(job)
  endTicket(one.ticket.id)
  await vi.waitFor(() => expect(prompt.mock.calls.some(([, , text]) => text.includes('Your background job'))).toBe(true))
  await h!.runtime.idle()
  expect(handled(one.sessionId).filter(call => call.text.includes('Your background job'))).toEqual([])
  expect(injected(one.sessionId).filter(text => text.includes('Your background job'))).toEqual([])
  await archived([one.sessionId])
  expect(latestAssignment(stored(one.ticket.id))?.report?.state).toBe('blocked')
  expect(h!.runtime.health.archive).toMatchObject({ state: 'ready' })
})

it('skips the killed-jobs note when the ticket ends before the note', async () => {
  h = await startRuntime()
  const one = await h!.acceptedTicket(feishu('1', '@bot 修一'))
  h!.jobs.run(one.sessionId, 'pnpm test')
  h!.called(one.sessionId, 'orchestrator_report')
  const hold = holdPrompt('background jobs ran')
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    finishTurn(one.sessionId)
    await vi.advanceTimersByTimeAsync(30 * 60_000)
    await hold.held
    endTicket(one.ticket.id)
    hold.release()
    await vi.advanceTimersByTimeAsync(0)
  } finally { vi.useRealTimers() }
  await h!.runtime.idle()
  expect(handled(one.sessionId).filter(call => call.text.includes('background jobs ran'))).toEqual([])
  expect(injected(one.sessionId).filter(text => text.includes('background jobs ran'))).toEqual([])
  await archived([one.sessionId])
  expect(latestAssignment(stored(one.ticket.id))?.report?.state).not.toBe('failed')
})

it('skips the stamp bounce when the ticket ends before the bounce', async () => {
  h = await startRuntime()
  const one = await h!.acceptedTicket(feishu('1', '@bot 修一'))
  const hold = holdPrompt('ended without a successful')
  finishTurn(one.sessionId)
  await hold.held
  endTicket(one.ticket.id)
  hold.release()
  await h!.runtime.idle()
  expect(handled(one.sessionId).filter(call => call.text.includes('ended without a successful'))).toEqual([])
  await archived([one.sessionId])
  expect(latestAssignment(stored(one.ticket.id))?.report?.state).not.toBe('failed')
})

it('collects a Session\'s running job before archiving it, so its end never wakes the archived Session', async () => {
  h = await startRuntime()
  const one = await h!.acceptedTicket(feishu('1', '@bot 修一'))
  const review = `review-${one.ticket.id}`
  // A review Session runs shell jobs of its own and `stopWork` stops only the worker's, so the archive path is what stops
  // these — and the host stops them through a bare kill. Its settlement then wakes a Session the archive gate refuses,
  // which ends as an empty `blocked` turn: the noise this collects first.
  const job = h!.jobs.run(review, 'gh api repos/acme/widgets/pulls')
  await h!.runTool(one.sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  await h!.runTool(review, 'orchestrator_review_result', { ticket_id: one.ticket.id, passed: true })
  await h!.runTool(h!.runtime.masterId, 'orchestrator_verify', { ticket_id: one.ticket.id, close: true })
  await archived([review, one.sessionId])
  await h!.runtime.idle()
  // The wait starts before the kill, so this end was collected here instead of being announced.
  expect(h!.jobs.service.wait).toHaveBeenCalledWith(job, expect.any(Number), review)
  expect(h!.jobs.released).toBe(1)
  expect(woken(review).filter(text => text.includes(job))).toEqual([])
  expect(h!.runtime.health.archive).toMatchObject({ state: 'ready' })
})

it('leaves another open ticket\'s job running when this ticket ends', async () => {
  h = await startRuntime()
  const one = await h!.acceptedTicket(feishu('1', '@bot 修一'))
  const two = await h!.acceptedTicket(feishu('2', '@bot 修二'))
  const job = h!.jobs.run(two.sessionId, 'pnpm test')
  endTicket(one.ticket.id)
  await archived([one.sessionId])
  await h!.runtime.idle()
  expect(h!.jobs.service.kill.mock.calls.map(([id]) => id)).not.toContain(job)
  expect(h!.jobs.service.list(two.sessionId).map(item => item.status)).toEqual(['running'])
  expect(h!.jobs.released).toBe(0)
})

it('still records a real blocked report and wakes the review layer with it', async () => {
  h = await startRuntime()
  const one = await h!.acceptedTicket(feishu('1', '@bot 修一'))
  await h!.runTool(one.sessionId, 'orchestrator_report', { state: 'blocked', summary: '缺少部署凭据，无法继续' })
  await h!.runtime.idle()
  // A turn that really stopped is the signal the empty archived turns imitated: it stays on the ticket, and the review
  // layer hears it.
  expect(latestAssignment(stored(one.ticket.id))?.report).toMatchObject({ state: 'blocked', summary: '缺少部署凭据，无法继续' })
  expect(handled(`review-${one.ticket.id}`).some(call => call.text.includes('缺少部署凭据'))).toBe(true)
})

it('keeps a registration that also carries a user Session inside the ended ticket folder', async () => {
  const { ticket } = await ended()
  const cwd = ticket.execution!.directory
  const user = 'session-11111111-1111-1111-1111-111111111111'
  const workspace = await h!.workspaceRegistry.create(cwd)
  workspace.record.sessionIds.unshift(user)
  const removed = await h!.runtime.sessions.pruneEndedRegistrations()
  expect(removed).toBe(0)
  expect(h!.workspaces.has(cwd)).toBe(true)
  expect(h!.workspaceRegistry.archivedSessionIds).not.toContain(user)
})

it('keeps that registration on the end path too: only a record owned entirely by the ticket is dropped', async () => {
  const { ticket } = await ended()
  const cwd = ticket.execution!.directory
  const workspace = await h!.workspaceRegistry.create(cwd)
  workspace.record.sessionIds.unshift('session-44444444-4444-4444-4444-444444444444')
  await h!.runtime.sessions.archiveTicket(ticket.id, cwd)
  expect(h!.workspaces.has(cwd)).toBe(true)
})

it('drops the registration of an ended ticket whose record also names its seat Session', async () => {
  // 2026-12-24（工单 b6082fa28e53）：注册的 record 会被本单 seat 会话粘住（它们按目录附着进注册），而
  // `archiveTicket` 只归档 review 与 worker——seat 永远不在归档集合里。旧判据的 `mine` 只有 review/worker，
  // `raw.every(id => mine.has(id))` 因此永不成立，结案后侧栏留下一个可见会话为空的文件夹。
  const { ticket } = await ended()
  const cwd = ticket.execution!.directory
  const seat = seatOf(ticket.id)
  const workspace = await h!.workspaceRegistry.create(cwd)
  workspace.record.sessionIds.push(seat)
  // 夹具按会话创建目录过滤 `sessionIds`：seat 从未在这个目录建过，所以它在侧栏里是不可见的——空壳的形态。
  expect(workspace.sessionIds).toEqual([])
  await h!.runtime.sessions.archiveTicket(ticket.id, cwd)
  expect(h!.workspaces.has(cwd)).toBe(false)
  expect(h!.workspaceRegistry.archivedSessionIds).not.toContain(seat)
})

it('drops the same registration on the startup reconcile, which asks the same ownership question', async () => {
  const { ticket } = await ended()
  const cwd = ticket.execution!.directory
  const seat = seatOf(ticket.id)
  const workspace = await h!.workspaceRegistry.create(cwd)
  workspace.record.sessionIds.push(seat)
  expect(await h!.runtime.sessions.pruneEndedRegistrations()).toBeGreaterThan(0)
  expect(h!.workspaces.has(cwd)).toBe(false)
  // 只删注册：seat 的会话日志与工单目录都不动，工单照样能 resume。
  expect(h!.workspaceRegistry.archivedSessionIds).not.toContain(seat)
  expect(existsSync(cwd)).toBe(true)
})

it('drops an ended ticket\'s leftover registration by Session ownership even when its path is another folder', async () => {
  // 归属按会话算，路径不参与：注册若指向别的目录（旧版本建单路径与 execution.directory 不一致时就是这样），
  // 旧判据的空注册兜底（同路径才删）永远兜不到它，可见会话全被过滤后就是空壳。
  const { ticket } = await ended()
  const cwd = ticket.execution!.directory
  const seat = seatOf(ticket.id)
  const elsewhere = join(h!.directory, 'not-the-ticket-directory')
  const workspace = await h!.workspaceRegistry.create(elsewhere)
  workspace.record.sessionIds.push(`review-${ticket.id}`, seat)
  expect(workspace.sessionIds).toEqual([])
  expect(await h!.runtime.sessions.pruneEndedRegistrations()).toBeGreaterThan(0)
  expect(h!.workspaces.has(elsewhere)).toBe(false)
  expect(existsSync(cwd)).toBe(true)
})

it('keeps a registration that carries a user Session the user unarchived, on the startup reconcile', async () => {
  // 用户自己的会话不属于任何工单的执行体：无论它在不在归档集合里，注册都留着（否则等于清掉用户的会话归属）。
  const { ticket } = await ended()
  const cwd = ticket.execution!.directory
  const user = 'session-55555555-5555-5555-5555-555555555555'
  const workspace = await h!.workspaceRegistry.create(cwd)
  workspace.record.sessionIds.unshift(user)
  // 用户会话从来不在归档集合里（它不属于任何工单的执行体）：归档集合这条门禁只查本单的 review/worker，所以它不会
  // 让注册整条跳过；留下这条注册的是归属判定（record 里有别人的会话）。
  expect(h!.workspaceRegistry.archivedSessionIds).not.toContain(user)
  expect(await h!.runtime.sessions.pruneEndedRegistrations()).toBe(0)
  expect(h!.workspaces.has(cwd)).toBe(true)
})

it('keeps the registration of an ended ticket whose review Session the user unarchived', async () => {
  // 2026-12-06 的门禁（d87b4138 / 6754d6f）恢复：用户 unarchive 过的本单 review/worker 会话是主人的决定，注册整条保留，
  // 不重归档、不删。删除依据仍是会话归属，归档集合这一条只对本单的 review/worker 生效（2026-12-27，b6082fa28e53）。
  const { ticket, sessions } = await ended()
  await h!.workspaceRegistry.unarchiveSession(sessions[0]!)
  const workspace = await h!.workspaceRegistry.create(ticket.execution!.directory)
  workspace.record.sessionIds.unshift(sessions[0]!)
  expect(await h!.runtime.sessions.pruneEndedRegistrations()).toBe(0)
  expect(h!.workspaces.has(ticket.execution!.directory)).toBe(true)
  expect(h!.workspaceRegistry.archivedSessionIds).not.toContain(sessions[0])
})

it('keeps that registration when its record is an unarchived review Session plus the ticket\'s seat', async () => {
  // seat 会话从不由 `archiveTicket` 归档、也不要求进归档集合，所以它不阻塞删除；让注册留下的是那条未归档的 review——
  // 两者在同一条 record 里时，门禁按 review 判：注册整条保留。
  const { ticket, sessions } = await ended()
  await h!.workspaceRegistry.unarchiveSession(sessions[0]!)
  const seat = seatOf(ticket.id)
  const workspace = await h!.workspaceRegistry.create(ticket.execution!.directory)
  workspace.record.sessionIds.push(sessions[0]!, seat)
  expect(await h!.runtime.sessions.pruneEndedRegistrations()).toBe(0)
  expect(h!.workspaces.has(ticket.execution!.directory)).toBe(true)
})


it('keeps a worker Session the user unarchived and its registration on a direct archiveTicket call (record only worker)', async () => {
  // 2026-12-06 门禁（2026-12-27 archiveTicket 路径补口）：ended 后用户只 unarchive 本单 worker，review 仍归档，record 仅含 worker。
  // archiveTicket 不得把 worker 重新归档，不得因此删除注册。
  const { ticket, sessions } = await ended()
  const [review, worker] = sessions
  await h!.workspaceRegistry.unarchiveSession(worker!)
  expect(h!.workspaceRegistry.archivedSessionIds).toContain(review)
  expect(h!.workspaceRegistry.archivedSessionIds).not.toContain(worker)
  const workspace = await h!.workspaceRegistry.create(ticket.execution!.directory)
  workspace.record.sessionIds.push(worker!)
  await h!.runtime.sessions.archiveTicket(ticket.id, ticket.execution!.directory)
  expect(h!.workspaceRegistry.archivedSessionIds).toContain(review)
  expect(h!.workspaceRegistry.archivedSessionIds).not.toContain(worker)
  expect(h!.workspaces.has(ticket.execution!.directory)).toBe(true)
})

it('keeps a worker Session the user unarchived and its registration on a direct archiveTicket call (record has both)', async () => {
  // 对称：record 含 review+worker，但只有 worker 被 unarchive（review 仍归档）=> worker 不被重归档、注册不被误删。
  const { ticket, sessions } = await ended()
  const [review, worker] = sessions
  await h!.workspaceRegistry.unarchiveSession(worker!)
  const workspace = await h!.workspaceRegistry.create(ticket.execution!.directory)
  workspace.record.sessionIds.push(review!, worker!)
  await h!.runtime.sessions.archiveTicket(ticket.id, ticket.execution!.directory)
  expect(h!.workspaceRegistry.archivedSessionIds).toContain(review)
  expect(h!.workspaceRegistry.archivedSessionIds).not.toContain(worker)
  expect(h!.workspaces.has(ticket.execution!.directory)).toBe(true)
})

it('keeps a review Session the user unarchived and its registration on a direct archiveTicket call (record has both)', async () => {
  // 反向对称：只有 review 被 unarchive（worker 仍归档）=> review 不被重归档、注册不被误删。
  const { ticket, sessions } = await ended()
  const [review, worker] = sessions
  await h!.workspaceRegistry.unarchiveSession(review!)
  const workspace = await h!.workspaceRegistry.create(ticket.execution!.directory)
  workspace.record.sessionIds.push(review!, worker!)
  await h!.runtime.sessions.archiveTicket(ticket.id, ticket.execution!.directory)
  expect(h!.workspaceRegistry.archivedSessionIds).not.toContain(review)
  expect(h!.workspaceRegistry.archivedSessionIds).toContain(worker)
  expect(h!.workspaces.has(ticket.execution!.directory)).toBe(true)
})

it('keeps both Sessions the user unarchived and their registration on a direct archiveTicket re-entry (record has both)', async () => {
  // 2026-12-27（7cef2475 scope-5）：review 与 worker 都被用户 unarchive（两者都不在归档集合）后直接 archiveTicket 重入。
  // 548b75d5 的 mixedState 只覆盖“一 archived、一 unarchived”；全 unarchive 与“首次归档/never launched”同形态。
  // archiveSeen 持久化标记把两者区分开：不得重归档、不得误删注册。
  const { ticket, sessions } = await ended()
  const [review, worker] = sessions
  await h!.workspaceRegistry.unarchiveSession(review!)
  await h!.workspaceRegistry.unarchiveSession(worker!)
  expect(h!.workspaceRegistry.archivedSessionIds).not.toContain(review)
  expect(h!.workspaceRegistry.archivedSessionIds).not.toContain(worker)
  const workspace = await h!.workspaceRegistry.create(ticket.execution!.directory)
  workspace.record.sessionIds.push(review!, worker!)
  await h!.runtime.sessions.archiveTicket(ticket.id, ticket.execution!.directory)
  expect(h!.workspaceRegistry.archivedSessionIds).not.toContain(review)
  expect(h!.workspaceRegistry.archivedSessionIds).not.toContain(worker)
  expect(h!.workspaces.has(ticket.execution!.directory)).toBe(true)
})

it('keeps a worker Session the user unarchived and its registration when both were unarchived on a direct archiveTicket re-entry (record only worker)', async () => {
  // 2026-12-27（7cef2475 scope-5）：record 仅含 worker，但 review+worker 都被用户 unarchive。
  // 两者都不得被重归档；只挂 worker 的注册也不得被误删。
  const { ticket, sessions } = await ended()
  const [review, worker] = sessions
  await h!.workspaceRegistry.unarchiveSession(review!)
  await h!.workspaceRegistry.unarchiveSession(worker!)
  const workspace = await h!.workspaceRegistry.create(ticket.execution!.directory)
  workspace.record.sessionIds.push(worker!)
  await h!.runtime.sessions.archiveTicket(ticket.id, ticket.execution!.directory)
  expect(h!.workspaceRegistry.archivedSessionIds).not.toContain(review)
  expect(h!.workspaceRegistry.archivedSessionIds).not.toContain(worker)
  expect(h!.workspaces.has(ticket.execution!.directory)).toBe(true)
})

it('putBack defaults to preserving a user-unarchived Session but force-rearchives when the system actually unarchived (contract)', async () => {
  // 2026-12-27（7cef2475 scope-5）：putBack(preserveUnarchived:false) 的张力——迟到系统 restore/ensure 竞态需要强制放回，
  // 但用户手动 unarchive 后的迟到 putBack 不应覆盖用户决定。契约：默认 preserve；仅系统确实 unarchive 的调用方传 force。
  const { ticket, sessions } = await ended()
  const [review, worker] = sessions
  // 用户手动 unarchive 两者。
  await h!.workspaceRegistry.unarchiveSession(review!)
  await h!.workspaceRegistry.unarchiveSession(worker!)
  expect(h!.workspaceRegistry.archivedSessionIds).not.toContain(review)
  expect(h!.workspaceRegistry.archivedSessionIds).not.toContain(worker)

  // 默认 putBack（无 force）尊重用户 unarchive：不重归档。
  await h!.runtime.sessions.putBack(review!)
  expect(h!.workspaceRegistry.archivedSessionIds).not.toContain(review)
  expect(h!.workspaceRegistry.archivedSessionIds).not.toContain(worker)

  // 显式 force（系统 restore/send 纠偏路径）才重归档。
  await h!.runtime.sessions.putBack(review!, { preserveUnarchived: false })
  expect(h!.workspaceRegistry.archivedSessionIds).toContain(review)
  expect(h!.workspaceRegistry.archivedSessionIds).toContain(worker)
})

it('moves a new ticket workspace before the first existing one', async () => {
  h = await startRuntime()
  // The registrations the sidebar already holds: the main Session's state folder and an earlier ticket's folder.
  const first = h.workspaceRegistry.list()[0]!
  const older = await h.workspaceRegistry.create(join(h.directory, 'older-ticket'))
  h.workspaceRegistry.insertBefore.mockClear()
  // The production path: accepting a ticket runs `Sessions.ensure` for its review Session (executor/dsh.ts:386), which
  // sees the ticket's directory is not registered yet and injects it before the first registration it does not own
  // (src/app/sessions.ts:259-267).
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const cwd = ticket.execution!.directory
  expect(h.workspaceRegistry.list()[0]!.path).toBe(cwd)
  expect(h.workspaceRegistry.insertBefore).toHaveBeenCalledTimes(1)
  expect(h.workspaceRegistry.insertBefore).toHaveBeenCalledWith(cwd, first.id)
  expect(h.workspaceRegistry.list().map(item => item.id)).toEqual([cwd, first.id, older.id])
})

it('does not move a workspace that already existed before ensure', async () => {
  h = await startRuntime()
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  // state/review/master directories are registered before their next ensure: the order must not change, or every
  // review wake would push a new ticket aside.
  const before = h.workspaceRegistry.list().map(item => item.id)
  h.workspaceRegistry.insertBefore.mockClear()
  await h.runtime.sessions.ensure(`review-${ticket.id}`, h.directory, `review:${ticket.id}`, 'reviewer')
  expect(h.workspaceRegistry.insertBefore).not.toHaveBeenCalled()
  expect(h.workspaceRegistry.list().map(item => item.id)).toEqual(before)
})

it('never writes the real ticket index: the fixture keeps its own stateDir', async () => {
  const index = join(homedir(), '.dsh', 'superagent-general', 'ticket-folders.jsonl')
  const before = existsSync(index) ? readFileSync(index, 'utf8') : null
  await ended()
  expect(existsSync(index) ? readFileSync(index, 'utf8') : null).toBe(before)
})

it('keeps a Session the user unarchived: a restart writes only registrations, never the archive set', async () => {
  const { sessions } = await ended()
  // The user's unarchive is a decision of theirs; the startup reconcile must not fold the finished ticket back in.
  await h!.workspaceRegistry.unarchiveSession(sessions[1]!)
  expect(h!.workspaceRegistry.archivedSessionIds).not.toContain(sessions[1])
  await h!.runtime.sessions.pruneEndedRegistrations()
  expect(h!.workspaceRegistry.archivedSessionIds).not.toContain(sessions[1])
  expect(h!.runtime.health.archive).toMatchObject({ state: 'ready' })
})

it('drops an ended ticket\'s leftover registration on the startup reconcile, and keeps an open ticket\'s', async () => {
  const { ticket } = await ended()
  const open = await h!.acceptedTicket(feishu('2', '@bot 修二'))
  await h!.workspaceRegistry.create(ticket.execution!.directory)
  await h!.workspaceRegistry.create(open.ticket.execution!.directory)
  const removed = await h!.runtime.sessions.pruneEndedRegistrations()
  expect(removed).toBeGreaterThan(0)
  expect(h!.workspaces.has(ticket.execution!.directory)).toBe(false)
  expect(h!.workspaces.has(open.ticket.execution!.directory)).toBe(true)
})

it('resolves workspace main directories from both DSH 0.3 item.path and DSH 0.4 defaultEnvironmentId/environments', async () => {
  expect(samePath(undefined, 'C:\\repo')).toBe(false)
  expect(samePath('C:\\Repo', 'c:\\repo')).toBe(true)
  const v3Registry = {
    environments: {
      get: (id: string) => id === 'env-1' ? { id, resources: [{ kind: 'dir', path: 'C:\\Work\\Project' }] } : undefined,
    },
  }
  expect(workspacePath(v3Registry, { id: 'ws-v2', path: 'C:\\Legacy' })).toBe('C:\\Legacy')
  expect(workspacePath(v3Registry, { id: 'ws-v3', defaultEnvironmentId: 'env-1' })).toBe('C:\\Work\\Project')
  expect(workspacePath(v3Registry, { id: 'ws-missing', defaultEnvironmentId: 'env-none' })).toBeUndefined()

  // Simulate DSH 0.4 list() returning entities without .path and exposing paths through .environments.get().
  h = await startRuntime()
  const dir = join(h.directory, 'v3-env-ws')
  const created = await h.workspaceRegistry.create(dir)
  const origList = h.workspaceRegistry.list.bind(h.workspaceRegistry)
  const envMap = new Map<string, { id: string; resources: { kind: 'dir'; path: string }[] }>()
  Object.assign(h.workspaceRegistry, { environments: { get: (id: string) => envMap.get(id) } })
  vi.spyOn(h.workspaceRegistry, 'list').mockImplementation(() => origList().map((item, idx) => {
    const envId = `env-${idx}`
    envMap.set(envId, { id: envId, resources: [{ kind: 'dir', path: item.path }] })
    return { id: item.id, defaultEnvironmentId: envId, sessionIds: item.sessionIds, record: (item as unknown as { record?: unknown }).record } as never
  }))
  h.workspaceRegistry.insertBefore.mockClear()
  await h.runtime.sessions.ensure('session-v3-check', dir, 'v3 check', 'worker')
  // Already exists via environments.get(defaultEnvironmentId), so ensure must not throw or reorder it.
  expect(h.workspaceRegistry.insertBefore).not.toHaveBeenCalled()
  expect(created.id).toBeTruthy()
})
