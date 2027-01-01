/** Front-hall contract tools (`dragon_report`, `dragon_inbox`, `dragon_decide`, `dragon_command`) and their ticket/workspace helpers. */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { z } from 'zod'
import { CONTRACT_KINDS, CONTRACT_VERDICTS, contractAttentionId, contractOf, contractWake, key, type ContractEnvelope, type ContractResolution, type ContractVerdict, type Ticket, type Trigger } from '../../core/index.ts'
import { reviewSessionId } from '../../executor/dsh.ts'
import { WorktreeNameSchema } from '../assessment.ts'
import { workspaceFolder } from '../execution-environment.ts'
import { fail, tool, type Tool } from './tool.ts'
import type { MainToolsHost } from './main.ts'

/**
 * `dragon_report`: the orchestrator's only legal way up to the front hall (架构卷宗 §2.2). It writes one contract
 * envelope, idempotent by `dedupe_key`, then wakes the front hall with a minimal signature (contract id, kind, one-line
 * summary) through the `front` seam — never the outbox or a Source's channel. Built for the main Session alone.
 */
export function dragonReportTool(host: MainToolsHost, agent: Agent): Tool {
  return tool({
    name: 'dragon_report',
    description: 'Report one matter to the front hall as a tracked contract, once per dedupe_key. Use it for anything beyond your authority, never a plain-text question nobody receives.',
    schema: z.object({
      kind: z.enum(CONTRACT_KINDS).describe('attention, followup_tail, new_ticket_proposal, rsi_review, notice: what the matter is.'),
      dedupe_key: z.string().trim().min(1).max(200).describe('Idempotency key: the same matter keeps one contract and wakes nobody twice.'),
      summary: z.string().trim().min(1).max(500).describe('One sentence: what needs deciding.'),
      facts: z.string().trim().min(1).max(8000).describe('First-hand evidence: file:line, command output, ticket ids. No whole logs.'),
      source_ticket_id: z.string().min(1).max(200).optional().describe('The ticket it came from.'),
      options: z.array(z.string().trim().min(1).max(500)).max(10).optional().describe('Choices, one line each.'),
      proposed_spec_path: z.string().min(1).max(1000).optional().describe('A draft or report on disk.'),
    }).strict(),
    execute: async args => {
      if (agent.id !== host.masterId) throw new Error('dragon_report belongs to the orchestrator main Session')
      const contract: ContractEnvelope = contractOf({ dedupeKey: args.dedupe_key, kind: args.kind, summary: args.summary, facts: args.facts,
        ...args.source_ticket_id ? { sourceTicketId: args.source_ticket_id } : {},
        ...args.options?.length ? { options: args.options } : {},
        ...args.proposed_spec_path ? { proposedSpecPath: args.proposed_spec_path } : {} }, new Date().toISOString())
      const saved = host.contracts.save(contract)
      // 同一件事只打扰前厅一次：已有的契约原样返回它的 id 与状态，不再投唤醒。
      if (!saved.created) return { contract_id: saved.contract.id, kind: saved.contract.kind, status: saved.contract.status,
        reported: false, delivery: 'none', note: 'the same dedupe_key already reported this contract: nothing was written or woken again' }
      // 极简唤醒签：只有契约号、类型与一句话摘要。前厅按契约号自己取详情，绝不倒工程日志。
      const delivery = host.front(`contract:${saved.contract.id}`, contractWake(saved.contract))
      return { contract_id: saved.contract.id, kind: saved.contract.kind, status: saved.contract.status, reported: true,
        delivery: delivery.channel, ...delivery.channel === 'front' ? { front_session: delivery.sessionId }
          : { note: 'no front-hall conversation is configured: the wake went to the main Session relay' } }
    },
  })
}

/**
 * `dragon_inbox`: the front hall reads the contract ledger, newest first, with every stored field of each contract
 * (facts, options, draft path, resolution). Strictly read-only: it migrates nothing, decides nothing and wakes nobody.
 */
