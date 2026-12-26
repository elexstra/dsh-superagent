/**
 * The stable class of a process failure, which repeated occurrences are counted by before the orchestrator decides
 * whether to open a maintenance ticket (see `ProcessErrors` in the app layer and `MAINTENANCE_OCCURRENCES`).
 */
import { maintenanceTicket, type Ticket } from './model.ts'

/** The error and its causes, outermost first, stopping at a cycle or a non-object link. */
function chainOf(error: unknown): Record<string, unknown>[] {
  const chain: Record<string, unknown>[] = []
  for (let item: unknown = error; item !== null && typeof item === 'object' && !chain.includes(item as Record<string, unknown>);
    item = (item as { cause?: unknown }).cause) chain.push(item as Record<string, unknown>)
  return chain
}

/** The `error_code` limit `orchestrator_maintenance` accepts, in UTF-16 code units (the schema's `.max` counts them). */
export const ERROR_CODE_LIMIT = 120

/**
 * Cuts a class to {@link ERROR_CODE_LIMIT}, so the code a notice carries passes the maintenance schema when copied
 * back verbatim. The cut is at a UTF-16 unit boundary like `.max`, never between the two units of a surrogate pair, and
 * trailing whitespace is dropped because the schema's `.trim()` would otherwise make the copied code differ from the
 * counted one. Two distinct classes sharing the first 120 units merge into one; the notice's detail still tells them
 * apart, and real host codes are far shorter.
 */
function withinLimit(code: string): string {
  if (code.length <= ERROR_CODE_LIMIT) return code
  const last = code.charCodeAt(ERROR_CODE_LIMIT - 1)
  const cut = last >= 0xd800 && last <= 0xdbff ? ERROR_CODE_LIMIT - 1 : ERROR_CODE_LIMIT
  return code.slice(0, cut).trimEnd()
}

/**
 * The class `error` belongs to for counting: the same failure after a restart, a plugin reload or in another Session
 * must come out the same, so only the error's machine fields are read (`code`, then `status`, then `name`), never its
 * free-text message. A message carries ids, paths and times that differ on every occurrence and would split one class
 * into as many classes as there are occurrences.
 *
 * Fields are read from the innermost cause out: a wrapper is usually a generic failure (a turn failed) that would merge
 * distinct causes into one class, while the cause names what actually broke.
 *
 * A bare `Error` with none of those fields is counted as `Error`: coarse, but stable, and the hand-off still carries
 * the detail that tells the orchestrator what happened. The result always fits {@link ERROR_CODE_LIMIT}.
 */
export function processErrorCode(error: unknown): string {
  const chain = chainOf(error)
  const pick = <T>(read: (item: Record<string, unknown>) => T | undefined): T | undefined => {
    for (let index = chain.length - 1; index >= 0; index--) {
      const value = read(chain[index]!)
      if (value !== undefined) return value
    }
    return undefined
  }
  const code = pick(item => typeof item.code === 'string' && item.code.trim() ? item.code.trim() : undefined)
  if (code) return withinLimit(code)
  const name = pick(item => typeof item.name === 'string' && item.name.trim() ? item.name.trim() : undefined) ?? 'Error'
  const status = pick(item => typeof item.status === 'number' ? item.status : undefined)
  if (status !== undefined) return withinLimit(`${name}:${status}`)
  const numeric = pick(item => typeof item.code === 'number' ? item.code : undefined)
  if (numeric !== undefined) return withinLimit(`${name}:${numeric}`)
  return withinLimit(name)
}

/** The class of a worker the health check judged stale: no error object caused it, so the class names itself. */
export const STALE_WORKER = 'worker-stale'
/** The class of a workspace prepare that failed: the ticket never got a workspace to work in. */
export const PREPARE_FAILED = 'prepare-failed'
/** The class of a turn that ended without the report its role owes, after the gate sent it back to stamp the ticket. */
export const MISSING_STAMP = 'missing-stamp'

/**
 * Whether a count's repair cycle is over: its owning maintenance ticket ended, or, for a record written before the
 * owner was linked, a maintenance ticket of the same class ended after the last error it counted. A count at the
 * threshold whose cycle is over is history, not a problem waiting for a ticket: the next error starts a new cycle.
 * The writer (`ProcessErrors`) and the inspection probe both read this, so their answers cannot drift apart.
 */
export function processErrorClosed(record: { ticket?: string; lastAt: string }, code: string, tickets: readonly Ticket[]): boolean {
  if (record.ticket !== undefined) {
    const owner = tickets.find(ticket => ticket.id === record.ticket)
    return !owner || owner.ended !== undefined
  }
  return tickets.some(ticket => maintenanceTicket(ticket) && ticket.maintenance!.problem.code === code
    && ticket.ended !== undefined && record.lastAt < ticket.ended.at)
}
