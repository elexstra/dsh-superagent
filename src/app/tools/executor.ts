/** Executor Session tools for reading ticket context, acknowledging requests, managing threads, handing back out-of-scope triggers, and reporting status. */
import { z } from 'zod'
import { key, liveTicket, type EngineForExecutor, type Ticket } from '../../core/index.ts'
import { IM_WORDS, sameName } from '../../infra/text.ts'
import { agentPull, claimPull, pullRefsOf, readPull, relatedLinksMissing, ticketPullMatch } from '../../sources/github-pull.ts'
import { CommentSchema, githubThread } from '../../sources/github-trigger.ts'
import type { SourceContext } from '../../sources/host.ts'
import { readResource, resourceGrammar, ticketRepository, type ResourceHost } from '../resources.ts'
import type { Store } from '../store.ts'
import { threadFollowedNotice } from '../notices.ts'
import type { Sessions } from '../sessions.ts'
import { AcknowledgementSchema, fail, readTool, tool, type Tool } from './tool.ts'


export interface ExecutorToolsHost {
  readonly engine: Pick<EngineForExecutor, 'report' | 'reply' | 'markUnrelated' | 'handback' | 'followForContext'>
  readonly store: Pick<Store, 'tickets' | 'replyStatus' | 'atomic'>
  readonly sessions: Pick<Sessions, 'relay' | 'notify'>
  readonly resources: ResourceHost
  /** GitHub Source context whose pull-request rules govern claiming a reported PR. */
  readonly github: SourceContext
  sendReplies(): Promise<void>
}

