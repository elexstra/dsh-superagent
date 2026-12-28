/** The front-hall conversation: where the person reads the chain and where the contract bus delivers. */
import type { SourceRegistry } from '../sources/registry.ts'

/**
 * The conversation the person reads the chain in: the Session Source's concentrated reply conversation (`replySessionId`)
 * when configured, else the main Session (`masterId`). `replySessionId` is the empty string when it is not configured.
 * The only definition of the rule: `Runtime.mainConversations`, `Runtime.deliverFront`, the panel's reply target, and the
 * maintenance front-contract probe read it.
 */
export function frontSession(sources: Pick<SourceRegistry, 'instance'>, masterId: string): { sessionId: string; replySessionId: string } {
  const replySessionId = sources.instance<{ replySessionId?: string }>('session')?.config.replySessionId ?? ''
  return { sessionId: replySessionId || masterId, replySessionId }
}

/**
 * Every conversation that counts as the front hall: the main Session, plus the Session Source's reply conversation when
 * configured. `Runtime.mainConversations` and the maintenance `channel.front-contract-duplicate` probe read this one set,
 * so the two cannot drift apart.
 */
export function frontSessions(sources: Pick<SourceRegistry, 'instance'>, masterId: string): ReadonlySet<string> {
  const front = frontSession(sources, masterId)
  return new Set([masterId, ...front.replySessionId ? [front.sessionId] : []])
}
