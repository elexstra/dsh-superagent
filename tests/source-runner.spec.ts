/**
 * host.ts 里来源 runner 的停机接法：`runtime.shutdown` 先 abort `lifetime`、之后才关 Store，所以 runner 的 abort
 * 必须同时挂在这条线上，否则它活过 `Store.close()`，下一跳读 settings 就是 `database is not open`。
 * 覆盖接法本身：lifetime 先已 abort、卸载时清监听、卸载后再 abort 不抛、卸载时 runner 的 rejection 不逃逸。
 */
import { describe, expect, it, vi } from 'vitest'
import { sourceRunner, type SourceHost } from '../src/sources/host.ts'

/** A SourceHost slice the runner reads: only the runtime's stop signal. */
const host = (lifetime: AbortSignal): Pick<SourceHost, 'lifetime'> => ({ lifetime })

describe('source runner lifetime', () => {
  it('aborts at once when the runtime already stopped', () => {
    const stopped = new AbortController()
    stopped.abort()
    let signal: AbortSignal | undefined
    const dispose = sourceRunner(host(stopped.signal), stop => { signal = stop; return Promise.resolve() })
    expect(signal!.aborted).toBe(true)
    expect(() => dispose()).not.toThrow()
  })
  it('aborts the runner and drops its lifetime listener when the plugin unloads', () => {
    const lifetime = new AbortController()
    const added = vi.spyOn(lifetime.signal, 'addEventListener')
    const removed = vi.spyOn(lifetime.signal, 'removeEventListener')
    let signal: AbortSignal | undefined
    const dispose = sourceRunner(host(lifetime.signal), stop => { signal = stop; return new Promise(() => {}) })
    expect(signal!.aborted).toBe(false)
    expect(added).toHaveBeenCalledWith('abort', expect.any(Function), { once: true })
    dispose()
    expect(signal!.aborted).toBe(true)
    // The very listener the runtime's stop would have called is gone with the runner.
    expect(removed).toHaveBeenCalledWith('abort', added.mock.calls[0]![1])
  })
  it('does nothing when the runtime stops after the plugin unloaded', () => {
    const lifetime = new AbortController()
    const dispose = sourceRunner(host(lifetime.signal), () => Promise.resolve())
    dispose()
    expect(() => lifetime.abort()).not.toThrow()
  })
  it('does not let the runner\'s rejection escape on unload', async () => {
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      const lifetime = new AbortController()
      let reject: (error: unknown) => void = () => {}
      const running = new Promise<void>((_, fail) => { reject = fail })
      const dispose = sourceRunner(host(lifetime.signal), () => running)
      dispose()
      // The runner fails while the process is stopping: teardown reports nothing.
      reject(new Error('runner failed while stopping'))
      await new Promise(resolve => setImmediate(resolve))
      expect(unhandled).not.toHaveBeenCalled()
    } finally { process.off('unhandledRejection', unhandled) }
  })
})
