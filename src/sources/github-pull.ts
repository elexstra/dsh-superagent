/** Pull request binding, lifecycle observation, and terminal IM notification helpers. */
import { z } from 'zod'
import { key, liveTicket, type Follow, type OutboundMessage, type ThreadFact, type Ticket, type Trigger } from '../core/index.ts'
import type { Deployment } from '../deployment.ts'
import { chineseText, sameName } from '../infra/text.ts'
import type { SourceContext } from './host.ts'
import { githubAddress, githubPage, githubThread, parseGithubThread, SOURCE, UserSchema } from './github-trigger.ts'

const PullSchema = z.looseObject({
  title: z.string().optional(), state: z.string(), html_url: z.string(), user: UserSchema,
  body: z.string().nullish(), created_at: z.string().optional(),
  merged: z.boolean().optional(), merged_at: z.string().nullish(), closed_at: z.string().nullish(), auto_merge: z.unknown().optional(),
  head: z.looseObject({ sha: z.string(), ref: z.string(), repo: z.looseObject({ full_name: z.string() }).nullish() }),
})
export type Pull = z.infer<typeof PullSchema> & { number: number }
/** Reads a PR from `repository` (the configured one when omitted), which a notification may name in another repository. */
export const readPull = async (ctx: SourceContext, number: number, signal?: AbortSignal, repository?: string): Promise<Pull> => {
  const commands = ctx.commands.withSignal(signal)
  return { ...await (repository ? commands.at(repository) : commands).api(PullSchema, `pulls/${number}`), number }
}
/** A PR a ticket follows: its number, and the repository when it is not the configured one. */
export interface FollowRef { repository?: string; number: number }
/** Reads a Follow's Thread id back: `github:12` is a configured repository's PR, `github:owner/name#12` one elsewhere. */
export const pullRefOf = (thread: string): FollowRef | undefined => {
  const id = thread.startsWith(`${SOURCE}:`) ? thread.slice(SOURCE.length + 1) : ''
  const parsed = parseGithubThread(id)
  return parsed?.number ? parsed : undefined
}
/** The PRs the ticket follows; `open` leaves out the ones already closed. */
export const pullRefsOf = (ticket: Pick<Ticket, 'follows'>, open = false): FollowRef[] =>
  (ticket.follows ?? []).filter(item => !open || !item.closed).flatMap(item => pullRefOf(item.thread) ?? [])
/** The numbers of the configured repository's PRs the ticket follows: a PR elsewhere repeats its number across repositories. */
export const pullsOf = (ticket: Pick<Ticket, 'follows'>, open = false): number[] =>
  pullRefsOf(ticket, open).filter(ref => !ref.repository).map(ref => ref.number)
export const pullOf = (ticket: Pick<Ticket, 'follows'>): number | undefined => pullsOf(ticket, true).at(-1) ?? pullsOf(ticket).at(-1)
/** True when two references name the same PR: numbers repeat across repositories, so both parts are compared. */
export const sameRef = (a: FollowRef, b: FollowRef, configured: string): boolean =>
  a.number === b.number && sameName(a.repository ?? configured, b.repository ?? configured)
/** True when the PR was opened by the agent account from a branch in `repository` (the configured one when omitted), not a fork. */
export const agentPull = (pr: { user: { login: string }; head?: { repo?: { full_name: string } | null } | null },
  deployment: Pick<Deployment, 'github' | 'repository'>, repository?: string): boolean =>
  sameName(pr.user.login, deployment.github.login) && sameName(pr.head?.repo?.full_name ?? '', repository ?? deployment.repository)
/** True when a branch belongs to the ticket: its last path segment is the ticket's short name, such as `agent/<name>`. */
export const ticketBranch = (ticket: Pick<Ticket, 'execution'>, ref: string): boolean =>
  !!ticket.execution?.name && ref.split('/').at(-1) === ticket.execution.name
/** One URL in a description; the punctuation a sentence puts after it is trimmed by URL_TAIL. */
const URL_TEXT = /https?:\/\/[^\s<>"'`]+/g
/** Closing punctuation that ends a sentence after a link rather than the link itself. */
const URL_TAIL = /[.,;:!?，。；：！？、）)\]}】》]+$/
/**
 * `githubAddress` reads Issue and pull URLs; a Discussion is the third kind of related link, which it does not read,
 * so this one pattern names it and every other kind stays in `githubAddress`.
 */
