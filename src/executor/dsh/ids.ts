/**
 * Session identities of the executor: the worker and review Session ids of a ticket, the reverse lookups, the
 * review retry key, and the inbox a delivered message lands in.
 */

/** Returns the worker session ID (`worker-<ticketId>`) for a ticket. */
export const workerSessionId = (ticketId: string): string => `worker-${ticketId}`

/** Returns the ticket ID for a worker session ID (`worker-<ticketId>`), or undefined for non-worker sessions. */
export const ticketOfSession = (sessionId: string): string | undefined => sessionId.startsWith('worker-') ? sessionId.slice('worker-'.length) : undefined

/** Returns the review session ID (`review-<ticketId>`) of a ticket: the Session that checks its ready report. */
export const reviewSessionId = (ticketId: string): string => `review-${ticketId}`

/** The transient-failure key under which a ticket's review turn retries are counted. */
export const reviewKey = (ticketId: string): string => `review:${ticketId}`

/** Returns the ticket ID for a review session ID (`review-<ticketId>`), or undefined for other sessions. */
export const reviewOfSession = (sessionId: string): string | undefined => sessionId.startsWith('review-') ? sessionId.slice('review-'.length) : undefined

/**
 * The inbox a delivered message lands in: a steer joins the next step of an open Turn, while an idle Session gets a
 * followup that certainly wakes it. A steer does wake a truly idle Session (host `dsh-agent-loop/src/agent.ts`: `steer`
 * → `send(..., true)` → `wakeDriver`), but it is not certain: maintenance only latches the wake until it ends, an
 * aborted activity reclassifies it to the next turn, a rejected step keeps what it claimed out of the inbox, and a
 * cancel or reload clears the inbox.
 */
export const deliveryMode = (status: string | undefined): 'queue' | 'steer' => status === 'running' ? 'steer' : 'queue'
