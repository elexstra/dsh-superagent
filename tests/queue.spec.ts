/** Effect queue migration and notice deduplication on the Runtime. */
import { afterEach, expect, it, vi } from 'vitest'
import { startRuntime, type Host } from './fixtures/host.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })
const text = (message: unknown) => JSON.parse((message as { content: { text: string }[] }).content[0]!.text) as Record<string, unknown>
const shown = (message: unknown) => (message as { content: { text: string }[] }).content[0]!.text
const notices = (host: Host) => host.agents.get(host.runtime.masterId)!.inject.mock.calls.map(([message]) => shown(message))

it('delivers the relays, subscription changes and notifications that a version before the effect queue kept, once the migration queued them', async () => {
  h = await startRuntime(store => {
    // A schema 10 database, which the schema 11 migration brings up to date when the Runtime opens it.
    store.set('schema', 10)
    store.set('relay-queue', [{ id: 'report:old', text: JSON.stringify({ kind: 'worker_report', ticket_id: 't1', state: 'ready' }) }])
    store.set('subscription-results', ['github:7'])
    store.set('prompt-notification', 3)
    store.set('settings-notification', 5)
  })
  await h.runtime.idle()
  const relayed = h.agents.get(h.runtime.masterId)!.followup.mock.calls.map(([message]) => text(message))
  expect(relayed).toEqual([{ kind: 'worker_report', ticket_id: 't1', state: 'ready' }])
  const listed = notices(h).join('\n')
  expect(listed).toContain('thread：github:7')
  expect(listed).toContain('prompt_config_saved：3')
  expect(listed).toContain('read：prompts/3')
  expect(listed).toContain('settings_saved：true')
  for (const name of ['relay-queue', 'subscription-results', 'prompt-notification', 'settings-notification']) expect(h.runtime.store.get(name)).toBeUndefined()
  expect(h.runtime.effects.pending('relay') || h.runtime.effects.pending('notice')).toBe(false)
})

it('keeps only the latest settings notice while the main Session cannot take one', async () => {
  h = await startRuntime()
  const inject = h.agents.get(h.runtime.masterId)!.inject
  inject.mockImplementation(() => { throw new Error('session busy') })
  expect(await h.runtime.settings.pause(true, 'panel')).toEqual({ paused: true })
  await h.runtime.settings.pause(false, 'panel')
  expect(h.runtime.effects.pending('notice', 'settings:pause')).toBe(true)
  inject.mockReset()
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 2000 })
  try { await h.runtime.pump(); await h.runtime.idle() } finally { vi.useRealTimers() }
  expect(notices(h)).toHaveLength(1)
  expect(notices(h)[0]).toContain('settings_saved：pause')
  expect(notices(h)[0]).toContain('paused')
})
