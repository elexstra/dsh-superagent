/** Shared helpers for the main Session tool collaborators: pass scheduling and review-Session naming. */
import { ticketCard } from '../cards.ts'
import type { DecisionKind } from '../../core/index.ts'
import type { MainToolsHost } from './main.ts'

/** Schedules an Engine pass to execute the recorded routing decision and formats the tool response. */
export function routed(host: MainToolsHost, result: { decision?: DecisionKind; reason: string; ticketId?: string | undefined }) {
  host.requestPass()
  const ticket = result.ticketId ? host.store.tickets.get(result.ticketId) : undefined
  return { ...(result.decision ? { decision: result.decision } : {}), reason: result.reason,
    ...(ticket ? { ticket: ticketCard(ticket, host.store.tickets.list()) } : {}) }
}

/** Whether the calling Session is a ticket's review layer: it relays authority in place of a person, which its Inputs record as such. */
export const reviewSession = (id: string): boolean => id.startsWith('review-')
