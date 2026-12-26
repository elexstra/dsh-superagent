/**
 * Session naming: `Sessions.ensure` names a Session only when it has no name worth keeping — this call created it, or
 * its current title is missing/blank, or it still wears a known built-in default this plugin wrote for the main Session.
 * A start or hot reload re-runs `ensure` for Sessions that already exist, and a title a person wrote must survive it
 * (2026-12-22: the orchestrator Session was renamed back to `dsh-superagent orchestrator` on every start).
 * `Runtime.initialize` names the main Session with the configured neutral default, and the old default is migrated once.
 */
import { afterEach, expect, it } from 'vitest'
import { startRuntime, type Host } from './fixtures/host.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })

/** The title the plugin wrote for the main Session before 2026-12-22. */
const LEGACY = 'dsh-superagent orchestrator'
/** Current neutral default (matches policy SUPERAGENT_DEFAULTS.mainSessionTitle). */
const DEFAULT_TITLE = 'SuperAgent'

it('names the main Session with the neutral default on startup', async () => {
  h = await startRuntime()
  expect(h.controller.rename).toHaveBeenCalledWith({ sessionId: h.runtime.masterId, title: DEFAULT_TITLE })
})

it('never renames an existing Session that already has a title', async () => {
  h = await startRuntime()
  const master = h.runtime.masterId
  // A person renamed it by hand: the host folds that into the title snapshot.
  h.sessionTitle.titles.set(master, { title: 'My custom main session', source: { kind: 'user' } })
  h.controller.rename.mockClear()
  await h.runtime.sessions.ensure(master, h.directory, DEFAULT_TITLE, 'orchestrator')
  expect(h.controller.rename).not.toHaveBeenCalled()
})

it('names a Session it creates', async () => {
  h = await startRuntime()
  h.controller.rename.mockClear()
  await h.runtime.sessions.ensure('worker-fresh', h.directory, '修复回归', 'worker')
  expect(h.controller.rename).toHaveBeenCalledWith({ sessionId: 'worker-fresh', title: '修复回归' })
})

it('names an existing Session whose title is blank', async () => {
  h = await startRuntime()
  const id = 'worker-blank'
  await h.runtime.sessions.ensure(id, h.directory, '旧名', 'worker')
  h.sessionTitle.titles.set(id, { title: '   ', source: { kind: 'fallback' } })
  h.controller.rename.mockClear()
  await h.runtime.sessions.ensure(id, h.directory, '新名', 'worker')
  expect(h.controller.rename).toHaveBeenCalledWith({ sessionId: id, title: '新名' })
})

it('migrates the old default main title to the neutral default once, and never again', async () => {
  h = await startRuntime()
  const master = h.runtime.masterId
  h.sessionTitle.titles.set(master, { title: LEGACY, source: { kind: 'user' } })
  h.controller.rename.mockClear()
  await h.runtime.sessions.ensure(master, h.directory, DEFAULT_TITLE, 'orchestrator')
  expect(h.controller.rename).toHaveBeenCalledTimes(1)
  expect(h.controller.rename).toHaveBeenCalledWith({ sessionId: master, title: DEFAULT_TITLE })
  // The rename pinned the default: a second ensure, as the next start or reload runs, has nothing left to do.
  h.controller.rename.mockClear()
  await h.runtime.sessions.ensure(master, h.directory, DEFAULT_TITLE, 'orchestrator')
  expect(h.controller.rename).not.toHaveBeenCalled()
})

it('migrates the neutral default to a configured title, but never overwrites a hand-renamed title', async () => {
  h = await startRuntime()
  const master = h.runtime.masterId
  // Session was auto-named with the neutral default; operator configured a custom title.
  h.sessionTitle.titles.set(master, { title: DEFAULT_TITLE, source: { kind: 'user' } })
  h.controller.rename.mockClear()
  await h.runtime.sessions.ensure(master, h.directory, 'Custom Main', 'orchestrator')
  expect(h.controller.rename).toHaveBeenCalledWith({ sessionId: master, title: 'Custom Main' })
  // A genuinely hand-renamed title is not overwritten, even when the configured title differs.
  h.sessionTitle.titles.set(master, { title: 'Hand Renamed', source: { kind: 'user' } })
  h.controller.rename.mockClear()
  await h.runtime.sessions.ensure(master, h.directory, 'Custom Main', 'orchestrator')
  expect(h.controller.rename).not.toHaveBeenCalled()
})

it('without the sessionTitle service names only a Session it creates', async () => {
  h = await startRuntime(undefined, { noSessionTitle: true })
  // The main Session is new at startup, so it is still named.
  expect(h.controller.rename).toHaveBeenCalledWith({ sessionId: h.runtime.masterId, title: DEFAULT_TITLE })
  h.controller.rename.mockClear()
  await h.runtime.sessions.ensure(h.runtime.masterId, h.directory, DEFAULT_TITLE, 'orchestrator')
  expect(h.controller.rename).not.toHaveBeenCalled()
  await h.runtime.sessions.ensure('worker-fresh', h.directory, '修复回归', 'worker')
  expect(h.controller.rename).toHaveBeenCalledWith({ sessionId: 'worker-fresh', title: '修复回归' })
})
