/** GitHub source kind definition, notification and repository polling loops, and Cordis plugin entry. */
import type { Context } from '@deepseek-ai/cordis'
import { key, type Thread, type Trigger } from '../core/index.ts'
import { sameName } from '../infra/text.ts'
import { GithubAccountsSchema, normalizeGithubRepositories, repositoriesOf } from '../deployment.ts'
import { CliError, validItems, type Commands, type Tally } from '../infra/commands.ts'
import { ciCounts, ciFact, ciFailures, ciSummary, githubThreadContext, pullChecks } from './github-read.ts'
import { branchCiTrigger, ciTrigger, commentTrigger, CommentSchema, githubAddress, githubThread, issueTrigger, IssueSchema, parseGithubThread,
  pullTrigger, REVIEW_LISTS, reviewQueueTrigger, SOURCE, UserSchema, type ReviewList } from './github-trigger.ts'
import { githubLink, sendGithub } from './github-channel.ts'
import type { GithubComment, GithubPlace, PullRef } from './github-trigger.ts'
import { observePull, pullRefsOf, readPull, sameRef, type FollowRef, type Pull } from './github-pull.ts'
import { planRepositories, REPOSITORY_LIMIT, RepositoryLifecycleSchema, syncRepositories, type RepositoryPlan } from './github-repos.ts'
import { health, sourceContext, sourceRunner, type Health, type SourceContext } from './host.ts'
import { KV } from '../kv.ts'
import { cursorAt, pause, POLL_HORIZON_MS, pollThreads as pollEach } from './poll.ts'
import type { Localized, SourceKind } from './kind.ts'
import { z } from 'zod'

export { commentTrigger, type GithubComment } from './github-trigger.ts'
/**
 * A notification of the agent account; `subject.url` is the API address of its Issue or PR, and `reason` says why the account was
 * notified (`author` for a thread it created, `comment` for one it commented in, `mention` for one that only named it).
 */
const NotificationSchema = z.looseObject({
  repository: z.looseObject({ full_name: z.string(), private: z.boolean().nullish() }), subject: z.looseObject({ url: z.string().nullish() }),
  reason: z.string().nullish(),
})
/**
 * Reasons that make a notification outside the configured repository the account's own business: it opened the thread, it
 * commented in the thread, or it subscribed to it on purpose. A thread that only mentioned the account is not followed
 * (`mention`, `team_mention`, `assign`, `subscribed`, `review_requested`, `ci_activity`, and the rest of GitHub's list).
 */
const NOTIFY_REASONS = new Set(['author', 'comment', 'manual', 'ci_activity'])

const GithubConfigSchema = z.preprocess(normalizeGithubRepositories, z.object({ ...GithubAccountsSchema.shape, ...RepositoryLifecycleSchema,
  pollSeconds: z.number().int().min(60).max(3600).default(60),
  failuresBeforeError: z.number().int().min(1).max(20).default(3), followAccountNotifications: z.boolean().default(true),
  observeIssues: z.boolean().default(false), observePulls: z.boolean().default(false), observeComments: z.boolean().default(false),
  observeCi: z.boolean().default(false), observeReviewQueue: z.boolean().default(false) }).strict())
export type GithubConfig = z.infer<typeof GithubConfigSchema>
const OBSERVED = { issues: 'observeIssues', pulls: 'observePulls', comments: 'observeComments', ci: 'observeCi',
  reviewRequested: 'observeReviewQueue', authored: 'observeReviewQueue', involved: 'observeReviewQueue' } as const
