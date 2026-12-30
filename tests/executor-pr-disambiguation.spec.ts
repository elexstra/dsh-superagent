/**
 * 回归（工单 2cdc27cd 缺口 2）：triggerRepo 缺失时跨仓同号 PR 不得命中首个 read 成功仓，
 * 必须按 PR 归属（源 PR / agent+ticket 分支）消歧；都不归属时沿用首个 implausible 让 claimPull 返回原拒绝。
 */
import { describe, expect, it, vi } from 'vitest'
import { executorTools } from '../src/app/tools/executor.ts'

function pull(number: number, repo: string, login: string, branch: string) {
  return {
    number,
    state: 'open',
    html_url: `https://github.com/${repo}/pull/${number}`,
    user: { login },
    body: '## Related\n\n- https://github.com/elexstra/dsh-superagent/issues/1',
    head: { sha: 'abc1234', ref: branch, repo: { full_name: repo } },
  }
}

function makeHost(options: {
  ticket: any
  trigger: any
  repos: string[]
  configured: string
  pulls: Record<string, any | Error>
}) {
  const { ticket, trigger, repos, configured, pulls } = options
  const api = (repo: string | undefined) => async (_schema: unknown, path: string) => {
    const key = `${repo ?? configured}:${path}`
    const value = pulls[key]
    if (value instanceof Error) throw value
    if (!value) throw new Error(`not found: ${key}`)
    return value
  }
  const commands = {
    withSignal() {
      return {
        api: api(undefined),
        at(repo: string) { return { api: api(repo) } },
      }
    },
  }
  const report = vi.fn((..._args: unknown[]) => ticket)
  const host: any = {
    engine: { report, reply: vi.fn(), markUnrelated: vi.fn(), handback: vi.fn(), followForContext: vi.fn() },
    store: {
      tickets: {
        get: (id: string) => id === ticket.id ? ticket : undefined,
        bindThread(id: string, thread: { source: string; id: string }, own: boolean) {
          if (id !== ticket.id) return
          const key = `${thread.source}:${thread.id}`
          const follows = ticket.follows ?? (ticket.follows = [])
          const existing = follows.find((f: any) => f.thread === key)
          if (existing) { existing.own = own; delete existing.closed }
          else follows.push({ thread: key, own })
        },
      },
      triggers: { get: (id: string) => id === trigger.id ? trigger : undefined },
      replyStatus: () => 'pending',
      atomic: (fn: () => unknown) => fn(),
    },
    sessions: { relay: vi.fn(), notify: vi.fn() },
    resources: {} as any,
    github: {
      commands,
      deployment: { repository: configured, repositories: repos, github: { login: 'agent-bot' } },
      triggers: { get: (id: string) => id === trigger.id ? trigger : undefined },
      tickets: {
        get: (id: string) => id === ticket.id ? ticket : undefined,
        open: () => [] as any[],
        bindThread(id: string, thread: { source: string; id: string }, own: boolean) {
          if (id !== ticket.id) return
          const key = `${thread.source}:${thread.id}`
          const follows = ticket.follows ?? (ticket.follows = [])
          const existing = follows.find((f: any) => f.thread === key)
          if (existing) { existing.own = own; delete existing.closed }
          else follows.push({ thread: key, own })
        },
      },
      threads: { patch: vi.fn() },
      atomic: (fn: () => unknown) => fn(),
    },
    sendReplies: async () => {},
  }
  host.resources = host
  return { host, report }
}

describe('executor PR disambiguation across repos', () => {
  it('binds the later repo when the first same-number PR does not belong to this ticket', async () => {
    const ticket: any = {
      id: 't1',
      origin: { triggerId: 'tr1' },
      execution: { name: 'fix-2cdc27cd8262' },
      follows: [],
      assignments: [],
      ended: undefined,
    }
    const trigger: any = { id: 'tr1', source: 'feishu', meta: {} }
    const configured = 'elexstra/dsh-upgrade-center'
    const other = 'elexstra/dsh-superagent'
    const { host, report } = makeHost({
      ticket, trigger, repos: [configured, other], configured,
      pulls: {
        [`${configured}:pulls/7`]: pull(7, configured, 'someone-else', 'feature/random'),
        [`${other}:pulls/7`]: pull(7, other, 'agent-bot', 'agent/fix-2cdc27cd8262'),
      },
    })
    const tool = executorTools(host, ticket).find(item => item.name === 'orchestrator_report')!
    const result: any = await tool.execute({ state: 'progress', summary: 'working' , pr_number: 7 }, new AbortController().signal)
    expect(result.reported).toBe(true)
    expect(report).toHaveBeenCalledOnce()
    expect(ticket.follows).toEqual([expect.objectContaining({ thread: `github:${other}#7`, own: true })])
  })

  it('returns claimPull refusal when no candidate PR belongs to this ticket', async () => {
    const ticket: any = {
      id: 't2',
      origin: { triggerId: 'tr2' },
      execution: { name: 'fix-2cdc27cd8262' },
      follows: [],
      assignments: [],
      ended: undefined,
    }
    const trigger: any = { id: 'tr2', source: 'feishu', meta: {} }
    const configured = 'elexstra/dsh-upgrade-center'
    const other = 'elexstra/dsh-superagent'
    const { host } = makeHost({
      ticket, trigger, repos: [configured, other], configured,
      pulls: {
        [`${configured}:pulls/7`]: pull(7, configured, 'someone-else', 'feature/random'),
        [`${other}:pulls/7`]: pull(7, other, 'someone-else', 'feature/other'),
      },
    })
    const tool = executorTools(host, ticket).find(item => item.name === 'orchestrator_report')!
    await expect(tool.execute({ state: 'progress', summary: 'working', pr_number: 7 }, new AbortController().signal))
      .rejects.toThrow(/PR does not belong to this ticket/)
  })
})
