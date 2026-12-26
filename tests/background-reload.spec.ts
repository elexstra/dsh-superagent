/**
 * Stopping a worker's subagents while this plugin's context unloads. A reload disposes the plugin's fiber while a stop
 * that the shutdown started may still run: the host's `agents` service outlives the fiber, so the stop must read it
 * without the disposed fiber's inject check (`ctx.agents` throws "inactive context"), and still interrupt every child.
 */
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { expect, it, vi } from 'vitest'
import { stopSubagents } from '../src/executor/background.ts'

/** An idle worker Session with no inbox of its own. */
const worker = () => ({ id: 'worker-t1', status: 'idle', whenIdle: async () => {}, cancel: vi.fn() } as unknown as Agent)

/** DSH's subagents service, listing `children` and recording interrupts; the listing can be held open by the test. */
function subagents(children = ['child-1']) {
  return {
    waitForTreeWork: vi.fn(async () => false),
    listDescendants: vi.fn(async () => children.map(id => ({ kind: 'child', id }))),
    interrupt: vi.fn(),
  }
}

it('still stops and joins subagents when a reload made the context inactive but the host agents service runs', async () => {
  const root = new Context()
  const childIdle = vi.fn(async () => {})
  const child = { id: 'child-1', status: 'running', whenIdle: childIdle } as unknown as Agent
  root.reflect.provide('agents', new Map([['child-1', child]]))
  let listed!: () => void
  const listing = new Promise<void>(resolve => { listed = resolve })
  const service = subagents()
  service.listDescendants.mockImplementation(async () => { await listing; return [{ kind: 'child', id: 'child-1' }] })
  root.reflect.provide('subagents', service)
  const agent = worker()
  let stop!: Promise<void>
  const reader = root.plugin(Object.assign((ctx: Context) => { stop = stopSubagents(ctx, agent) }, { inject: ['agents'] }))
  await reader
  // The fiber unloads while the tree listing is still pending, as a reload does; the agents service stays.
  await reader.dispose()
  listed()
  await expect(stop).resolves.toBeUndefined()
  expect(service.interrupt).toHaveBeenCalledWith('child-1', { kind: 'ancestor', agent })
  expect(childIdle).toHaveBeenCalled()
})

it('interrupts a listed child it cannot resolve and joins only the ones it can', async () => {
  const root = new Context()
  const childIdle = vi.fn(async () => {})
  root.reflect.provide('agents', new Map([['child-1', { id: 'child-1', status: 'running', whenIdle: childIdle }]]))
  const service = subagents(['child-1', 'child-2'])
  root.reflect.provide('subagents', service)
  const agent = worker()
  await expect(stopSubagents(root, agent)).resolves.toBeUndefined()
  expect(service.interrupt).toHaveBeenCalledWith('child-1', { kind: 'ancestor', agent })
  expect(service.interrupt).toHaveBeenCalledWith('child-2', { kind: 'ancestor', agent })
  expect(service.interrupt).toHaveBeenCalledTimes(2)
  expect(childIdle).toHaveBeenCalledTimes(1)
})

it('interrupts every subagent by id and skips the join once the agents service is gone', async () => {
  const root = new Context()
  // Cordis's built-in buffer keeps only info and below, so a full-capture exporter is what can see the warning.
  const said: { type: string; args: unknown[] }[] = []
  root.logger.exporter({ levels: { default: 3 }, export: message => { said.push(message) } })
  const childIdle = vi.fn(async () => {})
  const service = subagents()
  root.reflect.provide('subagents', service)
  const provider = root.plugin((ctx: Context) => { ctx.reflect.provide('agents', new Map([['child-1', { id: 'child-1', whenIdle: childIdle }]])) })
  await provider
  let workerCtx!: Context
  const reader = root.plugin(Object.assign((ctx: Context) => { workerCtx = ctx }, { inject: ['agents'] }))
  await reader
  // The agents service unloads first: no child can be resolved any more.
  await provider.dispose()
  await reader.dispose()
  const agent = worker()
  await expect(stopSubagents(workerCtx, agent)).resolves.toBeUndefined()
  expect(service.interrupt).toHaveBeenCalledWith('child-1', { kind: 'ancestor', agent })
  expect(childIdle).not.toHaveBeenCalled()
  const warned = said.filter(message => message.type === 'warn' && String(message.args[0]).includes('agents service is unavailable'))
  expect(warned).toHaveLength(1)
  expect(warned[0]!.args.slice(1, 4)).toEqual(['worker-t1', 1, 1])
})