type Scope = keyof typeof OBSERVED
function scopeOf(meta: Record<string, unknown>): Scope | undefined {
  if (meta.ci === true) return typeof meta.branch === 'string' ? 'ci' : undefined
  if (meta.kind === 'issue') return 'issues'
  if (meta.kind === 'pull') return 'pulls'
  // A queue entry is scoped by the list it came from, so each list carries its own admission row.
  if (meta.kind === 'reviewQueue') return REVIEW_LISTS.find(list => list === meta.list)
  return meta.kind === 'conversation' || meta.kind === 'inline' || meta.kind === 'review' ? 'comments' : undefined
}
export const githubKind: SourceKind<GithubConfig> = {
  kind: SOURCE,
  title: { zh: 'GitHub', en: 'GitHub' },
  description: { zh: '智能体的 GitHub 账号；接收仓库里发给它的通知、已订阅 Issue 与 PR 的讨论、CI 状态变化和 PR 合并关闭，以及它在别处开的或参与过的 Issue 与 PR 的通知。', en: 'The agent\'s GitHub accounts; receives notifications to it in the repository, discussion on subscribed Issues and PRs, CI changes, PR merge or close, and notifications about the Issues and pull requests it opened or took part in elsewhere.' },
  schema: GithubConfigSchema,
  fields: [
    { key: 'repositories', type: 'list', pattern: '[A-Za-z0-9_.\\-]+/[A-Za-z0-9_.\\-]+', maxItems: 20,
      label: { zh: '监听的仓库', en: 'Repositories' }, placeholder: { zh: 'owner/name', en: 'owner/name' },
      hint: { zh: '每项写作 owner/name，可添加多个，每个仓库都要有智能体账号的 push 权限；清空列表即停止监听所有仓库。保存时逐个检查这些仓库与 CLI，然后重启 dsh-superagent。第一项（或原主仓库）用于旧线程与裸编号，其余仓库的线程写作 owner/name#编号。', en: 'Each entry is owner/name; add as many as needed, and the agent account must be able to push to each. An empty list watches no repository. Saving checks every repository and the CLI, then restarts dsh-superagent. The first entry (or the former primary repository) anchors old threads and bare numbers; other repositories use owner/name#number.' } },
    { key: 'pinned', type: 'list', pattern: '[A-Za-z0-9_.\\-]+/[A-Za-z0-9_.\\-]+',
      label: { zh: '永不淘汰的仓库', en: 'Pinned repositories' },
      hint: { zh: 'owner/name，核心主力仓。超过 20 个上限时，这些仓库永不被自动踢出（也不因 90 天无活动被清出），例如 dsh-upgrade-center、opencode-go-quota-pool。', en: 'owner/name of core repositories. Over the 20-repository cap they are never evicted automatically, nor for 90 idle days, such as dsh-upgrade-center or opencode-go-quota-pool.' } },
    { key: 'ignored', type: 'list', pattern: '[A-Za-z0-9_.\\-]+/[A-Za-z0-9_.\\-]+',
      label: { zh: '永不自动挂载的仓库', en: 'Repositories never mounted automatically' },
      hint: { zh: 'owner/name，私人、实验或历史仓库。自动同步不会把它们挂进监听列表；手工写进「监听的仓库」的仍然监听，例如 mt6580-xnu、tico-*、dsh-workspace。', en: 'owner/name of private, experimental or historical repositories. The automatic sync never mounts them; one written into Repositories by hand is still watched, such as mt6580-xnu, tico-* or dsh-workspace.' } },
    { key: 'cli', type: 'text', label: { zh: '智能体的 GitHub CLI', en: 'Agent GitHub CLI' },
      hint: { zh: '命令名或绝对路径，通常是用 GH_CONFIG_DIR 登录智能体账号的 gh 包装脚本。智能体以它登录的账号行事，执行器以 gh 调用它。保存时检查它登录的账号能否推送到监听的仓库，然后重启 dsh-superagent。', en: 'A command name or absolute path, usually a gh wrapper signed in to the agent account through GH_CONFIG_DIR. The agent acts as the account it is signed in to, and the Executor calls it as gh. Saving checks that this account can push to the watched repositories, then restarts dsh-superagent.' } },
    { key: 'pollSeconds', type: 'number', advanced: true, min: 60, max: 3600, label: { zh: '轮询间隔 / 秒', en: 'Polling interval / seconds' }, hint: { zh: 'GitHub 要求更长间隔时以 GitHub 为准。', en: 'A longer interval requested by GitHub wins.' } },
    { key: 'repositorySyncHours', type: 'number', advanced: true, min: 1, max: 24,
      label: { zh: '仓库同步间隔 / 小时', en: 'Repository sync interval / hours' },
      hint: { zh: '每隔多久只读扫描一次账号的仓库（user/repos），把获得写权限的协作仓和自建的公开项目挂入监听列表（最多 20 个，死仓按 90 天规则让位）。', en: 'How often the account\'s repositories are scanned read-only (user/repos) to mount co-maintained repositories with write access and the account\'s own public projects (at most 20; dead repositories make room by the 90-day rule).' } },
    { key: 'failuresBeforeError', type: 'number', advanced: true, min: 1, max: 20, label: { zh: '连续失败几次后报告异常', en: 'Failed polls before reporting an error' }, hint: { zh: '单次网络中断会在下一次轮询时自动重试，不必报告。', en: 'A single network interruption is retried on the next poll and need not be reported.' } },
    { key: 'followAccountNotifications', type: 'switch', label: { zh: '跟随账号通知', en: 'Follow the account\'s notifications' },
      hint: { zh: '打开后，除了监听列表里的仓库，还接收其他仓库里智能体自己开的、自己参与过讨论的 Issue 与 PR 的通知（按 GitHub 的通知原因 author、comment、manual、ci_activity 判断）；别人的会话只是 @ 了它不接收。在其他仓库只读、开工单，只在自己开的或自己评论过的会话上回复。关闭后只收监听列表里仓库的通知。', en: 'With this on, besides the repositories in the list, the Source receives notifications for Issues and pull requests the agent opened or took part in elsewhere, judged by GitHub\'s reasons author, comment, manual, and ci_activity; a thread that only mentions it is not received. In those repositories it reads and opens tickets, and replies only where the agent opened the thread or commented in it. With this off, only notifications of the listed repositories are received.' } },
    { key: 'observeIssues', type: 'switch', label: { zh: '接收仓库里的新 Issue', en: 'Receive new Issues in the repository' },
      hint: { zh: '打开后，没有 @ 智能体的新 Issue 也会收到，由策略的接收表决定是否成为候选。从打开的时候开始，不读以前的。', en: 'New Issues that do not mention the agent are received too, and the Policy\'s admission table decides whether they become candidates. Starts when switched on; earlier ones are not read.' } },
    { key: 'observePulls', type: 'switch', label: { zh: '接收仓库里的新 PR', en: 'Receive new pull requests in the repository' },
      hint: { zh: '打开后，没有 @ 智能体的新 PR 也会收到，由策略的接收表决定是否成为候选。', en: 'New pull requests that do not mention the agent are received too, and the Policy\'s admission table decides whether they become candidates.' } },
    { key: 'observeComments', type: 'switch', label: { zh: '接收仓库里的评论', en: 'Receive comments in the repository' },
      hint: { zh: '打开后，Issue 和 PR 上没有 @ 智能体的评论和代码评论也会收到，由策略的接收表决定是否成为候选。', en: 'Comments and review comments on Issues and PRs that do not mention the agent are received too, and the Policy\'s admission table decides whether they become candidates.' } },
    { key: 'observeCi', type: 'switch', label: { zh: '接收默认分支的 CI', en: 'Receive the default branch\'s CI' },
      hint: { zh: '打开后，默认分支的 CI 失败和恢复会收到，由策略的接收表决定是否成为候选。', en: 'Failures of the default branch\'s CI, and its recovery, are received, and the Policy\'s admission table decides whether they become candidates.' } },
    { key: 'observeReviewQueue', type: 'switch', label: { zh: '接收评审队列', en: 'Receive the review queue' },
      hint: { zh: '打开后，GitHub 上这三类 PR 会作为候选进来：请你评审的、你创建的、你参与过的；其他仓库里的也算。队列是通知流下面的兜底：通知漏掉的那条会在这里重新出现，是否开单由评估决定。', en: 'With this on, three kinds of pull requests become candidates: those awaiting your review, your own, and the ones you take part in, in any repository. The queue is the safety net under the notification stream: an entry a notification missed shows up here again, and the assessment decides whether a ticket follows it.' } },
  ],
  // What the Source observes across the repository it receives in full; elsewhere, only what addresses the agent.
  scope: ({ meta }, config) => {
    const row = scopeOf(meta)
    return { listened: true, observed: row !== undefined && config[OBSERVED[row]], ...row ? { row } : {} }
  },
  health: ['github', 'repositories'],
  channel: { send: sendGithub, link: githubLink,
    // A reply into another repository needs the Trigger's own word that the agent opened that thread or commented in it.
    allowed: (address, config) => !address.repository || address.mine === 'true'
      || repositoriesOf(config).some(repository => sameName(repository, address.repository!)) },
  threadContext: githubThreadContext,
  // `#12`, `12`, or the page of an Issue or PR of the configured repository names Thread 12; `owner/name#12` or another
  // repository's page names that repository's Thread.
  find: (query, config) => {
    const page = /github\.com\/([^/]+\/[^/]+)\/(?:pull|issues)\/(\d+)/.exec(query)
    const address = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/.exec(query.trim()) ?? page
    const number = /^#?(\d+)$/.exec(query.trim())?.[1]
    const id = address ? githubThread(Number(address[2]), sameName(address[1]!, config.repository) ? undefined : address[1]!) : number
    return { threads: id ? [`${SOURCE}:${id}`] : [], terms: [] }
  },
  policy: {
    schema: z.object({ allowed: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9-]+$/) }).strict()).default([]),
      bots: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9-]+(\[bot\])?$/) }).strict()).optional() }).strict(),
    fields: [{ key: 'allowed', type: 'rows', label: { zh: '能发起工作的 GitHub 账号', en: 'GitHub accounts that may originate work' },
      columns: [{ key: 'id', type: 'text', label: { zh: '账号', en: 'Account' }, pattern: '[A-Za-z0-9\\-]+' }] },
    { key: 'bots', type: 'rows', label: { zh: '评论可以成为候选的机器人', en: 'Bots whose comments may become candidates' },
      hint: { zh: '名单里的机器人账号（例如 dependabot[bot]）的评论在来源收到时成为推断的候选，交给评估：评论 @ 了智能体，或者打开了“接收仓库里的评论”。它们不能发起明确的请求，也不能停止工单；其他机器人的评论不接收。', en: 'A comment of a bot account on this list, such as dependabot[bot], becomes an inferred candidate for an assessment when the Source receives it: when it mentions the agent, or with Receive comments in the repository on. Such a comment never makes an explicit request or stops a ticket; other bots\' comments are not admitted.' },
      columns: [{ key: 'id', type: 'text', label: { zh: '账号', en: 'Account' }, pattern: '[A-Za-z0-9\\-]+(\\[bot\\])?' }] }],
    explicit: { zh: '名单里的账号在 Issue 或评论里 @ 智能体的账号。', en: 'An account on the list mentions the agent\'s account in an Issue or a comment.' },
    rows(stored) {
      const config = GithubConfigSchema.parse(stored)
      const note = (observed: boolean | undefined) => observed ? { zh: '全部', en: 'All' } : { zh: '仅 @', en: '@ only' }
      const row = (id: Scope, label: { zh: string; en: string }) => ({ id, label, note: note(config[OBSERVED[id]]),
        cells: { listedUnaddressed: !!config[OBSERVED[id]], unlistedAddressed: true, unlistedUnaddressed: !!config[OBSERVED[id]] } })
      /** A queue entry has no mention to weigh, so only the two unaddressed cells apply; both follow the one switch. */
      const queueRow = (id: ReviewList, label: { zh: string; en: string }) => ({ id, label,
        note: config.observeReviewQueue ? { zh: '接收', en: 'Received' } : { zh: '不接收', en: 'Not received' },
        cells: { listedUnaddressed: !!config.observeReviewQueue, unlistedAddressed: false, unlistedUnaddressed: !!config.observeReviewQueue } })
      return [row('issues', { zh: '新 Issue', en: 'New Issues' }), row('pulls', { zh: '新 PR', en: 'New pull requests' }),
        row('comments', { zh: '评论', en: 'Comments' }),
        // CI has no sender, so only the cell of a sender off the list who does not address the agent applies.
        { id: 'ci', label: { zh: '默认分支的 CI', en: 'Default branch CI' }, note: config.observeCi ? { zh: '接收', en: 'Received' } : { zh: '不接收', en: 'Not received' },
          cells: { listedUnaddressed: false, unlistedAddressed: false, unlistedUnaddressed: !!config.observeCi } },
        queueRow('reviewRequested', { zh: '待你评审的 PR', en: 'PRs awaiting your review' }),
        queueRow('authored', { zh: '你创建的 PR', en: 'Your pull requests' }),
        queueRow('involved', { zh: '你参与的 PR', en: 'PRs you take part in' })]
    },
  },
  environment: {
    variables: [
      { key: 'DSH_SUPERAGENT_GITHUB_REPOSITORY', description: { zh: '这张工单的仓库，owner/name：一般是这个来源监听的仓库，工单来自其他仓库时是那个仓库。智能体在这里开的 PR，分支最后一段是 DSH_SUPERAGENT_NAME 时（例如 agent/$DSH_SUPERAGENT_NAME）会关联到工单', en: 'The repository of this ticket, as owner/name: the repository this Source watches, or the other repository the ticket came from. A PR the agent opens here from a branch whose last path segment is DSH_SUPERAGENT_NAME (for example agent/$DSH_SUPERAGENT_NAME) binds to the ticket' } },
      { key: 'DSH_SUPERAGENT_GITHUB_ACCOUNT', description: { zh: '智能体的 GitHub 账号；gh 以它登录，除自动合并外的 GitHub 操作都用 gh，不用其他账号或凭据', en: 'The agent\'s GitHub account. gh is signed in to it; use gh for every GitHub operation except auto-merge, and never another account or credential' } },
      { key: 'DSH_SUPERAGENT_GITHUB_COMMIT_EMAIL', description: { zh: '智能体账号的提交邮箱。这里的 git 没有身份：按提示词写明的作者提交，没有写明时用智能体账号和这个邮箱', en: 'Commit email of the agent\'s account. git has no identity here: commit as the author these instructions name, or as the agent\'s account with this email when they name none' } },
      { key: 'DSH_SUPERAGENT_GITHUB_NUMBER', description: { zh: '接下工单的 Issue 或 PR 编号；工单不是从 GitHub 来的时为空', en: 'Number of the Issue or PR that started the ticket; empty when the ticket did not start on GitHub' } },
      { key: 'DSH_SUPERAGENT_GITHUB_PR_HEAD', description: { zh: '接下工单的 PR 的 head 引用 refs/pull/<编号>/head；不是 PR 时为空', en: 'Head ref refs/pull/<number>/head of the PR that started the ticket; empty when it was not a PR' } },
    ],
    values: ({ deployment, trigger }) => {
      const number = trigger?.threads[0]?.source === SOURCE ? Number(trigger.meta.number) || 0 : 0
      // A ticket from another repository names that repository, so work on it happens where its Issue or PR lives.
      const repository = typeof trigger?.meta.repository === 'string' ? trigger.meta.repository : deployment.repository
      return { DSH_SUPERAGENT_GITHUB_REPOSITORY: repository, DSH_SUPERAGENT_GITHUB_ACCOUNT: deployment.github.login, DSH_SUPERAGENT_GITHUB_COMMIT_EMAIL: deployment.github.noreply, DSH_SUPERAGENT_GITHUB_NUMBER: number ? String(number) : '',
        DSH_SUPERAGENT_GITHUB_PR_HEAD: number && trigger?.meta.isPr === true ? `refs/pull/${number}/head` : '' }
    },
  },
  facts: (deployment): Record<string, Localized | string> => deployment ? {
    cli: { zh: `当前账号 @${deployment.github.login}`, en: `Current account @${deployment.github.login}` },
  } : {},
}
export const name = 'dsh-superagent-github'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(githubKind), 'github: source kind')
  // The runner stops with the runtime too; see sourceRunner in host.ts.
  ctx.effect(() => sourceRunner(ctx.orchestrator, signal => {
    const source = sourceContext(ctx.orchestrator, githubKind)
    // Unhandled rejections terminate the DSH process, so a failure escaping the polling loop is reported as source health instead.
    return watch(source, signal)
      .catch((error: unknown) => { source.report('github', { state: 'error', detail: String(error) }) })
  }))
}
/** Returns an error health once `failures` consecutive polls fail, or undefined so a single network interruption stays quiet. */
export function pollFailure(failures: number, threshold: number, error: unknown): Health | undefined {
  return failures >= threshold ? health('error', 'pollFailures', { count: String(failures), error: String(error) }) : undefined
}
async function watch(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  let interval = 60
  let failures = 0
  await ctx.ready
  // Setup restarts dsh-superagent once it resolves the accounts; until then nothing is polled.
  if (!ctx.configured()) { ctx.report('github', health('paused', 'setupPending')); ctx.report('repositories', health('paused', 'setupPending')); return }
  // A setup resolved before the GitHub Source was configured leaves `deployment.github.cli` empty while
  // `config(SOURCE)` is already set: polling would execFile('') every round and report `could not run:
  // ERR_INVALID_ARG_VALUE` forever. Wait for the restart that re-resolves the deployment instead.
  if (repositoriesOf(ctx.deployment).length === 0 || !ctx.deployment.github.cli) {
    ctx.report('github', health('paused', 'setupPending')); ctx.report('repositories', health('paused', 'setupPending')); return
  }
  while (!signal.aborted) {
    const config = ctx.config<GithubConfig>(SOURCE)
    try {
      if (config) {
        await syncRepositoryLedger(ctx, config)
        interval = await pollRound(ctx, signal)
      } else {
        ctx.report('github', health('paused', 'sourceOff')); ctx.report('repositories', health('paused', 'sourceOff'))
      }
      failures = 0
    } catch (error) {
      failures += 1
      const failed = pollFailure(failures, config?.failuresBeforeError ?? 1, error)
      if (!signal.aborted && failed) ctx.report('github', failed)
    }
    await pause(Math.max(interval, ctx.config<GithubConfig>(SOURCE)?.pollSeconds ?? 60) * 1000, signal)
  }
}
/** One line for the repositories health entry: what the scan watches and what it changed. */
function receipt(plan: RepositoryPlan): string {
  const evicted = plan.evicted.map(entry => `${entry.name} (${entry.reason.code}${entry.reason.at ? `, last active ${entry.reason.at.slice(0, 10)}` : ''})`)
  return `${plan.watched.length}/${REPOSITORY_LIMIT} watched`
    + (plan.mounted.length ? `; mounted ${plan.mounted.join(', ')}` : '')
    + (evicted.length ? `; evicted ${evicted.join(', ')}` : '')
    + (plan.deferred.length ? `; deferred ${plan.deferred.join(', ')} (all ${REPOSITORY_LIMIT} are active or pinned, for a decision)` : '')
}
/** Runs the read-only account scan when due and reports its receipt or failure; a failed scan keeps the ledger. */
async function syncRepositoryLedger(ctx: SourceContext, config: GithubConfig): Promise<void> {
  const busy = busyRepositories(ctx)
  const outcome = await syncRepositories({ commands: ctx.commands, state: ctx.state, configured: repositoriesOf(ctx.deployment),
    login: ctx.deployment.github.login, rules: config, intervalHours: config.repositorySyncHours,
    busy: name => busy.has(name.toLowerCase()) })
  if (!outcome) return
  if (outcome.error) { ctx.report('repositories', { state: 'error', detail: `Repository scan failed: ${outcome.error}`, at: outcome.at }); return }
  ctx.report('repositories', { state: 'ready', detail: receipt(outcome.plan), at: outcome.at })
}
interface Round {
  started: string; signal?: AbortSignal | undefined
  /** PR reads and Thread reads are keyed by Thread id, because Issue and PR numbers repeat across repositories. */
  pulls: Map<string, Promise<Pull>>; read: Set<string>; failures: string[]; dropped: string[]; abandoned: string[]
  /** The round's effective watch list, computed once from the configured list and the repository ledger. */
  watched?: string[]
  tally: Tally
}
const newRound = (signal?: AbortSignal): Round => ({ started: new Date().toISOString(), signal, pulls: new Map(), read: new Set(),
  failures: [], dropped: [], abandoned: [], tally: { skipped: 0 } })
