/** A worker's background work in DSH: waiting for its shell jobs and subagents, and stopping them. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { expect, it, vi } from 'vitest'
import { stopBackground, stopSubagents, untilQuiet } from '../src/executor/background.ts'
import { jobRegistry } from './fixtures/host.ts'

/**
 * A context with DSH's job registry and subagents as the installed host exposes them, and an idle worker agent, `worker-t1`.
 * The subagents are the host's: a tree listing, a join of its work, and an interrupt of one child, which leaves it live.
 */
function setup(options: {
  /** What a join of the worker's subagent work answers; false by default. */
  waitForTreeWork?: (agent: Agent) => Promise<boolean>
  /** The children the Session's tree lists; `child-1` by default. */
  children?: string[]
  /** Stops one child's turn, as DSH's interrupt does. */
  interrupt?: (childId: string) => void
  /** What a wait for one child's idle answers; immediate by default. */
  childIdle?: (childId: string) => Promise<void>
} = {}) {
  const { waitForTreeWork = async () => false, children = ['child-1'], interrupt, childIdle = async () => {} } = options
  const jobs = jobRegistry()
  const childAgents = new Map(children.map(id => [id, { id, status: 'running', whenIdle: () => childIdle(id) } as unknown as Agent]))
  const agent = { id: 'worker-t1', status: 'idle', whenIdle: async () => {}, inbox: { nextTurn: [], nextStep: [] }, cancel: vi.fn() } as unknown as
    Agent & { status: string; cancel: ReturnType<typeof vi.fn> }
  const subagents = {
    waitForTreeWork: vi.fn(waitForTreeWork),
    listDescendants: vi.fn(async () => children.map(id => ({ kind: 'child', id }))),
    interrupt: vi.fn(interrupt ?? (() => {})),
  }
  const logger = { warn: vi.fn() }
  const agents = { get: (id: string) => id === 'worker-t1' ? agent : childAgents.get(id) }
  const services: Record<string, unknown> = { jobs: jobs.service, subagents, agents }
  const ctx = {
    get: (name: string) => services[name],
    agents,
    logger,
  } as unknown as Context
  return { ctx, agent, children: childAgents, jobs, subagents, logger }
}

it('is not quiet when an end during the subagent check woke the worker, whose own idle looks again', async () => {
  const { ctx, agent, jobs } = setup({ waitForTreeWork: async () => {
    // The job settles meanwhile, and its end wakes the worker.
    jobs.end(id); (agent as { status: string }).status = 'running'
    return false
  } })
  const id = jobs.run('worker-t1')
  expect(await untilQuiet(ctx, agent, new AbortController().signal)).toBe(false)
})

it('stops waiting for subagents that never settle once the host stops', async () => {
  let joining!: () => void
  const joined = new Promise<void>(resolve => { joining = resolve })
  const { ctx, agent } = setup({ waitForTreeWork: () => { joining(); return new Promise(() => {}) } })
  const stop = new AbortController()
  const quiet = untilQuiet(ctx, agent, stop.signal)
  // The host stops while the wait for its subagents runs.
  await joined
  stop.abort()
  expect(await quiet).toBe(false)
})

it('looks at the jobs only when one ends, not at each output of a noisy one', async () => {
  const { ctx, agent, jobs } = setup()
  const id = jobs.run('worker-t1')
  const stop = new AbortController()
  const quiet = untilQuiet(ctx, agent, stop.signal)
  await new Promise(resolve => setTimeout(resolve, 0))
  const looked = jobs.service.list.mock.calls.length
  for (let line = 0; line < 100; line++) jobs.output(id)
  expect(jobs.service.list.mock.calls.length).toBe(looked)
  jobs.end(id)
  expect(await quiet).toBe(true)
})

