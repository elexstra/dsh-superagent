/** Built-in prompt sections, role policies, and transcript projections for orchestrator and worker Sessions. */
import { bundledSkills, promptFile } from './skill-files.ts'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
export { textPage } from './cards.ts'

/** Built-in host-delivery and tool-usage rules shared by all Sessions; a team may override them (`builtInParts`). */
export const sharedPrompt = promptFile('shared')
export const masterPrompt = promptFile('orchestrator')
export const workerPrompt = promptFile('worker')
/** Built-in policy sections referenced by role prompts; a team may override them. */
export const guides: Readonly<Record<string, string>> = Object.fromEntries(['subscriptions', 'replies', 'voice', 'dispatch', 'work']
  .map(name => [name, promptFile(name)]))
/** Bundled Source skills registered by dsh-superagent; a team may override their text. */
export const sourceSkills: Readonly<Record<'feishu' | 'github', string>> = { feishu: bundledSkills.feishu.content, github: bundledSkills.github.content }
export const cliNotes = promptFile('cli')
/** Default text for the team-editable prompt sections (communication, ticket scope, and PR delivery). */
export const teamDefaults = {
  communication: promptFile('team/communication'), scope: promptFile('team/scope'), delivery: promptFile('team/delivery'),
}

export const mainAdmissionPolicy = promptFile('admission')

const handoff = { shared: promptFile('handoff'), orchestrator: promptFile('handoff-orchestrator'), worker: promptFile('handoff-worker') }
export const handoffPolicy = (role: 'orchestrator' | 'worker'): string => `${handoff.shared}\n${handoff[role]}`

export const autoMergeThreshold = (lines: number): string => `it changes fewer than ${lines} lines (additions plus deletions);`

/** Record type through which the agy reverse bridge logs each call it executes for a Session. */
export const MCP_CALL_RECORD = 'plugin:dsh-agy-link/mcp-call'

/** One bridged MCP call, as `dsh-agy-link` records it for the Session that owns the request. */
export interface McpCallEntry {
  name: string
  arguments?: unknown
  result?: { text?: string; isError?: boolean; error?: string }
  isError: boolean
  callId?: string
  turn?: number
  step?: number
  startedAt?: number
  endedAt?: number
  durationMs?: number
  /** The Session mirrors agy's own steps too, so the same result text also sits in a mirrored `tool/result`. */
  mirrored?: boolean
}

/** A message the Session carried, with reasoning removed. */
const messageEntry = (event: SessionEvent) => {
  if (event.type !== 'user/message' && event.type !== 'tool/result' && event.type !== 'assistant/message') return undefined
  const message = event.type === 'user/message' ? event.data : event.data.message
  return { type: event.type, message: { role: message.role, content: message.content.filter(block => block.type !== 'reasoning') } }
}

/** One line of a Session transcript: a message it carried, or a bridged MCP call it logged. */
export type TranscriptEntry = NonNullable<ReturnType<typeof messageEntry>> | { type: typeof MCP_CALL_RECORD; call: McpCallEntry }

/**
 * Read one bridged MCP call out of its record payload.
 *
 * The owner writes `{ callId, name, arguments, turn?, step?, startedAt, endedAt, durationMs, result }`, but the payload
 * is only `unknown` to any reader: an earlier build may have written another shape, so nothing but a non-empty `name`
 * is trusted to be there.
 */
function mcpCallOf(data: unknown): McpCallEntry | undefined {
  if (typeof data !== 'object' || data === null) return undefined
  const record = data as Record<string, unknown>
  if (typeof record.name !== 'string' || record.name === '') return undefined
  const result = typeof record.result === 'object' && record.result !== null ? record.result as Record<string, unknown> : undefined
  return { name: record.name,
    ...record.arguments === undefined ? {} : { arguments: record.arguments },
    ...result === undefined ? {} : { result: { text: typeof result.text === 'string' ? result.text : undefined,
      isError: result.isError === true, error: typeof result.error === 'string' ? result.error : undefined } },
    isError: result?.isError === true,
    ...typeof record.callId === 'string' ? { callId: record.callId } : {},
    ...typeof record.turn === 'number' ? { turn: record.turn } : {},
    ...typeof record.step === 'number' ? { step: record.step } : {},
    ...typeof record.startedAt === 'number' ? { startedAt: record.startedAt } : {},
    ...typeof record.endedAt === 'number' ? { endedAt: record.endedAt } : {},
    ...typeof record.durationMs === 'number' ? { durationMs: record.durationMs } : {},
    ...record.mirrored === true ? { mirrored: true } : {} }
}

/** Retains message content while omitting streamed chunks, usage accounting, and reasoning blocks. */
export function transcriptEntry(event: SessionEvent): TranscriptEntry | undefined {
  // The agy reverse bridge runs tools through DSH from outside the agent loop, so
  // its calls never become `tool/call`/`tool/result`; it writes this log-only
  // plugin record instead, which the model surface skips.
  if ((event.type as string) === MCP_CALL_RECORD && event.ignorable === true) {
    const call = mcpCallOf(event.data)
    return call === undefined ? undefined : { type: MCP_CALL_RECORD, call }
  }
  return messageEntry(event)
}
