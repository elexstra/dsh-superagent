/**
 * 关单门卫（工单 2d820e5a）：预结案（review 通过）与正式关单（close）是同一个判据的两个入口，看板还有
 * 未完成的任务卡或还有席位正忙时都拒收；空看板、已结案的看板与没有看板的普通工单不受影响。
 * 事故形态：第二张拆分子卡还在 doing、席位还 busy 时工单被关成 completed（05e9bfab，已 revoked）。
 */
import { describe, expect, it } from 'vitest'
import { reviewHistory } from '../src/app/review-history.ts'
import { UserError } from '../src/core/index.ts'
import type { BoardState, SeatEvent, SeatState, SwarmEvent, TaskEvent, TaskState } from '../src/swarm/board.ts'
import { project } from '../src/swarm/board.ts'
import { en, zh } from '../src/client/locales.ts'
import { harness } from './fixtures/core.ts'

/** `run` 拒绝时抛出的 UserError：这几条断言判的是错误码与点名的阻塞项，不是文案。 */
const refusal = (run: () => unknown): UserError => {
  try { run() } catch (error) { expect(error).toBeInstanceOf(UserError); return error as UserError }
  throw new Error('expected a UserError')
}

/**
 * 一张看板的投影：卡状态与席位状态直接写成表，事件 id 由自增逻辑时钟给出。
 * 用真的 `project` 而不是手写 BoardState，投影规则（终态、unresolvedNeeds、finished 作废）与生产同一份。
 */
function boardOf(cards: Record<string, TaskState> = {}, seats: Record<string, SeatState> = {}, finished = false): BoardState {
  let clock = 0
  const stamp = () => ({ id: `e${++clock}`, at: [clock, 'host'] as const, time: `2026-12-23T00:00:${String(clock).padStart(2, '0')}.000Z`, by: 'host' })
  const events: SwarmEvent[] = []
  for (const [taskId, state] of Object.entries(cards)) {
    const add: SwarmEvent = { ...stamp(), kind: 'add', taskId, title: `任务 ${taskId}`, details: '', needs: [], writePaths: [] }
    events.push(add)
    if (state !== 'open') events.push({ ...stamp(), kind: 'task', taskId, on: add.id, state, who: 'seat-1' } as TaskEvent)
  }
  for (const [seatId, state] of Object.entries(seats)) {
    events.push({ ...stamp(), kind: 'seat', seatId, model: 'm', role: 'builder', workspace: { kind: 'subdir', path: 'p' }, tools: [], state } as SeatEvent)
  }
  if (finished) events.push({ ...stamp(), kind: 'finished', through: 'e1', result: '复核通过', evidence: [] })
  return project('1', events)
}

/** 接进 `swarmBoard` 回调的 harness：`boards` 里没有的工单就是没有看板的普通工单。 */
function swarmHarness() {
  const boards = new Map<string, BoardState>()
  const h = harness({ swarmBoard: ticketId => boards.get(ticketId) })
  /** 接一张单、报一份就绪报告，并把它的看板设成 `board`（不给则仍是空看板）。 */
  const opened = (board?: BoardState): string => {
    const id = h.accept('1').ticket!.id
    h.engine.report(id, { state: 'ready', summary: 'done' })
    if (board) boards.set(id, board)
    return id
  }
  return { ...h, boards, opened }
}