export function dragonInboxTool(host: MainToolsHost): Tool {
  return tool({
    name: 'dragon_inbox',
    description: 'Read the contract ledger, newest first: what the orchestrator reported and what still waits for you, with facts, options, draft paths and resolutions. Read-only; settle one with dragon_decide.',
    schema: z.object({
      status: z.enum(['open', 'awaiting_owner', 'all']).default('open')
        .describe('open (default): waiting for your decision; awaiting_owner: you parked it for the owner; all: every contract.'),
      limit: z.number().int().min(1).max(100).default(20).describe('How many contracts to return at most.'),
    }).strict(),
    execute: async args => {
      const contracts = args.status === 'all' ? host.contracts.list({ limit: args.limit })
        : host.contracts.list({ status: args.status, limit: args.limit })
      return { status: args.status, count: contracts.length, contracts }
    },
  })
}

/** The resolution a decision records on its contract: the verdict, the instruction, and what the backend opened or woke. */
function contractResolution(args: { verdict: ContractVerdict; instruction: string; specPath?: string; ownerApproved?: boolean },
  resultTicketId?: string): ContractResolution {
  return { verdict: args.verdict, instruction: args.instruction, ...args.specPath ? { specPath: args.specPath } : {},
    ...args.ownerApproved === undefined ? {} : { ownerApproved: args.ownerApproved }, ...resultTicketId ? { resultTicketId } : {} }
}

/** The ticket a contract decides: the one named, else its source; refused when neither is a real ticket. */
function contractTicket(host: MainToolsHost, contract: ContractEnvelope, ticketId?: string): Ticket {
  const id = ticketId ?? contract.sourceTicketId
  if (!id) fail('INVALID_ARGUMENT', `Contract ${contract.id} names no ticket`, 'Pass ticket_id: the existing ticket this contract decides; the contract itself names no source ticket.')
  const ticket = host.store.tickets.get(id)
  if (!ticket) fail('UNKNOWN_TARGET', `No ticket ${id}`, 'Pass an existing ticket id, or read the contract again with dragon_inbox.')
  return ticket
}

/** The number of the Session's open turn, from its events; undefined when no turn is open. */
function openTurnOf(agent: Agent): number | undefined {
  const events = agent.session.snapshotEvents() as readonly { type?: string; data?: unknown }[]
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]
    if (event?.type === 'turn/end') return undefined
    if (event?.type === 'turn/start') {
      const turn = (event.data as { turn?: unknown } | undefined)?.turn
      return typeof turn === 'number' ? turn : undefined
    }
  }
  return undefined
}

/**
 * Validates an attention contract against the ticket's current question, records an obsolete contract as expired /
 * superseded, clears the question, and returns the open turn whose final assistant reply will be bound to it.
 * A human message is not required: the front hall's accounting is mostly done by its own non-human replies, and a
 * turn that does contain human speech still binds only its assistant reply, not the human trigger.
 */
function settleAttentionContract(host: MainToolsHost, contract: ContractEnvelope, agent: Agent): { attentionId: string; ticketId: string; turn: number } {
  const attentionId = contractAttentionId(contract)
  const ticket = contract.sourceTicketId ? host.store.tickets.get(contract.sourceTicketId) : undefined
  if (!ticket || !attentionId || ticket.attention?.id !== attentionId) {
    const status: 'expired' | 'superseded' = !ticket || ticket.ended || ticket.revoked || !ticket.attention ? 'expired' : 'superseded'
    if (contract.status === 'open' || contract.status === 'awaiting_owner') {
      try { host.contracts.update(contract.id, { status }) } catch { /* another pass settled it first */ }
    }
    fail('WRONG_STATE', `Contract ${contract.id} no longer matches ${ticket?.id ?? 'its ticket'}'s current attention`,
      'The question was already answered, replaced, or the ticket ended. Read dragon_inbox again; do not wake a stale question.')
  }
  const turn = openTurnOf(agent)
  if (turn === undefined) {
    fail('WRONG_STATE', `Contract ${contract.id} has no open Session turn to bind its assistant reply`,
      'Call dragon_decide inside the front hall turn that answers the question; its final assistant reply is bound when that turn ends.')
  }
  host.quietly(() => host.engine.settleAttention(ticket.id, attentionId))
  return { attentionId, ticketId: ticket.id, turn }
}

/**
 * Writes a contract's instruction onto its ticket and wakes that ticket's review layer (or the worker when it has no
 * review Session). Authorizing supersedes any question or attention the ticket carried (Tickets.authorize clears it);
 * a non-attention contract raises no new attention, and an attention contract was already cleared by
 * `settleAttentionContract` before this call. No human anchor is attached: the reply bound to that question is the
 * non-human assistant reply finalized at turn/end.
 */
