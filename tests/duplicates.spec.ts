/** 跨单去重（工单 2071a2083）：同 worktree 名、逐字同 scope、同文件集合或同一件工作换措辞的 accept 被拒并指回在办单；跨来源同题的 followup 并进在办单。 */
import { describe, expect, it } from 'vitest'
import { executionName, worktreeOf, type Ticket } from '../src/core/index.ts'
import { harness, trigger } from './fixtures/core.ts'

describe('accepting work that an open ticket already covers', () => {
  it('refuses a second ticket on the same worktree name and names the open one', () => {
    const h = harness()
    const first = h.accept('1', { name: 'fix-regression', thread: 't1' })
    // 判重比较执行目录名的基名：生产目录名带工单 id 前 12 位，剥离回来仍是请求名。
    expect(first.ticket!.execution!.name).toBe(executionName('fix-regression', first.ticket!.id))
    expect(worktreeOf(first.ticket!.execution!.name)).toBe('fix-regression')
    expect(worktreeOf(executionName('fix', '0123456789abcdef'))).toBe('fix')
    h.repo.triggers.save(trigger('2', { threads: [{ source: 'chat', id: 't2' }] }))
    expect(() => h.accept('2', { name: 'fix-regression', thread: 't2' }))
      .toThrow(new RegExp(`Open ticket ${first.ticket!.id} already covers this work by the same worktree name`))
  })

  it('refuses a second ticket whose scope is word for word the same', () => {
    const h = harness()
    const first = h.accept('1', { scope: '把主会话的开办通知停掉', name: 'fix-one' })
    expect(() => h.accept('2', { scope: '把主会话的开办通知停掉', name: 'fix-two', thread: 't2' }))
      .toThrow(new RegExp(`Open ticket ${first.ticket!.id} already covers this work by the same scope`))
  })

  it('refuses a second ticket that names the same files, even when the words differ', () => {
    const h = harness()
    const first = h.accept('1', { scope: '把 src/app/sessions.ts 的 review 前缀压短', name: 'fix-a' })
    // 说法不同、改的是同一处代码：两个 worker 会覆盖彼此的修复。
    expect(() => h.accept('2', { scope: '改 src/app/sessions.ts 里的固定前缀文案', name: 'fix-b', thread: 't2' }))
      .toThrow(new RegExp(`Open ticket ${first.ticket!.id} already covers this work by the same files src/app/sessions.ts`))
  })

  it('accepts work on other files, and refuses a split that names the same file twice', () => {
    const h = harness()
    h.accept('1', { scope: '修 src/app/cards.ts 的在办单行', name: 'fix-c' })
    expect(h.accept('2', { scope: '修 src/core/evals.ts 的判重', name: 'fix-d', thread: 't2' }).ticket).toBeDefined()
    expect(() => h.accept('3', { split: [
      { title: 'A', scope: '改 src/app/links.ts 的行', name: 'split-a' },
      { title: 'B', scope: '再改 src/app/links.ts 的列', name: 'split-b' },
    ] })).toThrow(/share a file set/)
  })

  it('accepts work that differs in both, and refuses a split that repeats itself', () => {
    const h = harness()
    h.accept('1', { scope: '修代理巡检', name: 'fix-patrol' })
    // 同一对象的另一件事：名字与范围都不同，正常接单。
    expect(h.accept('2', { scope: '修唤醒超时', name: 'fix-wake' }).ticket).toBeDefined()
    expect(() => h.accept('3', { split: [
      { title: 'A', scope: '甲', name: 'same-name' },
      { title: 'B', scope: '乙', name: 'same-name' },
    ] })).toThrow(/share a worktree_name/)
  })

  it('refuses the same work in other words, even when neither scope names a file', () => {
    const h = harness()
    // 两条都是人写的短句，没有一个文件路径：逐字比、比文件集合都认不出，靠内容词判同一件事。
    const first = h.accept('1', { scope: '把主会话的开办通知停掉', name: 'fix-one' })
    expect(() => h.accept('2', { scope: '关掉主会话的开办通知', name: 'fix-two', thread: 't2' }))
      .toThrow(new RegExp(`Open ticket ${first.ticket!.id} already covers this work by the same scope, reworded \\(similarity [01]\\.\\d+\\)`))
  })

  it('accepts another task on the same object, and a scope too short to compare', () => {
    const h = harness()
    h.accept('1', { scope: '修代理巡检的日志输出', name: 'fix-logs' })
    // 同一对象（代理巡检）上的另一件事：动作词不同，多出的内容词让它分开。
    expect(h.accept('2', { scope: '修代理巡检的重试逻辑', name: 'fix-retry', thread: 't2' }).ticket).toBeDefined()
    // 极短 scope 不比内容词：两三个字怎么比都容易撞上，不因此拒单。
    expect(h.accept('3', { scope: '修卡片', name: 'fix-card', thread: 't3' }).ticket).toBeDefined()
    expect(h.accept('4', { scope: '修表格', name: 'fix-table', thread: 't4' }).ticket).toBeDefined()
  })

  it('refuses a split whose entries are the same work in other words', () => {
    const h = harness()
    expect(() => h.accept('1', { split: [
      { title: '主会话通知', scope: '把主会话的开办通知停掉', name: 'split-a' },
      { title: '主会话通知', scope: '关掉主会话的开办通知', name: 'split-b' },
    ] })).toThrow(/share a scope, reworded \(similarity [01]\.\d+\)/)
  })

  it('leaves work whose words differ only by a negation alone', () => {
    const h = harness()
    h.accept('1', { scope: '停掉主会话的开办通知', name: 'fix-stop' })
    // 相反的要求，不是同一件事：对象与动作一样，只多了一个否定词。
    expect(h.accept('2', { scope: '不要停掉主会话的开办通知', name: 'fix-keep', thread: 't2' }).ticket).toBeDefined()
    h.accept('3', { scope: '给所有主会话的回复加前缀', name: 'fix-add', thread: 't3' })
    expect(h.accept('4', { scope: '不要给所有主会话的回复加前缀', name: 'fix-no-add', thread: 't4' }).ticket).toBeDefined()
  })

  it('still refuses a rewording that keeps the same negation', () => {
    const h = harness()
    h.accept('1', { scope: '不要停掉主会话的开办通知', name: 'fix-keep-a' })
    // 两边都是否定、只是换了语序：仍是同一件事。
    expect(() => h.accept('2', { scope: '主会话的开办通知不要停掉', name: 'fix-keep-b', thread: 't2' }))
      .toThrow(/reworded/)
  })

  it('treats two rounds of the same routine work as separate work', () => {
    const h = harness()
    h.accept('1', { scope: '检修 gateway 第 257 轮', name: 'fix-round-257' })
    // 只差数字：同一件例行工作的不同一次，不判重。
    expect(h.accept('2', { scope: '检修 gateway 第 258 轮', name: 'fix-round-258', thread: 't2' }).ticket).toBeDefined()
    // 只差数字与顿号：折叠后才与上一行等价；不折叠会比较出「、」而误判成重复。
    h.accept('3', { scope: '检修路由第604、605轮异常', name: 'fix-route-604', thread: 't3' })
    expect(h.accept('4', { scope: '检修路由第620轮异常', name: 'fix-route-620', thread: 't4' }).ticket).toBeDefined()
  })
})