const stopped = (ctx: SourceContext, round: Round): boolean => !!round.signal?.aborted || !ctx.config(SOURCE)
/** Repositories named by open tickets, so a repository that looks dead but has work in flight is never evicted. */
function busyRepositories(ctx: SourceContext): Set<string> {
  const busy = new Set<string>()
  for (const ticket of ctx.tickets.open()) for (const ref of pullRefsOf(ticket, true)) busy.add((ref.repository ?? ctx.deployment.repository).toLowerCase())
  return busy
}
/**
 * The repositories this round watches: the configured ones plus those the account scan mounted, minus dead ones
 * evicted to stay under the cap (see planRepositories). Computed once per round because it reads every open ticket.
 */
function watchedOfRound(ctx: SourceContext, round: Round): string[] {
  if (round.watched) return round.watched
  const config = ctx.config<GithubConfig>(SOURCE)
  const records = ctx.state.get(KV.github.repositories) ?? {}
  const busy = busyRepositories(ctx)
  round.watched = planRepositories({ configured: repositoriesOf(ctx.deployment), records, now: Date.now(),
    busy: name => busy.has(name.toLowerCase()), pinned: config?.pinned, ignored: config?.ignored }).watched
  return round.watched
}
/** Thread ids as people read them: `#12` in the configured repository, `owner/name#12` in any other. */
const named = (threads: string[]): string =>
  [...new Set(threads)].sort().map(thread => thread.includes('#') ? thread : `#${thread}`).join(', ')
