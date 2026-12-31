/** 无锁看板：全序、收敛、重放一致性与故障注入。 */
import { describe, expect, it } from 'vitest'
import type { AddEvent, AmendEvent, AskEvent, FinishedEvent, OpenEvent, SayEvent, SeatEvent, SwarmEvent, SwarmEventBase, SwarmJournal, TaskEvent, TaskState } from '../src/swarm/board.ts'
import { before, nextClock, orderEvents, project, SwarmBoard } from '../src/swarm/board.ts'
import type { ApprovalPacket, ApprovalVerdict } from '../src/swarm/approval.ts'

const TIME_ORIGIN = Date.UTC(2026, 0, 1)
/** 逻辑时钟同时当毫秒用：事件 time 与测试里的 now 在同一时间轴。 */
function timeOf(clock: number): string {
  return new Date(TIME_ORIGIN + clock * 1000).toISOString()
}

function stamp(clock: number, id = `e${clock}`, actor = 'host'): Omit<SwarmEventBase, 'kind'> {
  return { id, at: [clock, actor], time: timeOf(clock), by: actor }
}

function open(clock: number, extra: Partial<OpenEvent> = {}): OpenEvent {
  return { ...stamp(clock), kind: 'open', goal: '目标', criteria: ['判据'], ticketDir: 'work/ticket', branch: 'main', worktree: 'wt', ...extra }
}

function seat(clock: number, seatId: string, extra: Partial<SeatEvent> = {}): SeatEvent {
  return { ...stamp(clock, `seat-${seatId}-${clock}`, seatId), kind: 'seat', seatId, model: 'model-a', role: 'builder', workspace: { kind: 'subdir', path: seatId }, tools: ['read'], state: 'idle', ...extra }
}

function add(clock: number, taskId: string, extra: Partial<AddEvent> = {}): AddEvent {
  return { ...stamp(clock, `add-${taskId}-${clock}`), kind: 'add', taskId, title: taskId, details: '', needs: [], writePaths: [], ...extra }
}

function task(clock: number, taskId: string, on: string, state: TaskState, extra: Partial<TaskEvent> = {}, id = `task-${taskId}-${clock}`): TaskEvent {
  return { ...stamp(clock, id, 'seat-a'), kind: 'task', taskId, on, state, who: 'seat-a', ...extra }
}

function say(clock: number, text: string, extra: Partial<SayEvent> = {}): SayEvent {
  return { ...stamp(clock, `say-${clock}`), kind: 'say', text, ...extra }
}

function amend(clock: number, taskId: string, needs: string[], id = `amend-${taskId}-${clock}`): AmendEvent {
  return { ...stamp(clock, id, 'seat-a'), kind: 'amend', taskId, needs }
}

function finished(clock: number, through: string, extra: Partial<FinishedEvent> = {}): FinishedEvent {
  return { ...stamp(clock, `fin-${clock}`, 'verifier'), kind: 'finished', through, result: '通过', evidence: ['pnpm test 全绿'], ...extra }
}

function packet(approvalId: string, extra: Partial<ApprovalPacket> = {}): ApprovalPacket {
  return { approvalId, ticketId: 'ticket', taskId: 't1', seatId: 'seat-a', tier: 'bear', action: '放行', risk: '可回滚', evidence: '看板重放 → 仍在', options: [{ id: 'ok', label: '同意' }], createdAt: timeOf(10), ...extra }
}

function ask(clock: number, value: ApprovalPacket, verdict?: ApprovalVerdict): AskEvent {
  return { ...stamp(clock, `ask-${clock}`), kind: 'ask', packet: value, ...(verdict ? { verdict } : {}) }
}

/** 内存日志：模拟 Store/KV 的单条追加与整表读取。 */
class MemoryJournal implements SwarmJournal {
  private readonly records = new Map<string, SwarmEvent[]>()
  load(ticketId: string): SwarmEvent[] {
    return [...(this.records.get(ticketId) ?? [])]
  }
  append(ticketId: string, event: SwarmEvent): void {
    const list = this.records.get(ticketId) ?? []
    list.push(event)
    this.records.set(ticketId, list)
  }
}

function mulberry32(seed: number): () => number {
  let value = seed >>> 0
  return () => {
    value = (value + 0x6d2b79f5) >>> 0
    let t = value
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function shuffle<T>(values: readonly T[], random: () => number): T[] {
  const result = [...values]
  for (let index = result.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1))
    const held = result[index]!
    result[index] = result[other]!
    result[other] = held
  }
  return result
}

