/** Binds a ticket's worktree branch to a Forge change request, and relays a panel review back into the ticket chain. */
import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import { liveTicket, type Ticket } from '../core/index.ts'
import { runAsWorker } from '../infra/environment.ts'

/** A repository as a Forge provider names it (`@deepseek-ai/dsh-experimental-forge` `ForgeRepository`). */
export interface ForgeRepositoryRef { forge: string; host: string; owner: string; name: string }
/** One change request of a repository (`ChangeRequestRef`). */
export interface ForgeChangeRequestRef { repository: ForgeRepositoryRef; number: number }
/** The snapshot fields this module reads (`ChangeRequestSnapshot`). */
interface ForgeSnapshot { headSha: string; state: 'open' | 'closed' | 'merged'; reviewDecision: 'approved' | 'changes-requested' | 'review-required' | 'none' }
/** The latest polling result of a change request (`ChangeRequestUpdate`). */
interface ForgeUpdate { snapshot?: ForgeSnapshot; failure?: { code: string; message: string } }
/** One submitted review as `readActivity` reports it (`ChangeRequestActivityEntry`). */
interface ForgeActivityEntry { kind: string; verdict?: string; body?: string; url?: string | null }
/**
 * What this module calls of `ctx.forge`. The Forge bundle is optional in a profile, so it is read with `ctx.get`
 * and every call site degrades when the service is absent; the shapes follow the host's published service API.
 */
export interface ForgeService {
  repositoryFromRemote(url: string): ForgeRepositoryRef | undefined
  findByHead(repository: ForgeRepositoryRef, branch: string, signal: AbortSignal): Promise<readonly ForgeChangeRequestRef[]>
  changeRequestUrl(ref: ForgeChangeRequestRef): string
  changeRequestFromUrl(url: string): ForgeChangeRequestRef | undefined
  latest(ref: ForgeChangeRequestRef): ForgeUpdate | undefined
  refresh(ref: ForgeChangeRequestRef): void
  readActivity?(ref: ForgeChangeRequestRef, signal: AbortSignal): Promise<readonly ForgeActivityEntry[] | { code: string; message: string }>
}
/** What this module calls of `ctx.forgeSession`. */
export interface ForgeSessionService { track(session: Session, url: string): void }
/** `ctx.forge`, or undefined when the profile does not mount the Forge bundle. */
export const forgeOf = (ctx: Context): ForgeService | undefined => ctx.get('forge') as ForgeService | undefined
/** `ctx.forgeSession`, or undefined when the Forge Session binding is not mounted. */
export const forgeSessionOf = (ctx: Context): ForgeSessionService | undefined => ctx.get('forgeSession') as ForgeSessionService | undefined
/** Whether two references name the same change request (repository identity is case-insensitive). */
export const sameRef = (a: ForgeChangeRequestRef, b: ForgeChangeRequestRef): boolean =>
  a.number === b.number && a.repository.forge.toLowerCase() === b.repository.forge.toLowerCase()
  && a.repository.host.toLowerCase() === b.repository.host.toLowerCase()
  && a.repository.owner.toLowerCase() === b.repository.owner.toLowerCase()
  && a.repository.name.toLowerCase() === b.repository.name.toLowerCase()
/** The branch a worktree has checked out, or `detached@<head prefix>` for a detached head; undefined when git cannot say. */
async function branchOf(ctx: Context, directory: string, signal: AbortSignal): Promise<string | undefined> {
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(15_000)])
  try {
    const branch = (await runAsWorker(ctx.subprocess, ['git', '-C', directory, 'rev-parse', '--abbrev-ref', 'HEAD'], directory, bounded)).trim()
    if (branch !== '' && branch !== 'HEAD') return branch
    const head = (await runAsWorker(ctx.subprocess, ['git', '-C', directory, 'rev-parse', 'HEAD'], directory, bounded)).trim()
    return head === '' ? undefined : `detached@${head.slice(0, 12)}`
  } catch { return undefined }
}
/**
 * Binds the ticket's worktree branch to its Forge change request on `session`, and records the address on the ticket so
 * its review prompt can name it. A provider that is absent, serves no checkout of this directory, or finds no open
 * change request changes nothing; a failed lookup is reported and changes nothing.
 */