/**
 * Whether `repository` is private, as the Source knows it: the account scan's ledger first (it lists every repository
 * the account can see, private ones included), then the setup probe of the configured repositories. Undefined means
 * unknown, and every outbound rule reads unknown as public (fail closed, see `publicChannel` in core).
 */
export function privateRepository(ctx: Pick<SourceContext, 'state' | 'deployment'>, repository: string): boolean | undefined {
  const records = ctx.state.get(KV.github.repositories) ?? {}
  const record = Object.entries(records).find(([name]) => sameName(name, repository))?.[1]
  if (record?.private !== undefined) return record.private
  return Object.entries(ctx.deployment.visibility ?? {}).find(([name]) => sameName(name, repository))?.[1]
}
/**
 * The Trigger with its GitHub Channel marked private when the repository is known to be private, so outbound rules can
 * keep lifecycle status and internal asks out of a public repository. An unknown repository stays unmarked, which the
 * same rules read as public: a wrong "private" leaks, a wrong "public" only withholds a message.
 */
export function visibleTrigger(ctx: Pick<SourceContext, 'state' | 'deployment'>, trigger: Trigger): Trigger {
  const channel = trigger.channel
  if (!channel || channel.source !== SOURCE || channel.address.private === 'true') return trigger
  const repository = channel.address.repository ?? ctx.deployment.repository
  if (!repository || privateRepository(ctx, repository) !== true) return trigger
  return { ...trigger, channel: { ...channel, address: { ...channel.address, private: 'true' } } }
}
/** Ingests a GitHub Trigger after its Channel got the repository's known visibility. */
const receive = (ctx: SourceContext, trigger: Trigger) => ctx.receive(visibleTrigger(ctx, trigger))
export interface Retry { since: string; pr: boolean; repository?: string; ci?: boolean; failedAt?: string; attempts?: number;
  /** The repository's visibility as the notification stated it; absent when GitHub omitted it (read as public). */
  private?: boolean }
const RETRY_WINDOW_MS = 24 * 3600_000
/** True when GitHub returns HTTP 410 (Gone); HTTP 404 is retried because it can indicate revoked access to a private repository. */
const deleted = (error: unknown): boolean => error instanceof CliError && error.code === 410
/** Records a failed read on the Thread and in the round; deleted (410) or abandoned (24h+) threads do not fail the round. */
function failed(ctx: SourceContext, round: Round, thread: string, error: unknown, abandoned = false): void {
  if (deleted(error)) round.dropped.push(thread)
  else if (abandoned) round.abandoned.push(thread)
  else round.failures.push(`${named([thread])}: ${String(error)}`)
  ctx.threads.patch(`${SOURCE}:${thread}`, { pollError: String(error) })
}
function included(raw: string): { headers: string; body: string } {
  const split = raw.search(/\r?\n\r?\n/)
  if (split < 0) throw new Error('GitHub returned no HTTP headers')
  return { headers: raw.slice(0, split), body: raw.slice(split).trim() }
}
const ListedSchema = CommentSchema.extend({ issue_url: z.string().nullish(), pull_request_url: z.string().nullish() })
/** Repository-wide event streams; GitHub's `/issues` endpoint includes PRs, and `/issues/comments` covers issue and PR conversation comments (excluding inline review comments). */
const STREAMS = [
  { id: 'issues', observed: (config: GithubConfig) => config.observeIssues || config.observePulls, path: 'issues?state=all' },
  { id: 'comments', observed: (config: GithubConfig) => config.observeComments, path: 'issues/comments?' },
  { id: 'review-comments', observed: (config: GithubConfig) => config.observeComments, path: 'pulls/comments?' },
] as const
/**
 * Polls repository-wide streams (new Issues/PRs, comments, default-branch CI) for every active repository; each stream
 * reads from when it was switched on, resets when switched off, and fails independently. The anchor repository keeps its
 * old state keys and bare Thread ids; any other watched repository gets keys of its own and explicit Thread ids.
 */
