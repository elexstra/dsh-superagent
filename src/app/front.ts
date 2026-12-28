/** The front-hall conversation: where the person reads the chain and where the contract bus delivers. */
import type { SourceRegistry } from '../sources/registry.ts'

/**
 * The conversation the person reads the chain in: the Session Source's concentrated reply conversation (`replySessionId`)
 * when configured, else the main Session (`masterId`). `replySessionId` is the empty string when it is not configured.
 * The only definition of the rule: `Runtime.mainConversations`, `Runtime.deliverFront`, and the panel's reply target read it.
 */
export function frontSession(sources: Pick<SourceRegistry, 'instance'>, masterId: string): { sessionId: string; replySessionId: string } {
  const replySessionId = sources.instance<{ replySessionId?: string }>('session')?.config.replySessionId ?? ''
  return { sessionId: replySessionId || masterId, replySessionId }
}
