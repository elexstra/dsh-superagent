/**
 * Every orchestrator tool failure reaches DSH as a `HarnessError`: the durable tool result keeps a machine-readable
 * code, which `host.tools execute.error-result` logs as `failureCode`, so the host log can tell an unknown ticket from
 * bad arguments without parsing free text. A plain Error (or the domain `UserError`, which extends Error) carries no
 * code, and the log then shows `failureCode: null`: 93 of the 100 orchestrator_* failure rows in 24h were null; the
 * other 7 were UNKNOWN_TOOL.
 *
 * The failures also share one shape: the reason first, then `Next: ` and a step the caller can actually take, so a
 * failed call says how to recover instead of only what broke.
 */
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })

/** The rejection of `promise`, which a failing tool call always is. */
const failure = (promise: Promise<unknown>): Promise<unknown> => promise.then(() => undefined, (error: unknown) => error)
/** The one shape every failure ends in, and the machine-readable form of its code. */
const NEXT_STEP = /\bNext: \S/
const MACHINE_CODE = /^[A-Z][A-Z0-9_]*$/

it('reports invalid tool arguments as INVALID_ARGS, naming the tool and the field, with the next step', async () => {
  const error = await failure(h.runTool(h.runtime.masterId, 'orchestrator_read', {}))
  expect(error).toBeInstanceOf(HarnessError)
  expect(error).toMatchObject({ name: 'ToolArgsError', code: 'INVALID_ARGS' })
  const message = (error as Error).message
  expect(message).toMatch(/^invalid arguments: orchestrator_read: resource: /)
  expect(message).toMatch(NEXT_STEP)
})

it('keeps a domain refusal\'s code and reason, and adds the next step', async () => {
  const error = await failure(h.runTool(h.runtime.masterId, 'orchestrator_read', { resource: 'ticket/does-not-exist' }))
  expect(error).toBeInstanceOf(HarnessError)
  expect(error).toMatchObject({ name: 'OrchestratorToolError', code: 'UNKNOWN_TICKET' })
  expect((error as { code: string }).code).toMatch(MACHINE_CODE)
  expect((error as Error).message).toMatch(/^Unknown ticket Next: /)
})

it('gives an unknown resource its own family code, not TOOL_FAILED, and adds the next step', async () => {
  const error = await failure(h.runTool(h.runtime.masterId, 'orchestrator_read', { resource: 'ticket' }))
  expect(error).toBeInstanceOf(HarnessError)
  expect(error).toMatchObject({ name: 'OrchestratorToolError', code: 'UNKNOWN_TARGET' })
  expect((error as { code: string }).code).toMatch(MACHINE_CODE)
  expect((error as Error).message).toMatch(/^Unknown context resource Next: /)
})

it('keeps a main-Session resource out of a worker Session as NOT_YOURS', async () => {
  const { sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const error = await failure(h.runTool(sessionId, 'orchestrator_read', { resource: 'tickets' }))
  expect(error).toBeInstanceOf(HarnessError)
  expect(error).toMatchObject({ name: 'OrchestratorToolError', code: 'NOT_YOURS' })
  expect((error as Error).message).toMatch(/^This resource belongs to the main Session Next: /)
})

it('refuses another ticket as NOT_YOURS before looking it up', async () => {
  const { sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const error = await failure(h.runTool(sessionId, 'orchestrator_read', { resource: 'ticket/does-not-exist' }))
  expect(error).toBeInstanceOf(HarnessError)
  expect(error).toMatchObject({ name: 'OrchestratorToolError', code: 'NOT_YOURS' })
  expect((error as Error).message).toMatch(/^Ticket does not belong to this worker Next: /)
})

it('asks for offset 0 first as INVALID_ARGUMENT when a source page is not cached', async () => {
  const error = await failure(h.runTool(h.runtime.masterId, 'orchestrator_read', { resource: 'github/anything', offset: 5 }))
  expect(error).toBeInstanceOf(HarnessError)
  expect(error).toMatchObject({ name: 'OrchestratorToolError', code: 'INVALID_ARGUMENT' })
  expect((error as Error).message).toMatch(/^Read this GitHub resource from offset 0 first Next: /)
})

it('names an unknown decision as UNKNOWN_TARGET with where to find the ids', async () => {
  const error = await failure(h.runTool(h.runtime.masterId, 'orchestrator_read', { resource: 'decision/does-not-exist' }))
  expect(error).toBeInstanceOf(HarnessError)
  expect(error).toMatchObject({ name: 'OrchestratorToolError', code: 'UNKNOWN_TARGET' })
  expect((error as Error).message).toMatch(/^Unknown decision Next: /)
})

it('gives a failure a tool raises itself its own family code, not TOOL_FAILED', async () => {
  const { sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const error = await failure(h.runTool(sessionId, 'orchestrator_thread_follow', { thread: 'github', reason: 'context' }))
  expect(error).toBeInstanceOf(HarnessError)
  expect(error).toMatchObject({ name: 'OrchestratorToolError', code: 'INVALID_ARGUMENT' })
  expect((error as { code: string }).code).toMatch(MACHINE_CODE)
  expect((error as Error).message).toMatch(/^A thread key is <source>:<id>.* Next: /)
})

it('keeps the code of every registered tool, worker and review ones included', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const worker = await failure(h.runTool(sessionId, 'orchestrator_read', { resource: 'ticket/does-not-exist' }))
  // A worker may read only its own ticket, so a foreign id is refused before the ticket is looked up.
  expect(worker).toBeInstanceOf(HarnessError)
  expect((worker as { code?: string }).code).toEqual(expect.any(String))
  const review = await failure(h.runTool(`review-${ticket.id}`, 'orchestrator_authorize', {}))
  expect(review).toBeInstanceOf(HarnessError)
  expect(review).toMatchObject({ code: 'INVALID_ARGS' })
})