describe('关单门卫：预结案（review 通过）', () => {
  it.each(['open', 'doing', 'need', 'failed'] as const)('看板还有 %s 卡：拒收并点名，不写预结案', state => {
    const h = swarmHarness()
    const id = h.opened(boardOf({ 't-1': state }))
    const error = refusal(() => h.engine.reviewResult(id, true))
    expect(error.code).toBe('swarmNotSettled')
    expect(error.values.blocking).toContain('t-1')
    expect(error.values.blocking).toContain(state)
    expect(h.repo.tickets.get(id)!.pendingClose).toBeUndefined()
  })

  it('席位还忙：拒收并点名席位', () => {
    const h = swarmHarness()
    const id = h.opened(boardOf({ 't-1': 'done' }, { 'seat-1': 'busy' }))
    const error = refusal(() => h.engine.reviewResult(id, true))
    expect(error.code).toBe('swarmNotSettled')
    expect(error.values.blocking).toContain('seat-1')
    expect(error.values.blocking).toContain('busy')
    expect(h.repo.tickets.get(id)!.pendingClose).toBeUndefined()
  })

  it('没有任务卡但席位还忙：同样拒收并点名席位', () => {
    const h = swarmHarness()
    const id = h.opened(boardOf({}, { 'seat-1': 'busy' }))
    const error = refusal(() => h.engine.reviewResult(id, true))
    expect(error.code).toBe('swarmNotSettled')
    expect(error.values.blocking).toBe('seat-1(busy)')
    expect(h.repo.tickets.get(id)!.pendingClose).toBeUndefined()
  })

  it('全部 done/retired 且席位空闲：通过并写预结案', () => {
    const h = swarmHarness()
    const id = h.opened(boardOf({ 't-1': 'done', 't-2': 'retired' }, { 'seat-1': 'idle' }))
    h.engine.reviewResult(id, true)
    // 直接调 core 的入口没有会话来源，默认 by 是 internal（review 层经工具调用时才标 review，见 core-engine.spec.ts）。
    expect(h.repo.tickets.get(id)!.pendingClose).toMatchObject({ by: 'internal' })
  })

  it('空看板与没有看板的普通工单都放行', () => {
    const empty = swarmHarness()
    const id = empty.opened(boardOf())
    empty.engine.reviewResult(id, true)
    expect(empty.repo.tickets.get(id)!.pendingClose).toBeDefined()

    const plain = harness()
    const ticket = plain.accept('1').ticket!
    plain.engine.reviewResult(ticket.id, true)
    expect(plain.repo.tickets.get(ticket.id)!.pendingClose).toBeDefined()
  })

  it('看板已结案：放行', () => {
    const h = swarmHarness()
    const id = h.opened(boardOf({ 't-1': 'done' }, {}, true))
    h.engine.reviewResult(id, true)
    expect(h.repo.tickets.get(id)!.pendingClose).toBeDefined()
  })
})