describe('无锁看板', () => {
  it('按 (clock, id) 排全局全序，时钟相同时 id 小的在前', () => {
    const early = say(2, '早')
    const lateClock = say(3, '晚的时钟')
    const lateId = { ...say(2, '同钟晚 id'), id: 'z-event' }
    expect(before(early, lateClock)).toBe(true)
    expect(before(early, lateId)).toBe(true)
    expect(before(lateId, early)).toBe(false)
    expect(orderEvents([lateClock, lateId, early]).map(event => event.id)).toEqual([early.id, lateId.id, lateClock.id])
  })

  it('同一 id 只留一条记录，重复追加不改变状态', () => {
    const journal = new MemoryJournal()
    const board = new SwarmBoard(journal, 'ticket')
    const event = open(1)
    board.append(event)
    const once = board.state
    board.append(event)
    expect(board.state).toEqual(once)
    expect(board.events).toHaveLength(1)
    expect(journal.load('ticket')).toHaveLength(1)
  })

  it('席位逻辑名进投影，后续不带 name 的状态事件沿用最近一次的名字', () => {
    const board = project('ticket', [open(1), seat(2, 'seat-a', { name: 'split-core-rsi' }), seat(3, 'seat-a', { state: 'busy' })])
    expect(board.seats['seat-a']).toMatchObject({ seatId: 'seat-a', name: 'split-core-rsi', state: 'busy' })
  })

  it('同一个 on 分叉时终态 done 优先，其余完成分支进 others 作旁证', () => {
    const card = add(2, 't1')
    const doing = task(3, 't1', card.id, 'doing')
    const doneA = task(4, 't1', doing.id, 'done', { result: 'A', evidence: ['a.log'], made: ['a.ts'] }, 'done-a')
    const doneB = task(5, 't1', doing.id, 'done', { result: 'B', evidence: ['b.log'], made: ['b.ts'] }, 'done-b')
    const state = project('ticket', [open(1), card, doing, doneA, doneB])
    const view = state.tasks.t1!
    expect(view.state).toBe('done')
    expect(view.rev).toBe('done-a')
    expect(view.result).toBe('A')
    expect(view.evidence).toEqual(['a.log'])
    expect(view.others.map(branch => branch.rev)).toEqual(['done-b'])
    expect(view.others[0]!.evidence).toEqual(['b.log'])
  })

  it('done 分支压过更长但没完成的 branch，done 之间比推进步数', () => {
    const card = add(2, 't1')
    const doing = task(3, 't1', card.id, 'doing')
    const doneShort = task(4, 't1', doing.id, 'done', {}, 'done-short')
    const doingLong = task(5, 't1', doing.id, 'doing', {}, 'doing-1')
    const doingLonger = task(6, 't1', doingLong.id, 'doing', {}, 'doing-2')
    expect(project('ticket', [open(1), card, doing, doneShort, doingLong, doingLonger]).tasks.t1!.rev).toBe('done-short')

    const doneA = task(4, 't1', doing.id, 'done', {}, 'done-a')
    const doneB = task(5, 't1', doing.id, 'done', {}, 'done-b')
    const doneB2 = task(6, 't1', doneB.id, 'done', {}, 'done-b2')
    const state = project('ticket', [open(1), card, doing, doneA, doneB, doneB2])
    expect(state.tasks.t1!.rev).toBe('done-b2')
    expect(state.tasks.t1!.others.map(branch => branch.rev)).toEqual(['done-a'])
  })

  it('累计主分支的证据、产出与失败次数，不丢每一步', () => {
    const card = add(2, 't1')
    const doing = task(3, 't1', card.id, 'doing', { evidence: ['first.log'], made: ['src/a.ts'] })
    const failed = task(4, 't1', doing.id, 'failed', { why: '测试失败' })
    const retry = task(5, 't1', failed.id, 'done', { evidence: ['second.log'], made: ['src/a.ts', 'src/b.ts'] })
    const view = project('ticket', [open(1), card, doing, failed, retry]).tasks.t1!
    expect(view.state).toBe('done')
    expect(view.steps).toBe(3)
    expect(view.failures).toBe(1)
    expect(view.evidence).toEqual(['first.log', 'second.log'])
    expect(view.made).toEqual(['src/a.ts', 'src/b.ts'])
    expect(view.why).toBe('测试失败')
  })

  it('丢失父节点的事件挂到根上，照样参与收敛', () => {
    const card = add(2, 't1')
    const orphan = task(3, 't1', 'no-such-rev', 'done', { result: 'orphan' })
    const view = project('ticket', [open(1), card, orphan]).tasks.t1!
    expect(view.state).toBe('done')
    expect(view.rev).toBe(orphan.id)
  })

  it('重放：从日志重建的看板与实时追加一致，且与到达顺序无关', () => {
    const events: SwarmEvent[] = [open(1), seat(2, 'a'), add(3, 't1'), task(4, 't1', 'add-t1-3', 'doing'), say(5, '进度'), task(6, 't1', 'task-t1-4', 'done')]
    const journal = new MemoryJournal()
    const live = new SwarmBoard(journal, 'ticket')
    for (const event of events) live.append(event)
    expect(new SwarmBoard(journal, 'ticket').state).toEqual(live.state)
    expect(project('ticket', [...events].reverse())).toEqual(live.state)
  })

  it('finished 在之后又新增任务时作废，并保留旧复核记录', () => {
    const card = add(2, 't1')
    const done = task(3, 't1', card.id, 'done')
    const seal = finished(4, done.id)
    const clean = project('ticket', [open(1), card, done, seal])
    expect(clean.finished?.id).toBe(seal.id)
    expect(clean.staleFinished).toEqual([])

    const rework = add(5, 't2')
    const dirty = project('ticket', [open(1), card, done, seal, rework])
    expect(dirty.finished).toBeNull()
    expect(dirty.staleFinished.map(view => view.id)).toEqual([seal.id])
    expect(dirty.staleFinished[0]!.invalidatedBy).toEqual([rework.id])

    const reseal = finished(6, rework.id)
    expect(project('ticket', [open(1), card, done, seal, rework, reseal]).finished?.id).toBe(reseal.id)
  })

  it('批复后写的 ask 事件更新同一审批包，不另起条目', () => {
    const value = packet('ap-1')
    const submit = ask(2, value)
    const verdict: ApprovalVerdict = { state: 'approved', constraints: '只改 src/swarm', by: 'bear', at: timeOf(3) }
    const decided = ask(3, value, verdict)
    const state = project('ticket', [open(1), submit, decided])
    expect(state.approvals).toHaveLength(1)
    expect(state.approvals[0]!.state).toBe('approved')
    expect(state.approvals[0]!.verdict?.constraints).toBe('只改 src/swarm')
    expect(state.unresolvedNeeds).toEqual([])
  })

  it('把 need 任务列进未决清单', () => {
    const card = add(2, 't1')
    const waiting = task(3, 't1', card.id, 'need')
    expect(project('ticket', [open(1), card, waiting]).unresolvedNeeds).toEqual(['t1'])
  })

  it('随机故障注入：分叉、乱序、重复事件都收敛到同一张看板', () => {
    const random = mulberry32(20261219)
    const events: SwarmEvent[] = [open(1)]
    const revs = new Map<string, string[]>()
    let clock = 2
    for (let index = 0; index < 60; index += 1) {
      const roll = random()
      if (roll < 0.18 || revs.size === 0) {
        const taskId = `t${revs.size + 1}`
        const card = add(clock, taskId, { needs: [...revs.keys()].slice(0, Math.floor(random() * 2)), writePaths: [`src/${taskId}`] })
        events.push(card)
        revs.set(taskId, [card.id])
      } else if (roll < 0.78) {
        const taskId = [...revs.keys()][Math.floor(random() * revs.size)]!
        const pool = revs.get(taskId)!
        const on = pool[Math.floor(random() * pool.length)]!
        const states: TaskState[] = ['open', 'doing', 'need', 'done', 'failed', 'retired']
        const state = states[Math.floor(random() * states.length)]!
        const move = task(clock, taskId, on, state, { evidence: [`e${clock}.log`], ...(random() < 0.3 ? { why: '故障注入' } : {}) }, `move-${taskId}-${clock}`)
        events.push(move)
        pool.push(move.id)
      } else if (roll < 0.9) {
        // 依赖改动也进故障注入：随机覆盖、乱序、重复都要收敛到同一张看板。
        const taskId = [...revs.keys()][Math.floor(random() * revs.size)]!
        const needs = [...revs.keys()].filter(id => id !== taskId && random() < 0.25)
        events.push(amend(clock, taskId, needs))
      } else {
        events.push(say(clock, `留言 ${index}`))
      }
      clock += 1
    }
    for (let index = 0; index < 10; index += 1) events.push(events[Math.floor(random() * events.length)]!)

    const inOrder = project('ticket', events)
    const shuffled = project('ticket', shuffle(events, random))
    expect(shuffled).toEqual(inOrder)

    const journal = new MemoryJournal()
    for (const event of shuffle(events, random)) journal.append('ticket', event)
    expect(new SwarmBoard(journal, 'ticket').state).toEqual(inOrder)
  })

  it('逻辑时钟取已有事件最大值加一', () => {
    expect(nextClock([])).toBe(1)
    expect(nextClock([say(4, 'a'), say(9, 'b'), say(2, 'c')])).toBe(10)
  })
})
