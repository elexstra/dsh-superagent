import { describe, expect, it } from 'vitest'
import { canRetry, openStatus, ticketStage, ticketStatus, type Assignment, type ReportState, type Ticket, type TicketStage } from '../src/core/index.ts'

const assignment = (overrides: Partial<Assignment> = {}): Assignment => ({ id: 'a', state: 'running', createdAt: '', ...overrides })
const reported = (state: ReportState, overrides: Partial<Assignment> = {}) => assignment({ report: { state, summary: '', at: '' }, ...overrides })
const ticket = (overrides: Partial<Ticket> = {}): Ticket => ({ id: 't', title: 'x', decisionId: 'd', mandate: { strength: 'explicit', policyVersion: 'v', basis: { via: 'listed' }, actor: { source: 'feishu', id: 'ou' }, scope: '' },
  channels: [], assignments: [assignment()], inputs: [], undelivered: [], createdAt: '', updatedAt: '', origin: { triggerId: 'x', triggerIds: ['x'] }, ...overrides })
const attention = { id: 'q', question: '?' }
/** A person's message that reached the Ticket after its report. */
const answered = { inputs: [{ id: 'i', kind: 'trigger' as const, triggerId: 'e', at: 'later', human: true as const }] }
const reportedAt = (state: ReportState) => reported(state, { report: { state, summary: '', at: 'earlier' } })
const reportedWhen = (state: ReportState, at: string) => assignment({ report: { state, summary: '', at } })
const ended = { at: '', by: 'executor' as const, reason: 'closed', outcome: 'closed' as const }
/** orchestrator 用 orchestrator_authorize 的 hold 落下的「继续等」决定（review 只标 blocked，不落 hold；见 `Ticket.hold`）。 */
const hold = { at: '2026-09-22T00:05:00Z', reason: '等已订阅的日常跑完' }
/** review 交出的预结案：orchestrator 正式关单之前，工单既不算在跑，也不算结束（见 `Ticket.pendingClose`）。 */
const pendingClose = { at: '2026-12-20T00:00:00Z', by: 'review' as const, outcome: 'completed' as const,
  summary: '交付完成，等 orchestrator 关单', proposedAt: '2026-12-20T00:00:00Z' }
const inputAt = (at: string, human = false): Ticket['inputs'][number] => ({ id: `i-${at}`, kind: 'trigger', triggerId: 'e',
  at, ...human ? { human: true as const } : {} })

