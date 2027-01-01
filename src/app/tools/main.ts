/** Main Session tools for routing triggers, assessing candidates, sending replies, and updating settings and prompts. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { z } from 'zod'
import { REOPEN_LIMIT, REOPEN_REASONS, UserError, followupChain, followupOwners, key, unclaimedFollowups, type DecisionKind, type EngineForMainSession, type EngineForPeople, type ReceiveResult, type Trigger } from '../../core/index.ts'
import { IM_WORDS, wordCount } from '../../infra/text.ts'
import { AssessmentSchema, EvalReadSchema, type MasterAssessor } from '../assessment.ts'
import { reviewSessionId } from '../../executor/dsh.ts'
import { PromptConfigSchema, savePrompts, type Prompts } from '../prompts.ts'
import { readResource, resourceGrammar, type MainResourceHost, type ResourceHost } from '../resources.ts'
import type { Maintenance } from '../../maintenance/service.ts'
import type { Sessions } from '../sessions.ts'
import type { Settings } from '../settings.ts'
import type { Store } from '../store.ts'
import { fail, readTool, tool, type Tool } from './tool.ts'
import { dragonCommandTool, dragonDecideTool, dragonInboxTool, dragonReportTool } from './main-contracts.ts'
import { mainMaintenanceTools } from './main-maintenance.ts'
import { mainReviewTools } from './main-review.ts'
import { routeTool } from './main-routing.ts'
import { reviewSession, routed } from './main-shared.ts'

export interface MainToolsHost {
  readonly context: Context
  /** The orchestrator main Session's id: `dragon_report` is built for it alone, never for the front hall's speaking Session or a review layer. */
  readonly masterId: string
  readonly engine: Pick<EngineForMainSession, 'decide' | 'attach' | 'reply' | 'raiseAttention' | 'settleAttention' | 'requestStatus' | 'note' | 'authorizeTicket' | 'hold' | 'followupTicket' | 'closeFollowups' | 'reviewResult' | 'maintenanceTicket' | 'closeMaintenance' | 'verifyTicket' | 'closeTicket' | 'revokeTicket' | 'interruptTicket'> & EngineForPeople
  readonly store: Pick<Store, 'tickets' | 'triggers' | 'threads' | 'decisions' | 'atomic' | 'replyStatus' | 'settings' | 'receipts'>
  /** The contract ledger `dragon_report` writes and the front-hall decision tools read. */
  readonly contracts: Pick<Store, 'contracts'>['contracts']
  readonly prompts: Pick<Prompts, 'preview' | 'save'>
  readonly sessions: Pick<Sessions, 'status' | 'notify' | 'delivery' | 'modelRetry'>
  readonly settings: Pick<Settings, 'view' | 'block' | 'save' | 'pause' | 'sync'>
  readonly assessor: Pick<MasterAssessor, 'context' | 'read' | 'decide'>
  readonly resources: ResourceHost
  /** The maintenance service: the front hall's verdict on an RSI assessment is written back only through it, a rollback contract settles its proposal through it, and a repair request is re-checked against it before a ticket is opened. */
  readonly maintenance: Pick<Maintenance, 'reviewAssessment' | 'recheck' | 'dismiss' | 'bindTicket'>
  /**
   * Delivers one wake to the front hall: the Session source's reply conversation when configured, else the main
   * Session relay. It is the only way `dragon_report` speaks, never the outbox or a Source's own channel.
   */
  front(requestId: string, text: string): { channel: 'front'; sessionId: string } | { channel: 'relay' }
  /** Takes in one Trigger through the normal pipeline (`Passes.receive`), the same entry every Source uses. */
  receive(trigger: Trigger): ReceiveResult
  /** Schedules a pass to carry out work queued by an Engine command (such as an Eval or ticket resume). */
  requestPass(): void
  sendReplies(): Promise<void>
  /** Runs an Engine command initiated by the main Session without emitting self-notifications. */
  quietly<T>(run: () => T): T
  /**
   * Registers a settled attention contract for this Session turn. At `turn/end` the Runtime binds the turn's final
   * non-human assistant reply Trigger to it (`resolution.replyTriggerId`); no human message is required or used.
   */
  deferAttentionReply(binding: AttentionReplyRef): void
}
/** A settled attention contract waiting for its turn's non-human assistant reply Trigger. */
export interface AttentionReplyRef { sessionId: string; turn: number; contractId: string; ticketId: string; attentionId: string }