export async function bindForgeChangeRequest(options: {
  context: Context; ticket: Ticket; session: Session; signal: AbortSignal; report(message: string): void
  save(ticket: Ticket): void
}): Promise<void> {
  const { context, ticket, session, signal, report, save } = options
  const forge = forgeOf(context)
  const forgeSession = forgeSessionOf(context)
  const directory = ticket.execution?.directory
  if (!forge || !forgeSession || !directory) return
  try {
    const repository = forge.repositoryFromRemote(directory)
    if (!repository) return
    const branch = await branchOf(context, directory, signal)
    if (!branch) return
    const ref = (await forge.findByHead(repository, branch, signal))[0]
    if (!ref) return
    const url = forge.changeRequestUrl(ref)
    forgeSession.track(session, url)
    if (ticket.forgeCr?.url !== url) save({ ...ticket, forgeCr: { url, branch } })
  } catch (error) {
    report(`Forge change-request binding skipped: ${error instanceof Error ? error.message : String(error)}`)
  }
}
/** How long after a submitted review the panel's polled snapshot is read, and how many times it is retried. */
const POLL_WAIT_MS = 3000, POLL_TRIES = 4
/** What a change-request review can reach of the chain: the ticket store, the review decision, and the review Session. */
export interface ForgeReviewHost {
  readonly context: Context
  readonly store: { tickets: { open(): Ticket[]; get(id: string): Ticket | undefined }; atomic(fn: () => void): void }
  readonly engine: { reviewResult(ticketId: string, passed: boolean, instruction?: string): unknown }
  readonly sessions: { prompt(sessionId: string, requestId: string, text: string, mode: 'queue'): Promise<unknown> }
  readonly lifetime: AbortSignal
  report(message: string): void
}
/**
 * Subscribes to `forge/review-changed` and turns a REQUEST_CHANGES verdict on a ticket's bound change request into a
 * `passed=false` review decision, so the worker gets the panel's findings as its next instruction.
 *
 * The chain closes tickets when their review passes, and a ticket that ended cannot be woken again: a panel review
 * that arrives after that is reported and dropped, which is the documented boundary of this path.
 * The event carries the head commit but not the verdict, so the polled snapshot is read after the registry refreshes it.
 * @returns the disposer that removes the subscription and its timers.
 */
export function watchForgeReviews(host: ForgeReviewHost): () => void {
  const context = host.context, forge = forgeOf(context)
  if (!forge) return () => {}
  const seen = new Map<string, string>()
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const ticketOf = (ref: ForgeChangeRequestRef): Ticket | undefined => {
    for (const ticket of host.store.tickets.open()) {
      const url = ticket.forgeCr?.url
      const bound = url ? forge.changeRequestFromUrl(url) : undefined
      if (bound && sameRef(bound, ref)) return ticket
    }
    return undefined
  }
  const reviewBody = async (ref: ForgeChangeRequestRef): Promise<string> => {
    if (!forge.readActivity) return ''
    try {
      const activity = await forge.readActivity(ref, host.lifetime)
      if (!Array.isArray(activity)) return ''
      const review = [...activity].reverse().find(entry => entry.kind === 'review' && entry.verdict === 'changes-requested' && entry.body)
      return review?.body?.trim() ?? ''
    } catch { return '' }
  }
  const judge = (ref: ForgeChangeRequestRef, ticketId: string, headSha: string, attempt: number): void => {
    if (host.lifetime.aborted) return
    const update = forge.latest(ref)
    const snapshot = update?.snapshot
    if (!snapshot || snapshot.headSha !== headSha) {
      if (attempt + 1 < POLL_TRIES) retry(ref, ticketId, headSha, attempt + 1)
      return
    }
    if (snapshot.reviewDecision !== 'changes-requested') { seen.delete(`${ticketId}:${headSha}`); return }
    const ticket = host.store.tickets.get(ticketId)
    if (!ticket || !liveTicket(ticket)) { host.report(`Forge review of ${ref.repository.name}#${ref.number} arrived after ticket ${ticketId} ended; dropped`); return }
    void reviewBody(ref).then((body) => {
      const url = forge.changeRequestUrl(ref)
      const findings = body ? `面板上的打回意见：\n${body}\n` : '打开面板读打回意见。'
      host.engine.reviewResult(ticketId, false, `Forge 面板评审（人）在变更请求 ${url} 的提交 ${headSha.slice(0, 12)} 上给出 REQUEST_CHANGES：${findings}逐条处理后重新报告 ready。`)
    })
  }
  const retry = (ref: ForgeChangeRequestRef, ticketId: string, headSha: string, attempt: number): void => {
    const timer = setTimeout(() => { timers.delete(timer); judge(ref, ticketId, headSha, attempt) }, POLL_WAIT_MS)
    timers.add(timer)
  }
  const handler = (ref: ForgeChangeRequestRef, change: { kind: string; headSha?: string }): void => {
    if (change?.kind !== 'submit' || !change.headSha) return
    const ticket = ticketOf(ref)
    if (!ticket) return
    const key = `${ticket.id}:${change.headSha}`
    if (seen.has(key)) return
    seen.set(key, change.headSha)
    forge.refresh(ref)
    retry(ref, ticket.id, change.headSha, 0)
  }
  const off = context.on('forge/review-changed' as never, handler as never) as unknown as () => void
  return () => {
    off()
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
  }
}