async function pollRepository(ctx: SourceContext, round: Round): Promise<void> {
  const config = ctx.config<GithubConfig>(SOURCE)
  if (!config) return
  for (const repository of watchedOfRound(ctx, round)) {
    if (stopped(ctx, round)) return
    const primary = sameName(repository, ctx.deployment.repository)
    const commands = ctx.commands.withSignal(round.signal)
    const scoped = primary ? commands : commands.at(repository)
    let failed = false
    for (const stream of STREAMS) {
      if (stopped(ctx, round)) return
      const state = primary ? KV.github.stream(stream.id) : KV.github.stream(`${stream.id}@${repository}`)
      if (!stream.observed(config)) { ctx.state.set(state, undefined); continue }
      try { await readStream(ctx, round, stream.id, stream.path, config, repository, scoped, state) }
      catch (error) { if (!stopped(ctx, round)) { failed = true; round.failures.push(`${primary ? '' : `${repository} `}${stream.id}: ${String(error)}`) } }
    }
    if (stopped(ctx, round)) return
    // When CI observation is turned off, clear the failure baseline but preserve the revision counter so future triggers have unique IDs.
    const ciState = primary ? KV.github.branchCi : KV.github.branchCiByRepository(repository)
    if (!config.observeCi) {
      const seen = ctx.state.get(ciState)
      ctx.state.set(ciState, seen && { revision: seen.revision })
      recordRepositoryRead(ctx, repository, failed)
      continue
    }
    try { await pollBranchCi(ctx, round, repository, scoped, primary) }
    catch (error) { if (!stopped(ctx, round)) { failed = true; round.failures.push(`${primary ? '' : `${repository} `}default branch CI: ${String(error)}`) } }
    recordRepositoryRead(ctx, repository, failed)
  }
}
/**
 * Counts a repository's consecutive failed stream reads in its ledger record (the third eviction priority) and clears
 * the count on a clean round. A repository the ledger does not know is left alone; reads of a watched repository that
 * came from the settings list still count, because the plan knows it by that record.
 */
function recordRepositoryRead(ctx: SourceContext, repository: string, failed: boolean): void {
  const records = ctx.state.get(KV.github.repositories)
  const key = records ? Object.keys(records).find(name => sameName(name, repository)) : undefined
  const record = key ? records![key] : undefined
  if (!records || !key || !record) return
  const failures = failed ? record.failures + 1 : 0
  if (failures === record.failures) return
  ctx.state.set(KV.github.repositories, { ...records, [key]: { ...record, failures } })
}
/**
 * Polls one repository-wide event stream (oldest first) since its cursor and steps the cursor to five seconds before the
 * newest item (`cursorAt`), relying on Trigger ID deduplication so repeated messages are no-ops. While the cursor stays
 * unchanged (including when clamped to the hourly horizon), sending the last page's ETag makes an unchanged list return
 * HTTP 304 and cost no rate limit. Items from before their kind was switched on or beyond the horizon are ignored.
 */
async function readStream(ctx: SourceContext, round: Round, id: string, path: string, config: GithubConfig, repository: string,
  commands: Commands, name: ReturnType<typeof KV.github.stream>): Promise<void> {
  const stored = ctx.state.get(name)
  const place: GithubPlace = sameName(repository, ctx.deployment.repository) ? {} : { repository }
  const kinds = id === 'issues' ? [...config.observeIssues ? ['issues'] : [], ...config.observePulls ? ['pulls'] : []] : ['comments']
  const before = typeof stored?.started === 'object' ? stored.started : {}
  const started: Record<string, string> = Object.fromEntries(kinds.map(kind => [kind, before[kind] ?? round.started]))
  const horizon = Math.floor((Date.parse(round.started) - POLL_HORIZON_MS) / 3_600_000) * 3_600_000
  const since = new Date(Math.max(Date.parse(stored?.since ?? round.started), horizon)).toISOString()
  const conditional = stored?.etag && stored.since === since ? ['-H', `If-None-Match: ${stored.etag}`] : []
  let raw: string
  const listed = `${path}&sort=updated&direction=asc&per_page=100&since=${encodeURIComponent(since)}`
  try { raw = await commands.api(listed, '--include', ...conditional) }
  catch (error) {
    if (error instanceof CliError && error.code === 304) return
    throw error
  }
  const { headers, body } = included(raw)
  const items = validItems(ListedSchema, z.array(z.unknown()).parse(JSON.parse(body)), round.tally)
  const { login } = ctx.deployment.github
  const fresh = (at: string | null | undefined, kind: string) =>
    kind in started && Date.parse(at ?? '') >= Math.max(Date.parse(started[kind]!), horizon)
  for (const item of items) {
    // Stopping mid-stream aborts before advancing the cursor so unread items are retried.
    if (stopped(ctx, round)) throw new Error('The GitHub Source stopped during the poll')
    if (sameName(item.user.login, login)) continue
    if (id === 'issues') {
      const issue = IssueSchema.safeParse(item)
      const pr = issue.success && !!issue.data.pull_request
      if (!issue.success || !fresh(issue.data.created_at, pr ? 'pulls' : 'issues')) continue
      await receive(ctx, pr ? pullTrigger(issue.data, login, place) : issueTrigger(issue.data, login, place))
      nameThread(ctx, issue.data.number, issue.data.title, place)
      continue
    }
    const number = Number(/\/(?:issues|pulls)\/(\d+)$/.exec((id === 'comments' ? item.issue_url : item.pull_request_url) ?? '')?.[1])
    if (!number || !fresh(item.updated_at ?? item.created_at, 'comments')) continue
    const isPr = id === 'review-comments' || /\/pull\//.test(item.html_url ?? '')
    const ref = { number, isPr, ...item.html_url ? { url: item.html_url } : {}, ...place.repository ? { repository: place.repository } : {} }
    const trigger = commentTrigger(item, ref, id === 'comments' ? 'conversation' : 'inline', login)
    if (trigger.text) await receive(ctx, trigger)
  }
  const newest = Math.max(...items.map(item => Date.parse(item.updated_at ?? '')).filter(Number.isFinite))
  const moved = Number.isFinite(newest) ? cursorAt(new Date(newest).toISOString()) : since
  const next = Date.parse(moved) > Date.parse(since) ? moved : since
  const etag = /^etag:\s*(.+)$/im.exec(headers)?.[1]?.trim()
  // The ETag belongs to this request, which the next round repeats only while the cursor stays unchanged.
  ctx.state.set(name, { since: next, started, ...etag && next === since ? { etag } : {} })
}
/** Polls default-branch CI checks, emitting a trigger only when the set of failing checks changes after the initial baseline. */
async function pollBranchCi(ctx: SourceContext, round: Round, repository: string, commands: Commands, primary: boolean): Promise<void> {
  const name = primary ? KV.github.branchCi : KV.github.branchCiByRepository(repository)
  const { default_branch: branch } = await commands.api(z.looseObject({ default_branch: z.string() }), '')
  const head = await commands.api(z.looseObject({ sha: z.string() }), `commits/${encodeURIComponent(branch)}`)
  const snapshot = await pullChecks(commands, head.sha, round.tally)
  const previous = ctx.state.get(name)
  // The first observation after switching on or renaming the default branch establishes the baseline.
  const known = previous?.branch === branch ? previous.failures : undefined
  const failures = ciFailures(snapshot)
  const counts = ciCounts(snapshot)
  // Retain previous failures while checks are still running so recovery is reported only once all checks pass.
  const now = failures.length || !counts.running ? failures : known ?? []
  let revision = previous?.revision ?? 0
  if (known && JSON.stringify(now) !== JSON.stringify(known)) {
    revision += 1
    const summary = ciSummary(snapshot, primary ? branch : `${repository}@${branch}`, `github/commits/${head.sha}/checks`)
    const url = `https://github.com/${primary ? ctx.deployment.repository : repository}/commit/${head.sha}`
    const thread = primary ? `ci:${branch}` : `ci:${repository}:${branch}`
    await receive(ctx, branchCiTrigger(branch, head.sha, revision, summary, url, primary ? undefined : repository))
    ctx.threads.describe(`github:${thread}`, { label: primary ? `CI on ${branch}` : `CI on ${repository}@${branch}`, facts: { ci: ciFact(counts) } })
  }
  ctx.state.set(name, { branch, failures: now, revision })
}
/**
 * One polling round: notifications, then observed repository streams, then the PRs of open tickets with their CI, then
 * subscribed Threads. Each step and each Issue, PR, or Thread fails independently so all steps run before the round fails.
 * Other read failures (including 404) fail the round toward the error threshold, whereas deleted (410) or abandoned
 * (24h+) threads are recorded only on the thread and in health detail.
 * @returns the polling interval requested by GitHub, in seconds.
 */