// The rows of the docs/003 table, in order; a Ticket that matches several rows takes the first.
describe('ticketStage', () => {
  it.each([
    ['an undelivered Input', ticket({ delivery: { error: 'offline', at: '' } }), { stage: 'person', action: 'delivery' }],
    ['delivery before answer and review', ticket({ delivery: { error: 'offline', at: '' }, attention, assignments: [reported('ready')] }), { stage: 'person', action: 'delivery' }],
    ['an Attention', ticket({ attention }), { stage: 'person', action: 'answer' }],
    ['answer before review', ticket({ attention, assignments: [reported('ready')] }), { stage: 'person', action: 'answer' }],
    ['answer before a failure', ticket({ attention, assignments: [reported('failed')] }), { stage: 'person', action: 'answer' }],
    ['a ready Report', ticket({ assignments: [reported('ready')] }), { stage: 'person', action: 'review' }],
    ['a ready Report of an ended Assignment', ticket({ assignments: [reported('ready', { state: 'ended' })] }), { stage: 'person', action: 'review' }],
    ['a blocked Report', ticket({ assignments: [reported('blocked')] }), { stage: 'idle' }],
    ['a failed Report', ticket({ assignments: [reported('failed')] }), { stage: 'idle' }],
    // 2026-11-24：blocked/failed 先到 review；review 的授权送达 worker 后才是 working。
    ['a blocked Report its review authorized since', ticket({ authorizedAt: 'later', assignments: [reportedAt('blocked')] }), { stage: 'working' }],
    ['a blocked Report a person answered since', ticket({ ...answered, assignments: [reportedAt('blocked')] }), { stage: 'working' }],
    ['no Assignment', ticket({ assignments: [] }), { stage: 'working', action: 'queued' }],
    ['a pending Assignment', ticket({ assignments: [reported('failed', { state: 'ended' }), assignment({ state: 'pending' })] }), { stage: 'working', action: 'queued' }],
    // 2026-12-21：orchestrator 批复后折叠成「已决」的 Assignment 不是等待态，review 接着干。
    ['an Assignment folded as decided by an authorization', ticket({ assignments: [assignment({ state: 'ended', endedReason: 'decided' })] }), { stage: 'working' }],
    ['a waiting Report', ticket({ assignments: [reported('waiting')] }), { stage: 'idle' }],
    ['an ended Assignment', ticket({ assignments: [assignment({ state: 'ended' })] }), { stage: 'idle' }],
    // orchestrator 落了 hold（继续等）时，工单显示成挂起，直到之后有东西推进它（见 `Ticket.hold`；review 只标 blocked）。
    ['a hold with a pending Assignment', ticket({ hold, assignments: [assignment({ state: 'pending' })] }), { stage: 'idle', action: 'hold' }],
    ['a hold over the ready Report it was decided on', ticket({ hold, assignments: [reportedWhen('ready', '2026-09-22T00:04:00Z')] }),
      { stage: 'idle', action: 'hold' }],
    // `at` 就是决定时的戳：同一毫秒到达的报告也算被它覆盖。
    ['a hold over a Report at its own stamp', ticket({ hold, assignments: [reportedWhen('ready', hold.at)] }), { stage: 'idle', action: 'hold' }],
    ['a hold over an Input at its own stamp', ticket({ hold, inputs: [inputAt(hold.at)], assignments: [assignment({ state: 'pending' })] }),
      { stage: 'idle', action: 'hold' }],
    ['a ready Report after the hold', ticket({ hold, assignments: [reportedWhen('ready', '2026-09-22T00:06:00Z')] }),
      { stage: 'person', action: 'review' }],
    ['a blocked Report after the hold', ticket({ hold, assignments: [reportedWhen('blocked', '2026-09-22T00:06:00Z')] }), { stage: 'idle' }],
    ['an Input after the hold', ticket({ hold, inputs: [inputAt('2026-09-22T00:06:00Z')],
      assignments: [assignment({ state: 'pending' })] }), { stage: 'working', action: 'queued' }],
    ['an authorization after the hold', ticket({ hold, authorizedAt: '2026-09-22T00:06:00Z',
      assignments: [reportedWhen('blocked', '2026-09-22T00:04:00Z')] }), { stage: 'working' }],
    ['delivery before a hold', ticket({ hold, delivery: { error: 'offline', at: '' } }), { stage: 'person', action: 'delivery' }],
    ['an Attention before a hold', ticket({ hold, attention }), { stage: 'person', action: 'answer' }],
    ['a maintenance ticket before a hold', ticket({ hold, mandate: repairMandate, maintenance: problem }), { stage: 'working' }],
    // 2026-12-20：review 交出预结案后工单还没结束，但也不再有活：这一态先于报告、hold 与 attention 的判据。
    ['a pending close', ticket({ pendingClose }), { stage: 'pending_close' }],
    ['a pending close before a ready Report', ticket({ pendingClose, assignments: [reported('ready')] }), { stage: 'pending_close' }],
    ['a pending close before a hold', ticket({ pendingClose, hold }), { stage: 'pending_close' }],
    ['a pending close before an Attention', ticket({ pendingClose, attention }), { stage: 'pending_close' }],
    ['an ended Ticket before a pending close', ticket({ pendingClose, ended }), { stage: 'ended' }],
    ['an ended Ticket before a hold', ticket({ hold, ended, attention, assignments: [reported('failed')] }), { stage: 'ended' }],
    ['a running Assignment', ticket(), { stage: 'working' }],
    ['a progress Report', ticket({ assignments: [reported('progress')] }), { stage: 'working' }],
    ['an ended Ticket', ticket({ ended, attention, assignments: [reported('failed')] }), { stage: 'ended' }],
  ])('%s', (_name, value, stage) => { expect(ticketStage(value)).toEqual(stage) })
})

