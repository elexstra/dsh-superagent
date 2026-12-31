/**
 * 审批批复工具 `swarm_decide`（架构卷宗 §2.5、阶段三）：把集中审批队列的处置做成一次结构化调用。
 *
 * 它只注册在批复者自己的 Session scope 里（review 会话与交流层主会话，见 `Sessions.decorate`），不进
 * `mainTools` / `executorTools` / `REVIEW_TOOLS`，所以静态税一行不变；长说明由调用时的消息带出。
 *
 * 三个结论用 `verdict` 区分（approved / rejected / revise），不再靠「任何一次成功盖章」猜。owner 级的
 * `human_trigger_id` 不开放给模型填写：宿主从这张工单上真正收到的主人的消息里取（`latestPersonMessage`），
 * 取不到就拒绝，代理不能替主人说话。
 */
import { z } from 'zod'
import { key } from '../../core/index.ts'
import { latestPersonMessage } from '../../core/authority.ts'
import type { Store } from '../store.ts'
import type { SwarmRuntime } from '../swarm.ts'
import { fail, tool, type Tool } from './tool.ts'

/** What the approval tool needs from the host: the shared swarm state, who decides, and the seat wake path. */
export interface ApprovalToolsHost {
  readonly swarm: SwarmRuntime
  /** Who decides: the main Session (the speaking layer) or a ticket's review layer. */
  readonly role: 'main' | 'review'
  /** The deciding Session id, recorded on the verdict for attribution. */
  readonly sessionId: string
  /** The ticket a review decides for; the main Session finds it from the approval id when it is unambiguous. */
  readonly ticketId?: string
  readonly store: Pick<Store, 'tickets' | 'triggers'>
  /** Wakes one seat of the ticket after a verdict; false when that seat's Session is gone. */
  wakeSeat(seatId: string, requestId: string, text: string): Promise<boolean>
}

/**
 * Builds `swarm_decide` for one approver. A review decides for its own ticket; the main Session names the ticket or lets
 * the approval id pick it. The verdict goes through `SwarmRuntime.decide`, which writes the board and the scheduler
 * state; this tool only resolves the ticket and the person's message, then wakes the seat.
 */
export function approvalTools(host: ApprovalToolsHost): Tool[] {
  return [tool({
    name: 'swarm_decide',
    description: '批复一个待批审批包并回写看板：approved / rejected / revise（revise 带 constraints）。',
    schema: z.object({
      approval_id: z.string().min(1).describe('The approval packet id, as the queue message shows it.'),
      verdict: z.enum(['approved', 'rejected', 'revise']).describe('approved: go ahead; rejected: stop this way; revise: redo with constraints.'),
      constraints: z.string().trim().max(1000).optional().describe('revise: what to change (required for revise). approved / rejected: the boundary of the decision.'),
      ticket_id: z.string().min(1).optional().describe('Main Session only: the ticket, when the approval id alone is ambiguous.'),
    }).strict(),
    execute: async args => {
      let ticketId = host.ticketId ?? args.ticket_id
      if (!ticketId) {
        const found = host.store.tickets.list()
          .filter(ticket => host.swarm.board(ticket.id).state.approvals.some(approval => approval.approvalId === args.approval_id))
        if (found.length === 0) fail('UNKNOWN_TARGET', `No ticket carries approval ${args.approval_id}`, 'Check the approval id against the approval queue message, or pass ticket_id when you know the ticket.')
        if (found.length > 1) fail('INVALID_ARGUMENT', `Approval ${args.approval_id} is on several tickets (${found.map(ticket => ticket.id).join(', ')})`, `Pass ticket_id set to one of ${found.map(ticket => ticket.id).join(', ')}.`)
        ticketId = found[0]!.id
      }
      const ticket = host.store.tickets.get(ticketId)
      if (!ticket) fail('UNKNOWN_TARGET', `Unknown ticket ${ticketId}`, 'Pass an existing ticket id, or omit ticket_id and let the approval id find the ticket.')
      const view = host.swarm.board(ticket.id).state.approvals.find(approval => approval.approvalId === args.approval_id)
      if (!view) fail('UNKNOWN_TARGET', `Ticket ${ticket.id} has no approval ${args.approval_id}`, 'Check both ids against the approval queue message.')
      // owner 级只能由人的消息背书：取主人在这条审批提出之后写进工单的最新一条消息，取不到就不批。
      const human = view.packet.tier === 'owner'
        ? latestPersonMessage(ticket, id => host.store.triggers.get(id), view.packet.createdAt)
        : undefined
      if (view.packet.tier === 'owner' && !human) {
        fail('REFUSED', `Approval ${args.approval_id} is owner-level (owner 级), so only the owner can decide it: no message from the owner reached ticket ${ticket.id} since it was raised at ${view.packet.createdAt}.`,
          'Ask the owner to decide it in person; a proxy cannot approve it, and human_trigger_id comes from the owner\'s own message.')
      }
      const decision = host.swarm.decide(ticket.id, args.approval_id, { state: args.verdict,
        ...(args.constraints ? { constraints: args.constraints } : {}), by: host.sessionId,
        ...(human ? { humanTriggerId: human.id } : {}) })
      let delivered = false
      if (decision.seatId) {
        const next = decision.verdict.state === 'approved' ? '继续做，推进后用 swarm_board step / done 交证据。'
          : decision.verdict.state === 'rejected' ? '不要再用同一方案：换方案重做，或用 swarm_board drop 写清 why。'
            : '按约束改法重做，完成后用 swarm_board step / done。'
        delivered = await host.wakeSeat(decision.seatId, key('swarm-verdict', ticket.id, args.approval_id),
          `【审批批复】${args.approval_id}：${decision.verdict.state}（by ${host.sessionId}）\n`
          + `${decision.verdict.constraints ? `约束：${decision.verdict.constraints}\n` : ''}${next}`)
      }
      return { approval_id: args.approval_id, ticket_id: ticket.id, verdict: decision.verdict.state, tier: decision.packet.tier,
        task_id: decision.taskId, seat_id: decision.seatId, resumed: decision.resumed, escalation: decision.escalation, delivered,
        human_trigger_id: decision.verdict.humanTriggerId ?? null }
    },
  })]
}