export async function pollRound(ctx: SourceContext, signal?: AbortSignal): Promise<number> {
  const round = newRound(signal)
  const notified = await pollNotifications(ctx, round).then(value => ({ value }), (error: unknown) => ({ error }))
  await pollRepository(ctx, round)
  await pollReviewQueue(ctx, round)
  await pollTicketPulls(ctx, signal, round)
  await pollThreads(ctx, signal, round)
  if ('error' in notified) throw notified.error
  const { count, interval } = notified.value
  if (signal?.aborted) return interval
  if (round.failures.length) throw new Error(`${round.failures.length} GitHub reads failed: ${round.failures.slice(0, 3).join('; ')}`)
  const dropped = (round.dropped.length ? `; deleted on GitHub: ${named(round.dropped)}` : '')
    + (round.abandoned.length ? `; dropped after their reads kept failing: ${named(round.abandoned)}` : '')
    + (round.tally.skipped ? `; ${round.tally.skipped} unreadable items skipped` : '')
  ctx.report('github', { state: 'ready', detail: `${count} notifications; next poll ≥ ${interval}s${dropped}`, at: round.started })
  return interval
}
/**
 * Reads the account's notification inbox since the cursor and each Issue or PR they name, advancing the cursor atomically with
 * the retry map for failed reads; deleted (410) Issues are dropped once their error is recorded.
 * Notifications of a watched repository are taken as they come. Notifications of other repositories are taken only when
 * following account notifications and the account opened the thread or took part in it (`NOTIFY_REASONS`), so the Source
 * follows its own work rather than every mention it receives; each of those names its repository, and its Thread id is
 * `owner/name#<number>`.
 */
async function pollNotifications(ctx: SourceContext, round: Round): Promise<{ count: number; interval: number }> {
  const { state } = ctx
  const commands = ctx.commands.withSignal(round.signal)
  const since = state.get(KV.github.since) ?? round.started
  if (state.get(KV.github.since) === undefined) state.set(KV.github.since, since)
  const anchor = ctx.deployment.repository
  const watched = watchedOfRound(ctx, round)
  // The notification list belongs to the account, not to a repository: `repos/<repository>/notifications` answers for that one
  // repository only, so watching several repositories reads the account-level inbox and filters below.
  const follow = ctx.config<GithubConfig>(SOURCE)?.followAccountNotifications !== false
  const path = `notifications?all=true&per_page=50&since=${encodeURIComponent(since)}`
  const raw = await commands.account(path, '--include')
  const split = raw.search(/\r?\n\r?\n/)
  if (split < 0) throw new Error('GitHub returned no HTTP headers')
  const headers = raw.slice(0, split)
  const body = raw.slice(split).trim()
  const asked = Number(/x-poll-interval:\s*(\d+)/i.exec(headers)?.[1] ?? 60)
  const interval = Math.max(60, Number.isFinite(asked) ? asked : 60)
  const notifications = /rel="next"/.test(headers)
    ? await commands.accountPages(NotificationSchema, path, round.tally)
    : validItems(NotificationSchema, z.array(z.unknown()).parse(JSON.parse(body)), round.tally)
  const retries = { ...state.get(KV.github.retries) }
  // Failed items from the previous round run first, followed by newly notified items in chronological order; each is read once.
  const items = new Map(Object.entries(retries))
  for (const notification of notifications.reverse()) {
    const name = notification.repository.full_name
    const primary = sameName(name, anchor)
    const monitored = watched.some(repository => sameName(repository, name))
    // Outside the watched repositories only the account's own threads are followed: those it opened, commented in, or
    // subscribed to. A thread that merely mentioned or assigned it is somebody else's work, and receiving it here would fill
    // the Source with other people's Issues.
    if (!monitored && !(follow && NOTIFY_REASONS.has(notification.reason ?? ''))) continue
    const address = githubAddress(notification.subject.url ?? '')
    if (!address || address.discussion || !sameName(address.repository, name)) continue
    const thread = githubThread(address.number, primary ? undefined : name)
    if (items.has(thread)) continue
    items.set(thread, { since: [state.get(KV.github.cursor(thread)) ?? since, since].sort().at(-1)!, pr: address.pr,
      ...primary ? {} : { repository: name }, ...notification.reason === 'ci_activity' ? { ci: true } : {},
      ...typeof notification.repository.private === 'boolean' ? { private: notification.repository.private } : {} })
  }
  for (const [thread, item] of items) {
    if (stopped(ctx, round)) return { count: notifications.length, interval }
    round.read.add(thread)
    try {
      await readNotified(ctx, round, thread, item)
      delete retries[thread]
    } catch (error) {
      if (stopped(ctx, round)) return { count: notifications.length, interval }
      const retry = { ...item, failedAt: item.failedAt ?? round.started, attempts: (item.attempts ?? 0) + 1 }
      // Abandon notification retries after 24 hours of failures so a permanently unreadable thread does not hold source health in error; its cursor stays so a later notification or thread poll still reads what was missed.
      const abandoned = Date.parse(round.started) - Date.parse(retry.failedAt) >= RETRY_WINDOW_MS
      failed(ctx, round, thread, error, abandoned)
      if (!deleted(error) && !abandoned) { retries[thread] = retry; continue }
      delete retries[thread]
    }
  }
  ctx.atomic(() => { state.set(KV.github.since, cursorAt(round.started)); state.set(KV.github.retries, retries) })
  return { count: notifications.length, interval }
}
/** Reads one notified Issue or PR from the repository the notification named, and takes in what it says. */
async function readNotified(ctx: SourceContext, round: Round, thread: string, item: Retry): Promise<void> {
  const { since } = item
  const parsed = parseGithubThread(thread)
  if (!parsed) throw new Error(`Notification names no GitHub Issue or PR: ${thread}`)
  const { number } = parsed
  const { login } = ctx.deployment.github
  // The notification's own statement of the repository's visibility comes first; `visibleTrigger` fills in what the
  // account scan or the setup probe knows when it said nothing.
  const base: GithubPlace = { ...item.repository ? { repository: item.repository } : {}, ...item.private !== undefined ? { private: item.private } : {} }
  let isPr = item.pr
  // Outside the configured repository a reply needs the agent's own part in the thread: that it opened it, or commented in it.
  let mine = false
  if (!isPr) {
    const issue = await readCommands(ctx, round, base).api(IssueSchema, `issues/${number}`)
    // `issues/<n>` also returns PRs with `pull_request` set; handle them in the PR branch below.
    isPr = !!issue.pull_request
    mine = !!base.repository && sameName(issue.user.login, login)
    if (!isPr) {
      const place = { ...base, mine }
      // An Issue opened by someone other than the agent since the cursor brings its body so a mention in it reaches the gate.
      // A mention added by a later edit to the body is not read: only the author can be the actor of the body.
      const opened = Date.parse(issue.created_at) >= Date.parse(since) && !sameName(issue.user.login, login)
      if (opened) await receive(ctx, issueTrigger(issue, login, place))
      const replied = await intakeComments(ctx, { ...place, number, isPr: false, url: issue.html_url }, since, round)
      mine ||= !!base.repository && replied
      nameThread(ctx, number, issue.title, { ...base, mine })
    }
  }
  if (isPr) {
    const pr = await pull(ctx, round, thread, number, base)
    // CI activity in an unwatched repository is somebody else's work: the account is only called in for pull requests it opened.
    const external = !!base.repository && !watchedOfRound(ctx, round).some(name => sameName(name, base.repository!))
    if (item.ci && external && !sameName(pr.user.login, login)) { ctx.state.set(KV.github.cursor(thread), cursorAt(round.started)); return }
    mine ||= !!base.repository && sameName(pr.user.login, login)
    const place = { ...base, mine }
    // Emit a PR description trigger for PRs opened since the cursor; its ID is the same as the one produced by the repository PR stream.
    if (pr.created_at && Date.parse(pr.created_at) >= Date.parse(since) && !sameName(pr.user.login, login)) {
      const opened = { number, title: pr.title ?? '', body: pr.body, user: pr.user, created_at: pr.created_at, html_url: pr.html_url }
      await receive(ctx, pullTrigger(opened, login, place))
    }
    const replied = await intakeComments(ctx, { ...place, number, isPr: true, url: pr.html_url, prAuthor: pr.user.login }, since, round)
    mine ||= replied && !!base.repository
    if (pr.title) nameThread(ctx, number, pr.title, { ...base, mine })
  }
  ctx.state.set(KV.github.cursor(thread), cursorAt(round.started))
  // Kept for the rounds that read a subscribed thread without a notification, which then know the agent has taken part here.
  ctx.threads.patch(`github:${thread}`, { pollError: undefined, ...mine ? { replied: true } : {} })
}
/** The CLI acting in the repository a Trigger's Issue or PR lives in; the configured repository needs no view of its own. */
const readCommands = (ctx: SourceContext, round: Round, place: GithubPlace) => {
  const commands = ctx.commands.withSignal(round.signal)
  return place.repository ? commands.at(place.repository) : commands
}
/** Reads and observes a PR at most once per polling round; `thread` keeps the repositories' repeating numbers apart. */
function pull(ctx: SourceContext, round: Round, thread: string, number: number, place: GithubPlace): Promise<Pull> {
  let read = round.pulls.get(thread)
  if (!read) {
    read = readPull(ctx, number, round.signal, place.repository).then(async pr => { await observePull(ctx, pr, place.repository); return pr })
    round.pulls.set(thread, read)
  }
  return read
}
/**
 * Takes in the conversation, inline comments, and reviews of an Issue or PR since `since`.
 * An Issue or PR in another repository is read whole, because the Trigger has to state whether the agent commented there
 * (`GithubPlace.mine`, which decides whether a reply is allowed); what is newer than `since` still decides which Triggers are
 * emitted, so reading whole neither repeats Triggers nor costs another request.
 * @returns whether the agent itself has commented in the conversation, inline or in a review.
 */
