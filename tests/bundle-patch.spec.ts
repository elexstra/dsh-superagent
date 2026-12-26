/** The bundle's patch, read with the entry-list dialect DSH reads bundle patches with, and the agent preset it defines. */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { expect, it } from 'vitest'
import { REVIEW_PRESET, ROUTER_PRESET, WORKER_PRESET } from '../src/app/sessions.ts'

interface Row { id?: string; name: string; disabled?: unknown; config?: Record<string, unknown> & { plugins?: Row[] } | Row[] }
/** The patch as DSH reads it: Cordis's include plugin parses `!!js` scalars, and applies the inserts to an entry list. */
async function patched(path = join(import.meta.dirname, '..', 'cordis.patch.yml')): Promise<Row[]> {
  const cordis = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/cordis/package.json'))
  const include = cordis.resolve('@deepseek-ai/cordis-plugin-include')
  const { entryListSchema, applyEntryPatches } = await import(include) as {
    entryListSchema: unknown; applyEntryPatches(data: Row[], patches: unknown[], warn: (message: string) => void): Row[] }
  const yaml = await import(createRequire(include).resolve('js-yaml')) as { load(text: string, options: { schema: unknown }): unknown }
  const patches = yaml.load(readFileSync(path, 'utf8'), { schema: entryListSchema }) as unknown[]
  const warnings: string[] = []
  const rows = applyEntryPatches([], patches, message => { warnings.push(message) })
  expect(warnings).toEqual([])
  return rows
}
/**
 * 复核层 preset 的正文不在本仓库：它在工作区的 `bundles/dsh-superagent/cordis.patch.yml`（`@local/dsh-superagent` 的
 * `dsh.bundle.patch`），本仓库只提供它挂的插件。本仓库跑在 worktree 里时源码目录上面没有 `bundles/`，所以从 git 的
 * common dir 反推共享 checkout（`<工作区>/vendor/superagent-general`），它上面两级就是工作区根；
 * `DSH_SUPERAGENT_BUNDLE_PATCH` 可以覆盖这条推断。
 */
