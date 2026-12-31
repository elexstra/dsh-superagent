import { createHash } from 'node:crypto'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Health } from '../sources/host.ts'
import type { ExecutorLoad } from './views/tickets.ts'

const now = (): string => new Date().toISOString()

export const RUNTIME_STATUS_FILE = 'runtime-status.json'

/** The identity of the code this process loaded: the version from package.json and the SHA-256 of the module and entry files. */
export type CodeIdentity = { version: string; module: { file: string; sha256: string }; entry: { file: string; sha256: string } }

/** One open attention question, the human-facing view the sidebar renders (never the whole ticket). */
export type AttentionStatus = { ticketId: string; askedAt: string | null; question: string }

/** What the status file reports: the runtime's own readiness, every entry on its health board, the executor load and the open questions. */
export type RuntimeStatusView = { ready: boolean; health: Readonly<Record<string, Health>>
  load: ExecutorLoad & { maxWorkers: number }; attention: readonly AttentionStatus[] }

/** Upper-case SHA-256 of a file's bytes, the identity form the deployment ledger stores. */
export function sha256(file: string): string { return createHash('sha256').update(readFileSync(file)).digest('hex').toUpperCase() }

/**
 * The read-only status file at `<stateDir>/runtime-status.json`, documented in docs/ARCHITECTURE.md: a seat reads
 * it after an HMR reload to judge whether the plugin reloaded, is ready and healthy, without host logs or the
 * management HTTP API (which answers 401 outside the panel). It never replaces the heartbeat. Writes are atomic
 * (temporary file + rename) and never throw: a status file that cannot be written must not affect running.
 */
export class RuntimeStatus {
  constructor(private readonly directory: string, private readonly identity: CodeIdentity) {}
  get path(): string { return join(this.directory, RUNTIME_STATUS_FILE) }
  write(view: RuntimeStatusView, at = now()): void {
    const value = { at, pid: process.pid, ready: view.ready,
      health: Object.fromEntries(Object.entries(view.health).map(([name, item]) => [name, { state: item.state, detail: item.detail, at: item.at ?? null }])),
      load: view.load, attention: view.attention,
      ...this.identity }
    const temporary = `${this.path}.${process.pid}.tmp`
    try {
      writeFileSync(temporary, `${JSON.stringify(value, undefined, 2)}\n`, { mode: 0o600 })
      renameSync(temporary, this.path)
    } catch {
      try { rmSync(temporary, { force: true }) } catch { /* Nothing left to clean. */ }
    }
  }
}