// 2026-12-06 主人定稿的监控三态，2026-12-07 改判据：已确认的 followup 未了结（绿）、条目待核查（紫）、维修（红）；其余结束仍按结局。
const completed = { at: '', by: 'executor' as const, outcome: 'completed' as const }
const endedBy = (by: 'executor' | 'human', outcome: 'completed' | 'merged' | 'closed' | 'dropped' | 'stopped') => ({ at: '', by, outcome })
/** The main Session's verdict on one item, as `Tickets.verify` records it. */
const verdict = (state: 'confirmed' | 'rejected' | 'invalid' | 'unverified', items: string[]) => ({ at: '', state, items,
  facts: 'claim → file:prompts/orchestrator.md:1 → holds', reason: 'checked' })
/** A follow-up Ticket that takes up `item` from `source` (its scope is exactly what it took up). */
const followupTicket = (source: string, item: string): Ticket => ticket({ id: 'f', assignments: [], origin: { triggerId: 'x',
  triggerIds: ['x'], followupOf: source }, mandate: { strength: 'explicit', policyVersion: 'v', basis: { via: 'review-followup' },
  actor: { source: 'feishu', id: 'ou' }, scope: item } })
const maintenance = { strength: 'explicit' as const, policyVersion: 'v',
  basis: { source: 'maintenance', sender: 'ops', via: 'addressed' as const, addressed: 'direct' as const },
  actor: { source: 'maintenance', id: 'ops' }, scope: '维护工单' }
/** 新维修单的授权：`via='maintenance'`、没有来源、也没有人的批准（见 `Tickets.createMaintenance`）。 */
const repairMandate = { strength: 'explicit' as const, policyVersion: 'v', basis: { via: 'maintenance' as const },
  actor: { source: 'maintenance', id: 'ops' }, scope: '维修工单' }
const problem = { problem: { code: 'tool-missing', detail: 'orchestrator_ticket_verify 缺失' }, occurrences: 3, at: '' }

describe('ticketStatus', () => {
  const cases: [string, Ticket, readonly Ticket[], TicketStage][] = [
    ['an open Ticket', ticket(), [], { stage: 'working' }],
    // 预结案还不是结束：面板把它列在在办里，等 orchestrator 关单。
    ['a Ticket whose review submitted a pre-close', ticket({ pendingClose }), [], { stage: 'pending_close' }],
    ['a completed Ticket with no follow-up', ticket({ ended: completed }), [], { stage: 'ended' }],
    ['a completed Ticket whose confirmed follow-up nobody took up', ticket({ id: 't', ended: completed, followups: ['write the docs'],
      followupVerdicts: [verdict('confirmed', ['write the docs'])] }), [], { stage: 'followup' }],
    ['a completed Ticket whose confirmed follow-up a ticket took up', ticket({ id: 't', ended: completed, followups: ['write the docs'],
      followupVerdicts: [verdict('confirmed', ['write the docs'])] }), [followupTicket('t', 'write the docs')], { stage: 'ended' }],
    ['a completed Ticket whose follow-up the main Session closed', ticket({ id: 't', ended: completed, followups: ['write the docs'],
      followupClosures: [{ at: '', reason: 'not worth it', items: ['write the docs'] }] }), [], { stage: 'ended' }],
    // 只有 completed 的结束才等后续集合投递：PR 合并/关闭、无需处理、人工停止都维持原结局。
    ['a merged Ticket that listed follow-ups', ticket({ id: 't', ended: endedBy('executor', 'merged'), followups: ['write the docs'] }),
      [], { stage: 'ended' }],
    ['an end whose follow-ups no verdict covers yet', ticket({ ended: completed,
      followups: ['write the docs'] }), [], { stage: 'verifying' }],
    // 待核查比 followup 先一步：条目还没判，谈不上「欠主会话一张单」。
    ['an end awaiting a verdict that a ticket already took up part of', ticket({ id: 't', ended: completed, followups: ['write the docs'],
      followupVerdicts: [verdict('confirmed', ['write the docs'])] }), [followupTicket('t', 'write the docs')], { stage: 'ended' }],
    ['an end a person made', ticket({ ended: endedBy('human', 'stopped') }), [], { stage: 'ended' }],
    ['an end whose follow-ups were all judged', ticket({ ended: completed, followups: ['write the docs'],
      followupVerdicts: [verdict('invalid', ['write the docs'])] }), [], { stage: 'ended' }],
    ['a maintenance record', ticket({ mandate: maintenance, ended: completed }), [], { stage: 'maintenance' }],
    // 2026-12-06 主人定案：维修单是真正在跑的工单，只有执行中与完成两态——在办时照常读执行中，关闭后才是红色「维修」。
    ['an open maintenance ticket', ticket({ mandate: repairMandate, maintenance: problem }), [], { stage: 'working' }],
    ['a closed maintenance ticket', ticket({ mandate: repairMandate, maintenance: problem, ended: completed }), [], { stage: 'maintenance' }],
    // 注销的历史参考不再欠 followup，也就不再是绿色的已完成。
    ['a revoked Ticket that listed follow-ups', ticket({ id: 't', ended: completed, followups: ['write the docs'],
      followupVerdicts: [verdict('confirmed', ['write the docs'])], revoked: { at: '', reason: 'superseded' } }), [], { stage: 'ended' }],
  ]
  it.each(cases)('%s', (_name, value, tickets, status) => { expect(ticketStatus(value, tickets)).toEqual(status) })
})