function wakeContractTicket(host: MainToolsHost, ticket: Ticket, instruction: string): Ticket {
  const toReview = !!host.context.agents.get(reviewSessionId(ticket.id) as SessionId)
  const woken = host.quietly(() => host.engine.authorizeTicket(ticket.id, instruction, undefined, toReview))
  host.requestPass()
  return woken
}

/**
 * The folder a contract ticket falls into when nothing else says where it belongs: the maintenance workspace. It is the
 * hard floor of the derivation below — a contract ticket never lands in the ticket root itself, which is what once left
 * `contract-*` folders scattered over the ticket root's parent directory (2026-12-24, 工单 7f143223).
 */
const CONTRACT_FLOOR_WORKSPACE = 'maintenance'

/**
 * A path as its segments, with `/` and `\` alike, without empty / `.` / `..` segments, and with a lower-cased Windows drive
 * letter. Case is kept for the segments themselves, which become a folder name; `undefined` when `..` walks out of the root.
 */
function pathSegments(value: string): { drive?: string; absolute: boolean; segments: string[] } | undefined {
  const flat = value.trim().replace(/\\/g, '/')
  const drive = /^[A-Za-z]:/.exec(flat)
  const segments: string[] = []
  for (const segment of flat.slice(drive ? 2 : 0).split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') { if (!segments.length) return undefined; segments.pop(); continue }
    segments.push(segment)
  }
  return { ...drive ? { drive: drive[0]!.toLowerCase() } : {}, absolute: !!drive || flat.startsWith('/'), segments }
}

/**
 * The first folder under `root` that holds `path`, or `undefined` when `path` is not inside `root` or is `root` itself.
 * The prefix only counts at a segment boundary, so `D:\work2` is not inside `D:\work`; a path
 * with a drive letter is compared without case, as Windows does.
 */
function firstFolderUnder(root: string, path: string): string | undefined {
  const base = pathSegments(root), target = pathSegments(path)
  if (!base || !target || !target.absolute || base.drive !== target.drive) return undefined
  if (target.segments.length <= base.segments.length) return undefined
  const same = base.segments.every((segment, index) => base.drive === undefined
    ? segment === target.segments[index]
    : segment.toLowerCase() === target.segments[index]!.toLowerCase())
  return same ? target.segments[base.segments.length] : undefined
}

/** What `handDown` may know about where a task belongs: the front hall's word, the ticket it came from, its dossier. */
interface ContractPlacement {
  /** The folder under the ticket root the front hall named, relative to it. */
  workspace?: string
  /** The ticket a contract is about: its folder is inherited when it already sits under the root. */
  sourceTicketId?: string
  /** The authoritative dossier: the folder under the root that holds it is taken as the ticket's own. */
  specPath?: string
}

/**
 * Where a contract ticket goes, in order (卷宗 §二.2): the folder the front hall named; else the one-level folder under the
 * ticket root that holds the source ticket's directory; else the one that holds the dossier; else `maintenance`. Every
 * answer is a folder `workspaceFolder` accepts, and the last one is never empty: a contract ticket never lands in the
 * ticket root itself. The root is `executor.directory`; while it is empty nothing can be read off a path, so those two
 * inheritance steps are skipped rather than guessed.
 */
function contractWorkspace(host: MainToolsHost, placement: ContractPlacement): string {
  const named = workspaceFolder(placement.workspace)
  if (named) return named
  const root = host.store.settings().executor.directory?.trim() ?? ''
  if (root) {
    const source = placement.sourceTicketId ? host.store.tickets.get(placement.sourceTicketId) : undefined
    const inherited = workspaceFolder(source?.execution?.directory ? firstFolderUnder(root, source.execution.directory) : undefined)
    if (inherited) return inherited
    const dossier = workspaceFolder(placement.specPath ? firstFolderUnder(root, placement.specPath) : undefined)
    if (dossier) return dossier
  }
  return CONTRACT_FLOOR_WORKSPACE
}

