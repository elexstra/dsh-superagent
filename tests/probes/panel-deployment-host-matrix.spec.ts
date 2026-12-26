// Executable probe: the REAL @deepseek-ai/dsh-client-ui-settings ConfigFormController derive()
// over a minimal fake describe mirror, context and schema. Node environment: the package source
// is loaded through vitest's module runner, where vi.mock can stand in for
// @deepseek-ai/dsh-client-store (not a dependency of this plugin).
// Excluded from `tsc --noEmit` (tsconfig.json `exclude`): this package's sources are not part of
// this plugin's type graph; vitest transpiles this file.
import { expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-client-store', () => ({
  createSnapshotStore: (initial: unknown) => {
    let value = initial
    const listeners = new Set<() => void>()
    return {
      getSnapshot: () => value,
      subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
      set: (next: unknown) => { value = next; for (const listener of listeners) listener() },
      update: (change: (draft: unknown) => void) => { change(value); for (const listener of listeners) listener() },
    }
  },
}))

const NS = 'dsh-superagent'
const VALUE = { promptMaxChars: 100000, admissionContextMaxPages: 10, admissionContextTimeoutMs: 15000 }
const NAMESPACE_VIEW = { ns: NS, schema: {}, revision: 1, base: VALUE, user: undefined, value: VALUE, applies: 'live', autoGenerate: true }

/** The Host `settings.describe` answer; rc.5 fills `writable` from SettingsForms.writable. */
function hostView(writable: boolean, served: boolean) {
  return { writable, hasDocument: true, namespaces: served ? [NAMESPACE_VIEW] : [] }
}

/** Minimal stand-in for the shared describe mirror: one held view, subscriptions, no wire reads. */
function fakeMirror(view: ReturnType<typeof hostView>) {
  const snapshot = { status: 'ready', view, error: null }
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    ensure: async () => {},
    load: async () => {},
    acceptView: () => {},
  }
}

let controller: Promise<typeof import('@deepseek-ai/dsh-client-ui-settings/src/client/config-form.ts')> | undefined
/** A real ConfigFormController derived from the fake mirror. */
async function realForm(writable: boolean, served: boolean) {
  controller ??= import('@deepseek-ai/dsh-client-ui-settings/src/client/config-form.ts')
  const { ConfigFormController } = await controller
  const ctx = { remote: { settings: { mutate: async () => ({ ok: true, value: NAMESPACE_VIEW }) } } } as never
  const mirror = fakeMirror(hostView(writable, served)) as never
  return new ConfigFormController(ctx, { namespace: NS, decode: (section: unknown) => section }, mirror, undefined as never)
}

it('probes the real ConfigFormController snapshot matrix for namespace presence x Host writable', async () => {
  const rows = []
  for (const served of [true, false]) {
    for (const hostWritable of [true, false]) {
      const snapshot = (await realForm(hostWritable, served)).getSnapshot()
      rows.push({ served, hostWritable, status: snapshot.status, writable: snapshot.writable })
    }
  }
  console.log(`MATRIX ${JSON.stringify(rows)}`)
  expect(rows).toEqual([
    { served: true, hostWritable: true, status: 'ready', writable: true },
    { served: true, hostWritable: false, status: 'ready', writable: false },
    { served: false, hostWritable: true, status: 'unavailable', writable: true },
    { served: false, hostWritable: false, status: 'unavailable', writable: false },
  ])
})
