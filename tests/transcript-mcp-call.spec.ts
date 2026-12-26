/** The agy reverse bridge's log-only MCP call records, and how the ticket transcript shows them. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MCP_CALL_RECORD, transcriptEntry } from '../src/app/context.ts'
import { CHAT, feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })
const read = (resource: string) => h.runTool(h.runtime.masterId, 'orchestrator_read', { resource })
const event = (data: unknown, overrides: Record<string, unknown> = {}) =>
  ({ type: MCP_CALL_RECORD, seq: 4, time: 1_700_000_000_000, ignorable: true, data, ...overrides })

it('projects a bridged MCP call as its own transcript entry, with the tool name, arguments, result and timing', () => {
  expect(transcriptEntry(event({ callId: 'agy-mcp-7', name: 'orchestrator_read', arguments: { resource: 'tickets', offset: 0 },
    turn: 3, step: 2, startedAt: 1_700_000_000_000, endedAt: 1_700_000_000_011, durationMs: 11,
    result: { text: '{"items":[]}', isError: false } }) as never))
    .toEqual({ type: MCP_CALL_RECORD, call: { name: 'orchestrator_read', arguments: { resource: 'tickets', offset: 0 },
      result: { text: '{"items":[]}', isError: false, error: undefined }, isError: false, callId: 'agy-mcp-7', turn: 3, step: 2,
      startedAt: 1_700_000_000_000, endedAt: 1_700_000_000_011, durationMs: 11 } })
})

it('says where else a mirrored Session stores the same result, and keeps the timing it does have', () => {
  expect(transcriptEntry(event({ name: 'orchestrator_read', arguments: {}, startedAt: 5, endedAt: 8, durationMs: 3,
    mirrored: true, result: { text: 'same text', isError: false } }) as never))
    .toEqual({ type: MCP_CALL_RECORD, call: { name: 'orchestrator_read', arguments: {}, isError: false,
      result: { text: 'same text', isError: false, error: undefined }, startedAt: 5, endedAt: 8, durationMs: 3, mirrored: true } })
  // `mirrored: false` adds nothing: only a Session that really mirrors needs the note.
  expect(transcriptEntry(event({ name: 't', mirrored: false }) as never)).toEqual({ type: MCP_CALL_RECORD, call: { name: 't', isError: false } })
})

it('keeps a failed call readable, and drops a record without a tool name', () => {
  expect(transcriptEntry(event({ callId: 'agy-mcp-8', name: 'boom_tool', arguments: {}, startedAt: 1,
    result: { text: '', isError: true, error: 'tool not allowed' } }) as never))
    .toMatchObject({ call: { name: 'boom_tool', isError: true, result: { isError: true, error: 'tool not allowed' } } })
  expect(transcriptEntry(event({ callId: 'agy-mcp-9', arguments: {} }) as never)).toBeUndefined()
  expect(transcriptEntry(event('not a record') as never)).toBeUndefined()
})

it('leaves every other event to the message projection, and reads no record the surface kept', () => {
  expect(transcriptEntry({ type: 'assistant/message', data: { message: { role: 'assistant',
    content: [{ type: 'reasoning', text: 'thinking' }, { type: 'text', text: 'I fixed the margin.' }] } } } as never))
    .toEqual({ type: 'assistant/message', message: { role: 'assistant', content: [{ type: 'text', text: 'I fixed the margin.' }] } })
  // A producer that dropped the ignorable marker would have put the record on the surface; do not read it as a call either.
  expect(transcriptEntry(event({ name: 'orchestrator_read' }, { ignorable: undefined }) as never)).toBeUndefined()
})

it('shows the call in the ticket transcript, and the whole record behind its message page', async () => {
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const call = { callId: 'agy-mcp-7', name: 'orchestrator_read', arguments: { resource: 'ticket/x/transcript' },
    turn: 3, step: 2, startedAt: 1_700_000_000_000, endedAt: 1_700_000_000_011, durationMs: 11,
    result: { text: '{"items":[]}', isError: false } }
  h.persisted.set(`worker-${ticket.id}`, [{ type: MCP_CALL_RECORD, seq: 0, time: 1, ignorable: true, data: call }])
  const transcript = JSON.parse((await read(`ticket/${ticket.id}/transcript`) as { text: string }).text) as { type: string; preview: string; read: string }
  expect(transcript).toMatchObject({ type: MCP_CALL_RECORD, preview: 'orchestrator_read {"resource":"ticket/x/transcript"}',
    read: `ticket/${ticket.id}/message/0` })
  const page = JSON.parse((await read(`ticket/${ticket.id}/message/0`) as { text: string }).text) as { call: Record<string, unknown> }
  expect(page.call).toMatchObject({ name: 'orchestrator_read', callId: 'agy-mcp-7', result: { text: '{"items":[]}' },
    startedAt: 1_700_000_000_000, endedAt: 1_700_000_000_011, durationMs: 11 })
})

it('reads the ticket transcript from the persisted Session log', async () => {
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const call = { callId: 'agy-mcp-7', name: 'orchestrator_read', arguments: { resource: 'ticket/x/transcript' },
    startedAt: 1_700_000_000_000, endedAt: 1_700_000_000_011, durationMs: 11, result: { text: '{"items":[]}', isError: false } }
  const reader = { read: vi.fn()
    .mockResolvedValueOnce({ events: [{ type: MCP_CALL_RECORD, seq: 0, time: 1, ignorable: true, data: call }] })
    .mockResolvedValueOnce({ events: [] }), [Symbol.asyncDispose]: vi.fn(async () => {}) }
  vi.mocked(h.persistence.open).mockResolvedValue(reader as never)
  h.persistence.flush.mockClear()
  h.persistence.open.mockClear()
  const transcript = JSON.parse((await read(`ticket/${ticket.id}/transcript`) as { text: string }).text) as { type: string; preview: string; read: string }
  expect(transcript).toMatchObject({ type: MCP_CALL_RECORD, preview: 'orchestrator_read {"resource":"ticket/x/transcript"}',
    read: `ticket/${ticket.id}/message/0` })
  expect(h.persistence.flush).toHaveBeenCalledBefore(vi.mocked(h.persistence.open))
  expect(h.persistence.open).toHaveBeenCalledWith(`worker-${ticket.id}`, 'read')
  expect(reader.read).toHaveBeenNthCalledWith(1, 0, 512)
  expect(reader.read).toHaveBeenNthCalledWith(2, 1, 512)
})
