/** Which Channels are public conversations, and where a message that must stay inside the workflow goes instead. */
import type { ChannelRef, Ticket } from './model.ts'

/**
 * Whether `channel` is a public conversation: a GitHub Channel whose address does not say its repository is private.
 *
 * The address carries `private: 'true'` only when the Source knew the repository was private (the setup probe, the
 * account scan, or a notification said so). Everything else is read as public, including a repository nobody checked:
 * a message that leaks cannot be unsent, while a withheld status message costs only a missing receipt (fail closed).
 * Lifecycle status and the workflow's own asks never go to a public conversation; a person's answer still goes where
 * they asked it.
 */
export const publicChannel = (channel: ChannelRef): boolean =>
  channel.source === 'github' && channel.address.private !== 'true'

/**
 * Where an internal message goes: `channel` itself unless it is a public conversation, in which case the ticket's own
 * Session conversation, or the main Session's (`main`) when the ticket has none. A message with no `channel` at all
 * (a ticket raised from a contract trigger, whose `channels` are empty) goes the same way: its Session conversation
 * when it has one, else `main`. The GitHub conversation a ticket came from stays the source of the work, never the
 * place the workflow talks to itself.
 */
export const internalChannel = (channel: ChannelRef | undefined, ticket: Ticket | undefined, main?: ChannelRef): ChannelRef | undefined => {
  if (channel && !publicChannel(channel)) return channel
  return ticket?.channels.find(item => item.source === 'session') ?? main
}
