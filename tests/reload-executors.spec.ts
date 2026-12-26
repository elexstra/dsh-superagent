/**
 * 重载保活（工单 197dd2da / 79fbb4b8 / 9cdbd59d）：同进程插件重载保留正在跑的轮次、作业与子代理，没有后继实例的卸载才全停。
 * 重载只卸载插件 fiber、根 fiber 仍 ACTIVE；宿主退出时根 fiber 已在卸载中（夹具 `reload()` 与 `stop()` 分别模拟两者）；
 * `unload()` 用真实 fiber dispose 模拟 hmr 与卸载，并摆出 loader 条目在那一刻的状态。后继实例的 `resume()` 读卸载时留下的
 * `KV.executor.kept`（`keptForReload`）接管在跑的 Assignment，不取消、不停、也不记成中断。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runningAssignment } from '../src/core/index.ts'
import { KV } from '../src/kv.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host
afterEach(async () => { await h.stop() })

/** Flip the executor's swarm switch the way the panel writes it. */
const swarm = (on: boolean) => {
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, swarm: on } })
}
const reviewOf = (ticketId: string) => `review-${ticketId}`
/** What the unloading instance leaves its successor when `keepingExecutors()` kept the executors (`DshExecutor.shutdown`),
 *  plus the identity record its own `resume()` wrote: a reload happens in the same host process. */
const keptForReload = () => {
  h.runtime.store.set(KV.executor.hostPid, process.pid)
  h.runtime.store.set(KV.executor.kept, process.pid)
}
/** The continuation messages a ticket's review layer got, one per message id: re-waking a parked relay re-delivers the same id. */
const resumed = (ticketId: string) => {
  const seen = new Set<string>()
  return h.deliveries.mock.calls.map(([call]) => call)
    .filter(call => call.sessionId === reviewOf(ticketId) && call.text.includes('续接') && !seen.has(call.id) && seen.add(call.id))
}
/** Accept one ticket in swarm mode and give its running review turn one executor and one shell job. */
async function runningReview() {
  swarm(true)
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const review = reviewOf(one.ticket.id)
  const agent = h.agents.get(review)!
  // The review turn is open (it dispatched the ticket), and it owns one executor and one shell job.
  expect(agent.status).toBe('running')
  const child = h.subagents.spawn(review), job = h.jobs.run(review)
  return { ticket: one.ticket, review, agent, child, job }
}

describe('a reload in the running host', () => {
  beforeEach(async () => { h = await startRuntime() })

  it('keeps a swarm review\'s executors, shell jobs and running turn when dsh-superagent reloads in its host process', async () => {
    const { review, agent, child, job } = await runningReview()
    await h.reload()
    // A reload leaves the executors to the next instance, which adopts the review: nothing of it is interrupted.
    expect(h.subagents.live(child)).toBe(true)
    expect(h.subagents.service.interrupt).not.toHaveBeenCalled()
    expect(h.jobs.service.kill).not.toHaveBeenCalledWith(job, review, expect.any(String))
    // The review turn is the same turn the successor continues: it is neither cancelled nor joined by this unload.
    expect(agent.cancel).not.toHaveBeenCalled()
    // 本实例的 lifetime 已 abort（它的运行器、子进程都要停），但轮次归宿主所有，仍跑着：
    // abort 影响的是轮次里用到它的工具（下一次工具调用可能失败），不是轮次本身。
    expect(h.runtime.lifetime.aborted).toBe(true)
    expect(agent.status).toBe('running')
  })

  it('stops a swarm review\'s executors and shell jobs when the host exits', async () => {
    const { review, agent, child, job } = await runningReview()
    await h.stop()
    expect(h.subagents.live(child)).toBe(false)
    expect(h.subagents.service.interrupt).toHaveBeenCalledWith(child, { kind: 'ancestor', agent })
    expect(h.jobs.service.kill).toHaveBeenCalledWith(job, review, expect.any(String))
  })

  it('keeps a worker\'s background work too when dsh-superagent reloads', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const job = h.jobs.run(one.sessionId), child = h.subagents.spawn(one.sessionId)
    await h.reload()
    // 有后继的重载连 worker 的执行体也不停（它的轮次见下一条）。
    expect(h.jobs.service.kill).not.toHaveBeenCalledWith(job, one.sessionId, expect.any(String))
    expect(h.subagents.live(child)).toBe(true)
    expect(h.subagents.service.interrupt).not.toHaveBeenCalled()
    expect(h.agents.get(one.sessionId)!.status).toBe('running')
  })

  it('keeps the main Session\'s and worker\'s turns on a reload: no cancel, no idle wait', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const master = h.agents.get(h.runtime.masterId)!, worker = h.agents.get(one.sessionId)!
    // FakeAgent 的类型只列了工具会碰的几个成员，whenIdle 在对象上有：按结构取来观察。
    const idleWait = (agent: object) => vi.spyOn(agent as { whenIdle: () => Promise<void> }, 'whenIdle')
    const masterIdle = idleWait(master), workerIdle = idleWait(worker)
    await h.reload()
    // 有后继的重载：Runtime.shutdown 不碰这两个轮次，也不为它们等 idle（它们的轮次被保留了，等就是空等）。
    expect(master.cancel).not.toHaveBeenCalled()
    expect(worker.cancel).not.toHaveBeenCalled()
    expect(masterIdle).not.toHaveBeenCalled()
    expect(workerIdle).not.toHaveBeenCalled()
  })

  it('cancels and joins the main Session\'s and worker\'s turns when the host exits', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const master = h.agents.get(h.runtime.masterId)!, worker = h.agents.get(one.sessionId)!
    await h.stop()
    expect(master.cancel).toHaveBeenCalledWith({ kind: 'user' }, { keepInbox: true })
    expect(worker.cancel).toHaveBeenCalledWith({ kind: 'user' }, { keepInbox: true })
  })
})

