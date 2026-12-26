/** Reads the deployment's model catalog through whichever Host service this DSH generation serves it on. */
import type { Context } from '@deepseek-ai/cordis'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-session-controller/types'

/** The service newer DSH releases expose the browser catalog on: Remote namespace `models`, method `catalog()`. */
interface ModelController { catalog?: () => Promise<ModelCatalog> }

/** The Session controller's own entry on the releases that still serve the catalog there. */
interface LegacyController { modelCatalog?: () => Promise<ModelCatalog> }

/**
 * Read the model catalog the settings page lists.
 *
 * DSH 0.3 moved the catalog off the Session controller: `sessionController.modelCatalog()` became
 * `modelController.catalog()`, and the old method was removed rather than aliased. Calling it then fails at runtime with
 * `modelCatalog is not a function`, which the panel shows verbatim as its catalog error and as an unavailable default.
 * Read whichever service the Host offers, so one build serves both generations.
 */
export async function readModelCatalog(ctx: Context): Promise<ModelCatalog> {
  const models = ctx.get('modelController') as ModelController | undefined
  if (typeof models?.catalog === 'function') return await models.catalog()
  const sessions = ctx.get('sessionController') as LegacyController | undefined
  if (typeof sessions?.modelCatalog === 'function') return await sessions.modelCatalog()
  throw new Error('no model catalog service: this DSH version offers neither modelController.catalog() nor sessionController.modelCatalog()')
}
