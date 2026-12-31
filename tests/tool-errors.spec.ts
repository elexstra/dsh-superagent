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
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as ts from 'typescript'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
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

/** Every property a registered plugin tool's parameter schema declares must carry a description the model can read. */
function undescribedProperties(schema: unknown, path: string): string[] {
  if (schema === null || typeof schema !== 'object') return []
  const properties = (schema as { properties?: Record<string, unknown> }).properties
  if (!properties) return []
  return Object.entries(properties).flatMap(([name, field]) => descriptionOf(field) ? [] : [`${path}.${name}`])
}
/** The description carried by a property: on it directly, or on the branch a nullable union (anyOf / oneOf) wraps around it. */
function descriptionOf(field: unknown): string {
  if (field === null || typeof field !== 'object') return ''
  const node = field as { description?: unknown; anyOf?: unknown[]; oneOf?: unknown[] }
  if (typeof node.description === 'string' && node.description.trim() !== '') return node.description
  for (const branch of [...(node.anyOf ?? []), ...(node.oneOf ?? [])]) {
    const found = descriptionOf(branch)
    if (found) return found
  }
  return ''
}

it('describes every top-level field of the registered orchestrator, swarm and dragon tool schemas', async () => {
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  // The front hall (dragon_inbox / dragon_decide / dragon_command) and a seat (swarm_board / swarm_peer / swarm_ask)
  // are Sessions the runtime decorates too, so open both the way DSH does to read their registered tool definitions.
  await h.controller.create({ sessionId: 'front-hall' })
  ;(h.agents.get('front-hall') as unknown as { session: { header: Record<string, unknown> } }).session.header = {}
  await h.ctx.parallel('agent/created', { agent: h.agents.get('front-hall') } as never)
  // Seats carry the swarm tools only in swarm mode; the worker and review Sessions above are already decorated.
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, swarm: true } })
  await h.controller.create({ sessionId: 'seat-1' })
  ;(h.agents.get('seat-1') as unknown as { session: { header: { parentSession?: string } } }).session.header = { parentSession: `review-${ticket.id}` }
  h.ctx.emit('agent/created', { agent: h.agents.get('seat-1') } as never)
  await vi.waitFor(() => expect(h.tools.get('seat-1')?.has('swarm_board')).toBe(true))
  const sessions = [h.runtime.masterId, `review-${ticket.id}`, `worker-${ticket.id}`, 'front-hall', 'seat-1']
  const tools = new Map<string, { parameters?: unknown }>()
  for (const sessionId of sessions) for (const tool of h.tools.get(sessionId)?.values() ?? []) {
    if (/^(orchestrator_|swarm_|dragon_)/.test(tool.name)) tools.set(tool.name, tool as unknown as { parameters?: unknown })
  }
  expect([...tools.keys()]).toEqual(expect.arrayContaining(['orchestrator_review_result', 'orchestrator_route', 'orchestrator_authorize',
    'orchestrator_verify', 'orchestrator_ticket_note', 'orchestrator_report', 'orchestrator_review_history', 'orchestrator_eval_decide',
    'orchestrator_prompts_save', 'swarm_board', 'swarm_ask', 'swarm_decide', 'dragon_inbox', 'dragon_decide', 'dragon_command']))
  const missing = [...tools].flatMap(([name, tool]) => undescribedProperties(tool.parameters, name))
  expect(missing).toEqual([])
})

/** The tools directory and the resources module beside it: each `fail('INVALID_ARGUMENT', …)` call and its next step. */
function invalidArgumentFails(): { file: string; line: number; args: number; next: string }[] {
  const app = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'app')
  const files = [
    ...readdirSync(join(app, 'tools')).filter(name => name.endsWith('.ts')).map(name => join('tools', name)),
    'resources.ts',
  ]
  const found: { file: string; line: number; args: number; next: string }[] = []
  for (const file of files) {
    const source = ts.createSourceFile(file, readFileSync(join(app, file), 'utf8'), ts.ScriptTarget.Latest, true)
    const visit = (node: ts.Node): void => {
      const first = ts.isCallExpression(node) ? node.arguments[0] : undefined
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'fail'
        && first !== undefined && ts.isStringLiteralLike(first) && first.text === 'INVALID_ARGUMENT') {
        found.push({ file, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
          args: node.arguments.length, next: node.arguments[2]?.getText(source) ?? '' })
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  return found
}

it('gives every INVALID_ARGUMENT fail a concrete next step, not a generic retry line', () => {
  const fails = invalidArgumentFails()
  expect(fails.length).toBeGreaterThanOrEqual(18)
  expect(fails.filter(fail => fail.args !== 3).map(fail => `${fail.file}:${fail.line} takes ${fail.args} arguments`)).toEqual([])
  // A next step is concrete when it is a full imperative sentence that names a field, a value or where to read state;
  // a bare "retry" / "fix the arguments" line, or one shorter than this, fails the mechanical bar.
  const vague = /^(try again|retry|fix (it|the arguments?|the input)|check (the|your) (arguments?|input)|invalid (arguments?|input)|call again|correct the arguments?)\b/i
  const concrete = fails.filter(fail => {
    const text = fail.next.replace(/^['"`]|['"`]$/g, '').replace(/\$\{[^}]*\}/g, 'X')
    return text.length < 24 || vague.test(text) || !/^(Pass|Use|Write|Read|Drop|Omit|Add|End|Set|Copy|Open)\b/.test(text)
  })
  expect(concrete.map(fail => `${fail.file}:${fail.line} ${fail.next}`)).toEqual([])
})
