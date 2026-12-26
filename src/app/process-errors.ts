/**
 * Counts repeated process errors by their stable class and hands one to the main Session at MAINTENANCE_OCCURRENCES,
 * so opening a maintenance ticket no longer depends on a person reading logs or on an inspection pass.
 *
 * The count is durable state in the store's KV, written in the same transaction as the failed report that raised it:
 * a restart or a plugin reload neither loses it nor counts one failure twice. Opening the ticket stays the
 * orchestrator's decision (its `orchestrator_maintenance` tool): this only delivers what that decision needs.
 */
import { MAINTENANCE_OCCURRENCES, liveMaintenance, processErrorClosed, type Ticket } from '../core/index.ts'
import { KV } from '../kv.ts'
import type { Store } from './store.ts'

/** One error class's occurrences since its last repair: how the count survives restarts and plugin reloads. */
export interface ProcessErrorOccurrences {
  count: number
  firstAt: string
  lastAt: string
  /** The count and time of the last hand-off to the main Session: the next one needs MAINTENANCE_OCCURRENCES more. */
  notified?: { at: string; count: number }
  /** The maintenance ticket that took this class over, while it ran: its end resets the count. */
  ticket?: string
  /** The last failure counted, `<assignment>:<at>`: a replayed event counts once. */
  last?: string
}

export interface ProcessErrorsHost {
  store: Pick<Store, 'get' | 'set' | 'tickets' | 'keys' | 'delete'>
  /** Queues a message to the main Session (`Sessions.relay`): durable, and delivered once per request id. */
  relay: (requestId: string, text: string) => void
}

/**
 * The count and hand-off rules, each stated once:
 * - an occurrence counts when a failed report carries its class (`process.error`);
 * - while a maintenance ticket of that class runs, occurrences neither count nor notify: its reports already go to the
 *   orchestrator that opened it;
 * - a hand-off happens at the threshold and then every MAINTENANCE_OCCURRENCES occurrences, so an ignored notice comes
 *   back only after the class repeats fully;
 * - the end of that maintenance ticket resets the count: the repair succeeded, or the orchestrator decided the class was
 *   not a flow error, and either way the next occurrence starts a new cycle.
 */
export class ProcessErrors {
  constructor(private readonly host: ProcessErrorsHost) {}

  /** Counts one failed report and hands its class to the main Session when the count is due. */
  record(event: { code: string; detail: string; ticketId: string; assignmentId: string; at: string }): void {
    const { store } = this.host
    const name = KV.processErrors.occurrences(event.code)
    let record = store.get(name)
    const tickets = store.tickets.list()
    // An ended maintenance ticket closes the cycle: the next occurrence starts from one, not from the old count.
    if (record && processErrorClosed(record, event.code, tickets)) record = undefined
    const live = liveMaintenance(tickets, event.code)
    if (live) {
      if (record?.ticket !== live.id) {
        store.set(name, { count: record?.count ?? 0, firstAt: record?.firstAt ?? event.at, lastAt: event.at, ticket: live.id })
      }
      return
    }
    const last = `${event.assignmentId}:${event.at}`
    if (record?.last === last) return
    const count = (record?.count ?? 0) + 1
    const due = count >= MAINTENANCE_OCCURRENCES
      && (record?.notified === undefined || count - record.notified.count >= MAINTENANCE_OCCURRENCES)
    const next: ProcessErrorOccurrences = { count, firstAt: record?.firstAt ?? event.at, lastAt: event.at, last,
      ...(record?.notified ? { notified: record.notified } : {}), ...(due ? { notified: { at: event.at, count } } : {}) }
    store.set(name, next)
    // 请求 id 自成一个前缀，与 KV 里那个不同：同一类别同一计数同一时刻只投一次，重放不重复打扰。
    if (due) this.host.relay(`error-count:${event.code}:${count}:${event.at}`, this.text(event, next))
  }

  /** The end of a maintenance ticket closes its class's cycle now, not only when the next occurrence reads it back. */
  settled(ticket: Pick<Ticket, 'maintenance'>): void {
    const code = ticket.maintenance?.problem.code
    if (code !== undefined) this.host.store.delete(KV.processErrors.occurrences(code))
  }

  /**
   * Drops records whose cycle is already over (see `processErrorClosed`): a count left behind by a repair that ended
   * would otherwise keep reading as a full count with no ticket, and the next error would not start afresh.
   */
  reconcile(): void {
    const { store } = this.host
    const tickets = store.tickets.list()
    for (const name of store.keys(KV.processErrors.occurrences)) {
      const record = store.get(name)
      if (record && processErrorClosed(record, name.slice(KV.processErrors.occurrences.prefix.length), tickets)) store.delete(name)
    }
  }

  /** What the main Session reads: the class, how often it happened, the latest one, and the tool that acts on it. */
  private text(event: { code: string; detail: string; ticketId: string; assignmentId: string; at: string }, record: ProcessErrorOccurrences): string {
    return [
      `流程错误计数：同一类错误已发生 ${record.count} 次（阈值 ${MAINTENANCE_OCCURRENCES}），目前没有在办的维修单。`,
      `error_code: ${event.code}`,
      `首次: ${record.firstAt}  最近: ${event.at}`,
      `最近一次: 工单 ${event.ticketId}（Assignment ${event.assignmentId}）于 ${event.at}：${event.detail.slice(0, 300)}`,
      `下一步: 判断这是不是流程错误。是就调 orchestrator_maintenance 开维修单：error_code 原样用上面那一串，occurrences 填 ${record.count}，`
        + 'error_detail 写清工单、时间与现象；不是就不必开单，这条只作记录。',
    ].join('\n')
  }
}