/** One task handed down by the front hall, as the shared `handDown` path takes it. */
interface HandDown {
  /** The Thread the internal Trigger lives on: a contract's own id, or a command's derived one. */
  thread: string
  /** First line of the Trigger text, naming where the task came from. */
  lead: string
  title: string
  instruction: string
  specPath?: string
  /** Trigger meta beyond the contract wiring: contract_id, or a command's kind / priority / owner_approved. */
  meta: Record<string, unknown>
  reason: string
  acknowledgement: string
  /** The ticket's worktree name (kebab-case English, at most 32 characters). */
  name: string
  /** Where the front hall said the work belongs, and what the placement may be read from (see {@link contractWorkspace}). */
  placement?: ContractPlacement
  facts: (trigger: Trigger) => string
}

/**
 * Hands one task down through the normal pipeline (卷宗 §2.3): an internal Trigger of source `contract` enters
 * `Passes.receive` like any Source's event, and the accept is decided here, so the ordinary ticket exists before the
 * tool returns. Its Mandate basis is the contract's own (`via: 'contract'`), never maintenance, and its scope keeps the
 * authoritative dossier path readable by the worker. The workspace folder is derived here, never left out: an accept
 * without one puts the ticket in the ticket root itself (2026-12-24, 工单 7f143223). This is the only such path:
 * `dragon_decide`'s open_ticket and `dragon_command` both call it.
 */
function handDown(host: MainToolsHost, task: HandDown): Ticket {
  const at = new Date().toISOString()
  const trigger: Trigger = {
    id: key('trigger', 'contract', task.thread, task.instruction, at),
    source: 'contract',
    threads: [{ source: 'contract', id: task.thread }],
    actor: { source: 'contract', id: 'front' },
    human: false,
    at,
    text: [task.lead, `指令：${task.instruction}`,
      ...task.specPath ? [`权威卷宗：${task.specPath}（以此为准，不要另猜）`] : []].join('\n'),
    meta: { kind: 'contract', ...task.meta },
  }
  host.receive(trigger)
  const scope = `${task.instruction}${task.specPath ? `\n\n权威卷宗（以此为准）：${task.specPath}` : ''}`
  const workspace = contractWorkspace(host, { ...task.placement ?? {}, ...task.specPath ? { specPath: task.specPath } : {} })
  const decision = host.quietly(() => host.engine.decide(trigger.id, { kind: 'accept', title: task.title.slice(0, 200), scope,
    reason: task.reason, acknowledgement: task.acknowledgement, name: task.name, workspace, facts: task.facts(trigger) }))
  if (!decision.ticketId) fail('TOOL_FAILED', `${task.title} was decided ${decision.kind} without a ticket`,
    'Read the decision reason, then hand the task down again with clearer words.')
  host.requestPass()
  return host.store.tickets.get(decision.ticketId)!
}

/**
 * Opens the ordinary ticket a contract decides, through the shared {@link handDown} path. The folder under the ticket
 * root comes from the front hall's `workspace`, else from the ticket the contract is about, else from its dossier (see
 * {@link contractWorkspace}); `name` replaces the default `contract-*` short name.
 */
function openContractTicket(host: MainToolsHost, contract: ContractEnvelope,
  args: { instruction: string; specPath?: string; title?: string; workspace?: string; name?: string }): Ticket {
  return handDown(host, {
    thread: contract.id,
    lead: `契约交办 ${contract.id}：${args.title ?? contract.summary}`,
    title: args.title ?? contract.summary,
    instruction: args.instruction,
    ...args.specPath ? { specPath: args.specPath } : {},
    meta: { contract_id: contract.id, ...args.specPath ? { spec_path: args.specPath } : {} },
    reason: '前厅的契约裁决：按契约开单',
    acknowledgement: '收到，按契约开单。',
    name: args.name ?? `contract-${contract.id.slice(0, 8)}`,
    placement: { ...args.workspace ? { workspace: args.workspace } : {},
      ...contract.sourceTicketId ? { sourceTicketId: contract.sourceTicketId } : {} },
    facts: trigger => `契约 ${contract.id} → trigger:${trigger.id} → 一致${args.specPath ? `；卷宗 ${args.specPath}` : ''}`,
  })
}

/**
 * `dragon_decide`: the front hall settles one contract. The verdict decides the backend action: open an ordinary
 * ticket with its dossier path, wake the ticket a contract is about, write an RSI assessment verdict, park it for the
 * owner, or close it. Every settled contract records its resolution and becomes answered through `store.contracts.update`.
 */
