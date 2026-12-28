/** Ticket list, ticket detail, mandate basis formatting, and executor load views. */
import { maintenanceTicket, openStatus, threadKey, ticketStage, ticketStatus, type AcceptMode, type AdmissionCell, type ChannelRef,
  type MandateBasis, type Ticket, type TicketStage } from '../../core/index.ts'
import { workerSessionId } from '../../executor/dsh.ts'
import { frontSession } from '../front.ts'
import type { Store } from '../store.ts'
import { channelLink, decisionView, newestFirst, page, snapshot, threadSummary, ticketLine, type Snapshot,
  type ViewHost } from './records.ts'
import { markdown, preview } from './text.ts'

export type BasisFact =
  | { name: 'addressed'; value: 'mention' | 'direct' } | { name: 'followup' } | { name: 'reviewFollowup' } | { name: 'maintenance' }
  | { name: 'admission'; value: AdmissionCell } | { name: 'observation' }
  | { name: 'mode'; value: AcceptMode } | { name: 'rules'; value: { id: string; name: string }[] } | { name: 'sender'; value: string }
  | { name: 'legacyAuthority'; value: string } | { name: 'bot' }
/**
 * Extracts displayable mandate admission facts in reading order (omitting the receiving scope, which is stored
 * only for re-validation), marking pre-scope records that only have `authority` as `legacy`. A review follow-up shows the
 * acceptance it carries over from its source ticket instead of a route of its own.
 */
export function basisFacts(basis: MandateBasis, rule: Snapshot['rule']): { facts: BasisFact[]; legacy: boolean } {
  const facts: BasisFact[] = []
  if (basis.sender) facts.push({ name: 'sender', value: basis.sender })
  if (basis.via === 'review-followup') {
    facts.push({ name: 'reviewFollowup' })
    if (basis.rules?.length) facts.push({ name: 'rules', value: basis.rules.map(rule) })
    return { facts, legacy: false }
  }
  if (basis.via === 'bot') facts.push({ name: 'bot' })
  // 维修单没有来源与发送者，它的依据是记录的流程错误（2026-12-06 主人定案）。
  if (basis.via === 'maintenance') facts.push({ name: 'maintenance' })
  // 契约单同样没有外部来源与发送者：依据是前厅契约爪交办的那件契约（2026-12-23 阶段二），不显示成 addressed。
  if (basis.via !== 'followup' && basis.via !== 'maintenance' && basis.via !== 'contract' && basis.addressed) facts.push({ name: 'addressed', value: basis.addressed })
  // Imported bases already record their follow-up in `authority`.
  if (basis.via === 'followup' && !basis.authority) facts.push({ name: 'followup' })
  if (basis.via === 'admission') facts.push({ name: 'admission', value: basis.cell })
  const observation = basis.via === 'admission' || basis.via === 'listed' || basis.via === 'bot' ? basis.observation : undefined
  // Listed bot messages are inferred candidates regardless of where received, so only the accept mode is shown from `observation`.
  if (observation && basis.via !== 'bot') facts.push({ name: 'observation' })
  if (observation?.mode) facts.push({ name: 'mode', value: observation.mode })
  if (basis.rules?.length) facts.push({ name: 'rules', value: basis.rules.map(rule) })
  const authority = basis.via === 'followup' || basis.via === 'listed' ? basis.authority : undefined
  if (authority) facts.push({ name: 'legacyAuthority', value: authority })
  return { facts, legacy: authority !== undefined }
}
/**
 * One page of tickets at `stage`. `includeMaintenance` defaults to false so the execution page shows business work
 * only: maintenance tickets (and historical records whose mandate basis is the maintenance route) belong to the
 * maintenance page, which lists them all. Passing true keeps the earlier behaviour of one mixed list.
 */
export function ticketList(host: ViewHost, stage: 'open' | TicketStage['stage'], offset: number, limit: number, includeMaintenance = false) {
  const view = snapshot(host)
  const all = view.tickets()
  // 在办（`open`）是没做完的工单，加上「已完成、followup 还没人接手」的那些；`ended` 是它的补集，同一张单只出现一次。
  // `store.tickets.open()` 仍是未结束的工单，执行器的并发与槽位不受这里影响（见 `openStatus`）。
  const shown = (ticket: Ticket) => {
    if (!includeMaintenance && (maintenanceTicket(ticket) || ticket.mandate.basis.source === 'maintenance')) return false
    const status = ticketStatus(ticket, all)
    return stage === 'open' ? openStatus(status) : stage === 'ended' ? !openStatus(status) : status.stage === stage
  }
  const tickets = all.filter(shown).sort(newestFirst)
  const result = page(tickets, offset, limit)
  return { ...result, items: result.items.map(ticket => ticketRow(view, ticket)) }
}
export type TicketListView = ReturnType<typeof ticketList>
/**
 * Where a person's answer to the Ticket goes: its first Channel; with none, the front-hall conversation the contract bus
 * delivered the question to (Session Source `replySessionId`, else the main Session) while the Ticket waits on `attention`.
 */