describe('taking up the same follow-up that another ticket already does', () => {
  it('joins the open ticket instead of opening a second one for the same words', () => {
    const h = harness()
    // 线程一天两天各报一次同一件事：第一张单在办，第二张接的是同一条 followup 文字。
    const done = h.accept('1', { thread: 't1', name: 'fix-first' })
    h.engine.reviewResult(done.ticket!.id, true, undefined, [{ text: '把唤醒超时的等待上限调大', tags: ['测试'] }])
    // 2026-12-20：review 交预结案，orchestrator 正式关单后才进核验。
    h.engine.closeTicket(done.ticket!.id)
    // 条目核过才进池（2026-12-07）：并单接的是池里的条目。
    h.engine.verifyTicket(done.ticket!.id, [{ items: ['把唤醒超时的等待上限调大'], state: 'confirmed',
      facts: '断言 → file:prompts/review.md:1 → 这一行读得到', reason: '成立，进池。' }])
    const working = h.accept('2', { scope: '把唤醒超时的等待上限调大', name: 'fix-second', thread: 't2' })
    const followed = h.engine.followupTicket(done.ticket!.id, ['把唤醒超时的等待上限调大']) as Ticket
    expect(followed.id).toBe(working.ticket!.id)
    // 条目已在它自己的 scope 里，只补一条「这张单也接下了」的输入，不再加一遍。
    expect(h.repo.tickets.list().filter(ticket => ticket.mandate.scope.includes('把唤醒超时的等待上限调大'))).toHaveLength(1)
    expect(h.repo.tickets.get(working.ticket!.id)!.inputs.some(input => input.kind === 'text' && input.text.includes('also takes up'))).toBe(true)
  })
})