export function dragonDecideTool(host: MainToolsHost, agent: Agent): Tool {
  return tool({
    name: 'dragon_decide',
    description: 'Settle one contract from dragon_inbox. The verdict runs the backend action itself: open_ticket opens an ordinary ticket from spec_path + instruction, authorize_ticket (or any verdict on an attention contract) wakes that ticket\'s review layer, approve/reject writes an RSI assessment verdict, hold/defer/close only records the decision. await_owner parks it instead. Settling an attention contract clears that attention; when its turn ends, the final non-human assistant reply Trigger is bound to the contract (resolution.replyTriggerId). No human message is required, and a human message never becomes the bound trigger.',
    schema: z.object({
      contract_id: z.string().min(1).describe('The contract id from dragon_inbox.'),
      verdict: z.enum(CONTRACT_VERDICTS).describe('open_ticket, authorize_ticket, approve, reject, hold, defer or close.'),
      instruction: z.string().trim().min(1).max(20000).describe('What the orchestrator should do, in the words the worker works from.'),
      spec_path: z.string().trim().min(1).max(1000).optional().describe('The authoritative dossier path for open_ticket: it stays readable in the ticket\'s Mandate and the Trigger meta.'),
      workspace: z.string().trim().max(120).optional().describe('open_ticket: the folder under the ticket root this work belongs to, relative to it; it is checked as a plain relative path (no drive, no ..) and created when missing. Omitted or invalid, the folder is derived from the ticket the contract is about or from the dossier, and never left as the ticket root itself.'),
      worktree_name: WorktreeNameSchema.optional().describe('open_ticket: the ticket\'s short name, replacing the default contract-* one; also its directory name.'),
      ticket_id: z.string().min(1).optional().describe('The ticket this decides, when it is not the contract\'s sourceTicketId.'),
      owner_approved: z.boolean().optional().describe('The owner approved this in person. Recorded in the resolution; it is not an anchor and never stands in for a person\'s message.'),
      await_owner: z.boolean().optional().describe('Park the contract as awaiting_owner instead of deciding it: nothing runs until the owner answers.'),
    }).strict(),
    execute: async args => {
      const contract = host.contracts.get(args.contract_id)
      if (!contract) fail('UNKNOWN_TARGET', `No contract ${args.contract_id}`, 'List the current ids with dragon_inbox.')
      const closed = contract.status === 'answered' || contract.status === 'expired' || contract.status === 'superseded'
      const closedReason = contract.status === 'answered' ? `Contract ${contract.id} was already answered`
        : `Contract ${contract.id} was already settled (${contract.status})`
      const closedHelp = contract.status === 'answered'
        ? 'Read its resolution with dragon_inbox; report a new matter with dragon_report instead of deciding it twice.'
        : 'Its source matter was already consumed by the ticket pipeline; read dragon_inbox and do not act on a stale contract.'
      if (args.await_owner) {
        if (closed) fail('WRONG_STATE', closedReason, 'Read dragon_inbox; a settled contract is not parked again.')
        const parked = host.contracts.update(contract.id, { status: 'awaiting_owner' })!
        return { contract_id: parked.id, status: parked.status, executed: false,
          note: 'parked for the owner: nothing ran; call dragon_decide again without await_owner once the owner decides' }
      }
      if (closed) fail('WRONG_STATE', closedReason, closedHelp)
      if (contract.kind === 'attention' && args.ticket_id && args.ticket_id !== contract.sourceTicketId) {
        fail('INVALID_ARGUMENT', `Contract ${contract.id} is about ticket ${contract.sourceTicketId}; ticket_id cannot retarget an attention`,
          `Omit ticket_id: an attention contract always decides its own ticket (${contract.sourceTicketId}).`)
      }
      // Settle an attention's exact question before hold/open_ticket/authorize alike, so no verdict leaves the old
      // question mounted. The non-human assistant reply is bound when this turn ends.
      const attention = contract.kind === 'attention' ? settleAttentionContract(host, contract, agent) : undefined
      // A rollback proposal opens one `rsi-rollback:<parentId>` contract; its verdict settles the proposal itself.
      const rollbackProposalId = contract.dedupeKey.startsWith('rsi-rollback:')
        ? `rollback:${contract.dedupeKey.slice('rsi-rollback:'.length)}` : undefined
      const bindRollback = (ticketId: string): Record<string, unknown> => {
        if (!rollbackProposalId) return {}
        const bound = host.maintenance.bindTicket(rollbackProposalId, ticketId)
        return bound ? { rollback_proposal_id: rollbackProposalId, rollback_status: bound.status } : {}
      }
      let resultTicketId: string | undefined
      let result: Record<string, unknown> = {}
      let executed = false
      if (args.verdict === 'hold' || args.verdict === 'defer' || args.verdict === 'close') {
        result = { settled: args.verdict }
      } else if (args.verdict === 'open_ticket') {
        const ticket = openContractTicket(host, contract, { instruction: args.instruction, specPath: args.spec_path, title: contract.summary,
          workspace: args.workspace, name: args.worktree_name })
        resultTicketId = ticket.id
        executed = true
        result = { ticket_id: ticket.id, title: ticket.title, mandate: ticket.mandate.scope, ...bindRollback(ticket.id) }
      } else if (contract.kind === 'attention') {
        const ticket = contractTicket(host, contract, contract.sourceTicketId)
        const woken = wakeContractTicket(host, ticket, args.instruction)
        resultTicketId = woken.id
        executed = true
        result = { ticket_id: woken.id, ended: woken.ended?.outcome ?? null, resumed: !woken.ended }
      } else if (args.verdict === 'authorize_ticket') {
        const ticket = contractTicket(host, contract, args.ticket_id)
        const woken = wakeContractTicket(host, ticket, args.instruction)
        resultTicketId = woken.id
        executed = true
        result = { ticket_id: woken.id, ended: woken.ended?.outcome ?? null, resumed: !woken.ended }
      } else if (args.verdict === 'approve' || args.verdict === 'reject') {
        const assessmentId = contract.assessmentId
        if (!assessmentId) {
          if (contract.kind === 'followup_tail' && args.verdict === 'approve') {
            // 被链深闸住的那一层：approve 就是把 instruction 作为 purpose=followup 的话发回来源会话（复用 Engine.reply 的门禁）。
            // 若来源会话本身就是前厅主会话且契约总线已送达同一事项，reply 会被硬闸拦成 contractBusDuplicate（不重复投递）。
            const ticket = contractTicket(host, contract, args.ticket_id)
            const reply = host.quietly(() => host.engine.reply({ purpose: 'followup', ticketId: ticket.id, text: args.instruction }))
            const receipt = host.store.receipts.get(reply.id)
            const blocked = (receipt?.dropped?.reason ?? reply.reason) === 'contractBusDuplicate'
            executed = !blocked
            result = { ticket_id: ticket.id, reply_id: reply.id, reply_status: receipt?.status ?? reply.status,
              ...(blocked ? { blocked: 'contract_bus_duplicate', message: '来源会话是前厅主会话且该 followup_tail 契约已由契约总线直达前厅信箱，未重复投递纯文本。' } : {}) }
          } else if (args.verdict === 'reject') {
            result = { settled: 'reject' }
            if (rollbackProposalId) {
              const dismissed = host.maintenance.dismiss(rollbackProposalId, 'contract_rejected')
              if (dismissed) result = { ...result, rollback_proposal_id: rollbackProposalId, rollback_status: dismissed.status }
            }
          } else {
            const ticket = openContractTicket(host, contract, { instruction: args.instruction, specPath: args.spec_path, title: contract.summary,
              workspace: args.workspace, name: args.worktree_name })
            resultTicketId = ticket.id
            executed = true
            result = { ticket_id: ticket.id, title: ticket.title, mandate: ticket.mandate.scope, ...bindRollback(ticket.id) }
          }
        } else {
          // The anchor says where the verdict came from; the contract id is honest, a person's message id would be invented.
          const assessment = host.maintenance.reviewAssessment(assessmentId, { verdict: args.verdict === 'approve' ? 'approved' : 'rejected',
            anchor: `contract:${contract.id}`, ...args.instruction ? { constraints: args.instruction } : {} })
          if (!assessment) fail('WRONG_STATE', `RSI assessment ${assessmentId} is not awaiting review`, 'Check its state on the maintenance page; the contract still records your decision if you use hold or close.')
          executed = true
          result = { assessment_id: assessmentId, assessment_status: assessment.status }
        }
      } else {
        fail('INVALID_ARGUMENT', `${args.verdict} does not apply to a ${contract.kind} contract`, 'Use one of approve, reject, open_ticket, authorize_ticket, hold, defer or close.')
      }
      const resolution = contractResolution({ verdict: args.verdict, instruction: args.instruction, specPath: args.spec_path,
        ownerApproved: args.owner_approved }, resultTicketId)
      const answered = host.contracts.update(contract.id, { status: 'answered', resolution })!
      if (attention) {
        host.deferAttentionReply({ sessionId: agent.id, turn: attention.turn, contractId: contract.id,
          ticketId: attention.ticketId, attentionId: attention.attentionId })
      }
      return { contract_id: answered.id, status: answered.status, executed, resolution: answered.resolution, ...result }
    },
  })
}

