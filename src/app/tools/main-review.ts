/** Review-layer main Session tools: review history, review result with own-repo PR gating, and follow-up verification. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { z } from 'zod'
import { ATTENTION_CHECK_MAX, ATTENTION_CLEARED, ATTENTION_HELD, ATTENTION_NONE, UserError, attentionVerdict, designProblem, unclaimedFollowups, unjudgedFollowups } from '../../core/index.ts'
import { latestReport } from '../../core/model.ts'
import { sameName } from '../../infra/text.ts'
import { runAsWorker } from '../../infra/environment.ts'
import { reviewHistory, ReviewHistorySchema } from '../review-history.ts'
import { fail, tool, type Tool } from './tool.ts'
import { reviewSession } from './main-shared.ts'
import type { MainToolsHost } from './main.ts'

/** Parse a GitHub owner/repo from an https/ssh remote URL; returns the `owner/name` path or undefined. */
function githubRepoOfRemote(remote: string): string | undefined {
  const text = remote.trim()
  const match = /^(?:https?:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/\s]+\/[^/\s]+?)(?:\.git)?(?:\/)?$/i.exec(text)
  return match?.[1]
}

/** Read the git origin remote of a worktree and return its GitHub owner/repo when it is one; failures are not evidence. */
async function ownRepoFromWorktree(context: Context, directory: string | undefined): Promise<string | undefined> {
  if (!directory) return undefined
  try {
    const remote = (await runAsWorker(context.subprocess, ['git', '-C', directory, 'config', '--get', 'remote.origin.url'], directory, AbortSignal.timeout(15_000))).trim()
    return githubRepoOfRemote(remote)
  } catch {
    return undefined
  }
}

