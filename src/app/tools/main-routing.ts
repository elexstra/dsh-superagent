/** `orchestrator_route`: routing-item schemas, per-field checks and the Engine commands for the main Session. */
import { z } from 'zod'
import { IM_WORDS, NOTE_WORDS, wordCount } from '../../infra/text.ts'
import { RoutedSplitSchema, SplitRequestsSchema, WorktreeNameSchema } from '../assessment.ts'
import { UserError, reasonText, type Decision, type DecisionKind } from '../../core/index.ts'
import { ticketCard } from '../cards.ts'
import { AcknowledgementSchema, tool, type Tool } from './tool.ts'
import type { MainToolsHost } from './main.ts'

const RoutingNoteSchema = z.string().trim()
  .refine(text => wordCount(text) <= NOTE_WORDS, `Routing note must not exceed ${NOTE_WORDS} words (Chinese uses word segmentation). Shorten it; do not split it across deliveries.`)
  .describe(`Optional routing background or explicit human constraint, at most ${NOTE_WORDS} words. Never add implementation instructions or replace the original source.`)

const fromDecision = (decision: Decision) => ({ decision: decision.kind, reason: reasonText(decision.reason), ticketId: decision.ticketId,
  ...(decision.ticketIds?.length ? { ticketIds: decision.ticketIds } : {}) })
/**
 * One routing decision of `orchestrator_route`. The schema holds only its shape: each kind's fields are checked as its item
 * runs (`FIELDS`), so an item that lacks one, or whose value breaks a limit, is refused alone.
 */
const RouteItemSchema = z.object({
  kind: z.enum(['accept', 'attach', 'ignore', 'stop']).describe('accept (opens a ticket), attach (to an existing ticket), ignore or stop: what to do with the trigger; the other keys are read by kind.'),
  trigger_id: z.string().describe('The candidate card\'s trigger_id; deciding it decides its batch.'),
  ticket_id: z.string().nullish().describe('attach and stop: the ticket.'),
  title: z.string().nullish().describe('accept: a short label of at most 200 characters describing the original request; no added requirements or implementation advice.'),
  worktree_name: z.string().nullish().describe(`accept: ${WorktreeNameSchema.description ?? ''}`),
  workspace: z.string().nullish().describe('accept: the folder under the ticket root this work belongs to, relative to it; your prompt\'s Workspaces section says which one to give. Created when missing.'),
  split: RoutedSplitSchema.describe(`accept: ${SplitRequestsSchema.description ?? ''} Each entry is { title, scope, worktree_name, workspace? }: scope goes on the entry, never on the route item.`),
  acknowledgement: z.string().nullish().describe(`accept: one brief sentence of at most ${IM_WORDS} words naming the concrete change and intended result in the source language. It is posted as a reply to the original source on acceptance, so do not quote the source; quote an earlier proposal briefly only when the trigger merely confirms it and the sentence does not already state it. No generic I will handle it.`),
  facts: z.string().nullish().describe('accept: the fact check the ticket\'s scope rests on, at most 700 characters, one claim per line as 断言 → 来源 → 结论. A source is primary: file:路径:行, cmd:命令及实际输出, ticket:id, trigger:id or a URL; 结论 is 一致, 不符 or 未核. A summary, relay, notice or a report\'s paraphrase is no source, and a claim no primary source confirms stays out of the scope. Write 无事实断言（纯指令） when the message only instructs.'),
  note: z.string().nullish().describe(`accept and attach: ${RoutingNoteSchema.description ?? ''}`),
  reason: z.string().nullish().describe('ignore and stop: why, at most 500 characters; an ignore needs it.'),
}).strict().describe('One routing item. Only these keys are accepted: kind, trigger_id, ticket_id, title, worktree_name, workspace, split, acknowledgement, facts, note, reason. A top-level scope or type is refused: scope belongs in an accept\'s split entries.')
type RouteItem = z.infer<typeof RouteItemSchema>
type Kind = RouteItem['kind']
type Field = Exclude<keyof RouteItem, 'kind' | 'trigger_id'>
/** Each field's check, the kinds whose items read it and those that need it; an item of another kind leaves it unread. */
const FIELDS: Record<Field, { check: z.ZodType; reads: readonly Kind[]; needs: readonly Kind[] }> = {
  ticket_id: { check: z.string(), reads: ['attach', 'stop'], needs: ['attach', 'stop'] },
  title: { check: z.string().max(200), reads: ['accept'], needs: ['accept'] },
  worktree_name: { check: WorktreeNameSchema, reads: ['accept'], needs: ['accept'] },
  workspace: { check: z.string().max(120), reads: ['accept'], needs: [] },
  split: { check: SplitRequestsSchema, reads: ['accept'], needs: [] },
  acknowledgement: { check: AcknowledgementSchema, reads: ['accept'], needs: ['accept'] },
  facts: { check: z.string().min(1).max(700), reads: ['accept'], needs: ['accept'] },
  note: { check: RoutingNoteSchema, reads: ['accept', 'attach'], needs: [] },
  reason: { check: z.string().max(500), reads: ['ignore', 'stop'], needs: ['ignore'] },
}
/** Whether a field's value counts as left out: only text can be blank, while an empty split is a shape to refuse. */
const blank = (value: unknown): boolean => value === undefined || value === null
  || (typeof value === 'string' && value.trim() === '')
