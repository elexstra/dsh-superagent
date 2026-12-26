/** Bounded retry for ESM resolution failures of the profile's link: packages (cloud-synced folder hydration races). */
import { readFileSync } from 'node:fs'
import { registerHooks, type ModuleHooks } from 'node:module'
import { join } from 'node:path'

/** Total resolution attempts per specifier, the first one included. */
export const LINK_RESOLVE_ATTEMPTS = 3
/** First wait after a failed attempt; it doubles per attempt. */
const BACKOFF_MS = 100
/** Cap of that wait, so one resolve blocks for a bounded time. */
const BACKOFF_CAP_MS = 200

/**
 * Wait before the attempt after failed attempt `tries` (1-based).
 * @param tries - the attempt that just failed.
 * @returns the capped exponential backoff in milliseconds.
 */
export function linkResolveBackoff(tries: number): number {
  return Math.min(BACKOFF_CAP_MS, BACKOFF_MS * 2 ** (tries - 1))
}

/** The part of the host logger this module needs; a Context's logger satisfies it. */
export interface LinkResolveLogger {
  info(format: string, ...args: unknown[]): void
  warn(format: string, ...args: unknown[]): void
}

/**
 * The package name a bare specifier requests, without its subpath.
 * @param specifier - the requested specifier.
 * @returns the name, or undefined for relative, URL, builtin and #imports specifiers.
 */
export function packageNameOf(specifier: string): string | undefined {
  if (specifier === '' || specifier.startsWith('.') || specifier.startsWith('#') || specifier.includes(':')) return undefined
  const segments = specifier.split('/')
  if (specifier.startsWith('@')) return segments.length >= 2 && segments[1] !== '' ? `${segments[0]}/${segments[1]}` : undefined
  return segments[0] || undefined
}

/**
 * Package names the profile declares as link: dependencies in its package.json.
 * @param profileDir - the profile directory holding package.json.
 * @returns the declared names.
 * @throws when package.json cannot be read or parsed; the caller decides whether to log and skip.
 */
export function readLinkPackageNames(profileDir: string): Set<string> {
  const manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> }
  return new Set(Object.entries(manifest.dependencies ?? {}).filter(([, spec]) => spec.startsWith('link:')).map(([name]) => name))
}

/** Block the resolving thread; a synchronous resolve hook has no other way to wait. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * Run one resolution, retrying only ERR_MODULE_NOT_FOUND with bounded, capped backoff.
 * The error that ends the loop is rethrown unchanged, so a permanent failure still reports
 * the same code and message the resolver produced; other codes are rethrown at once, unwarned.
 * @param specifier - the requested specifier, for the log.
 * @param parent - the importing module URL, for the log.
 * @param attempt - one resolution through the rest of the hook chain.
 * @param logger - the host logger.
 * @param sleep - the wait, replaced in tests.
 * @returns the resolution of the first attempt that succeeded.
 */
export function resolveWithRetry<T>(
  specifier: string,
  parent: string | undefined,
  attempt: () => T,
  logger: LinkResolveLogger,
  sleep: (ms: number) => void = sleepSync,
): T {
  const from = parent ?? '(entry point)'
  for (let tries = 1; ; tries++) {
    try {
      const result = attempt()
      if (tries > 1) logger.info('dsh-superagent: link package %s from %s resolved on attempt %d', specifier, from, tries)
      return result
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      // Anything but a missing package is the resolver's normal answer (an unexported subpath, say): pass it on unwarned.
      if (code !== 'ERR_MODULE_NOT_FOUND') throw error
      if (tries >= LINK_RESOLVE_ATTEMPTS) {
        logger.warn('dsh-superagent: link package %s from %s did not resolve after %d attempt(s): %s', specifier, from, tries, code)
        throw error
      }
      const delay = linkResolveBackoff(tries)
      logger.warn('dsh-superagent: link package %s from %s failed (attempt %d/%d, %s); retrying in %d ms', specifier, from, tries, LINK_RESOLVE_ATTEMPTS, code, delay)
      sleep(delay)
    }
  }
}

/** Process-wide key of the installed hook, so an HMR reload never stacks a second one. */
const RETRY_HOOK = Symbol.for('dsh-superagent.link-resolve-retry')

/**
 * Install one synchronous resolve hook that retries resolution failures of the profile's link: packages.
 * Hooks run newest first, so registering here wraps every hook the host installed earlier, including the
 * unpacked-package resolvers that appear in the failure stack. Only specifiers naming a link: dependency
 * are retried, and only on ERR_MODULE_NOT_FOUND.
 * @param profileDir - the profile directory whose package.json lists the link: dependencies.
 * @param logger - the host logger.
 * @returns a disposer that removes the hook, or undefined when this process already installed it.
 */
export function installLinkResolveRetry(profileDir: string, logger: LinkResolveLogger): (() => void) | undefined {
  const scope = globalThis as unknown as { [key: symbol]: ModuleHooks | undefined }
  if (scope[RETRY_HOOK]) return undefined
  let names: ReadonlySet<string>
  try {
    names = readLinkPackageNames(profileDir)
  } catch (error) {
    // The profile manifest is unreadable right now: skip rather than warn on every later resolution.
    logger.warn('dsh-superagent: cannot read link: packages from %s: %s', join(profileDir, 'package.json'), String(error))
    return undefined
  }
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const name = packageNameOf(specifier)
      if (name === undefined || !names.has(name)) return nextResolve(specifier, context)
      return resolveWithRetry(specifier, context.parentURL, () => nextResolve(specifier, context), logger)
    },
  })
  scope[RETRY_HOOK] = hooks
  logger.info('dsh-superagent: link resolve retry installed for %d link: package(s)', names.size)
  return () => {
    if (scope[RETRY_HOOK] !== hooks) return
    delete scope[RETRY_HOOK]
    // Older Node versions return no deregister; the hook then stays for the life of the process.
    hooks.deregister?.()
  }
}