const DISCUSSION_URL = /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/discussions\/\d+\/?(?:[#?][\w=&.%+-]*)?$/i
/** A line saying a search happened, that it found nothing related, and that it was about Issues or Discussions. */
const SEARCHED = /\bsearch(?:ed)?\b|已(?:检索|搜索)|(?:检索|搜索)过/i
const NOTHING = /\bno related\b|无相关|没有相关|未发现相关|未见相关/i
const TOPIC = /issue|discussion|讨论/i

/**
 * True when a PR description names no related Issue, PR or Discussion.
 *
 * A related link is a GitHub URL of the form `https://github.com/<owner>/<repo>/(issues|pull|discussions)/<n>`,
 * in any repository: `githubAddress` reads the Issue and pull forms, and DISCUSSION_URL the Discussion form. A bare
 * `#123` is a reference, not a link, so it does not count. A line that says Issues and Discussions were searched and
 * nothing related was found also satisfies this; the GitHub skill asks for the search terms beside it, and the line
 * is read as written.
 */
export function relatedLinksMissing(body: string | null | undefined): boolean {
  const text = body ?? ''
  for (const url of text.match(URL_TEXT) ?? []) {
    const link = url.replace(URL_TAIL, '')
    if (githubAddress(link) || DISCUSSION_URL.test(link)) return false
  }
  return !text.split('\n').some(line => SEARCHED.test(line) && NOTHING.test(line) && TOPIC.test(line))
}
const AUTO_MERGE_ON: ThreadFact = { label: { zh: '自动合并', en: 'Auto-merge' }, value: { zh: '已开启', en: 'on' } }

/** How a PR relates to a ticket: started from the ticket's source PR, or opened by the agent for the ticket's branch. */
export function ticketPullMatch(ticket: Ticket, source: Trigger | undefined, pr: Pull, deployment: Pick<Deployment, 'github' | 'repository'>, repository?: string): { started: boolean; opened: boolean } {
  const configured = repository ?? deployment.repository
  const started = !ticket.origin.followupOf && source?.source === SOURCE && source.meta.isPr === true && source.meta.number === pr.number
    && sameName(typeof (source.meta as Record<string, unknown>).repository === 'string' ? (source.meta as Record<string, unknown>).repository as string : deployment.repository, configured)
  const opened = agentPull(pr, deployment, repository) && ticketBranch(ticket, pr.head.ref)
  return { started, opened }
}

/**
 * Validates and binds an open PR to a ticket when the PR is either the ticket's origin PR or an agent-authored PR on the ticket's branch, enforcing that one PR binds to at most one open ticket.
 * Returns an error message when binding is rejected, or undefined when the PR is bound or when the PR is not open (which is not an error).
 */
export function claimPull(ctx: SourceContext, ticketId: string, pr: Pull, repository?: string): string | undefined {
  const ticket = ctx.tickets.get(ticketId)
  if (!ticket || !liveTicket(ticket)) return 'Ticket ended because its PR was closed'
  const source = ctx.triggers.get(ticket.origin.triggerId)
  // A follow-up ticket's origin names the conversation its source ticket belongs to; the PR that source started from is
  // not the follow-up's, which binds only a PR it opens itself.
  const { started, opened } = ticketPullMatch(ticket, source, pr, ctx.deployment, repository)
  if (!started && !opened) {
    const { login } = ctx.deployment.github
    return `PR does not belong to this ticket: use the source PR or a PR by ${login} from a branch whose last path segment is DSH_SUPERAGENT_NAME; omit pr_number when no PR exists`
  }
  const ref: FollowRef = { ...repository ? { repository } : {}, number: pr.number }
  const owner = ctx.tickets.open().find(item => pullRefsOf(item, true).some(other => sameRef(other, ref, ctx.deployment.repository)))
  if (owner && owner.id !== ticketId) return 'PR already belongs to another active ticket'
  const follow = ticket.follows?.find(item => item.thread === `${SOURCE}:${githubThread(pr.number, repository)}`)
  if (pr.state === 'open' && (!follow || follow.closed || (opened && !follow.own))) bind(ctx, ticketId, pr, opened, repository)
  return undefined
}
/**
 * Reconciles a polled PR's open/merged/closed state and auto-merge fact with any bound or branch-matching ticket.
 * An open agent PR auto-binds to the single open ticket on its branch unless that ticket already follows another open PR
 * (which only the Executor's report changes).
 * A PR the agent opened in another repository (`repository`) is bound and followed like one of its own: nothing else there
 * is bound, so a PR of somebody else closes no ticket and takes no branch name.
 * @returns whether the PR has ended.
 */
export async function observePull(ctx: SourceContext, pr: Pull, repository?: string): Promise<boolean> {
  const ended = pr.state === 'closed' || !!pr.merged
  const ref: FollowRef = { ...repository ? { repository } : {}, number: pr.number }
  if (ended) closePull(ctx, pr, repository)
  else if (agentPull(pr, ctx.deployment, repository)) {
    const candidates = ctx.tickets.open().filter(ticket => ticketBranch(ticket, pr.head.ref))
    const ticket = candidates.length === 1 ? candidates[0]! : undefined
    // A PR the ticket followed until it closed, and that is open again, is followed again.
    const thread = `${SOURCE}:${githubThread(pr.number, repository)}`
    const reopened = ticket?.follows?.some(item => item.thread === thread && item.closed)
    const only = (candidate: Ticket) => pullRefsOf(candidate, true).every(item => sameRef(item, ref, ctx.deployment.repository))
    if (ticket && (reopened || only(ticket))) claimPull(ctx, ticket.id, pr, repository)
  }
  ctx.threads.describe(`${SOURCE}:${githubThread(pr.number, repository)}`,
    { facts: { autoMerge: !ended && pr.auto_merge != null ? AUTO_MERGE_ON : null } })
  return ended
}
function bind(ctx: SourceContext, ticketId: string, pr: Pull, own: boolean, repository?: string): void {
  const thread = githubThread(pr.number, repository)
  ctx.atomic(() => {
    ctx.tickets.bindThread(ticketId, { source: SOURCE, id: thread }, own)
    ctx.threads.patch(`github:${thread}`, { number: pr.number, isPr: true, url: pr.html_url, prAuthor: pr.user.login })
  })
}
/**
 * Reports a merged or closed PR once to the open tickets that follow it, whose end the core decides.
 * Their subscription to the PR stays so a later human comment there resumes the ticket.
 */
function closePull(ctx: SourceContext, pr: Pull, repository?: string): void {
  const ref: FollowRef = { ...repository ? { repository } : {}, number: pr.number }
  if (!ctx.tickets.open().some(ticket => pullRefsOf(ticket, true).some(item => sameRef(item, ref, ctx.deployment.repository)))) return
  const at = pr.merged_at ?? pr.closed_at ?? new Date().toISOString()
  ctx.tickets.threadClosed({ source: SOURCE, id: githubThread(pr.number, repository) }, pr.merged ? 'merged' : 'closed', at)
}
/**
 * Builds idempotent outbound notices for IM conversations when a ticket ends with its PR (selecting the last-closed PR it
 * opened, else the last one it followed). The notice language follows `request`, the ticket's own request text, and a
 * follow-up ticket's notice names the ticket it takes up after: its words are its review's follow-ups, not the source
 * request's, so the language and the attribution both stay the ticket's.
 */
export function pullEndNotices(ticket: Ticket, request: string, repository: string): OutboundMessage[] {
  const outcome = ticket.ended?.outcome
  const follows = (ticket.follows ?? []).filter(item => item.closed && pullRefOf(item.thread) !== undefined)
  const latest = (items: Follow[]) => items.sort((a, b) => b.closed!.at.localeCompare(a.closed!.at))[0]
  const follow = latest(follows.filter(item => item.own)) ?? latest(follows)
  if ((outcome !== 'merged' && outcome !== 'closed') || !follow) return []
  const ref = pullRefOf(follow.thread)!
  const number = ref.number
  const url = githubPage(ref.repository ?? repository, number, true)
  const from = ticket.origin.followupOf
  const chinese = chineseText(request)
  const text = chinese
    ? outcome === 'merged' ? `[PR #${number}](${url}) 已合并${from ? `（承接工单 ${from}）` : ''}。`
      : `[PR #${number}](${url}) 已关闭，未合并${from ? `（承接工单 ${from}）` : ''}。`
    : outcome === 'merged' ? `[PR #${number}](${url}) has merged${from ? ` (follow-up to ticket ${from})` : ''}.`
      : `[PR #${number}](${url}) was closed without merging${from ? ` (follow-up to ticket ${from})` : ''}.`
  // GitHub timelines and linked issues already show the merge or closure, so GitHub channels are skipped.
  return ticket.channels.filter(channel => channel.source !== SOURCE).map(channel => ({
    id: key('pr-terminal', ref.repository ? `${ref.repository}#${number}` : String(number), channel.source, JSON.stringify(channel.address), outcome), channel, text, kind: 'notice', ticketId: ticket.id }))
}