describe('关单门卫：正式关单（close）', () => {
  /** 已在空看板上交出预结案的工单，随后把看板设成 `board`。 */
  const preClosed = (board: BoardState) => {
    const h = swarmHarness()
    const id = h.opened()
    h.engine.reviewResult(id, true)
    expect(h.repo.tickets.get(id)!.pendingClose).toBeDefined()
    h.boards.set(id, board)
    return { h, id }
  }

  it.each(['open', 'doing', 'need', 'failed'] as const)('看板还有 %s 卡：拒收，预结案与未结束状态都保留', state => {
    const { h, id } = preClosed(boardOf({ 't-1': state }))
    const error = refusal(() => h.engine.closeTicket(id))
    expect(error.code).toBe('swarmNotSettled')
    expect(h.repo.tickets.get(id)!.ended).toBeUndefined()
    expect(h.repo.tickets.get(id)!.pendingClose).toBeDefined()
  })

  it('席位还忙：拒收', () => {
    const { h, id } = preClosed(boardOf({ 't-1': 'done' }, { 'seat-1': 'busy' }))
    expect(refusal(() => h.engine.closeTicket(id)).code).toBe('swarmNotSettled')
    expect(h.repo.tickets.get(id)!.ended).toBeUndefined()
  })

  it('没有任务卡但席位还忙：正式关单同样拒收并点名席位', () => {
    const { h, id } = preClosed(boardOf({}, { 'seat-1': 'busy' }))
    const error = refusal(() => h.engine.closeTicket(id))
    expect(error.code).toBe('swarmNotSettled')
    expect(error.values.blocking).toBe('seat-1(busy)')
    expect(h.repo.tickets.get(id)!.ended).toBeUndefined()
    expect(h.repo.tickets.get(id)!.pendingClose).toBeDefined()
  })

  it('真正空的事件流（无卡无席位）：正式关单放行', () => {
    const { h, id } = preClosed(boardOf())
    expect(h.engine.closeTicket(id).ended).toBeDefined()
  })

  it('事故形态：doing 卡 + busy 席位 + 预结案 → 关单被拒；卡 done、席位 idle 后才放行', () => {
    const { h, id } = preClosed(boardOf({ 't-1': 'doing', 't-2': 'done' }, { 'seat-1': 'busy' }))
    const error = refusal(() => h.engine.closeTicket(id))
    expect(error.code).toBe('swarmNotSettled')
    expect(error.values.blocking).toContain('t-1')
    expect(error.values.blocking).toContain('seat-1')
    expect(h.repo.tickets.get(id)!.ended).toBeUndefined()
    h.boards.set(id, boardOf({ 't-1': 'done', 't-2': 'done' }, { 'seat-1': 'idle' }))
    expect(h.engine.closeTicket(id).ended).toMatchObject({ by: 'orchestrator', outcome: 'completed' })
  })

  it('真持有 doing 卡或仍在忙的席位依然严格拦截；席位落回 idle 后才放行', () => {
    const { h, id } = preClosed(boardOf({ 't-1': 'done' }, { 'seat-1': 'busy' }))
    // 卡全 done、席位仍 busy：看板没有证明它不活跃，不因为卡都做完了就放行。
    const busy = refusal(() => h.engine.closeTicket(id))
    expect(busy.code).toBe('swarmNotSettled')
    expect(busy.values.blocking).toBe('seat-1(busy)')
    // 真持有 doing 卡：卡与席位两条判据都点名，05e9bfab 的防线不退化。
    h.boards.set(id, boardOf({ 't-1': 'doing' }, { 'seat-1': 'busy' }))
    const doing = refusal(() => h.engine.closeTicket(id))
    expect(doing.code).toBe('swarmNotSettled')
    expect(doing.values.blocking).toContain('t-1(doing)')
    expect(doing.values.blocking).toContain('seat-1(busy)')
    expect(h.repo.tickets.get(id)!.ended).toBeUndefined()
    // 调度器把无卡席位落回 idle（seat 事件）之后，同一张看板放行。
    h.boards.set(id, boardOf({ 't-1': 'done' }, { 'seat-1': 'idle' }))
    expect(h.engine.closeTicket(id).ended).toMatchObject({ outcome: 'completed' })
  })

  it('看板已结案：放行', () => {
    const { h, id } = preClosed(boardOf({ 't-1': 'done' }, {}, true))
    expect(h.engine.closeTicket(id).ended).toBeDefined()
  })

  it('已结束工单上的关单仍是空操作：看板未收束也不新增拒绝', () => {
    const h = swarmHarness()
    const id = h.opened()
    h.engine.reviewResult(id, true)
    const closed = h.engine.closeTicket(id)
    h.boards.set(id, boardOf({ 't-1': 'doing' }, { 'seat-1': 'busy' }))
    expect(h.engine.closeTicket(id)).toEqual(closed)
  })
})

describe('关单门卫的文案', () => {
  it('中英文案都在，并保留阻塞项占位符', () => {
    expect(zh['userError.swarmNotSettled']).toContain('{blocking}')
    expect(en['userError.swarmNotSettled']).toContain('{blocking}')
  })
})