async function intakeComments(ctx: SourceContext, ref: PullRef, since: string, round: Round): Promise<boolean> {
  const commands = readCommands(ctx, round, ref)
  const { login } = ctx.deployment.github
  const kinds = ref.isPr ? ['conversation', 'inline', 'review'] as const : ['conversation'] as const
  let replied = ref.mine === true
  for (const kind of kinds) {
    const suffix = ref.repository ? '' : `&since=${encodeURIComponent(since)}`
    const path = kind === 'conversation' ? `issues/${ref.number}/comments?per_page=100${suffix}` : kind === 'inline' ? `pulls/${ref.number}/comments?per_page=100${suffix}` : `pulls/${ref.number}/reviews?per_page=100`
    const comments = await commands.pages(CommentSchema, path, round.tally)
    for (const comment of comments) {
      // Stopping mid-read throws so the thread's cursor stays where it was.
      if (stopped(ctx, round)) throw new Error('The GitHub Source stopped during the poll')
      if (sameName(comment.user.login, login)) { replied = true; continue }
      const timestamp = Date.parse(comment.updated_at ?? comment.submitted_at ?? comment.created_at ?? '')
      if (!Number.isFinite(timestamp) || timestamp < Date.parse(since)) continue
      // A review decision without a body still reaches the ticket: a worker may be waiting for that approval.
      const trigger = commentTrigger(comment, { ...ref, mine: replied }, kind, login)
      if (trigger.text) await receive(ctx, trigger)
    }
  }
  return replied
}
/** Polls the PRs open tickets follow; those always live in the configured repository, so their Thread id is the number. */
export async function pollTicketPulls(ctx: SourceContext, signal?: AbortSignal, round = newRound(signal)): Promise<void> {
  const refs = new Map<string, FollowRef>()
  for (const ticket of ctx.tickets.open()) {
    for (const ref of pullRefsOf(ticket, true)) refs.set(githubThread(ref.number, ref.repository), ref)
  }
  for (const [thread, ref] of refs) {
    if (stopped(ctx, round)) return
    try {
      const place: GithubPlace = ref.repository ? { repository: ref.repository } : {}
      const pr = await pull(ctx, round, thread, ref.number, place)
      if (pr.state !== 'closed' && !pr.merged) await pollChecks(ctx, round, thread, ref.number, pr, ref.repository)
    } catch (error) { if (!stopped(ctx, round)) failed(ctx, round, thread, error) }
  }
}
/** Polls a PR's CI checks; only changes after the first baseline observation become Triggers. */
async function pollChecks(ctx: SourceContext, round: Round, thread: string, number: number, pr: Pull, repository?: string): Promise<void> {
  const commands = ctx.commands.withSignal(round.signal)
  const snapshot = await pullChecks(repository ? commands.at(repository) : commands, pr.head.sha, round.tally)
  const fingerprint = key(JSON.stringify(snapshot))
  const previous = ctx.state.get(KV.github.ci(thread))
  if (previous?.fingerprint === fingerprint) return
  const revision = previous ? previous.revision + 1 : 0
  if (previous) await receive(ctx, ciTrigger(pr, revision, ciSummary(snapshot, `PR #${number}`, `github/pulls/${number}/checks`), repository ? { repository } : {}))
  ctx.state.set(KV.github.ci(thread), { fingerprint, revision })
  ctx.threads.describe(`github:${thread}`, { facts: { ci: ciFact(ciCounts(snapshot)) } })
}
function nameThread(ctx: SourceContext, number: number, title: string, place: GithubPlace = {}): void {
  const thread = `${SOURCE}:${githubThread(number, place.repository)}`
  // A Thread of another repository says which one, since its number repeats in this one.
  const label = place.repository ? `${place.repository}#${number} ${title}` : `#${number} ${title}`
  ctx.threads.patch(thread, { title })
  ctx.threads.describe(thread, { label, facts: { number: { value: `#${number}` } } })
}
/** Polls subscribed Issue and PR Threads not already read in this round; a deleted (410) Issue is still polled within the horizon (costing one read) and does not fail the round. */
export async function pollThreads(ctx: SourceContext, signal?: AbortSignal, round = newRound(signal)): Promise<void> {
  await pollEach(ctx, SOURCE, () => stopped(ctx, round), async thread => {
    try { await pollThread(ctx, round, thread) }
    catch (error) {
      if (stopped(ctx, round)) throw error
      if (deleted(error)) round.dropped.push(thread.ref.id)
      else round.failures.push(`${thread.key}: ${String(error)}`)
      throw error
    }
  }, thread => round.read.has(thread.ref.id))
}
async function pollThread(ctx: SourceContext, round: Round, thread: Thread): Promise<void> {
  // The default branch's CI Thread has no Issue or PR to read; its CI arrives as Triggers.
  if (thread.ref.id.startsWith('ci:')) return
  const parsed = parseGithubThread(thread.ref.id)
  if (!parsed?.number) throw new Error('Subscribed thread has no GitHub issue or PR number')
  const { number } = parsed
  const { login } = ctx.deployment.github
  // Outside the configured repository a reply needs the agent's own part in the thread, which an earlier round may have seen.
  const place: GithubPlace = parsed.repository ? { repository: parsed.repository, mine: thread.meta.replied === true } : {}
  round.read.add(thread.ref.id)
  const commands = readCommands(ctx, round, place)
  if (typeof thread.meta.isPr !== 'boolean' || typeof thread.meta.title !== 'string') {
    const issue = await commands.api(IssueSchema, `issues/${number}`)
    if (place.repository && sameName(issue.user.login, login)) place.mine = true
    ctx.threads.patch(thread.key, { number, isPr: !!issue.pull_request, url: issue.html_url })
    if (issue.title) nameThread(ctx, number, issue.title, place)
    thread = ctx.threads.get(thread.key) ?? thread
  }
  const checkpoint = KV.github.cursor(thread.ref.id)
  const since = ctx.state.get(checkpoint) ?? thread.createdAt
  const replied = thread.meta.isPr === true
    ? await pull(ctx, round, thread.ref.id, number, place).then(pr => intakeComments(ctx,
      { ...place, number, isPr: true, url: pr.html_url, prAuthor: pr.user.login }, since, round))
    : await intakeComments(ctx, { ...place, number, isPr: false }, since, round)
  if (replied && place.repository && thread.meta.replied !== true) ctx.threads.patch(thread.key, { replied: true })
  ctx.state.set(checkpoint, cursorAt(round.started))
}