/**
 * `dragon_command`: the front hall sends one precise task down without a contract: a titled mandate with an optional
 * authoritative dossier path opens an ordinary ticket through the same internal Trigger as `dragon_decide`'s
 * open_ticket, or an instruction is delivered to an existing ticket instead.
 */
export function dragonCommandTool(host: MainToolsHost): Tool {
  return tool({
    name: 'dragon_command',
    description: 'Send one precise task down: an ordinary ticket from a title and mandate (spec_path stays readable in its Mandate), or, with target_ticket_id, an instruction delivered to that existing ticket. It wakes the ticket\'s review layer when it has one.',
    schema: z.object({
      title: z.string().trim().min(1).max(200).describe('A short label for the ticket.'),
      mandate: z.string().trim().min(1).max(20000).describe('What to do, in the words the worker works from.'),
      spec_path: z.string().trim().min(1).max(1000).optional().describe('The authoritative dossier path, recorded in the Trigger meta and the ticket Mandate.'),
      workspace: z.string().trim().max(120).optional().describe('The folder under the ticket root this work belongs to, relative to it; it is checked as a plain relative path (no drive, no ..) and created when missing. Omitted or invalid, the folder is derived from spec_path and never left as the ticket root itself.'),
      worktree_name: WorktreeNameSchema.optional().describe('The ticket\'s short name, replacing the default contract-* one; also its directory name.'),
      priority: z.enum(['normal', 'high']).optional().describe('Recorded with the Trigger; it grants nothing by itself.'),
      owner_approved: z.boolean().optional().describe('The owner approved this in person; recorded with the Trigger, never an anchor.'),
      target_ticket_id: z.string().min(1).optional().describe('Deliver to this existing ticket instead of opening one.'),
    }).strict(),
    execute: async args => {
      if (args.target_ticket_id) {
        const ticket = host.store.tickets.get(args.target_ticket_id)
        if (!ticket) fail('UNKNOWN_TARGET', `No ticket ${args.target_ticket_id}`, 'Drop target_ticket_id to open a new ticket, or pass an existing id.')
        const instruction = `${args.mandate}${args.spec_path ? `\n\n权威卷宗（以此为准）：${args.spec_path}` : ''}`
        const woken = wakeContractTicket(host, ticket, instruction)
        return { ticket_id: woken.id, delivered_to: ticket.id, ended: woken.ended?.outcome ?? null, resumed: !woken.ended,
          ...args.priority ? { priority: args.priority } : {}, ...args.owner_approved ? { owner_approved: true } : {} }
      }
      const ticket = handDown(host, {
        thread: `command:${key(args.title, args.mandate).slice(0, 24)}`,
        lead: `前厅交办：${args.title}`,
        title: args.title,
        instruction: args.mandate,
        ...args.spec_path ? { specPath: args.spec_path } : {},
        meta: { kind: 'contract_command', ...args.spec_path ? { spec_path: args.spec_path } : {},
          ...args.priority ? { priority: args.priority } : {}, ...args.owner_approved ? { owner_approved: true } : {} },
        reason: '前厅 dragon_command 交办',
        acknowledgement: '收到，按前厅交办开单。',
        name: args.worktree_name ?? `contract-${key(args.title, args.mandate).slice(0, 8)}`,
        placement: { ...args.workspace ? { workspace: args.workspace } : {} },
        facts: trigger => `前厅 dragon_command → trigger:${trigger.id} → 一致${args.spec_path ? `；卷宗 ${args.spec_path}` : ''}`,
      })
      return { ticket_id: ticket.id, title: ticket.title, mandate: ticket.mandate.scope, ...args.priority ? { priority: args.priority } : {} }
    },
  })
}
