/** Normalizes GitHub issues, pull requests, comments, reviews, and CI transitions into domain Triggers. */
import { z } from 'zod'
import { key, type ChannelRef, type Trigger } from '../core/index.ts'
import { escapeRegExp, sameName } from '../infra/text.ts'

export const SOURCE = 'github'
/**
 * Thread id of an Issue or PR: its number in the configured repository, `owner/name#number` in any other. Numbers repeat across
 * repositories, so a Thread, its read cursor, and its CI state are named by this id rather than by the bare number.
 */
export const githubThread = (number: number, repository?: string): string => repository ? `${repository}#${number}` : String(number)
/** Reads a Thread id back into its repository (`undefined` for the configured repository) and number. */
export function parseGithubThread(id: string): { repository?: string; number: number } | undefined {
  const elsewhere = /^(.+)#(\d+)$/.exec(id)
  if (elsewhere) return { repository: elsewhere[1]!, number: Number(elsewhere[2]) }
  return /^\d+$/.test(id) ? { number: Number(id) } : undefined
}
/** Where a Trigger's Issue or PR lives, and whether the agent may comment there. */
export interface GithubPlace {
  /** Owner/name of the repository; absent for the configured one, which the Source writes to as it always has. */
  repository?: string
  /**
   * True when the agent opened the thread or has commented in it. Outside the configured repository a reply needs it: the Source
   * follows other people's repositories to read and to open tickets, never to speak where the agent took no part.
   */
  mine?: boolean
  /**
   * True only when the repository is known to be private (the setup probe, the account scan, or the notification said so).
   * It is written into the Channel's address as `private: 'true'`; an absent mark means public, so lifecycle status and
   * internal asks never leave through a repository whose visibility is unknown (fail closed, see `publicChannel` in core).
   */
  private?: boolean
}
/** GitHub reply address: issue/PR conversation, or a review thread when `url` points at a discussion comment. */
export const githubChannel = (number: number, url?: string, place: GithubPlace = {}): ChannelRef =>
  ({ source: SOURCE, thread: `${SOURCE}:${githubThread(number, place.repository)}`,
    address: { number: String(number), ...(url ? { url } : {}), ...(place.repository ? { repository: place.repository } : {}),
      ...(place.mine ? { mine: 'true' } : {}), ...(place.private ? { private: 'true' } : {}) } })
export const githubPage = (repository: string, number: number, pr = false): string =>
  `https://github.com/${repository}/${pr ? 'pull' : 'issues'}/${number}`