/** The three lists of the review queue, as the viewer phrase GitHub understands, and the row each one feeds. */
const REVIEW_QUERIES: readonly { list: ReviewList; query: (login: string) => string }[] = [
  { list: 'reviewRequested', query: login => `is:pr is:open review-requested:${login} sort:updated-desc` },
  { list: 'authored', query: login => `is:pr is:open author:${login} sort:updated-desc` },
  // involves already covers the two lists above, so they are excluded here: one PR enters the queue under one row.
  { list: 'involved', query: login => `is:pr is:open involves:${login} -author:${login} -review-requested:${login} sort:updated-desc` },
]
/** One search hit: GitHub returns PRs as Issues, so the pull_request marker is what tells them apart. */
const SearchItemSchema = z.looseObject({ number: z.number(), title: z.string(), updated_at: z.string(), repository_url: z.string(),
  user: UserSchema, pull_request: z.looseObject({}).nullish() })
/** The PR a search hit names, as the queue reads it: the head commit is what a new state of the PR hangs on. */
const QueuePullSchema = z.looseObject({ head: z.looseObject({ sha: z.string() }) })
/** Entries per list a round reads in full; the queue is level-triggered, so the rest are read after the next poll. */
const QUEUE_DETAILS = 10
/**
 * Reads the viewer's three review queue lists and takes in every entry whose state changed. The queue is the level-triggered
 * counterpart of the notification stream: a notification that never arrived (a lost cursor, a 410, an unsubscribe) leaves an
 * open PR invisible there, while the list keeps naming it until it leaves the queue. A PR of another repository enters with
 * its own Thread id and repository, so a reply lands there and a ticket opened from the entry follows that PR.
 */
async function pollReviewQueue(ctx: SourceContext, round: Round): Promise<void> {
  const config = ctx.config<GithubConfig>(SOURCE)
  if (!config?.observeReviewQueue) return
  const { login } = ctx.deployment.github
  for (const { list, query } of REVIEW_QUERIES) {
    if (stopped(ctx, round)) return
    try { await readQueueList(ctx, round, list, query(login)) }
    catch (error) { if (!stopped(ctx, round)) round.failures.push(`review queue ${list}: ${String(error)}`) }
  }
}
/**
 * Reads one list and takes in its changed entries. The update time of the search hit is the cheap gate, so an entry that did
 * not move costs no detail read at all; the head commit and the reviews are the fingerprint, so a comment alone (which the
 * notification stream already carries) moves the entry without producing a second candidate.
 */
async function readQueueList(ctx: SourceContext, round: Round, list: ReviewList, query: string): Promise<void> {
  const commands = ctx.commands.withSignal(round.signal)
  const { login } = ctx.deployment.github
  const page = await commands.account(z.looseObject({ items: z.array(z.unknown()) }), `search/issues?q=${encodeURIComponent(query)}&per_page=30`)
  let read = 0
  for (const item of validItems(SearchItemSchema, page.items, round.tally)) {
    if (stopped(ctx, round)) throw new Error('The GitHub Source stopped during the poll')
    if (!item.pull_request) continue
    const repository = /repos\/([^/]+\/[^/]+)$/.exec(item.repository_url)?.[1]
    if (!repository) continue
    const primary = sameName(repository, ctx.deployment.repository)
    const thread = githubThread(item.number, primary ? undefined : repository)
    const name = KV.github.reviewQueue(list, thread)
    const stored = ctx.state.get(name)
    const ref: FollowRef = { ...primary ? {} : { repository }, number: item.number }
    const bound = ctx.tickets.open().some(ticket => pullRefsOf(ticket, true).some(other => sameRef(other, ref, ctx.deployment.repository)))
    if (stored?.at === item.updated_at) {
      // Nothing in the list moved, but an open PR no ticket follows stays a candidate until an assessment decides against it.
      if (!bound) await receive(ctx, reviewQueueTrigger({ list, number: item.number, title: item.title, repository, author: item.user.login,
        sha: stored.sha ?? '', updatedAt: item.updated_at, stillOpen: true,
        place: { ...primary ? {} : { repository }, ...sameName(item.user.login, login) ? { mine: true } : {} } }, login))
      continue
    }
    if (read >= QUEUE_DETAILS) continue
    read += 1
    const target = primary ? commands : commands.at(repository)
    const pr = await target.api(QueuePullSchema, `pulls/${item.number}`)
    const reviews = await target.pages(CommentSchema, `pulls/${item.number}/reviews?per_page=100`, round.tally)
    const newest = (matches: (review: GithubComment) => boolean) => [...reviews].reverse().find(matches)
    const mine = newest(review => sameName(review.user.login, login))
    const latest = newest(review => !sameName(review.user.login, login) && !!review.state && review.state !== 'COMMENTED')
    // A PR the agent wrote or already reviewed is one it may speak on outside the configured repository; merely taking part
    // in it (a request, a mention, an assignment) is not, so the reply gate stays the one that decides. A watched secondary
    // repository is allowed by `channel.allowed` from `repositories`, so `mine` records only the agent's own part.
    const speaks = sameName(item.user.login, login) || mine !== undefined
    const place: GithubPlace = { ...primary ? {} : { repository }, ...speaks ? { mine: true } : {} }
    const fingerprint = `${pr.head.sha}@${mine?.state ?? ''}@${latest?.state ?? ''}`
    ctx.state.set(name, { fingerprint, at: item.updated_at, sha: pr.head.sha })
    if (stored?.fingerprint === fingerprint) continue
    const checks = ciSummary(await pullChecks(target, pr.head.sha, round.tally), `PR #${item.number}`, `github/pulls/${item.number}/checks`)
    await receive(ctx, reviewQueueTrigger({ list, number: item.number, title: item.title, repository, author: item.user.login,
      sha: pr.head.sha, updatedAt: item.updated_at, ...mine ? { mine: { state: mine.state ?? '', commit: mine.commit_id } } : {},
      ...latest ? { latest: { state: latest.state ?? '', by: latest.user.login } } : {}, checks, place }, login))
    nameThread(ctx, item.number, item.title, place)
  }
}