function answerChannel(view: Snapshot, ticket: Ticket): ChannelRef | undefined {
  const channel = ticket.channels[0]
  if (channel) return channel
  if (!ticket.attention || view.masterId === undefined) return undefined
  const id = frontSession(view.sources, view.masterId).sessionId
  return { source: 'session', thread: id, address: { sessionId: id } }
}
export function ticketRow(view: Snapshot, ticket: Ticket) {
  const line = ticketLine(view, ticket)
  const channel = line.stage === 'person' ? answerChannel(view, ticket) : undefined
  const reply = channel ? channelLink(view, channel) : undefined
  return { ...line, ...reply ? { reply } : {} }
}
/**
 * Executor slot utilization: `running` worker Sessions in an active turn (which occupy slots and are interrupted by a restart),
 * and tickets `queued` for a slot.
 *
 * 蜂群里没有 worker 会话：在跑的是 review 层与它派出的席位，所以 `running` 由 `DshExecutor.activeCount()` 按同一份占槽
 * 判据给出（见 `ExecutorDelivery.running`），这里不另算一份；而一张蜂群单的 Assignment 恒为 pending（review 自己派活、
 * 不走 worker），照它统计会把在跑的单也算成排队，所以排队只数还没把输入交给 review 的工单：没有 hold、没有 attention、
 * 没有预结案，且 `undelivered` 非空。旧实现把蜂群的 `queued` 硬编码成 0，面板于是恒显「执行中 0/8、排队 0」
 * （2026-12-24，工单 e26a8bc8）。两个读数是各自的事实、不是互斥集合：在跑的蜂群单若仍有未投递输入，会同时计入
 * `running` 与 `queued`（它的轮次在跑，输入也还压在队列里）。
 */
export interface ExecutorLoad { running: number; queued: number }
export function executorLoad(store: Store, running: number, swarm = false): ExecutorLoad {
  // 非蜂群：pending Assignment 就是在等一个 worker 槽位（`ticketStage` 的 queued）。
  const queued = swarm
    ? (ticket: Ticket) => !ticket.hold && !ticket.attention && !ticket.pendingClose && ticket.undelivered.length > 0
    : (ticket: Ticket) => { const stage = ticketStage(ticket); return stage.stage === 'working' && stage.action === 'queued' }
  return { running, queued: store.tickets.open().filter(queued).length }
}
export function ticketDetail(host: ViewHost, id: string) {
  const { store } = host
  const ticket = store.tickets.get(id)
  if (!ticket) return undefined
  const view = snapshot(host)
  const { stage } = ticketStatus(ticket, view.tickets())
  const replyChannel = stage === 'person' ? answerChannel(view, ticket) : undefined
  const decision = store.decisions.get(ticket.decisionId)
  const input = (value: Ticket['inputs'][number]) => {
    const trigger = value.kind === 'trigger' ? store.triggers.get(value.triggerId) : undefined
    const handback = trigger && store.triggers.disposition(trigger.id)?.handbacks?.find(item => item.ticketId === id)
    const shown = trigger && { id: trigger.id, actor: view.actor(trigger.actor, trigger.human), human: trigger.human,
      preview: preview(trigger.text), thread: threadKey(trigger.threads[0]!),
      ...handback ? { handback: { reason: handback.reason, at: handback.at } } : {} }
    const text = (value.kind === 'text' || value.kind === 'note') && value.text ? { text: markdown(value.text) } : {}
    return { ...value, ...text, delivered: !ticket.undelivered.includes(value.id), ...shown ? { trigger: shown } : {} }
  }
  // Pass `human = false` for bot-originated mandates so the Source kind still labels the actor as a bot if removed from the policy list.
  const human = ticket.mandate.basis.via !== 'bot'
  // Only a follow-up names a source Ticket; kept alongside the detail so the panel can open it, from the same field the model's card uses.
  const followupOf = ticket.origin.followupOf
  return { ...ticketLine(view, ticket), ...followupOf ? { followupOf } : {},
    ...replyChannel ? { reply: channelLink(view, replyChannel) } : {},
    mandate: { ...ticket.mandate, actor: view.actor(ticket.mandate.actor, human) },
    basis: basisFacts(ticket.mandate.basis, view.rule), paused: store.settings().paused,
    channels: ticket.channels.map(channel => channelLink(view, channel)),
    decision: decision ? decisionView(view, decision) : undefined,
    // Every started Assignment ran in the ticket's one worker Session. A running assignment whose worker reported a non-progress state has finished its turn unless a human response resumed the ticket.
    assignments: ticket.assignments.map(assignment => ({ ...assignment, ...assignment.startedAt ? { ref: workerSessionId(ticket.id) } : {},
      ...assignment.state === 'running' && assignment.report && assignment.report.state !== 'progress' && stage !== 'working'
        ? { turnEndedAt: assignment.report.at } : {} })),
    inputs: ticket.inputs.slice().reverse().map(input),
    // Threads followed for context only (e.g., related issues) grant no authority and are marked with `context: true`.
    threads: view.threadsOf(id).map(thread => ({ ...threadSummary(view, thread),
      ...thread.context?.includes(id) ? { context: true as const } : {} })) }
}
export type TicketDetailView = NonNullable<ReturnType<typeof ticketDetail>>
