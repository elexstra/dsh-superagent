/**
 * The read-only status file `<stateDir>/runtime-status.json` (docs/ARCHITECTURE.md): what a seat reads after an
 * HMR reload to judge whether the plugin reloaded, is ready and healthy, without host logs or the management HTTP
 * API. It is written beside the heartbeat, never instead of it.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it } from 'vitest'
import { startRuntime, type Host } from './fixtures/host.ts'
import { RUNTIME_STATUS_FILE } from '../src/app/runtime.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })

type Status = {
  at: string
  pid: number
  ready: boolean
  version: string
  health: Record<string, { state: string; detail: string; at: string | null }>
  /** 执行器负载：与面板 `load` 同一份 `executorLoad` + `activeCount`，另加上限。 */
  load: { running: number; queued: number; maxWorkers: number }
  /** 打开工单上仍挂着的提问：席位读不到面板 `/api`（401），这是它唯一能读到的实机通道。 */
  attention: { ticketId: string; askedAt: string | null; question: string }[]
  module: { file: string; sha256: string }
  entry: { file: string; sha256: string }
}
const statusOf = (directory: string): Status => JSON.parse(readFileSync(join(directory, RUNTIME_STATUS_FILE), 'utf8')) as Status
const sha = (file: string): string => createHash('sha256').update(readFileSync(file)).digest('hex').toUpperCase()

it('is written when startup finishes: ready, with the runtime health entry ready', async () => {
  h = await startRuntime()
  const status = statusOf(h.directory)
  expect(status).toMatchObject({ pid: process.pid, ready: true })
  expect(status.health.runtime).toMatchObject({ state: 'ready' })
  expect(Date.now() - Date.parse(status.at)).toBeLessThan(60_000)
})

it('reflects a health entry that turns error, through the board\'s change callback', async () => {
  h = await startRuntime()
  expect(statusOf(h.directory).health.github?.state).not.toBe('error')
  h.runtime.sources.healthEntries(['github']).get('github')!.set({ state: 'error', detail: 'probe failed' })
  expect(statusOf(h.directory).health.github).toMatchObject({ state: 'error', detail: 'probe failed' })
})

it('records the SHA-256 of the module file it loaded and of the package entry', async () => {
  h = await startRuntime()
  const status = statusOf(h.directory)
  const moduleFile = fileURLToPath(new URL('../src/app/runtime.ts', import.meta.url))
  expect(status.module.file).toBe(moduleFile)
  expect(status.module.sha256).toBe(sha(moduleFile))
  // The entry follows what the implementation picks: lib/index.js once built (it is a gitignored artifact, so a
  // checkout may or may not have it), src/index.ts in a plain source tree. Never assume either is absent.
  const libEntry = fileURLToPath(new URL('../lib/index.js', import.meta.url))
  const sourceEntry = fileURLToPath(new URL('../src/index.ts', import.meta.url))
  const expectedEntry = existsSync(libEntry) ? libEntry : sourceEntry
  expect(status.entry.file).toBe(expectedEntry)
  expect(status.entry.sha256).toBe(sha(expectedEntry))
  const manifest = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')) as { version: string }
  expect(status.version).toBe(manifest.version)
})

it('writes the executor load and the open questions, the channels a seat reads because the panel API answers 401', async () => {
  h = await startRuntime()
  const at = '2026-12-24T09:00:00.000Z'
  const ticket = (id: string, extra: Record<string, unknown>) => ({ id, title: `Fix ${id}`, decisionId: 'd', channels: [], undelivered: [],
    createdAt: at, updatedAt: at,
    mandate: { strength: 'explicit' as const, policyVersion: 'v', basis: { via: 'listed' as const }, actor: { source: 'feishu', id: 'ou_alice' }, scope: '' },
    origin: { triggerId: `t-${id}`, triggerIds: [`t-${id}`] }, assignments: [{ id: `a-${id}`, state: 'pending' as const, createdAt: at }],
    inputs: [], ...extra })
  // 一张单在等投递的输入（排队），一张单挂着要人回答的问题（attention）。
  h.runtime.store.tickets.save(ticket('queued', { undelivered: ['i1'] }) as never)
  h.runtime.store.tickets.save(ticket('asked', { attention: { id: 'att-1',
    question: `${'Which slot should it take? '.repeat(20)}\nsecond line`, askedAt: '2026-12-24T09:05:00.000Z' } }) as never)
  // 状态文件由健康板的变更回调立刻重写（同上面那条用例），不必等心跳。
  h.runtime.sources.healthEntries(['github']).get('github')!.set({ state: 'error', detail: 'probe failed' })
  const status = statusOf(h.directory)
  // 负载是同一份投影：running 来自 `executor.activeCount()`，上限是设置里的值，不是写死的。
  expect(status.load).toEqual({ running: 0, queued: 1, maxWorkers: h.runtime.store.settings().executor.maxWorkers })
  expect(status.attention).toEqual([{ ticketId: 'asked', askedAt: '2026-12-24T09:05:00.000Z', question: expect.any(String) }])
  // 问题是预览：一行、200 字符以内。
  const question = status.attention[0]!.question
  expect(question.startsWith('Which slot should it take?')).toBe(true)
  expect(question).not.toContain('\n')
  expect(question.length).toBeLessThanOrEqual(200)
})