export function executorTools(host: ExecutorToolsHost, ticket: Ticket): Tool[] {
  const ticketId = ticket.id
  return [
    tool({
      name: 'orchestrator_feishu_api',
      description: '通过已配置的飞书应用操作消息、云文档、知识库、表格等资源；权限受应用授权与任务范围约束，请求须符合飞书开放平台 API。',
      schema: z.object({
        method: z.enum(['GET', 'POST', 'PATCH', 'PUT', 'DELETE']).describe('The HTTP method of the open-platform API call: GET, POST, PATCH, PUT or DELETE.'),
        path: z.string().regex(/^\/open-apis\/(im|docx|wiki|drive|sheets|bitable|calendar|task)\//)
          .describe('The API path, not a URL: it starts with /open-apis/ and one of im, docx, wiki, drive, sheets, bitable, calendar or task, such as /open-apis/im/v1/messages.'),
        body: z.record(z.string(), z.unknown()).optional()
          .describe('The JSON request body, for POST / PATCH / PUT; query parameters go in params, not here.'),
        params: z.record(z.string(), z.unknown()).optional()
          .describe('Query parameters appended to the path, such as { page_size: 20 }; the request body goes in body.'),
      }).strict(),
      execute: async (args, signal) => {
        const current = host.store.tickets.get(ticketId)
        if (!current || !liveTicket(current)) fail('WRONG_STATE', 'The ticket has ended, so no new external operation can run for it.', 'Do not start new external work; report what you already did instead.')
        return host.resources.commands.withSignal(signal).lark(['api', args.method, args.path, ...(args.body ? ['--body', JSON.stringify(args.body)] : []), ...(args.params ? ['--params', JSON.stringify(args.params)] : [])])
      },
    }),
    readTool('Read one page of a resource of this ticket that resource lists; follow next_offset and next_resource when present.',
      resourceGrammar(true), (resource, offset, limit, signal) => readResource(host.resources, resource, offset, limit, ticketId, signal)),
    tool({
      name: 'orchestrator_ack',
      description: 'Acknowledge one original human request before substantial work; it posts as a reply to that message, or returns dropped for one from a main conversation.',
      schema: z.object({
        trigger_id: z.string().describe('The original human message this acknowledges, by trigger id: one that reached this ticket. A bot, CI or worker report is refused.'),
        text: AcknowledgementSchema.describe(`At most ${IM_WORDS} words; Markdown is supported.`),
      }).strict(),
      execute: async args => {
        const reply = host.engine.reply({ purpose: 'acknowledgement', ticketId, triggerId: args.trigger_id, text: args.text })
        if (reply.status !== 'sent') await host.sendReplies()
        // `Replies` reports `dropped` when the Outbox dropped it at the source; after delivering, the receipt says `sent`.
        return { trigger_id: args.trigger_id, acknowledgement: host.store.replyStatus(reply.id) ?? reply.status, reused: reply.reused }
      },
    }),
    tool({
      name: 'orchestrator_thread_unrelated',
      description: 'Stop following an attached thread not about this ticket; its own threads cannot be dropped.',
      schema: z.object({
        thread: z.string().min(1).describe('The thread key, which trigger/<id> of one of its messages shows as thread, such as feishu:<chat>:<root> or github:<number>.'),
        reason: z.string().trim().min(1).max(300).describe('One sentence on why the thread is not about this ticket.'),
      }).strict(),
      execute: async args => { host.engine.markUnrelated(ticketId, args.thread, args.reason); return { removed: true, thread: args.thread } },
    }),
    tool({
      name: 'orchestrator_thread_follow',
      description: 'Follow a related thread as context.',
      schema: z.object({
        thread: z.string().min(1).describe('Thread key <source>:<id>, such as github:<number> or feishu:<chat>:<root>.'),
        reason: z.string().trim().min(1).max(300).describe('How it relates, in one sentence.'),
      }).strict(),
      execute: async args => host.store.atomic(() => {
        const at = args.thread.indexOf(':')
        if (at < 1 || at === args.thread.length - 1) fail('INVALID_ARGUMENT', 'A thread key is <source>:<id>, such as github:<number>', 'Pass thread as <source>:<id> — copy the key the message shows, such as github:<number> or feishu:<chat>:<root>.')
        const followed = host.engine.followForContext(ticketId, { source: args.thread.slice(0, at), id: args.thread.slice(at + 1) })
        if (followed) host.sessions.notify(...threadFollowedNotice(ticketId, args.thread, args.reason))
        return { followed, thread: args.thread }
      }),
    }),
    tool({
      name: 'orchestrator_trigger_handback',
      description: 'Hand back a message asking for work beyond this ticket or for another one, for a fresh assessment; once per message. queued is false while another ticket still decides it, or when the message was never this ticket\'s to decide (a bot\'s), which is assessed without it.',
      schema: z.object({
        trigger_id: z.string().min(1).describe('The message to hand back, by trigger id: one that reached this ticket and asks for work beyond it.'),
        reason: z.string().trim().min(1).max(300).describe('One sentence on what it asks for beyond this ticket.'),
      }).strict(),
      execute: async args => ({ trigger_id: args.trigger_id, queued: host.engine.handback(ticketId, args.trigger_id, args.reason) }),
    }),
    tool({
      name: 'orchestrator_report',
      description: 'Report progress, ready, blocked, failed or dropped.',
      schema: z.object({
        state: z.enum(['progress', 'ready', 'blocked', 'failed', 'dropped']).describe('progress: still working, it updates the record without pausing; ready: the goal is met and verified; blocked: a missing prerequisite stops it; failed: it actually failed; dropped: nothing is left to do and no person is needed.'),
        summary: z.string().min(1).describe('The report in one or two sentences: what happened now, and what is next (required).'),
        human_action: z.string().trim().min(1).max(1000).nullish().describe('The concrete question the review layer must judge, also with state=progress or blocked; omit to keep the pending one, null to clear it. It reaches review, which asks a person only when it cannot decide.'),
        question_for_trigger_id: z.string().optional().describe('With human_action: the human message that raised the question; the review layer asks it where that person wrote, never in another Source.'),
        pr_number: z.number().int().positive().nullish().describe(`The ticket's PR: its source PR, or one by ${host.github.deployment.github.login} from a branch named after this ticket (DSH_SUPERAGENT_NAME).`),
        reply_to_trigger_id: z.string().optional().describe('The explicit human question this report answers; never for ordinary progress.'),
        changed_files: z.boolean().nullish().describe('这次是否动过代码或文件；ready 且动过时报告必须带 verification，确实没动过就传 false。'),
        verification: z.object({
          command: z.string().trim().min(1).describe('真的跑过的命令，原样写上，连同它证明的具体目标。'),
          output: z.string().trim().min(1).describe('这条命令的实际输出，原样摘录关键部分；它要能看出原问题已消失。'),
        }).strict().nullish().describe('执行 oracle：真的跑过的命令与它的实际输出，必须是对象 { command, output }，不能是一个字符串。ready 且这次动过代码或文件时必须带；只比对格式、结构的断言不算验证。'),
      }).strict(),
      execute: async (args, signal) => {
        const current = host.store.tickets.get(ticketId)
        if (!current || !liveTicket(current)) fail('WRONG_STATE', 'Ticket ended (PR was closed or work finished); do not resume it', 'Stop working this ticket; hand anything left back with orchestrator_trigger_handback.')
        if (args.state === 'ready' && args.changed_files === true && !args.verification) {
          fail('INVALID_ARGUMENT', 'A ready report that changed code or files must carry verification (command and actual output).',
            'Pass verification { command, output }, or changed_files: false when you touched no code or file.')
        }
        // A ticket from another repository reports and binds its PR there, as `orchestrator_read` reads resources there.
        const triggerRepo = ticketRepository(host.resources, ticketId)
        let repository = triggerRepo
        let pull: Awaited<ReturnType<typeof readPull>> | undefined
        if (args.pr_number != null) {
          if (triggerRepo) {
            pull = await readPull(host.github, args.pr_number, signal, triggerRepo)
          } else {
            const deployment = host.github.deployment
            const candidates = deployment.repositories?.length ? deployment.repositories : [deployment.repository].filter(Boolean)
            let firstError: unknown
            let implausible: { pull: Awaited<ReturnType<typeof readPull>>; repository: string | undefined } | undefined
            const source = host.github.triggers.get(current.origin.triggerId)
            for (const candidate of candidates) {
              const candidateRepo = candidate === deployment.repository ? undefined : candidate
              try {
                const found = await readPull(host.github, args.pr_number, signal, candidateRepo)
                const match = ticketPullMatch(current, source, found, deployment, candidateRepo)
                if (match.started || match.opened) {
                  pull = found
                  repository = candidateRepo
                  firstError = undefined
                  break
                }
                if (!implausible) implausible = { pull: found, repository: candidateRepo }
              } catch (error) {
                if (firstError === undefined) firstError = error
              }
            }
            if (!pull) {
              if (implausible) {
                pull = implausible.pull
                repository = implausible.repository
              } else if (firstError) throw firstError
            }
          }
        }
        // The PR the agent opened itself and left open must name its related Issues or Discussions before it is
        // submitted (the GitHub skill's check). This runs before the transaction below, so a refusal binds nothing;
        // a source PR (opened by someone else), a merged or closed one, and a PR outside the agent's own are not held.
        if (pull && pull.state === 'open' && !pull.merged && agentPull(pull, host.github.deployment, repository)
          && relatedLinksMissing(pull.body)) {
          fail('INVALID_ARGUMENT', `PR #${pull.number} has no related Issue or Discussion link in its description.`,
            `Add a ## Related section with the links, or say Issues and Discussions were searched with no related item, then update the PR with \`gh pr edit ${pull.number} --body-file <file>\` and report again.`)
        }
        // Claim the PR, record the report, and queue the relay atomically so a rejected PR claim or invalid report leaves no partial state, and a recorded report always reaches the main Session.
        return host.store.atomic(() => {
          const refused = pull && claimPull(host.github, ticketId, pull, repository)
          if (refused) fail('REFUSED', refused, 'Do not retry the same claim: report the ticket state without binding that PR, or follow the PR the ticket names.')
          const report = { state: args.state, summary: args.summary, ...(args.human_action !== undefined ? { question: args.human_action } : {}),
            ...(args.question_for_trigger_id ? { askedBy: args.question_for_trigger_id } : {}),
            ...(args.reply_to_trigger_id ? { answers: args.reply_to_trigger_id } : {}),
            ...(args.changed_files === undefined || args.changed_files === null ? {} : { changedFiles: args.changed_files }),
            ...(args.verification ? { verification: args.verification } : {}) }
          const updated = host.engine.report(ticketId, report)
          // 2026-11-16 主人定稿：提问先交给 review（ticket.question 唤醒 review），不再直接 relay 主会话。
          const notification = report.question ? 'review' : 'internal_only'
          return { reported: true, notification, ...(updated.attention ? { attention: updated.attention } : {}) }
        })
      },
    }),
    tool({
      name: 'orchestrator_github_review',
      description: 'Submit a GitHub review of this ticket\'s PR.',
      schema: z.object({
        event: z.enum(['APPROVE', 'REQUEST_CHANGES', 'COMMENT']).describe('APPROVE, REQUEST_CHANGES or COMMENT: REQUEST_CHANGES needs body with the findings.'),
        body: z.string().trim().max(10000).describe('The review text; REQUEST_CHANGES needs the findings.'),
        commit: z.string().optional().describe('The commit that was reviewed; omit to review the head the tool reads now.'),
      }).strict(),
      execute: async (args, signal) => {
        const current = host.store.tickets.get(ticketId)
        if (!current || !liveTicket(current)) fail('WRONG_STATE', 'Ticket ended; its pull request is no longer followed', 'No review is possible; report the state instead.')
        const ref = pullRefsOf(current, true).at(-1) ?? pullRefsOf(current).at(-1)
        if (!ref) fail('WRONG_STATE', 'This ticket follows no pull request to review', 'Bind the PR first with orchestrator_report (pr_number), then review it.')
        const pr = await readPull(host.github, ref.number, signal, ref.repository)
        if (args.commit && args.commit !== pr.head.sha) fail('WRONG_STATE', `The head moved to ${pr.head.sha}: review that commit, not ${args.commit}`, `Omit commit to review the current head, or pass ${pr.head.sha}.`)
        if (args.event === 'REQUEST_CHANGES' && !args.body) fail('INVALID_ARGUMENT', 'REQUEST_CHANGES needs the findings in body', 'Write the findings in body, or use event COMMENT for a note without them.')
        const { login } = host.github.deployment.github
        const commands = host.github.commands.withSignal(signal)
        const target = ref.repository ? commands.at(ref.repository) : commands
        const reviews = await target.pages(CommentSchema, `pulls/${ref.number}/reviews?per_page=100`)
        const mine = sameName(pr.user.login, login) || reviews.some((review: { user: { login: string } }) => sameName(review.user.login, login))
        const channel = { source: 'github', thread: `github:${githubThread(ref.number, ref.repository)}`,
          address: { number: String(ref.number), ...ref.repository ? { repository: ref.repository } : {}, ...mine ? { mine: 'true' } : {},
            review: args.event, commit: pr.head.sha } }
        const id = key('github-review', ticketId, ref.repository ?? '', String(ref.number), pr.head.sha, args.event)
        host.github.notify({ id, channel, text: args.body, kind: 'reply', ticketId })
        await host.sendReplies()
        return { event: args.event, number: ref.number, repository: ref.repository ?? host.github.deployment.repository,
          commit: pr.head.sha, status: host.store.replyStatus(id) ?? 'pending' }
      },
    }),
  ]
}