/** Why an item cannot run: a field its kind needs is missing, or one it reads breaks its limit. */
function invalid(item: RouteItem): string | undefined {
  for (const [field, { check, reads, needs }] of Object.entries(FIELDS) as [Field, typeof FIELDS[Field]][]) {
    const value = item[field]
    if (!reads.includes(item.kind)) continue
    if (blank(value)) {
      if (needs.includes(item.kind)) return `${item.kind} needs ${field}`
      continue
    }
    const checked = check.safeParse(value)
    if (!checked.success) {
      const issue = checked.error.issues[0]
      // A field checked by a nested shape names the part that broke, such as split.0.worktree_name.
      const where = issue?.path.length ? `${field}.${issue.path.join('.')}` : field
      return `${where}: ${issue?.message ?? 'invalid'}`
    }
  }
  return undefined
}
type Routed = { decision?: DecisionKind; reason: string; ticketId?: string | undefined; ticketIds?: readonly string[]; triggerIds?: readonly string[] }
/**
 * Carry out one routing decision as its Engine command, in a transaction of its own. `decided` holds the Triggers that this
 * call's earlier items decided, with their batches.
 */
function route(host: MainToolsHost, item: RouteItem, decided: ReadonlyMap<string, string>): Routed | { refused: string } {
  const note = item.note ? { note: item.note } : {}
  // A Trigger an earlier item decided went with that item's Decision, also as a member of its batch.
  // A stop of it for another ticket is the Engine's to judge.
  const earlier = decided.get(item.trigger_id)
  if (earlier && item.kind === 'ignore') return { refused: `Decided in this call with ${earlier}, whose Decision took its batch` }
  switch (item.kind) {
    case 'accept': {
      const before = host.store.triggers.disposition(item.trigger_id)?.decisionId
      // Each entry of `split` opens its own ticket from this same message; the first repeats the accept's title and scope,
      // which the decision's mandate records. `invalid()` already held it to `SplitRequestsSchema`.
      const split = item.split ? SplitRequestsSchema.parse(item.split).map(part => ({ title: part.title, scope: part.scope,
        name: part.worktree_name, ...(part.workspace ? { workspace: part.workspace } : {}) })) : undefined
      const decision = host.engine.decide(item.trigger_id, { kind: 'accept', title: item.title!, scope: split?.[0]?.scope ?? item.title!,
        reason: { code: 'explicitRouted' }, acknowledgement: item.acknowledgement!, name: item.worktree_name!, facts: item.facts!,
        ...(item.workspace ? { workspace: item.workspace } : {}), ...(split ? { split } : {}), ...note })
      // A Decision that created no ticket is the item's refusal; one that existed before keeps what it was accepted with.
      if (decision.kind !== 'accept' || !decision.ticketId) return { refused: `Ticket was not created: ${reasonText(decision.reason)}` }
      if (decision.id === before) {
        return { decision: 'accept', reason: `Already accepted as ${decision.ticketId}; title and acknowledgement unchanged`, ticketId: decision.ticketId,
          ...(decision.ticketIds?.length ? { ticketIds: decision.ticketIds } : {}) }
      }
      return { ...fromDecision(decision), triggerIds: decision.triggerIds }
    }
    case 'attach': {
      const ticket = host.quietly(() => host.engine.attach(item.ticket_id!, item.trigger_id, item.note ?? undefined))
      return { reason: 'Attached: the ticket follows the trigger\'s thread and receives the trigger', ticketId: ticket.id }
    }
    // Through `engine.decide`, so only a person's message the gate admits with explicit strength stops a ticket.
    case 'stop': {
      const decision = host.engine.decide(item.trigger_id, { kind: 'stop', ticketId: item.ticket_id!, reason: item.reason || { code: 'humanStop' } })
      return { ...fromDecision(decision), triggerIds: decision.triggerIds }
    }
    case 'ignore': {
      const decision = host.engine.decide(item.trigger_id, { kind: 'ignore', reason: item.reason! })
      return { ...fromDecision(decision), triggerIds: decision.triggerIds }
    }
  }
}
/**
 * `orchestrator_route`: routing decisions for several triggers in one call, in order. Each runs as its own Engine command; one
 * that is refused, or fails, is answered so, and the others still run.
 */
export function routeTool(host: MainToolsHost): Tool {
  return tool({
    name: 'orchestrator_route',
    description: 'Route candidates in one call, one item per trigger_id: accept, attach, stop or ignore, as dispatch says. An accept of a message carrying several separate requests passes split, one entry per request, opening a ticket for each. Items run in order; a refusal leaves the others. Inferred candidates may be ignored here; accepting one goes through orchestrator_eval_decide.',
    schema: z.object({ decisions: z.array(RouteItemSchema).min(1).max(20).describe('One routing item per trigger_id, 1 to 20 items. Each item is one of accept, attach, ignore or stop and accepts only the keys its kind reads; top-level scope and type are refused (scope goes in split entries).') }).strict(),
    execute: async ({ decisions }) => {
      const decided = new Map<string, string>()
      const results = decisions.map(item => {
        const head = { trigger_id: item.trigger_id, kind: item.kind }
        const problem = invalid(item)
        if (problem) return { ...head, refused: problem }
        try {
          const result = route(host, item, decided)
          if ('refused' in result) return { ...head, ...result }
          for (const id of result.triggerIds ?? []) if (!decided.has(id)) decided.set(id, item.trigger_id)
          const ticket = result.ticketId ? host.store.tickets.get(result.ticketId) : undefined
          return { ...head, ...(result.decision ? { decision: result.decision } : {}), reason: result.reason,
            ...(result.ticketIds ? { ticketIds: result.ticketIds } : {}), ...(ticket ? { ticket: ticketCard(ticket, host.store.tickets.list()) } : {}) }
        } catch (error) {
          if (error instanceof UserError) return { ...head, refused: error.message }
          host.context.logger.warn('dsh-superagent could not route trigger %s: %s', item.trigger_id, String(error))
          return { ...head, refused: `Not recorded: ${error instanceof Error ? error.message : String(error)}; retry this item` }
        }
      })
      host.requestPass()
      return { results }
    },
  })
}
