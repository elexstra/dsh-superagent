/** Main plugin entry: mounts the Runtime and provides its restart callback for deployment account changes. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-settings'
import { fileURLToPath } from 'node:url'
import { Runtime } from './app/runtime.ts'
import { Config, machineOf, type DeploymentConfig } from './deployment.ts'
import { installLinkResolveRetry } from './infra/link-resolve-retry.ts'

export const name = 'dsh-superagent'
export const inject = ['agents', 'sessionController', 'sessionPersistence', 'workspaceRegistry', 'permissionPresets', 'tools', 'systemPrompt', 'skills', 'webServer', 'llm', 'subprocess']
export { Config }
export async function apply(ctx: Context, config: DeploymentConfig): Promise<void> {
  const machine = machineOf(config)
  // Retry ESM resolution of the profile's link: packages (cloud-synced folder hydration races) before anything else here
  // imports: hooks run newest first, so this one wraps the host's own resolvers, which were registered earlier.
  const baseUrl = ctx.baseUrl
  if (baseUrl === undefined) {
    ctx.logger.warn('dsh-superagent: no profile base URL; link: resolve retry not installed')
  } else {
    const disposeRetry = installLinkResolveRetry(fileURLToPath(new URL('.', baseUrl)), ctx.logger)
    if (disposeRetry) ctx.effect(() => disposeRetry)
  }
  // The management panel provides its own settings UI, so disable DSH's auto-generated settings page.
  ctx.inject(['settings'], child => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })
  // Volatile limits update in place without a restart; account changes restart dsh-superagent. DSH's settings service stops
  // serving this entry while dsh-superagent restarts and rereads it only on a configuration write, so trigger `describe()`
  // after restart to keep open configuration forms editable without a page reload.
  // TODO: drop the read once DSH's settings service rereads an entry whose plugin becomes active again.
  const restart = (): void => {
    ctx.fiber.restart().then(() => { ctx.get('settings')?.describe() }).catch((error: unknown) => { ctx.logger.error('dsh-superagent restart failed: %s', String(error)) })
  }
  const runtime = new Runtime(ctx, machine, restart)
  ctx.effect(() => async () => { await runtime.stop() })
  await runtime.ready
  ctx.logger.info(runtime.configured() ? 'dsh-superagent ready; the Superagent sidebar entry opens the management panel' : `dsh-superagent is waiting for setup: ${runtime.setupProblem?.detail ?? ''}`)
}
export type { Deployment, DeploymentConfig } from './deployment.ts'
export * from './core/index.ts'
// 外部来源插件（例如个人聊天桥）实现的契约：注册 kind、拿 context、投 Trigger、发消息。
export type { ChannelLink, ChannelLinks, FieldSpec, Localized, SourceChannel, SourceKind } from './sources/kind.ts'
export type { SourceContext, SourceHost } from './sources/host.ts'
