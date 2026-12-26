/**
 * The hard gate in front of every GitHub delivery: what a public repository's comment may never say.
 *
 * A GitHub comment is written to everyone watching the repository, not to the person the workflow talks to. Internal
 * names, hidden markup, dispatch jargon, and stable ids there tell a reader how the machinery behind the comment works
 * and let them tie one public comment to another; the 2026-12 leak under a merged PR was exactly that (Chinese receipts
 * and a hidden framework stamp). The words below are matched as a last line of defence, after the senders already avoid
 * them: a hit blocks delivery rather than being rewritten, because a rewrite could change the meaning of an answer and a
 * blocked message is auditable (the Outbox records a dropped receipt) while a sent one cannot be taken back.
 */
import type { OutboundMessage } from '../core/index.ts'

/** One forbidden thing, what it is, and why a public GitHub comment cannot carry it. */
interface Leak {
  code: string
  pattern: RegExp
  why: string
}

/**
 * The vocabulary, each entry justified by what its words expose:
 * - framework and role names (`dsh-superagent`, `orchestrator`) name the internal system and its agent roles;
 * - hidden markup (`<!--`) is invisible to readers, so they cannot judge what they received;
 * - dispatch terms (`工单`, `review 层`, `followup 池`, `Assignment`, `Mandate`, `swarm`) describe how work is routed inside;
 * - stable identifiers (a 32-hex id, a `review-…`/`worker-…` Session name) are searchable across comments and link a
 *   public comment to internal records.
 * A false positive only withholds a message (fail closed), so the list errs toward blocking.
 */
const LEAKS: readonly Leak[] = [
  { code: 'framework-name', pattern: /\bdsh[-_ ]?superagent\b/i, why: 'the plugin\'s own name' },
  { code: 'orchestrator', pattern: /\borchestrator(?:_|\b)/i, why: 'the internal role and its tool prefix' },
  { code: 'hidden-marker', pattern: /<!--/, why: 'hidden HTML markup readers cannot see (the transport\'s own dedup marker is appended after this gate and is only a digest, see github-channel.ts)' },
  { code: 'ticket-jargon', pattern: /工单/, why: 'the internal word for a unit of work' },
  { code: 'review-layer', pattern: /review\s*层/i, why: 'the internal review layer' },
  { code: 'followup-pool', pattern: /follow-?up\s*池/i, why: 'the internal follow-up pool' },
  { code: 'assignment-type', pattern: /\bAssignment\b/, why: 'an internal domain type' },
  { code: 'mandate-type', pattern: /\bMandate\b/, why: 'an internal domain type' },
  { code: 'swarm', pattern: /\bswarm\b/i, why: 'the internal multi-agent layer' },
  { code: 'internal-id', pattern: /\b[0-9a-f]{32}\b/i, why: 'the shape of every internal id' },
  { code: 'session-name', pattern: /\b(?:review|worker|orchestrator|maintenance|swarm)-[0-9a-f]{8,}\b/i, why: 'an internal Session name' },
]

/**
 * The first forbidden word in `message`'s text when it goes to GitHub, or undefined when it may be delivered.
 * Only GitHub is gated: a Session or IM conversation is inside the workflow and reads these words every day.
 */
export function outboundProblem(message: Pick<OutboundMessage, 'channel' | 'text'>): string | undefined {
  if (message.channel.source !== 'github') return undefined
  for (const leak of LEAKS) {
    const match = leak.pattern.exec(message.text)
    if (match) return match[0]
  }
  return undefined
}

/** The codes of the forbidden entries, for documentation and tests: what the gate knows about, in its order. */
export const OUTBOUND_LEAK_CODES: readonly string[] = LEAKS.map(leak => leak.code)