describe('openStatus', () => {
  it('lists unfinished Tickets and a completed one still owing follow-ups, and the ended records under ended', () => {
    const open: TicketStage[] = [{ stage: 'person', action: 'answer' }, { stage: 'working' }, { stage: 'working', action: 'queued' },
      { stage: 'idle' }, { stage: 'followup' }, { stage: 'pending_close' }]
    const closed: TicketStage[] = [{ stage: 'ended' }, { stage: 'verifying' }, { stage: 'maintenance' }]
    expect(open.map(openStatus)).toEqual([true, true, true, true, true, true])
    expect(closed.map(openStatus)).toEqual([false, false, false])
  })
})

describe('canRetry', () => {
  it.each([
    ['a failed open Ticket', true, ticket({ assignments: [reported('failed')] })],
    ['a blocked open Ticket', true, ticket({ assignments: [reported('blocked')] })],
    ['a failed Ticket that also awaits an answer', true, ticket({ attention, assignments: [reported('failed')] })],
    ['a blocked Ticket whose Input is undelivered', true, ticket({ delivery: { error: 'offline', at: '' }, assignments: [reported('blocked')] })],
    ['a failed Ticket that ended', false, ticket({ ended, assignments: [reported('failed')] })],
    ['a Ticket retried already, whose new Assignment is pending', false, ticket({ assignments: [reported('failed', { state: 'ended' }), assignment({ state: 'pending' })] })],
    ['a ready Ticket', false, ticket({ assignments: [reported('ready')] })],
    ['a running Ticket', false, ticket()],
    ['a Ticket without an Assignment', false, ticket({ assignments: [] })],
    // The worker has the person's message, as the Ticket's stage says, so a retry would only interrupt it.
    ['a failed Ticket a person answered since', false, ticket({ ...answered, assignments: [reportedAt('failed')] })],
    // The review layer took the ticket on with an instruction: the worker has it, so a retry would only interrupt it.
    ['a failed Ticket its review authorized since', false, ticket({ authorizedAt: 'later', assignments: [reportedAt('failed')] })],
    // Unless delivering that message failed: a new Assignment starts the worker again and takes the message.
    ['a failed Ticket whose delivery of a person\'s answer failed', true,
      ticket({ ...answered, delivery: { error: 'offline', at: '' }, assignments: [reportedAt('failed')] })],
    ['a working Ticket whose Input could not be delivered', true, ticket({ delivery: { error: 'offline', at: '' } })],
    ['an ended Ticket whose Input could not be delivered', false, ticket({ ended, delivery: { error: 'offline', at: '' } })],
  ])('%s: %s', (_name, expected, value) => { expect(canRetry(value)).toBe(expected) })
  it('offers a retry in each person stage a new Assignment remedies', () => {
    const delivery = ticket({ ...answered, delivery: { error: 'offline', at: '' }, assignments: [reportedAt('failed')] })
    expect(ticketStage(delivery)).toEqual({ stage: 'person', action: 'delivery' })
    expect(canRetry(delivery)).toBe(true)
  })
})