/** Whether a follow names a GitHub PR thread (`github:<number>` or `github:owner/name#number`). */
function githubPrFollowThread(thread: string): { repo?: string; number: string } | undefined {
  if (!thread.startsWith('github:')) return undefined
  const id = thread.slice('github:'.length)
  const scoped = /^([^/]+\/[^#]+)#(\d+)$/.exec(id)
  if (scoped?.[1] && scoped[2]) return { repo: scoped[1], number: scoped[2] }
  if (/^\d+$/.test(id)) return { number: id }
  return undefined
}

/** The three review-layer tools of the main Session, in the order `mainTools` registers them. */
export function mainReviewTools(host: MainToolsHost, agent: Agent): Tool[] {
  return [
    tool({
      name: 'orchestrator_review_history',
      description: 'Past tickets and decisions by ticket_id or query.',
      schema: ReviewHistorySchema.describe('Pass exactly one of ticket_id (one ticket whole) or query (tickets whose title or scope matches); never neither, never both.'),
      execute: async args => reviewHistory(host.store, args),
    }),
    tool({
      name: 'orchestrator_review_result',
      description: 'The review layer\'s verdict on a ready report: pass settles it; fail resumes the worker with instruction. Check the work against the mandate first.',
      schema: z.object({
        ticket_id: z.string().min(1).describe('The ticket whose ready report was reviewed (required).'),
        passed: z.boolean().describe('True when the delivered work satisfies the mandate; false sends it back (required).'),
        instruction: z.string().optional().describe('For a failed review: what the worker must fix before reporting ready again. Pass a string only with passed: false; omit the key when the review passes — do not send null.'),
        followups: z.array(z.object({
          text: z.string().trim().min(1).max(2000).describe('One follow-up, word for word as the worker or you worded it.'),
          tags: z.array(z.string().trim().min(1).max(24)).min(1).max(4)
            .describe('At least one tag from the followup settings block (read settings/followup), matched word for word: the nature of this item, such as 维护 or 测试. 未分类 is the migration marker and is refused.'),
        }).strict()).max(20).optional().describe('For a passed review: work outside this ticket\'s mandate that a follow-up must take up, each item an object { text, tags: [...] }; top-level text or tags are refused. Omit when there is none. The engine aggregates them itself: one source\'s items first, then a tag pool across sources once it is large enough.'),
        question: z.string().optional().describe('For the one case review cannot decide by itself: a concrete question for a person, which becomes the ticket\'s attention. Requires attention_check, the real-time re-check behind it; a blocker that has cleared must not be asked about. The person\'s reply returns to this review layer, which then turns it into the worker\'s next instruction. Omit the key when there is no question — do not send null.'),
        attention_check: z.string().trim().min(1).max(ATTENTION_CHECK_MAX).optional()
          .describe(`With question, and required there: the real-time re-check of the blocking fact behind the question; the whole text is at most ${ATTENTION_CHECK_MAX} characters. One line per assertion as "assertion → first-hand source → conclusion"; a first-hand source is cmd:<command and its actual output>, file:<path:line>, ticket:<id> (that ticket's assignment and report run and end records) or a URL, and each line names when it was checked. The last line must be exactly ${ATTENTION_HELD} (the blocker still holds now) or ${ATTENTION_NONE} (a pure decision with no blocker). ${ATTENTION_CLEARED} or any other ending is refused: a blocker that has cleared must not be handed to a person — resume the worker with instruction instead.`),
        human_trigger_id: z.string().min(1).optional().describe('When instruction says a person confirmed, authorized or commanded it: the trigger id of that person\'s message. The review layer speaks as a delegate, so without it such an instruction is refused. Omit the key when not needed — do not send null.'),
      }).strict()
        .superRefine((args, ctx) => {
          const check = args.attention_check?.trim() ?? ''
          if (check && !args.question) {
            ctx.addIssue({ code: 'custom', path: ['attention_check'],
              message: 'attention_check records the check behind a question: it is refused without question.' })
            return
          }
          if (!check && args.question) {
            ctx.addIssue({ code: 'custom', path: ['attention_check'],
              message: 'A question for a person needs attention_check: re-verify the blocking fact now and end it with → 仍在 or → 无阻塞; a blocker that has cleared must not be handed to a person — resume the worker with instruction instead.' })
            return
          }
          if (!check) return
          const verdict = attentionVerdict(check)
          if (verdict === 'cleared') {
            ctx.addIssue({ code: 'custom', path: ['attention_check'],
              message: 'attention_check ends with → 已解除: that blocker no longer holds, so it must not be handed to a person — resume the worker with instruction instead.' })
          } else if (verdict === 'unknown') {
            ctx.addIssue({ code: 'custom', path: ['attention_check'],
              message: 'attention_check must end with → 仍在 (a blocker that still holds) or → 无阻塞 (a pure decision); → 已解除 or any other ending is refused.' })
          }
        })
        .describe('Only these keys are accepted: ticket_id, passed, instruction, followups [{ text, tags }], question, attention_check, human_trigger_id; top-level text, tags, summary and facts are refused.'),
      execute: async args => {
        if (args.passed) {
          const current = host.store.tickets.get(args.ticket_id)
          const report = current ? latestReport(current) : undefined
          const trigger = current ? host.store.triggers.get(current.origin.triggerId) : undefined
          const triggerRepo = typeof trigger?.meta.repository === 'string' ? trigger.meta.repository : undefined
          const envRepo = process.env.DSH_SUPERAGENT_GITHUB_REPOSITORY?.trim()
          const gh = (host.store.settings().sources as Record<string, { config?: { repository?: string; repositories?: string[] } } | undefined> | undefined)?.github?.config
          const ownRepos = new Set<string>()
          for (const name of gh?.repositories ?? []) { const value = name?.trim(); if (value) ownRepos.add(value.toLowerCase()) }
          const anchor = gh?.repository?.trim()
          if (anchor) ownRepos.add(anchor.toLowerCase())
          if (envRepo) ownRepos.add(envRepo.toLowerCase())
          const source = trigger?.source
          const isGithub = source === 'github'
          // Explicit repo meta wins. A github-sourced ticket without repo meta targets the configured anchor/env repo.
          const repo = triggerRepo ?? (isGithub ? (envRepo || anchor) : undefined)
          let targetOwnRepo = repo && ownRepos.has(repo.toLowerCase()) ? repo : undefined
          // Gate only with positive own-repo evidence: github source on an own repo, or any source that explicitly names an own repo.
          // This avoids blocking pure local/feishu/doc/session tickets when a default env repo is configured.
          let shouldGate = isGithub ? !!targetOwnRepo : !!(triggerRepo && targetOwnRepo)
          // Swarm tickets may have no worker report (ended_reason "decided"); still gate when they explicitly target an own repo.
          const swarmDecided = !report && (current?.assignments ?? []).some(assignment => !assignment.report && assignment.endedReason === 'decided')
          const changed = report?.changedFiles === true || swarmDecided
          if (changed && !shouldGate && !triggerRepo && ownRepos.size) {
            // Non-GitHub (e.g. RSI/maintenance) triggers may omit trigger.meta.repository even when the worktree is in a self-owned repo.
            // Probe the ticket worktree's git origin as positive evidence only; git/read failure is not evidence and must not mis-block.
            const remoteRepo = await ownRepoFromWorktree(host.context, current?.execution?.directory)
            if (remoteRepo && ownRepos.has(remoteRepo.toLowerCase())) {
              targetOwnRepo = remoteRepo
              shouldGate = true
            }
          }
          if (changed && shouldGate && targetOwnRepo) {
            const anchorRepo = anchor || envRepo
            const hasPrFollow = (current?.follows ?? []).some(follow => {
              const pr = githubPrFollowThread(follow.thread)
              if (!pr) return false
              // Closed-unmerged PR is not acceptable evidence of completed PR flow; merged/closed-by-merge or not-yet-marked-merged stays compatible.
              if (follow.closed && follow.closed.outcome !== 'merged') return false
              if (pr.repo) return sameName(pr.repo, targetOwnRepo)
              // A bare github:<n> names the configured anchor repo only.
              return !!anchorRepo && sameName(anchorRepo, targetOwnRepo)
            })
            if (!hasPrFollow) {
              fail('WRONG_STATE',
                `Ticket ${args.ticket_id} changed files in self-owned public repo ${targetOwnRepo} but no PR follow is bound; pre-close is blocked until the repo PR flow is completed.`,
                'Open a PR from a branch named after this ticket, pass leak scan/review/CI, merge with gh pr merge --squash --delete-branch, sync local main to origin/main and deploy as required, then pass review.')
            }
          }
        }
        const ticket = host.engine.reviewResult(args.ticket_id, args.passed, args.instruction, args.followups, args.question,
          args.attention_check, args.human_trigger_id ? { triggerId: args.human_trigger_id, by: 'review' } : undefined,
          reviewSession(agent.id) ? 'review' : 'orchestrator')
        // 2026-12-20：通过只交预结案（pending_close），工单不结束也不恢复；不通过才带着 instruction 回到 worker。
        return { ticket_id: ticket.id, ended: ticket.ended?.outcome ?? null, pending_close: ticket.pendingClose !== undefined,
          resumed: !ticket.ended && !ticket.pendingClose, followups: ticket.followups ?? [] }
      },
    }),
    tool({
      name: 'orchestrator_verify',
      description: 'Judge the follow-ups a ticket\'s review listed, one verdict per item, before any becomes a ticket. Ask in order: (1) first-hand or relay? A relay (a tool\'s reminder, a report\'s or notice\'s wording, a ticket summary) must be traced to the line it rests on; untraceable is unverified. (2) Does the named file:line, function, error, command output, ticket or log line (runId and time) read now? No: rejected. (3) Is the behaviour intended? Read the design intent from the prompts, docs/, AGENTS.md, README.md, bundles/<name>/index.js, state/*.mjs, profile/ or cordis.patch.yml: a demand the design already intends is invalid, design carrying path:line and the words read there; no such statement means "no design statement", never "by design". (4) Judged before, or already carried by an open ticket? A settled item is not judged twice. (5) Then confirmed. Only confirmed enters the pool; unverified past layer 4 becomes invalid, not returned. This checks the demand, not the work.',
      schema: z.object({
        ticket_id: z.string().min(1).describe('The ticket whose review listed the follow-ups.'),
        verdicts: z.array(z.object({
          followups: z.array(z.string().trim().min(1)).max(20).describe('The items this verdict settles, word for word as the ticket lists them.'),
          state: z.enum(['confirmed', 'rejected', 'invalid', 'unverified']).describe('confirmed: the demand holds and enters the pool; rejected: the entity or symptom cannot be read; invalid: the symptom is real but the design intends it (needs design); unverified: no first-hand source yet.'),
          facts: z.string().trim().min(1).max(3000).describe('The check this verdict rests on, one claim per line as `what holds → first-hand source → conclusion`; a source is file:path:line, cmd:<command and its output>, ticket:<id>, trigger:<id>, runId:<id>, log:<line> or a URL — a summary, a relay, a notice or a report\'s wording is no source.'),
          reason: z.string().trim().min(1).max(2000).describe('One sentence saying what settles it, in the source language.'),
          design: z.string().trim().min(1).max(2000).optional().describe('For invalid: the design decision this demand contradicts, as `path:line` plus the words quoted from there. Allowed paths: the prompts or docs directory, AGENTS.md, README.md, state/<name>.mjs, bundles/<name>/index.js, profile/, cordis.patch.yml; a worktree path or a stray .md outside them is refused.'),
        }).strict()).min(1).max(20).optional()
          .describe('At least one verdict per call when judging follow-ups: each is an object { followups, state, facts, reason, design? } (design only for state invalid); omit verdicts only when close alone is used.'),
        close: z.boolean().optional().describe('Formally close after judging: the review\'s pre-close becomes the end.'),
        close_reason: z.string().trim().min(1).max(2000).optional().describe('With close: what the end records.'),
      }).strict()
        .superRefine((args, ctx) => {
          if (!args.verdicts?.length && !args.close) {
            ctx.addIssue({ code: 'custom', path: ['verdicts'], message: 'Judge follow-ups with verdicts, or settle the ticket\'s pre-close with close' })
          }
          if (args.close_reason && !args.close) {
            ctx.addIssue({ code: 'custom', path: ['close_reason'], message: 'close_reason only applies with close' })
          }
          args.verdicts?.forEach((verdict, index) => {
            if (verdict.state !== 'invalid') return
            const problem = designProblem(verdict.design ?? '')
            if (problem) ctx.addIssue({ code: 'custom', path: ['verdicts', index, 'design'], message: problem })
          })
        })
      ,
      execute: async args => {
        let ticket = host.store.tickets.get(args.ticket_id)
        if (args.verdicts?.length) ticket = host.engine.verifyTicket(args.ticket_id, args.verdicts.map(verdict => ({ ...verdict, items: verdict.followups })))
        if (args.close) ticket = host.engine.closeTicket(args.ticket_id, undefined, args.close_reason)
        if (!ticket) throw new UserError('unknownTicket')
        const all = host.store.tickets.list()
        return { ticket_id: ticket.id, verdicts: (ticket.followupVerdicts ?? []).map(verdict => ({ state: verdict.state, items: verdict.items })),
          pool: unclaimedFollowups(ticket, all), unjudged: unjudgedFollowups(ticket, all), ...(args.close ? { ended: ticket.ended?.outcome ?? null } : {}) }
      },
    }),
  ]
}
