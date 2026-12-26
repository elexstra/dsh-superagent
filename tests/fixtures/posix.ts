/**
 * Runs the POSIX programs the deployment writes and the `#!/bin/sh` stand-ins the tests write: directly on POSIX, through
 * Git for Windows' shell here. Windows 的 worker shell 是 `pwsh`，shim 在那里是 `name.cmd` 批处理（见
 * `src/infra/environment.ts`），所以这个入口只跑 shim 的 `/bin/sh` 版本与被它转发的 stand-in CLI。
 */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
let cached: string | undefined

/** The POSIX shell worker shims run under: `sh` on POSIX, Git for Windows' `sh.exe` on Windows, found beside the `git` on PATH. */
export function posixShell(): string {
  if (cached) return cached
  if (process.platform !== 'win32') return (cached = 'sh')
  const roots: string[] = []
  if (process.env.GIT_EXEC_PATH) roots.push(join(process.env.GIT_EXEC_PATH, '..', '..'))
  // `C:\Program Files\Git\cmd`, `...\Git\mingw64\bin` and their parents all sit under the installation root.
  for (const dir of (process.env.PATH ?? '').split(delimiter)) roots.push(join(dir, '..'), join(dir, '..', '..'))
  roots.push('C:\\Program Files\\Git', 'C:\\Program Files (x86)\\Git')
  const found = roots.map(root => join(root, 'usr', 'bin', 'sh.exe')).find(path => existsSync(path))
  if (!found) throw new Error('No POSIX shell found: these tests need Git for Windows.')
  return (cached = found)
}

/**
 * Runs `file` the way a worker's shell runs it. On Windows the shims are shell scripts, so Git's shell runs them, and the
 * PATH it reads is POSIX form: a drive letter's `:` would otherwise split that entry, as MSYS2 does with a Windows PATH.
 */
export function runPosix(file: string, args: string[], options: { cwd?: string; env?: Record<string, string | undefined>; timeout?: number } = {}) {
  if (process.platform !== 'win32') return exec(file, args, options)
  const env = { ...(options.env ?? process.env) } as Record<string, string | undefined>
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH')
  if (pathKey && env[pathKey]) env[pathKey] = env[pathKey]!.split(delimiter).filter(Boolean).map(toPosix).join(':')
  // A path is the script the shell runs; a bare name is looked up on PATH, as a worker's shell would.
  const script = /[\\/]/.test(file) ? [file.replaceAll('\\', '/'), ...args] : ['-c', 'exec "$0" "$@"', file, ...args]
  return exec(posixShell(), script, { ...options, env })
}

/** `/c/Demo/...` for `C:\Demo\...`, the form MSYS2's shell reads a path list in. */
const toPosix = (path: string): string => /^[A-Za-z]:[\\/]/.test(path)
  ? `/${path[0]!.toLowerCase()}/${path.slice(3).replaceAll('\\', '/')}`
  : path.replaceAll('\\', '/')