describe('关单门卫：拒收记录落盘', () => {
  it('review 通过被拒时落盘 entry=review 记录并点名阻塞项', () => {
    const h = swarmHarness()
    const id = h.opened(boardOf({ 't-1': 'doing' }, { 'seat-1': 'busy' }))
    const error = refusal(() => h.engine.reviewResult(id, true))
    expect(error.code).toBe('swarmNotSettled')
    expect(error.values.blocking).toContain('t-1(doing)')
    expect(error.values.blocking).toContain('seat-1(busy)')
    const ticket = h.repo.tickets.get(id)!
    expect(ticket.closeGuard).toHaveLength(1)
    expect(ticket.closeGuard![0]).toMatchObject({
      entry: 'review',
      code: 'swarmNotSettled',
      blocking: error.values.blocking,
    })
    expect(ticket.closeGuard![0]!.at).toBeTruthy()
    expect(ticket.pendingClose).toBeUndefined()
  })

  it('正式 close 被拒时落盘 entry=close 记录', () => {
    const h = swarmHarness()
    const id = h.opened()
    h.engine.reviewResult(id, true)
    expect(h.repo.tickets.get(id)!.pendingClose).toBeDefined()
    h.boards.set(id, boardOf({ 't-1': 'open' }))
    const error = refusal(() => h.engine.closeTicket(id))
    expect(error.code).toBe('swarmNotSettled')
    expect(error.values.blocking).toContain('t-1(open)')
    const ticket = h.repo.tickets.get(id)!
    expect(ticket.closeGuard).toHaveLength(1)
    expect(ticket.closeGuard![0]).toMatchObject({
      entry: 'close',
      code: 'swarmNotSettled',
      blocking: error.values.blocking,
    })
    expect(ticket.ended).toBeUndefined()
    expect(ticket.pendingClose).toBeDefined()
  })

  it('卡 done、席位 idle 后放行且不写记录', () => {
    const h = swarmHarness()
    const id = h.opened(boardOf({ 't-1': 'done', 't-2': 'retired' }, { 'seat-1': 'idle' }))
    h.engine.reviewResult(id, true)
    const ticket = h.repo.tickets.get(id)!
    expect(ticket.pendingClose).toBeDefined()
    expect(ticket.closeGuard).toBeUndefined()

    const h2 = swarmHarness()
    const id2 = h2.opened()
    h2.engine.reviewResult(id2, true)
    h2.boards.set(id2, boardOf({ 't-1': 'done' }, { 'seat-1': 'idle' }))
    h2.engine.closeTicket(id2)
    const ticket2 = h2.repo.tickets.get(id2)!
    expect(ticket2.ended).toMatchObject({ outcome: 'completed' })
    expect(ticket2.closeGuard).toBeUndefined()
  })

  it('拒收记录只保留最近 5 条', () => {
    const h = swarmHarness()
    const id = h.opened(boardOf({ 't-1': 'doing' }))
    for (let i = 0; i < 7; i++) refusal(() => h.engine.reviewResult(id, true))
    const ticket = h.repo.tickets.get(id)!
    expect(ticket.closeGuard).toHaveLength(5)
    expect(ticket.closeGuard!.every(r => r.entry === 'review' && r.code === 'swarmNotSettled' && r.blocking.includes('t-1(doing)'))).toBe(true)
  })

  it('review-history 只读窗口暴露 close_guard_refusals', () => {
    const h = swarmHarness()
    const id = h.opened()
    h.engine.reviewResult(id, true)
    h.boards.set(id, boardOf({ 't-1': 'open' }))
    refusal(() => h.engine.closeTicket(id))
    const view = reviewHistory(h.repo, { ticket_id: id, offset: 0, limit: 10 }) as { close_guard_refusals?: { at: string; entry: string; blocking: string; code: string }[] }
    expect(view.close_guard_refusals).toHaveLength(1)
    expect(view.close_guard_refusals![0]).toMatchObject({ entry: 'close', code: 'swarmNotSettled' })
    expect(view.close_guard_refusals![0]!.blocking).toContain('t-1(open)')
    expect(view.close_guard_refusals![0]!.at).toBeTruthy()
  })
})
