/**
 * 链路解析重试：只对 profile 的 link: 包在 ERR_MODULE_NOT_FOUND 时做有界重试，
 * 成功/放弃都留日志，最终错误原样抛出。
 */
import { describe, expect, it, vi } from 'vitest'
import {
  LINK_RESOLVE_ATTEMPTS,
  linkResolveBackoff,
  packageNameOf,
  readLinkPackageNames,
  resolveWithRetry,
  type LinkResolveLogger,
} from '../src/infra/link-resolve-retry.ts'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function fakeLogger() {
  return {
    info: vi.fn<(format: string, ...args: unknown[]) => void>(),
    warn: vi.fn<(format: string, ...args: unknown[]) => void>(),
  } satisfies LinkResolveLogger
}

function notFound(): NodeJS.ErrnoException {
  return Object.assign(new Error("Cannot find package '@local/tool-narrow' imported from C:\\profile\\"), { code: 'ERR_MODULE_NOT_FOUND' })
}

describe('packageNameOf', () => {
  it('keeps the scope of a bare specifier and drops its subpath', () => {
    expect(packageNameOf('@local/tool-narrow')).toBe('@local/tool-narrow')
    expect(packageNameOf('@local/tool-narrow/sub/path')).toBe('@local/tool-narrow')
    expect(packageNameOf('dsh-boot-suite')).toBe('dsh-boot-suite')
    expect(packageNameOf('dsh-boot-suite/lib/x.js')).toBe('dsh-boot-suite')
  })
  it('ignores specifiers that cannot name a package dependency', () => {
    for (const specifier of ['./sibling.ts', '../up.ts', '/abs.ts', 'node:fs', 'file:///C:/x.ts', '#imports', '']) {
      expect(packageNameOf(specifier)).toBeUndefined()
    }
  })
})

describe('readLinkPackageNames', () => {
  it('returns only dependencies declared with link:', () => {
    const dir = mkdtempSync(join(tmpdir(), 'link-names-'))
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      dependencies: { '@local/tool-narrow': 'link:C:/bundles/tool-narrow', 'dsh-smooth-stream': '^0.8.0', 'dsh-agy-link': 'link:C:/bundles/agy-link' },
    }))
    expect([...readLinkPackageNames(dir)].sort()).toEqual(['@local/tool-narrow', 'dsh-agy-link'])
  })
  it('throws when the profile manifest is unreadable, so the caller can log and skip', () => {
    expect(() => readLinkPackageNames(join(tmpdir(), 'directory-that-does-not-exist-12345'))).toThrow()
  })
})

describe('resolveWithRetry', () => {
  it('retries ERR_MODULE_NOT_FOUND with the bounded backoff and logs the recovery', () => {
    const logger = fakeLogger()
    const sleep = vi.fn()
    let calls = 0
    const result = resolveWithRetry('@local/tool-narrow', 'file:///C:/profile/entry.mjs', () => {
      calls++
      if (calls < LINK_RESOLVE_ATTEMPTS) throw notFound()
      return { url: 'file:///C:/bundles/tool-narrow/index.js' }
    }, logger, sleep)
    expect(result.url).toContain('tool-narrow')
    expect(calls).toBe(LINK_RESOLVE_ATTEMPTS)
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([linkResolveBackoff(1), linkResolveBackoff(2)])
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('resolved on attempt %d'), expect.anything(), expect.anything(), LINK_RESOLVE_ATTEMPTS)
  })

  it('rethrows the original error after the last attempt instead of swallowing it', () => {
    const logger = fakeLogger()
    const sleep = vi.fn()
    const original = notFound()
    let calls = 0
    expect(() => resolveWithRetry('@local/tool-narrow', undefined, () => { calls++; throw original }, logger, sleep)).toThrow(original)
    expect(calls).toBe(LINK_RESOLVE_ATTEMPTS)
    expect(sleep).toHaveBeenCalledTimes(LINK_RESOLVE_ATTEMPTS - 1)
    expect(logger.warn).toHaveBeenLastCalledWith(expect.stringContaining('did not resolve after %d attempt(s)'), expect.anything(), expect.anything(), LINK_RESOLVE_ATTEMPTS, 'ERR_MODULE_NOT_FOUND')
  })

  it('does not retry other error codes', () => {
    const logger = fakeLogger()
    const sleep = vi.fn()
    const denied = Object.assign(new Error('access denied'), { code: 'EACCES' })
    let calls = 0
    expect(() => resolveWithRetry('@local/tool-narrow', undefined, () => { calls++; throw denied }, logger, sleep)).toThrow(denied)
    expect(calls).toBe(1)
    expect(sleep).not.toHaveBeenCalled()
    // An unexported subpath or a permission error is a normal answer, not a retry outcome worth a warning.
    expect(logger.warn).not.toHaveBeenCalled()
  })
})