it('joins a worker\'s subagents once for the looks that wait on them, as DSH cannot cancel the join', async () => {
  const { ctx, agent, subagents } = setup({ waitForTreeWork: () => new Promise(() => {}) })
  for (let look = 0; look < 3; look++) {
    const stop = new AbortController()
    const quiet = untilQuiet(ctx, agent, stop.signal)
    stop.abort()
    expect(await quiet).toBe(false)
  }
  expect(subagents.waitForTreeWork).toHaveBeenCalledTimes(1)
})

it('gives up a stop of subagents that does not end within 10 seconds, and cancels the turn their ends woke', async () => {
  const { ctx, agent } = setup({ childIdle: () => new Promise(() => {}) })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    let stopped = false
    const stopping = stopSubagents(ctx, agent).then(() => { stopped = true })
    await vi.advanceTimersByTimeAsync(9_999)
    expect(stopped).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await stopping
  } finally { vi.useRealTimers() }
  expect(agent.cancel).toHaveBeenCalledWith({ kind: 'user' }, { keepInbox: false })
})

it('stops the background work of a worker whose subagents the host lists as a tree, without failing the stop', async () => {
  const { ctx, agent, jobs, subagents } = setup()
  const job = jobs.run('worker-t1')
  // Before the fix, the stop asked the host's subagents for `listChildren`, which they do not have, and every ticket end
  // reported `AggregateError: Stopping the background work of worker-t1 failed` as a runtime error.
  await expect(stopBackground(ctx, 'worker-t1', 'The ticket ended')).resolves.toBeUndefined()
  expect(jobs.service.kill).toHaveBeenCalledWith(job, 'worker-t1', 'The ticket ended')
  expect(subagents.interrupt).toHaveBeenCalledWith('child-1', { kind: 'ancestor', agent })
  expect(agent.cancel).toHaveBeenCalledWith({ kind: 'user' }, { keepInbox: false })
})

it('stops the other subagents when one cannot be interrupted, naming it and why', async () => {
  const { ctx, agent, subagents, logger } = setup({ children: ['child-1', 'child-2'],
    interrupt: id => { if (id === 'child-1') throw new Error('subagent "child-1" is not a live descendant of agent "worker-t1"') } })
  await expect(stopSubagents(ctx, agent)).resolves.toBeUndefined()
  expect(subagents.interrupt).toHaveBeenCalledWith('child-2', { kind: 'ancestor', agent })
  expect(logger.warn.mock.calls.map(call => String(call[1])).join('\n')).toContain('child-1')
  expect(logger.warn.mock.calls.map(call => String(call[2])).join('\n')).toContain('not a live descendant')
})

it('stops the other shell jobs when one cannot be killed, naming it and why', async () => {
  const { ctx, jobs, logger } = setup()
  const first = jobs.run('worker-t1', 'pnpm dev'), second = jobs.run('worker-t1')
  // The first ended between the listing and its kill, so the host has no such job.
  jobs.service.kill.mockImplementationOnce((id: string) => { jobs.end(id, 'failed'); throw new Error(`unknown job ${id}`) })
  await expect(stopBackground(ctx, 'worker-t1', 'The ticket ended')).resolves.toBeUndefined()
  expect(jobs.service.kill).toHaveBeenCalledWith(second, 'worker-t1', 'The ticket ended')
  const said = logger.warn.mock.calls.map(call => `${String(call[1])} ${String(call[2])}`).join('\n')
  expect(said).toContain(first)
  expect(said).toContain('pnpm dev')
  expect(said).toContain('unknown job')
})

it('reports subagents it cannot list rather than failing the stop, and still kills the jobs', async () => {
  const { ctx, jobs, subagents, logger } = setup()
  subagents.listDescendants.mockRejectedValueOnce(new Error('listing subagents requires the session store'))
  const job = jobs.run('worker-t1')
  await expect(stopBackground(ctx, 'worker-t1', 'The ticket ended')).resolves.toBeUndefined()
  expect(jobs.service.kill).toHaveBeenCalledWith(job, 'worker-t1', 'The ticket ended')
  expect(logger.warn.mock.calls.map(call => String(call[2])).join('\n')).toContain('session store')
})
