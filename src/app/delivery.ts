/** Idempotent message delivery to DSH agents across Session restarts. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { freezeMessage, MessageId, type ContextFormed, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'dsh-superagent': { kind: 'dsh-superagent' } & ContextFormed
  }
}

type Seen = { times: Map<string, number>; loaded?: Promise<void> }
/** Where a delivered message is now: taken into the Session history at that event's time, still waiting in its inbox, or neither. */
export type DeliveryPlace = { where: 'history'; at: number } | { where: 'inbox' } | { where: 'none' }
/** The id of the message delivered under `requestId`, the same on every retry. */
export const messageId = (requestId: string) => MessageId(`dsh-superagent:${requestId}`)
/** Extracts the idempotency key from current or legacy plugin message sources. */
function deliveryId(message: UserMessage): string | undefined {
  // Persisted sources may predate the current producer-specific source map.
  const source: { kind: string; plugin?: unknown; rpcId?: unknown } = message.source
  if (source.kind === 'dsh-superagent' || (source.kind === 'plugin' && source.plugin === 'dsh-superagent')) return message.id
  // Requests admitted by the former user RPC retain their original attribution.
  if (source.kind === 'user' && 'rpcId' in source && typeof source.rpcId === 'string') return messageId(source.rpcId)
}

/**
 * Delivers messages to DSH agents at most once per request ID across active and restored Sessions.
 * Tracks delivered message IDs and the time each entered a Session from live Session events, persisted history, and pending inboxes so
 * retries from `Sessions` do not duplicate messages, and tells where one is now (`locate`) so a deadline counts from the step that took it.
 * Marks delivered messages with `dsh-superagent`'s own source (`dsh-superagent`) rather than user RPCs so they are never mistaken for messages written by a person.
 */
export class AgentDelivery {
  private readonly seen = new WeakMap<Session, Seen>()
  constructor(private readonly ctx: Context) {
    ctx.on('session/event', (session, event) => {
      if (event.type !== 'user/message') return
      const id = deliveryId(event.data)
      if (id) this.seen.get(session)?.times.set(id, event.time ?? Date.now())
    })
  }
  private async history(agent: Agent): Promise<Seen> {
    let seen = this.seen.get(agent.session)
    if (!seen) { seen = { times: new Map() }; this.seen.set(agent.session, seen) }
    const state = seen
    state.loaded ??= (async () => {
      await this.ctx.sessionPersistence.flush()
      await using handle = await this.ctx.sessionPersistence.open(agent.id, 'read')
      for (let offset = 0; ; ) {
        const { events } = await handle.read(offset, 512)
        if (!events.length) break
        for (const event of events) {
          if (event.type !== 'user/message') continue
          const id = deliveryId(event.data)
          if (id) state.times.set(id, event.time ?? Date.now())
        }
        offset += events.length
      }
    })().catch(error => { state.loaded = undefined; throw error })
    await state.loaded
    return state
  }
  /** Where the message `id` is now: in the Session's history at its event time, waiting in its inbox, or neither. */
  async locate(agent: Agent, id: string): Promise<DeliveryPlace> {
    const seen = await this.history(agent)
    const at = seen.times.get(id)
    if (at !== undefined) return { where: 'history', at }
    return [...agent.inbox.nextTurn, ...agent.inbox.nextStep].some(message => deliveryId(message) === id) ? { where: 'inbox' } : { where: 'none' }
  }
  async holds(agent: Agent, requestId: string): Promise<boolean> {
    return (await this.locate(agent, messageId(requestId))).where !== 'none'
  }
  /**
   * Whether a relay this producer delivered still waits in `next-turn`. The host claims every `next-step` input before
   * one queued turn (`dsh-agent-loop` `inbox.ts` `claim`), so a later steer would be consumed ahead of it; a relay that
   * sees one has to stay in the same queue.
   *
   * `form` is optional by design (`ContextFormed`: an undeclared context is the documented default) and older messages
   * predate it, so a formless message of this producer counts as a relay; an explicit `notice` does not, as notices are
   * injected into `next-step`. The former user RPC source is recognized by `deliveryId` alone, which is conservative:
   * DSH's prompt RPC echoes an ordinary person's request id as `rpcId` too (`dsh-api-session-controller` `prompt`), so
   * such a message cannot be told apart from a legacy relay. Counting a person's queued prompt queues a relay at most
   * once more; it never reorders one.
   */
  pendingRelay(agent: Agent): boolean {
    return agent.inbox.nextTurn.some(message => {
      const source = message.source as { form?: string }
      return deliveryId(message) !== undefined && (source.form === undefined || source.form === 'relay')
    })
  }
  /** Delivers once to the selected inbox, or injects into history without waking the agent, and flushes Session persistence before acknowledging the producer. */
  async send(agent: Agent, requestId: string, text: string, mode: 'queue' | 'steer' | { inject: string }, signal: AbortSignal, authorize?: () => void,
    accepted?: () => void): Promise<void> {
    signal.throwIfAborted()
    const seen = await this.history(agent)
    signal.throwIfAborted()
    if (this.ctx.agents.get(agent.id) !== agent) throw new Error('Delivery target was disposed')
    authorize?.()
    const id = messageId(requestId)
    const pending = [...agent.inbox.nextTurn, ...agent.inbox.nextStep].some(message => deliveryId(message) === id)
    if (!seen.times.has(id) && !pending) {
      const source = typeof mode === 'object' ? { kind: 'dsh-superagent' as const, form: 'notice' as const, summary: mode.inject }
        : { kind: 'dsh-superagent' as const, form: 'relay' as const }
      const message = freezeMessage({ id, role: 'user' as const, content: [{ type: 'text' as const, text }], source })
      if (typeof mode === 'object') { agent.inject(message); seen.times.set(id, Date.now()) }
      else if (mode === 'steer') agent.steer(message)
      else agent.followup(message)
    }
    accepted?.()
    await this.ctx.sessionPersistence.flush()
  }
}