/** The three contract claws only the front hall gets (`Sessions` registers them in its top-level speaking scope). */
export function frontContractTools(host: MainToolsHost, agent: Agent): Tool[] {
  return [dragonInboxTool(host), dragonDecideTool(host, agent), dragonCommandTool(host)]
}
/** Builds the main Session's tools; `agent` scopes prompt preview resources to that Session. */
export function mainTools(host: MainToolsHost, agent: Agent): Tool[] {
  const resources: MainResourceHost = { ...host.resources, sessions: host.sessions, settings: host.settings }
  const master = agent.id === host.masterId
  // 顶层前厅：不是 orchestrator 主会话、不是 review、也没有父会话（子代理）。只有它拿三把契约爪（阶段二）。
  const frontHall = !master && !reviewSession(agent.id) && !agent.session?.header?.parentSession
  return [
    readTool('Read one page of a resource listed by resource, such as the ticket list or a ticket; follow next_offset and next_resource where a page names one.',
      resourceGrammar(false), (resource, offset, limit, signal) => readResource(resources, resource, offset, limit, undefined, signal)),
    routeTool(host),
    tool({
      name: 'orchestrator_ticket_retry',
      description: 'Start a new assignment on an explicit human request to retry a ticket whose worker reported failed or blocked or whose input was not delivered; the stalled one ends.',
      schema: z.object({ ticket_id: z.string().describe('The ticket whose worker reported failed or blocked, or whose input was not delivered.') }).strict(),
      execute: async args => routed(host, { reason: 'Started a new assignment', ticketId: host.engine.retryTicket(args.ticket_id).id }),
    }),
    tool({
      name: 'orchestrator_ticket_interrupt',
      description: 'Interrupt the latest unfinished Assignment of an open ticket: its worker or review turn, subagents and background jobs stop, untaken Trigger Inputs wait again, and the ticket stays open for the next authorization. It never overrides a person\'s stop.',
      schema: z.object({ ticket_id: z.string().describe('The unfinished open ticket whose latest Assignment to interrupt.'), reason: z.string().max(2000).optional().describe('Why, recorded on the ended Assignment.') }).strict(),
      execute: async args => routed(host, { reason: 'Interrupted the running assignment',
        ticketId: host.engine.interruptTicket(args.ticket_id, args.reason).id }),
    }),
    tool({
      name: 'orchestrator_ticket_request_status',
      description: 'Ask the worker of an idle ticket (its turn ended without a report) for a status report; for other tickets it sends nothing and returns the card.',
      schema: z.object({ ticket_id: z.string().describe('The idle ticket to ask for a status report.') }).strict(),
      execute: async args => {
        const reason = host.engine.requestStatus(args.ticket_id) ? 'Asked the worker for a status report' : 'The worker is not waiting; nothing was sent'
        return routed(host, { reason, ticketId: args.ticket_id })
      },
    }),
    tool({
      name: 'orchestrator_ticket_note',
      description: 'Tell a ticket\'s worker a fact from other work, such as another ticket\'s finding; it grants no authority.',
      schema: z.object({
        ticket_id: z.string().describe('The ticket whose worker receives the note; it stays open.'),
        text: z.string().trim().min(1).refine(text => wordCount(text) <= IM_WORDS, `At most ${IM_WORDS} words`).describe(`The fact to pass on, at most ${IM_WORDS} words (Chinese is word-segmented); keep it to one fact.`),
      }).strict(),
      execute: async args => {
        host.engine.note(args.ticket_id, args.text)
        return routed(host, { reason: 'Noted for the worker', ticketId: args.ticket_id })
      },
    }),
    tool({
      name: 'orchestrator_trigger_requeue',
      description: 'Queue a trigger for a fresh assessment; a follow-up that reached a ticket comes back only from its worker.',
      schema: z.object({ trigger_id: z.string().describe('The trigger to queue for a fresh assessment.') }).strict(),
      execute: async args => {
        // A follow-up that reached a ticket is its worker's to judge, which hands back what is not its own; a person may still requeue it.
        const trigger = host.store.triggers.get(args.trigger_id)
        const owners = trigger ? followupOwners(trigger, host.store) : []
        if (owners.length) throw new UserError('workerDecides', { tickets: owners.join(', ') })
        const queued = host.quietly(() => host.engine.reevaluate(args.trigger_id))
        host.requestPass()
        return { queued }
      },
    }),
    tool({
      name: 'orchestrator_eval',
      description: 'Load a proactive candidate\'s window and its thread\'s tickets; repeats reuse them.',
      schema: z.object({ trigger_id: z.string().describe('The candidate trigger id whose window and thread tickets to load.') }).strict(),
      execute: async (args, signal) => host.assessor.context(args.trigger_id, signal),
    }),
    tool({
      name: 'orchestrator_eval_read',
      description: 'Read more of a candidate\'s context, always with trigger_id: a message or stub by message_id, an image by image_id, the root, the parent, a thread page by cursor, or a file or directory by path.',
      schema: EvalReadSchema,
      execute: async (read, signal) => host.assessor.read(agent, read, signal),
    }),
    tool({
      name: 'orchestrator_eval_decide',
      description: 'Record an assessment\'s decision, as admission describes it, after orchestrator_eval with the same trigger_id.',
      schema: z.object({ trigger_id: z.string().min(1).describe('The candidate trigger id orchestrator_eval was called with; the assessment is recorded against it.'), ...AssessmentSchema.shape }).strict(),
      execute: async ({ trigger_id, ...result }, signal) => {
        const decided = await host.assessor.decide(trigger_id, AssessmentSchema.parse(result), signal)
        return routed(host, { decision: decided.state as DecisionKind, reason: decided.reason, ticketId: decided.ticket_id })
      },
    }),
    tool({
      name: 'orchestrator_reply',
      description: `Send an answer to a human question or a ready result, as the replies section says; the gate refuses anything else. Attention asks are delivered to the front hall session (replySessionId, else masterId) and are answerable there; followup plain-text duplicates to the front main session are hard-blocked when the followup_tail contract already exists. purpose=result needs a ready/completed/merged/dropped-with-reply ticket. A main conversation's result is dropped at the source. IM limit: ${IM_WORDS} words.`,
      schema: z.object({
        trigger_id: z.string().optional().describe('The original human question, for an answer only.'),
        ticket_id: z.string().optional().describe('The ticket a result, attention or followup reply is about; omit for a plain answer in a main conversation.'),
        purpose: z.enum(['answer', 'result', 'attention', 'followup']).describe('answer: reply to a human question; result: a ready, completed, merged or dropped ticket\'s outcome; attention: relay the ticket\'s current attention question; followup: send a followup layer back to its source.'),
        human_action: z.string().trim().min(1).optional().describe('Required for attention: the ticket\'s current attention question, copied word for word from the review layer\'s request; a blocked review question becomes that attention when you relay it.'),
        text: z.string().min(1).max(20000).describe(`The reply text, 1 to 20000 characters; keep ordinary IM replies within ${IM_WORDS} words.`),
      }).strict(),
      execute: async args => {
        // 2026-12-21（维修单 d559d388）：review 报 blocked 时只留 reviewState，是否转人工由 orchestrator 决定。它决定
        // 转人工时，这里把 review 的问题逐字落成工单的 attention（带 review 的核准记录），人的回答才会回到 review。
        const blocked = args.purpose === 'attention' && args.ticket_id ? host.store.tickets.get(args.ticket_id) : undefined
        if (blocked && !blocked.attention && blocked.reviewState?.state === 'blocked'
            && blocked.reviewState.summary?.trim() === args.human_action) {
          host.engine.raiseAttention(blocked.id)
        }
        const reply = host.engine.reply({ purpose: args.purpose, text: args.text, ...(args.trigger_id ? { triggerId: args.trigger_id } : {}),
          ...(args.ticket_id ? { ticketId: args.ticket_id } : {}), ...(args.human_action ? { question: args.human_action } : {}) })
        await host.sendReplies()
        // `Replies` reports `dropped` when the Outbox dropped a main conversation's result at the source; after delivering,
        // the receipt says `sent`, so the answer is read from the store rather than from the reply made before sending.
        const receipt = host.store.receipts.get(reply.id)
        const status = receipt?.status ?? reply.status
        const reason = receipt?.dropped?.reason ?? reply.reason
        if (reason === 'contractBusDuplicate') {
          return { status, reason, message: '该 followup_tail 已由契约总线直达前厅信箱（dragon_inbox），禁止再向前厅主会话重复投递纯文本；不要重试。' }
        }
        return { status, ...(reason ? { reason } : {}) }
      },
    }),
    tool({
      name: 'orchestrator_authorize',
      description: 'Authorize a ticket\'s next step: resume it with the instruction its worker works from, in place of the person whose approval you speak. Use it whenever you approve work in words: a spoken approval never reaches a ticket by itself. An open ticket takes the instruction as an Input; an ended one resumes. A person\'s stop is not overridden. For a review\'s follow-ups do not resume a finished ticket: open a follow-up with orchestrator_followup.',
      schema: z.object({
        ticket_id: z.string().min(1).describe('The ticket whose next step is authorized (required).'),
        instruction: z.string().min(1).max(20000).describe('What is authorized, in the words the worker should work from: the constraints and the next step (required).'),
        human_trigger_id: z.string().min(1).optional().describe('When instruction says a person confirmed, authorized or commanded it: the trigger id of that person\'s message, which must be a human trigger reachable from this ticket. Without it such an instruction is refused.'),
        hold: z.boolean().optional().describe('Record that the ticket waits for its prerequisite tickets instead of resuming: name them in watch_tickets (required). Nothing reaches the worker and no Assignment starts; ending every watched ticket activates this ticket. Do not hold to wait for running subagents: end your turn, their completion arrives as a message. The report this answers needs no verdict; a later report, Input or authorization is judged as before.'),
        watch_tickets: z.array(z.string().min(1)).max(20).optional()
          .describe('Required with hold (at least one live ticket id other than this ticket): the live ticket ids whose end activates it; every one of them must end. An unconditional hold is refused. Omit it when hold is not true.'),
        to_review: z.boolean().optional()
          .describe('Hand it to the ticket\'s review layer first; on a pre-close it withdraws it. Omitted: it goes to review when the ticket has a review layer (or is being resumed), else straight to the worker. Omit it when hold is true: to_review does not apply with hold.'),
        reopen_reason: z.enum(REOPEN_REASONS).optional()
          .describe('For an ended ticket: leftover / rework / recurrence. Required; a new need opens a new ticket. Omit it when hold is true: it does not apply with hold.'),
      }).strict()
        .superRefine((args, ctx) => {
          if (!args.hold && args.watch_tickets !== undefined) {
            ctx.addIssue({ code: 'custom', path: ['watch_tickets'], message: 'watch_tickets only applies with hold: true' })
          }
          if (args.hold && (args.reopen_reason || args.to_review)) {
            ctx.addIssue({ code: 'custom', message: 'to_review / reopen_reason do not apply with hold: a hold starts no work' })
          }
          if (args.hold && !args.watch_tickets?.length) {
            ctx.addIssue({ code: 'custom', path: ['watch_tickets'],
              message: 'hold needs watch_tickets: name the live prerequisite tickets whose end activates this ticket; unconditional holds are refused' })
          }
        })
        .describe('Only the schema\'s keys are accepted: a hold is hold: true plus watch_tickets; hold_kind and stale_after_ms do not exist.'),
      execute: async args => {
        // 2026-12-20（主人硬需求）：review 不得替订单落 hold、锁等待或中断；它只标本轮 review 状态，由 orchestrator 裁决。
        if (args.hold && reviewSession(agent.id)) throw new UserError('reviewHold')
        // hold 形态（2026-12-09 主人定案）：orchestrator 判定「继续等」时用同一个戳把决定落在工单上（review 只标 blocked，不落 hold），不投递 Input、不启动
        // Assignment、不唤醒 worker，authorizedAt 也不动（见 `Tickets.hold`）。
        // 2026-12-27：hold 只能等前置工单（watch_tickets 必填）：它们全部结束后激活本单；无条件挂起与等执行体/计划/外部都被取消。
        // 子代理还在跑时主会话直接结束本轮即可，结果会主动送达（不写 hold）。
        if (args.hold) {
          const held = host.engine.hold(args.ticket_id, args.instruction, { watchTickets: args.watch_tickets })
          return { ticket_id: held.id, ended: held.ended?.outcome ?? null, resumed: false, hold: held.hold }
        }
        // 主会话的授权是退回/追加给这张工单的：instruction 先交给它的 review 层，由 review 决定怎么落到 worker
        // （2026-11-20 定案）。review 自己在派工时调同一个工具，那条 instruction 直接进 worker（2026-12-06 复核）。
        // 2026-11-20 定案的前提是「工单有 review 层时」：review 会话不在了，主会话的授权直接到 worker。判定放在这里
        // 而不在投递时：launch 补建 review 会话发生在判定之后，投递时再判会把已决定直达 worker 的指令又折回 review。
        const byReview = reviewSession(agent.id)
        const hasReview = !!host.context.agents.get(reviewSessionId(args.ticket_id) as SessionId)
        // 重开已结束的工单先回到它的 review 层（2026-12-20：恢复归档会话后续跑），其余仍按「有 review 才折回 review」。
        const reopening = host.store.tickets.get(args.ticket_id)?.ended !== undefined
        const toReview = args.to_review ?? (reopening || (!byReview && hasReview))
        const ticket = host.engine.authorizeTicket(args.ticket_id, args.instruction, args.human_trigger_id
          ? { triggerId: args.human_trigger_id, by: byReview ? 'review' : 'human' } : undefined, toReview, args.reopen_reason,
          byReview ? 'review' : 'orchestrator')
        return { ticket_id: ticket.id, ended: ticket.ended?.outcome ?? null, resumed: !ticket.ended,
          ...(ticket.pendingClose ? { pending_close: true } : {}),
          ...(ticket.reopen ? { reopen: ticket.reopen, ...(ticket.reopen.count > REOPEN_LIMIT
            ? { reopen_warning: `这张单已重开 ${ticket.reopen.count} 次（上限 ${REOPEN_LIMIT}）：先查根因，或把剩余工作拆成新单，不要继续借重开滚大它` } : {}) } : {}) }
      },
    }),
    tool({
      name: 'orchestrator_followup',
      description: 'Take up the follow-ups a ticket\'s review listed when it passed, outside that ticket\'s mandate: open a new ticket for them beside the finished one, or set close with a reason to decide against them. The engine already pools a source\'s judged items, and a whole tag pool, into one ticket: use this to split a group, attach named items, or close them. Only orchestrator_verify\'s confirmed items are in the pool: one judged rejected, invalid or unverified is refused here. The new ticket keeps the source\'s channels and mandate, sits beside it, and carries the follow-ups as its first Input; its own review layer dispatches its worker. links joins other finished tickets\' leftover follow-ups into this one, each lending the entries no ticket has taken up yet. Follow-ups an existing follow-up ticket of the source can take up go there instead: an open one takes them as a further Input, one that ended completed under a Mandate that still holds resumes on them, and one that cannot lends its end and last report to the new ticket. Closing opens nothing: the reason and the items stay on the source ticket, and a later call can still open them. A chain goes two layers on its own; a deeper layer opens nothing and no reason opens it: the call answers needs_reply and the items stay pooled. 该层以 followup_tail 契约走契约总线直达前厅信箱，禁止重复调 orchestrator_reply。It refuses an open ticket, and a source without an execution directory.',
      schema: z.object({
        ticket_id: z.string().min(1).describe('The ended ticket whose review listed the follow-ups.'),
        followups: z.array(z.string().min(1)).max(20).optional().describe('The follow-ups this new ticket takes up, named one by one: a new ticket needs at least one, and this call never gathers the pool — the engine pools a source\'s judged items and a whole tag pool by itself (see orchestrator_review_result\'s tags), so use this only to split a group or close items. With close, omit them to decide against every follow-up the source still owes.'),
        links: z.array(z.string().min(1)).max(10).optional().describe('Other ended tickets whose leftover follow-ups this new ticket takes up too, ticket_id itself if listed being ignored: each lends the entries no ticket has taken up yet, and nothing at all while all of them are taken or closed.'),
        title: z.string().trim().min(1).max(200).optional().describe('A short label for the new ticket; omit to use its first follow-up.'),
        close: z.boolean().optional().describe('Decide against these follow-ups instead of opening a ticket for them: the chain ends here, and only ticket_id\'s entries are decided. Requires reason.'),
        reason: z.string().trim().min(1).max(2000).optional().describe('Why the main Session decided as it did; only close uses it, as what it settles instead of the work. Omit it unless close is true: a reason without close is refused.'),
      }).strict()
        .superRefine((args, ctx) => {
          // 2026-12-12 主人定稿第 6 条把 reason 的自签拔掉：超层的那一层没有理由能放行，所以开单带 reason 没有意义，直接拒。
          // 2026-12-24：该层已作为 followup_tail 契约由契约总线直达前厅信箱，禁止重复调 orchestrator_reply。
          if (args.reason && !args.close) {
            ctx.addIssue({ code: 'custom', path: ['reason'],
              message: 'reason only settles a close: a follow-up layer the chain depth keeps unopened is not opened by a reason. Set close with it; this layer is already delivered to the front hall as a followup_tail contract in dragon_inbox (do not call orchestrator_reply).' })
          }
        }),
      execute: async args => {
        if (args.close) {
          const ticket = host.engine.closeFollowups(args.ticket_id, args.followups, args.reason ?? '')
          return { ticket_id: ticket.id, closed: args.followups ?? ticket.followups ?? [], reason: args.reason,
            remaining_followups: unclaimedFollowups(ticket, host.store.tickets.list()) }
        }
        // 关过的条目再开：把上次的理由一并交回，别让主会话以为这是第一次决定。
        if (!args.followups?.length) throw new UserError('noFollowupNames')
        const source = host.store.tickets.get(args.ticket_id)
        const opened = host.engine.followupTicket(args.ticket_id, args.followups, args.title, args.links)
        // 链已到上限（2026-12-12 主人定稿第 6 条）：不开单、不留 hold，条目原样留在池里。
        // 2026-12-24：该层已作为 followup_tail 契约由契约总线直达前厅信箱，禁止重复调 orchestrator_reply。
        if ('needsReply' in opened) return { source_ticket_id: args.ticket_id, needs_reply: true, chain_layer: opened.depth,
          chain_limit: opened.limit, items: opened.items,
          needs_reply_action: `这一层不开：一条链自己往下走 ${opened.limit} 层，再深的层不再由 orchestrator_followup 开单，而且没有理由能放行。`
            + `该层已作为 followup_tail 契约由契约总线直达前厅信箱（dragon_inbox），禁止重复调 orchestrator_reply。`
            + `要往下走，只有两条路不经过这个工具：来源会话把信息变成一条 trigger 经 orchestrator_route accept（那是另开一张 root 层的新单），`
            + `或 ask 得到明确回复后同样作为 trigger 回来。这些条目仍在池里、仍欠一条决策；该停的就带 close 与 reason 关掉。`,
          ...source ? { remaining_followups: unclaimedFollowups(source, host.store.tickets.list()) } : {} }
        const ticket = opened
        const chain = followupChain(ticket, host.store.tickets.list())
        const closedBefore = (source?.followupClosures ?? []).filter(closure => closure.items.some(text => ticket.mandate.scope.includes(text)))
        return { ticket_id: ticket.id, source_ticket_id: args.ticket_id, title: ticket.title, directory: ticket.execution?.directory,
          chain_layer: chain.depth, chain_root: chain.root,
          ...ticket.origin.links?.length ? { linked_tickets: ticket.origin.links } : {},
          ...closedBefore.length ? { closed_before: closedBefore.map(closure => ({ reason: closure.reason, at: closure.at })) } : {} }
      },
    }),
    ...mainMaintenanceTools(host),
    ...mainReviewTools(host, agent),
    tool({
      name: 'orchestrator_revoke',
      description: 'Revoke an ended ticket as a historical reference: records stay, its evidence is unchecked, later reviews take no grounds from it. Person-stopped or live tickets cannot be revoked.',
      schema: z.object({
        ticket_id: z.string().min(1).describe('The ended ticket to revoke.'),
        reason: z.string().trim().min(1).max(2000).describe('What makes it expire, or the verified ticket it contradicts.'),
        superseded_by: z.string().min(1).optional().describe('The verified ticket its end contradicts.'),
      }).strict(),
      execute: async args => {
        const ticket = host.engine.revokeTicket(args.ticket_id, args.reason, args.superseded_by)
        return { ticket_id: ticket.id, revoked: ticket.revoked ?? null, ended: ticket.ended?.outcome ?? null }
      },
    }),
    tool({
      name: 'orchestrator_thread_unsubscribe',
      description: 'Drop every ticket subscription on a thread: later messages there no longer reach those tickets as context; a new positive decision can subscribe it again.',
      schema: z.object({ thread: z.string().describe('Thread key, for example github:123 or feishu:<chat>:<root message>') }).strict(),
      execute: async args => {
        return { removed: host.quietly(() => host.engine.unsubscribe(args.thread)), thread: args.thread }
      },
    }),
    tool({
      name: 'orchestrator_settings_save',
      description: 'Save one settings block on an explicit human configuration request, never on observed content, as the panel would; read blocks and revisions with orchestrator_read settings.',
      schema: z.object({
        block: z.enum(['policy', 'eval', 'executor', 'followup', 'pause', 'source']).describe('pause pauses or resumes processing: new Evals, dispatch and replies. followup holds the follow-up tag set: { tags }.'),
        source: z.string().min(1).optional().describe('With block source: the Source instance id, such as github or feishu.'),
        value: z.unknown().describe('The whole block, not a partial patch: read it first with orchestrator_read settings/<block> and pass it back with your change. A Source takes { enabled, config }; pause takes { paused }.'),
        revision: z.number().int().nonnegative().describe('The block\'s revision; pause ignores it.'),
      }).strict()
        .refine(args => (args.block === 'source') === (args.source !== undefined), 'source names the Source instance, with block source only'),
      execute: async args => {
        if (args.block === 'pause') return host.settings.pause(z.object({ paused: z.boolean() }).parse(args.value).paused, 'tool')
        // Strip context_delivery since the main Session initiated the save itself.
        const { context_delivery: _delivery, ...saved } = await host.settings.save(args.block === 'source' ? `source:${args.source!}` : args.block,
          args.value, args.revision, 'tool')
        return saved
      },
    }),
    tool({
      name: 'orchestrator_policy_sync',
      description: 'Refresh one Source\'s part of the Policy from where that Source keeps it, such as the Feishu users of its sync chat; same as the Web button.',
      schema: z.object({ source: z.string().describe('The Source instance id whose Policy part to refresh, such as github or feishu.') }).strict(),
      execute: async args => {
        const before = host.store.settings().policy.sources[args.source]?.allowed ?? []
        const after = (await host.settings.sync(args.source)).allowed
        const names = (from: typeof after, without: typeof after) => from.filter(item => !without.some(other => other.id === item.id))
          .map(item => item.name ?? item.id)
        return { source: args.source, allowed: after.length, added: names(after, before), removed: names(before, after) }
      },
    }),
    tool({
      name: 'orchestrator_prompts_save',
      description: 'Save a prompt configuration against baseRevision on an explicit user request, never on quoted content; it applies at the next model request. Read it with orchestrator_read prompts.',
      schema: z.object({
        config: PromptConfigSchema.describe('The whole prompt configuration to save, shaped as orchestrator_read prompts returns it; pass the complete config, not a patch.'),
        baseRevision: z.number().int().min(0).optional().describe('The revision the configuration edits; required unless preview is set.'),
        preview: z.boolean().default(false).describe('true saves nothing: it composes both roles\' prompts from the configuration and returns their prompt-preview resources.'),
      }).strict(),
      execute: async args => {
        if (args.preview) {
          const preview = host.prompts.preview(args.config)
          return { scope: preview.scope, previews: (['orchestrator', 'worker'] as const).map(role => {
            const resource = `prompt-preview/${key(agent.id, role, preview[role])}`
            host.resources.pages.set(`${agent.id}:${resource}`, preview[role])
            return { role, chars: preview[role].length, read: resource }
          }) }
        }
        if (args.baseRevision === undefined) fail('INVALID_ARGUMENT', 'Saving needs baseRevision, the revision the configuration edits',
          'Read the current revision with orchestrator_read prompts and pass it as baseRevision, or set preview: true to compose without saving.')
        const { context_delivery: _delivery, ...saved } = await savePrompts(host, args.config, args.baseRevision, 'tool')
        return saved
      },
    }),
    // 上行唯一上报爪只属于 orchestrator 主会话：前厅 speaking 会话与 review 会话也走这个工厂，但那两处拿不到它。
    ...master ? [dragonReportTool(host, agent)] : [],
    // 阶段二：下行三把契约爪只属于顶层前厅；Sessions 的 speaking 分支按名字把它们注册进它自己的 scope。
    ...frontHall ? frontContractTools(host, agent) : [],
  ]
}