/** Parses a web or API URL for an Issue, PR, or review comment, whatever repository it names; returns undefined for other URLs. */
export function githubAddress(url: string): { repository: string; number: number; pr: boolean; discussion?: number } | undefined {
  const address = /^https:\/\/(?:api\.github\.com\/repos|github\.com)\/([^/]+\/[^/]+)\/(issues|pulls?)\/(\d+)\/?(?:#discussion_r(\d+)|#[\w-]*)?$/i
  const match = address.exec(url)
  if (!match) return undefined
  return { repository: match[1]!, number: Number(match[3]), pr: match[2]!.toLowerCase() !== 'issues', ...match[4] ? { discussion: Number(match[4]) } : {} }
}
/** GitHub returns a deleted account as `null` and displays it as `ghost`. */
export const UserSchema = z.looseObject({ login: z.string(), type: z.string().optional() }).nullable()
  .transform(user => user ?? { login: 'ghost', type: 'User' })
/**
 * A GitHub comment or review; a review carries `state` and `commit_id`, and an inline review comment carries its file,
 * line, diff hunk, and `in_reply_to_id` (the root comment ID of its review thread).
 */
export const CommentSchema = z.looseObject({
  id: z.number(), body: z.string().nullish(), user: UserSchema, html_url: z.string().nullish(),
  created_at: z.string().nullish(), updated_at: z.string().nullish(), submitted_at: z.string().nullish(),
  state: z.string().nullish(), commit_id: z.string().nullish(),
  path: z.string().nullish(), line: z.number().nullish(), original_line: z.number().nullish(), diff_hunk: z.string().nullish(),
  in_reply_to_id: z.number().nullish(),
})
export type GithubComment = z.infer<typeof CommentSchema>
/** An Issue as `issues/<number>` returns it; GitHub sets `pull_request` when the number is a pull request. */
export const IssueSchema = CommentSchema.extend({
  number: z.number(), title: z.string(), state: z.string(), created_at: z.string(), html_url: z.string(),
  pull_request: z.looseObject({ url: z.string() }).nullish(),
})
export type GithubIssue = z.infer<typeof IssueSchema>
type Opened = Pick<GithubIssue, 'number' | 'title' | 'body' | 'user' | 'created_at' | 'html_url'>
export interface PullRef extends GithubPlace { number: number; isPr: boolean; url?: string; prAuthor?: string }
/**
 * True when GitHub reports the account as a regular user rather than a bot or GitHub App.
 * Review bots running under ordinary user accounts count as human here; the prompts identify which accounts are automated.
 */
export const isHumanLogin = (user: { login: string; type?: string }): boolean =>
  !/\[bot\]$/.test(user.login) && (!user.type || user.type === 'User')
/** Formats an inline review comment's file:line and the trailing lines of its diff hunk, which GitHub ends at the commented line. */
export function reviewPlace(comment: GithubComment): string {
  const line = comment.line ?? comment.original_line
  const hunk = (comment.diff_hunk ?? '').split('\n').slice(-3).join('\n')
  return [`${comment.path}${line != null ? `:${line}` : ''}`, hunk].filter(Boolean).join('\n')
}
function commentText(comment: GithubComment, kind: 'conversation' | 'inline' | 'review'): string {
  const decided = kind === 'review' && comment.state && comment.state !== 'COMMENTED'
  const decision = decided ? `${comment.state} review of commit ${comment.commit_id ?? 'unknown'}` : ''
  const place = kind === 'inline' && comment.path ? reviewPlace(comment) : ''
  return [decision, place, comment.body ?? ''].filter(Boolean).join('\n\n')
}
export const mentions = (text: string, login: string): boolean =>
  new RegExp(`(?:^|[^a-zA-Z0-9_@])@${escapeRegExp(login)}(?![a-zA-Z0-9_-])`, 'i').test(text)
const author = (user: { login: string; type?: string }, agent: string) =>
  ({ actor: { source: SOURCE, id: user.login }, human: isHumanLogin(user) && !sameName(user.login, agent) })
/** Facts a Trigger states about where its Issue or PR lives; `replied` is the trigger-side name of `GithubPlace.mine`. */
const placeFacts = (place: GithubPlace): Record<string, unknown> =>
  ({ ...place.repository ? { repository: place.repository } : {}, ...place.mine ? { replied: true } : {} })
/** Builds a trigger for a comment or review; text is empty for a bodyless comment or a `COMMENTED` review without a body. */
export function commentTrigger(comment: GithubComment, ref: PullRef, kind: 'conversation' | 'inline' | 'review', agent: string): Trigger {
  const at = comment.updated_at ?? comment.submitted_at ?? comment.created_at ?? new Date().toISOString()
  const version = comment.updated_at ?? comment.submitted_at ?? ''
  const id = key('github-comment', comment.html_url ?? `${SOURCE}:${githubThread(ref.number, ref.repository)}`, String(comment.id), version)
  return { id, source: SOURCE, threads: [{ source: SOURCE, id: githubThread(ref.number, ref.repository) }], ...author(comment.user, agent), at,
    text: commentText(comment, kind),
    ...(mentions(comment.body ?? '', agent) ? { addressed: 'mention' as const } : {}),
    channel: githubChannel(ref.number, comment.html_url ?? undefined, ref),
    ...(comment.html_url ?? ref.url ? { url: comment.html_url ?? ref.url } : {}),
    meta: { number: ref.number, isPr: ref.isPr, ...(ref.prAuthor ? { prAuthor: ref.prAuthor } : {}), commentId: comment.id, kind,
      ...placeFacts(ref),
      ...comment.path ? { path: comment.path, line: comment.line ?? comment.original_line ?? null } : {},
      ...comment.in_reply_to_id ? { inReplyTo: comment.in_reply_to_id } : {} } }
}
/**
 * Builds the trigger for a newly opened Issue's title and body.
 * The ID is the same as when Issue bodies were stored previously, so already-stored bodies are not ingested again.
 */
export function issueTrigger(issue: Opened, agent: string, place: GithubPlace = {}): Trigger {
  const body = issue.body ?? ''
  return { id: key('github-issue', githubThread(issue.number, place.repository)), source: SOURCE,
    threads: [{ source: SOURCE, id: githubThread(issue.number, place.repository) }], ...author(issue.user, agent), at: issue.created_at,
    text: `${issue.title}\n\n${body}`,
    ...(mentions(body, agent) ? { addressed: 'mention' as const } : {}),
    channel: githubChannel(issue.number, issue.html_url, place), url: issue.html_url,
    meta: { number: issue.number, isPr: false, kind: 'issue', ...placeFacts(place) } }
}
/**
 * Builds the trigger for a newly opened PR's title and description.
 * PR and Issue numbers share one sequence in GitHub and never collide within a repository, so this reuses `issueTrigger`'s
 * `github-issue` ID format, qualified by the repository as the Thread is.
 */
export function pullTrigger(pull: Opened, agent: string, place: GithubPlace = {}): Trigger {
  return { ...issueTrigger(pull, agent, place), meta: { number: pull.number, isPr: true, prAuthor: pull.user.login, kind: 'pull', ...placeFacts(place) } }
}
/**
 * Builds a trigger for a default-branch CI transition; default-branch CI has no person to reply to, so it has no `channel`.
 * The anchor repository keeps `ci:<branch>` and its old Trigger ID; any other watched repository names itself in the IDs.
 */
export function branchCiTrigger(branch: string, sha: string, revision: number, summary: string, url: string, repository?: string): Trigger {
  const thread = repository ? `ci:${repository}:${branch}` : `ci:${branch}`
  return { id: key('github-ci', repository ? `branch:${repository}:${branch}` : `branch:${branch}`, String(revision)), source: SOURCE,
    threads: [{ source: SOURCE, id: thread }], actor: { source: SOURCE, id: '' }, human: false, at: new Date().toISOString(),
    text: summary, url, meta: { ci: true, branch, sha, revision, ...repository ? { repository } : {} } }
}
export function ciTrigger(pr: { number: number; html_url: string; user: { login: string } }, revision: number, summary: string, place: GithubPlace = {}): Trigger {
  return { id: key('github-ci', githubThread(pr.number, place.repository), String(revision)), source: SOURCE, threads: [{ source: SOURCE, id: githubThread(pr.number, place.repository) }], actor: { source: SOURCE, id: '' }, human: false, at: new Date().toISOString(),
    text: summary, channel: githubChannel(pr.number, undefined, place), url: pr.html_url,
    meta: { number: pr.number, isPr: true, prAuthor: pr.user.login, ci: true, revision, ...placeFacts(place) } }
}

/** The three viewer lists of the review queue: PRs awaiting the agent's review, its own, and the ones it takes part in. */
export type ReviewList = 'reviewRequested' | 'authored' | 'involved'
/** Every list, in the order the queue reads them. */
export const REVIEW_LISTS: readonly ReviewList[] = ['reviewRequested', 'authored', 'involved']
/** How each list is named in a Trigger's text. */
const LIST_TITLES: Readonly<Record<ReviewList, string>> = {
  reviewRequested: 'Your review is requested', authored: 'Your pull request', involved: 'A pull request you take part in',
}
/** One entry of one viewer list, with what the queue read about it and where the PR lives. */
export interface ReviewQueueItem {
  list: ReviewList
  number: number
  title: string
  /** Owner/name of the repository the PR lives in; a queue entry always names one, the configured repository included. */
  repository: string
  /** Login of the PR's author, which is the Trigger's actor: a queue entry carries no message of its own. */
  author: string
  /** Head commit the entry was read at; a new commit is a new state of the same PR. */
  sha: string
  updatedAt: string
  /** The agent's own last review on the PR, when it has one. */
  mine?: { state: string; commit?: string | null } | undefined
  /** The last review by anybody else that decided something, which says whether the PR already carries a verdict. */
  latest?: { state: string; by: string } | undefined
  /** One line about CI, as ciSummary writes it; absent on a still-open entry, which reads no PR detail. */
  checks?: string
  place: GithubPlace
  /** True when the entry is unchanged and no ticket follows the PR: the queue repeats it as a candidate. */
  stillOpen?: boolean
}
/** The text of a queue entry: the list it came from, then who wrote the PR, what it awaits, and its CI. */
function reviewQueueText(item: ReviewQueueItem): string {
  const mine = item.mine
    ? `your last review: ${item.mine.state}` + (item.mine.commit ? ` on ${item.mine.commit.slice(0, 7)}` : '')
    : 'you have not reviewed it'
  const latest = item.latest ? `latest review: ${item.latest.state} by ${item.latest.by}` : 'no review yet'
  return [`${LIST_TITLES[item.list]}: ${item.repository}#${item.number} "${item.title}"`,
    `author @${item.author} | head ${item.sha.slice(0, 7)} | updated ${item.updatedAt} | ${item.checks ?? ''} | ${latest} | ${mine}`,
    ...item.stillOpen ? ['still open: no ticket follows it'] : []
  ].join('\n')
}
/**
 * Builds the trigger of one queue entry. Its ID carries the list, the Thread, and the state that was read, so a list returning
 * the same entry at the same head and the same reviews emits nothing; the Thread is the PR's own, so a reply lands on the PR
 * wherever it lives and a ticket opened from this entry follows that PR.
 */
export function reviewQueueTrigger(item: ReviewQueueItem, agent: string): Trigger {
  const thread = githubThread(item.number, item.place.repository)
  const fingerprint = `${item.sha}@${item.updatedAt}@${item.mine?.state ?? ''}@${item.latest?.state ?? ''}`
  const url = `https://github.com/${item.repository}/pull/${item.number}`
  return {
    id: key(item.stillOpen ? 'github-still-open' : 'github-review-queue', item.list, thread, fingerprint),
    source: SOURCE, threads: [{ source: SOURCE, id: thread }], ...author({ login: item.author }, agent), at: new Date().toISOString(),
    text: reviewQueueText(item), channel: githubChannel(item.number, url, item.place), url,
    meta: { kind: 'reviewQueue', list: item.list, number: item.number, isPr: true, prAuthor: item.author, sha: item.sha,
      ...placeFacts(item.place), ...item.stillOpen ? { stillOpen: true } : {} },
  }
}
