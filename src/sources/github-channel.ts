/** GitHub outbound channel: posts issue/PR comments and review thread replies under the agent account. */
import { z } from 'zod'
import { key, type OutboundMessage } from '../core/index.ts'
import { repositoriesOf } from '../deployment.ts'
import { CliError } from '../infra/commands.ts'
import { sameName } from '../infra/text.ts'
import type { SourceContext } from './host.ts'
import type { ChannelLink, ChannelLinks } from './kind.ts'
import { githubAddress, githubPage } from './github-trigger.ts'

const CommentSchema = z.looseObject({
  id: z.number(), body: z.string().nullish(), in_reply_to_id: z.number().nullish(), user: z.looseObject({ login: z.string() }).nullish(),
})
/**
 * The marker a posted comment carries so a retry finds it instead of posting twice: a short digest of the message id,
 * wrapped in an HTML comment so readers do not see it. It deliberately says nothing: no framework or tool name, and
 * not the id itself, so the comment cannot be tied back to an internal record by reading or searching it. Only
 * de-duplication reads it, by comparing the exact string.
 *
 * The outbound gate (`outboundProblem` in app/outbound.ts) blocks `<!--` in a message body, and this marker is not a
 * conflict with it: the gate judges the body before the transport runs, while this marker is appended here, after the
 * gate, by the transport itself, and carries no internal semantics (only a digest of the id).
 */
export const markerOf = (messageId: string): string => `<!-- ${key('github-marker', messageId).slice(0, 16)} -->`
/** True when an issue is permanently deleted (410) or locked (403); 404 is retried because it can indicate temporary permission loss on a private repo. */
const gone = (error: unknown): boolean => error instanceof CliError
  && (error.code === 410 || (error.code === 403 && /locked/i.test(error.message)))
const missing = (error: unknown): boolean => error instanceof CliError && (error.code === 404 || error.code === 410)
/**
 * Posts a comment or review-thread reply with an embedded HTML marker so retries do not create duplicate comments.
 * An address naming another repository replies there. A watched repository is always answered; outside the watched list
 * only a conversation the agent opened or commented in is answered, so the Source does not speak where the agent took no part. That refusal
 * reports `'gone'` because no retry can change it; the Trigger gate (`channel.allowed`) already drops such addresses.
 */
export async function sendGithub(host: Pick<SourceContext, 'commands'>, message: OutboundMessage): Promise<'sent' | 'gone'> {
  const { commands } = host
  const { repository, github } = commands.deployment
  const number = Number(message.channel.address.number)
  if (!number) throw new Error('Missing GitHub reply target')
  // Trigger addresses name their repository only when it is not the anchor one.
  const elsewhere = message.channel.address.repository
  const foreign = !!elsewhere && !repositoriesOf(commands.deployment).some(name => sameName(name, elsewhere))
  // The CLI view follows the address's repository, not the reply permission: a watched secondary repository is not foreign
  // but still posts to its own repository.
  const target = elsewhere && !sameName(elsewhere, repository) ? commands.at(elsewhere) : commands
  try {
    // A review is a verdict on one commit, not a comment: the event says what it decided and the commit pins what was read.
    const review = message.channel.address.review
    if (review) {
      const marker = markerOf(message.id)
      const commit = message.channel.address.commit ?? ''
      if (!commit) throw new Error('A review needs the commit it was written against')
      const body = message.text.trim() ? `${message.text}\n\n${marker}` : marker
      // The marker lives in the review body, so the reviews list is what proves a retry already landed.
      const reviews = await target.pages(CommentSchema, `pulls/${number}/reviews?per_page=100`)
      const posted = (item: z.infer<typeof CommentSchema>) => sameName(item.user?.login ?? '', github.login)
        && (item.body ?? '').includes(marker) && item.commit_id === commit
      if (reviews.some(posted)) return 'sent'
      const speaks = !foreign || message.channel.address.mine === 'true'
        || reviews.some(item => sameName(item.user?.login ?? '', github.login))
      if (!speaks) return 'gone'
      await target.api(z.unknown(), `pulls/${number}/reviews`, '--method', 'POST',
        '-f', `commit_id=${commit}`, '-f', `event=${review}`, '-f', `body=${body}`)
      return 'sent'
    }
    // Retained trigger URLs also route replies queued before thread-aware delivery.
    const address = githubAddress(message.channel.address.url ?? '')
    let rootId: number | undefined
    if (address?.pr && address.discussion && address.number === number) {
      // Fall back to a top-level PR comment if the target inline review comment was deleted.
      const source = await target.api(CommentSchema, `pulls/comments/${address.discussion}`)
        .catch((error: unknown) => { if (missing(error)) return undefined; throw error })
      rootId = source ? source.in_reply_to_id ?? source.id : undefined
    }
    const path = rootId === undefined ? `issues/${number}/comments` : `pulls/${number}/comments`
    const marker = markerOf(message.id)
    const sent = (comment: z.infer<typeof CommentSchema>) => sameName(comment.user?.login ?? '', github.login)
      && (rootId === undefined || comment.in_reply_to_id === rootId) && (comment.body ?? '').includes(marker)
    const comments = await target.pages(CommentSchema, path)
    if (comments.some(sent)) return 'sent'
    // 跨仓库的回复判据：被监听仓库、作者是我（读取时记在 address.mine），或我在这个会话留过评论。评论列表本来就要读一遍去重，
    // 判据不另发请求。
    const speaks = !foreign || message.channel.address.mine === 'true'
      || comments.some(comment => sameName(comment.user?.login ?? '', github.login))
    if (!speaks) return 'gone'
    const placement = rootId === undefined ? path : `${path}/${rootId}/replies`
    await target.api(z.unknown(), placement, '--method', 'POST', '-f', `body=${message.text}\n\n${marker}`)
    return 'sent'
  } catch (error) {
    if (gone(error)) return 'gone'
    throw error
  }
}
export function githubLink(address: Record<string, string>, links: ChannelLinks): ChannelLink {
  const number = address.number ?? ''
  const repository = address.repository ?? links.repository
  const review = !!repository && !!githubAddress(address.url ?? '')?.discussion
  // Another repository's number repeats in this one, so its link says which repository it is.
  const name = address.repository && !sameName(address.repository, links.repository ?? '') ? `${address.repository}#${number}` : `#${number}`
  return { url: address.url ?? (repository ? githubPage(repository, Number(number)) : ''),
    label: review ? { zh: `GitHub ${name} 的 review 讨论`, en: `Review discussion on GitHub ${name}` }
      : { zh: `GitHub ${name}`, en: `GitHub ${name}` } }
}