function reviewPresetPatch(): string | undefined {
  const explicit = process.env.DSH_SUPERAGENT_BUNDLE_PATCH
  if (explicit && existsSync(explicit)) return explicit
  const repo = join(import.meta.dirname, '..')
  const candidates: string[] = []
  try {
    const common = execFileSync('git', ['-C', repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    candidates.push(join(common, '..', '..', '..', 'bundles', 'dsh-superagent', 'cordis.patch.yml'))
  } catch { /* git 不在时退回下面的逐级上溯 */ }
  let dir = repo
  for (let up = 0; up < 4; up++) { dir = dirname(dir); candidates.push(join(dir, 'bundles', 'dsh-superagent', 'cordis.patch.yml')) }
  return candidates.find(path => existsSync(path))
}
/** Every plugin row of a preset, those inside groups too. */
const flat = (rows: readonly Row[]): Row[] => rows.flatMap(row => [row, ...Array.isArray(row.config) ? flat(row.config) : []])

/** A preset the patch defines, by its id. */
const presetOf = (rows: readonly Row[], id: string) => rows.map(row => row.config as { id?: string; order?: number; plugins: Row[] })
  .find(config => config?.id === id)!

it('defines the worker preset Executor Sessions run under, with a shell that moves long commands to the background', async () => {
  const rows = await patched()
  expect(rows.map(row => row.id)).toEqual(['dsh-superagent', 'dsh-superagent-github', 'dsh-superagent-feishu', 'dsh-superagent-session',
    'dsh-superagent-worker-preset', 'dsh-superagent-router-preset'])
  const preset = presetOf(rows, WORKER_PRESET)
  expect(preset.id).toBe(WORKER_PRESET)
  const plugins = flat(preset.plugins)
  const named = (name: string) => plugins.filter(row => row.name === name).map(row => row.config)
  expect(named('@deepseek-ai/dsh-bash-sandbox')).toEqual([{ timeoutMs: 5000, maxTimeoutMs: 5000 }])
  expect(named('@deepseek-ai/dsh-pwsh-sandbox')).toEqual([{ timeoutMs: 5000, maxTimeoutMs: 5000 }])
  // d343ec9（工单 cdb16ed1）撤掉了本 preset 重复挂载的 tool-jobs：同名多实例各自订阅作业事件，同一条作业完成
  // 通知会投两次；profile 全局只注册一份（Cyber-Dragon/cordis.patch.yml:723-733），5 秒 job wait 上界由
  // src/app/sessions.ts 的 noWait 守卫（REVIEW_WAIT / DEFAULT_WAIT）保证。不要再挂回来。
  expect(named('@deepseek-ai/dsh-tool-jobs')).toEqual([])
  expect(named('@deepseek-ai/dsh-tool-web')).toEqual([expect.objectContaining({ fetch: false })])
  // 执行体不再派子代理（2026-12-12）：原来的 `delegation` 组（`tool-subagent-control` + `tool-subagent`，provider spawn、
  // agentPreset standard）整块撤掉，派活只在复核层的 `subagent` 上发生，见下面复核层那条用例。
  expect(named('@deepseek-ai/dsh-tool-subagent')).toEqual([])
  // What a worker needs, and none of what asks a person, presents, plans, changes the profile, schedules, sets goals or runs workflows.
  for (const name of ['@deepseek-ai/dsh-tool-fs', '@deepseek-ai/dsh-tool-fs-search', '@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-tool-skill',
    '@deepseek-ai/dsh-tool-todo', '@deepseek-ai/dsh-compaction-basic',
    '@deepseek-ai/dsh-compaction-tool-result-pruner', '@deepseek-ai/dsh-agent-instructions']) expect(named(name).length).toBeGreaterThan(0)
  const names = plugins.map(row => row.name)
  for (const name of ['@deepseek-ai/dsh-tool-ask-user', '@deepseek-ai/dsh-tool-present', '@deepseek-ai/dsh-plan-mode', '@deepseek-ai/dsh-plugin-manager/tools',
    '@deepseek-ai/dsh-plugin-market/tools', '@deepseek-ai/dsh-tool-schedule', '@deepseek-ai/dsh-tool-goal', '@deepseek-ai/dsh-command-goal',
    '@deepseek-ai/dsh-tool-workflow', '@deepseek-ai/dsh-workflow-ptc']) expect(names).not.toContain(name)
})

it('defines the router preset the main Session runs under: the worker\'s 5-second shell, and only the tools it uses', async () => {
  const rows = await patched()
  const router = presetOf(rows, ROUTER_PRESET), worker = presetOf(rows, WORKER_PRESET)
  expect(router.order).toBe(91)
  const plugins = flat(router.plugins)
  const named = (preset: Row[], name: string) => preset.filter(row => row.name === name).map(row => row.config)
  for (const name of ['@deepseek-ai/dsh-bash-sandbox', '@deepseek-ai/dsh-pwsh-sandbox']) {
    expect(named(plugins, name), name).toEqual(named(flat(worker.plugins), name))
  }
  // The tools its allow list keeps: skill, bash, read, read_image, glob, grep, the job tools (globally registered by
  // the profile, not by this preset) — the main Session's
  // verification reads a report and its outputs, and the review Session's search: the web-guidance gate requires a
  // `web_search` call before it lets `read`/`pwsh`/`glob`/`grep` through, and `glob`/`grep` are how the review reads a
  // ticket's deliverables. The file tools only read.
  for (const name of ['@deepseek-ai/dsh-tool-skill', '@deepseek-ai/dsh-skill-filesystem', '@deepseek-ai/dsh-tool-bash',
    '@deepseek-ai/dsh-agent-instructions', '@deepseek-ai/dsh-time-context', '@deepseek-ai/dsh-compaction-basic',
    '@deepseek-ai/dsh-compaction-tool-result-pruner']) expect(named(plugins, name).length, name).toBeGreaterThan(0)
  expect(named(plugins, '@deepseek-ai/dsh-tool-fs')).toEqual([{ write: false, edit: false }])
  expect(named(plugins, '@deepseek-ai/dsh-tool-fs-search')).toEqual([{ sampleOverCapGlobResults: false }])
  // Searching only: the review Session reads deliverables, it does not fetch pages.
  expect(named(plugins, '@deepseek-ai/dsh-tool-web')).toEqual([{ fetch: false }])
  const names = plugins.map(row => row.name)
  for (const name of ['@deepseek-ai/dsh-tool-subagent', '@deepseek-ai/dsh-tool-subagent-control',
    '@deepseek-ai/dsh-tool-todo', '@deepseek-ai/dsh-tool-ask-user', '@deepseek-ai/dsh-tool-present', '@deepseek-ai/dsh-plan-mode',
    '@deepseek-ai/dsh-plugin-manager/tools', '@deepseek-ai/dsh-plugin-market/tools', '@deepseek-ai/dsh-tool-schedule', '@deepseek-ai/dsh-tool-goal',
    '@deepseek-ai/dsh-command-goal', '@deepseek-ai/dsh-tool-workflow', '@deepseek-ai/dsh-workflow-ptc']) expect(names, name).not.toContain(name)
})

/**
 * 复核层那一层才是派活的地方（2026-12-12）：工作区 `bundles/dsh-superagent/cordis.patch.yml` 的复核层 preset 要挂
 * `tool-subagent`，`agentPreset` 钉在 `dsh-superagent-worker` 上——review 派出去的就是执行体，派不出别的层。
 */
const reviewPatch = reviewPresetPatch()
it.skipIf(reviewPatch === undefined)('gives the review preset the subagent tool rooted at the worker preset', async () => {
  const rows = await patched(reviewPatch!)
  const preset = presetOf(rows, REVIEW_PRESET)
  expect(preset.id).toBe(REVIEW_PRESET)
  const plugins = flat(preset.plugins)
  expect(plugins.filter(row => row.name === '@deepseek-ai/dsh-tool-subagent').map(row => row.config))
    .toEqual([expect.objectContaining({ provider: 'spawn', agentPreset: WORKER_PRESET })])
})