describe('a fiber dispose', () => {
  beforeEach(async () => { h = await startRuntime(undefined, { pluginFiber: true }) })

  it('keeps a swarm review\'s executors, shell jobs and running turn when hmr disposes the fiber but its loader entry stays', async () => {
    const { review, agent, child, job } = await runningReview()
    await h.unload('kept')
    // hmr mounts the same entry again, so the executors are left for it, as on a reload.
    expect(h.subagents.service.interrupt).not.toHaveBeenCalled()
    expect(h.subagents.live(child)).toBe(true)
    expect(h.jobs.service.kill).not.toHaveBeenCalledWith(job, review, expect.any(String))
    expect(agent.cancel).not.toHaveBeenCalled()
  })

  it.each(['removed', 'disabled'] as const)('stops a swarm review\'s executors and shell jobs when the loader entry is %s', async entry => {
    const { review, agent, child, job } = await runningReview()
    await h.unload(entry)
    // No successor loads this entry: nothing would resume the review, so its executors and jobs stop with the plugin.
    expect(h.subagents.live(child)).toBe(false)
    expect(h.subagents.service.interrupt).toHaveBeenCalledWith(child, { kind: 'ancestor', agent })
    expect(h.jobs.service.kill).toHaveBeenCalledWith(job, review, expect.any(String))
  })

  it('stops them when the loader entry\'s tree is unloading', async () => {
    const { review, agent, child, job } = await runningReview()
    await h.unload('tree-unloading')
    expect(h.subagents.live(child)).toBe(false)
    expect(h.subagents.service.interrupt).toHaveBeenCalledWith(child, { kind: 'ancestor', agent })
    expect(h.jobs.service.kill).toHaveBeenCalledWith(job, review, expect.any(String))
  })

  it('stops them when a disposed fiber had no loader entry, the conservative default', async () => {
    const { review, agent, child, job } = await runningReview()
    await h.unload('none')
    expect(h.subagents.live(child)).toBe(false)
    expect(h.subagents.service.interrupt).toHaveBeenCalledWith(child, { kind: 'ancestor', agent })
    expect(h.jobs.service.kill).toHaveBeenCalledWith(job, review, expect.any(String))
  })

  it('keeps them when the fiber restarts, which does not clear its uid', async () => {
    const { review, agent, child, job } = await runningReview()
    // `restart()` unloads the plugin callback and loads it again on the same fiber (cordis fiber.ts:768-774).
    await h.fiber!.restart()
    expect(h.subagents.live(child)).toBe(true)
    expect(h.subagents.service.interrupt).not.toHaveBeenCalled()
    expect(h.jobs.service.kill).not.toHaveBeenCalledWith(job, review, expect.any(String))
    expect(agent.cancel).not.toHaveBeenCalled()
  })
})

describe('the successor instance', () => {
  beforeEach(async () => { h = await startRuntime() })

  it('adopts a running worker\'s Assignment instead of interrupting it', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const agent = h.agents.get(one.sessionId)!
    const job = h.jobs.run(one.sessionId), child = h.subagents.spawn(one.sessionId)
    const before = h.runtime.store.tickets.get(one.ticket.id)!
    keptForReload()
    h.runtime.executor.resume()
    const after = h.runtime.store.tickets.get(one.ticket.id)!
    // 同一枚 Assignment：没有恢复便条，也没有被记成中断后重开。
    expect(after.assignments.map(item => item.id)).toEqual(before.assignments.map(item => item.id))
    expect(after.assignments.at(-1)!.state).toBe('running')
    expect(after.inputs).toEqual(before.inputs)
    expect(agent.cancel).not.toHaveBeenCalled()
    expect(h.jobs.service.kill).not.toHaveBeenCalled()
    expect(h.subagents.service.interrupt).not.toHaveBeenCalled()
    expect(h.subagents.live(child)).toBe(true)
    // 记录读一次即清：下一次 resume 不再当它是重载。
    expect(h.runtime.store.get(KV.executor.kept)).toBeUndefined()
  })

  it('leaves a running review turn alone after a reload', async () => {
    const { ticket, review } = await runningReview()
    expect(h.agents.get(review)!.status).toBe('running')
    keptForReload()
    h.deliveries.mockClear()
    h.runtime.executor.resume()
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(h.agents.get(review)!.cancel).not.toHaveBeenCalled()
    expect(resumed(ticket.id)).toEqual([])
  })

  it('re-establishes the settling look of a turn that ended in the reload gap', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const agent = h.agents.get(one.sessionId)!
    const job = h.jobs.run(one.sessionId)
    // 轮次在重载缝隙里结束：没有实例听见那次 idle，内存里的 settling 监视也随之丢失。
    agent.status = 'idle'
    keptForReload()
    h.runtime.executor.resume()
    // 作业是真实工作：不杀；settling 的监视重新占用它的 slot。
    await vi.waitFor(() => expect(h.runtime.executor.activeCount()).toBe(1))
    expect(h.jobs.service.kill).not.toHaveBeenCalled()
  })

  it('completes the idle handling of a gap turn that has nothing left running', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    h.agents.get(one.sessionId)!.status = 'idle'
    keptForReload()
    h.runtime.executor.resume()
    // 被接管的那一轮补上 turnEnded 的收尾，而不是被记成中断后重开。
    await vi.waitFor(() => expect(runningAssignment(h.runtime.store.tickets.get(one.ticket.id)!)!.idleAt).toBeDefined())
    expect(h.runtime.store.tickets.get(one.ticket.id)!.assignments).toHaveLength(1)
  })
})
