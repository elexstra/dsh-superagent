/** Which Host service the model catalog is read from, across the DSH generations that moved it. */
import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { readModelCatalog } from '../src/app/model-catalog.ts'

/** The shape both generations return: the panel lists `groups`, slices `models`, and shows `failures`. */
const catalog = { default: { provider: 'p', model: 'm1' }, routableProviders: ['p'],
  groups: [{ id: 'p', name: 'Provider', models: [{ id: 'm1', name: 'One' }] }], failures: [] }
/** A Host context serving exactly the named services. */
const contextOf = (...services: [string, unknown][]) => {
  const ctx = new Context()
  for (const [name, service] of services) ctx.reflect.provide(name, service)
  return ctx
}

it('reads the catalog from the modelController service that DSH 0.3 serves it on', async () => {
  const search = vi.fn(async () => catalog)
  expect(await readModelCatalog(contextOf(['modelController', { catalog: search }]))).toEqual(catalog)
  expect(search).toHaveBeenCalledOnce()
})

it('falls back to the Session controller on the releases that still serve the catalog there', async () => {
  const modelCatalog = vi.fn(async () => catalog)
  expect(await readModelCatalog(contextOf(['sessionController', { modelCatalog }]))).toEqual(catalog)
  expect(modelCatalog).toHaveBeenCalledOnce()
})

it('prefers the modelController service when the Host serves both', async () => {
  const search = vi.fn(async () => catalog)
  const modelCatalog = vi.fn(async () => ({ ...catalog, groups: [] }))
  expect(await readModelCatalog(contextOf(['modelController', { catalog: search }], ['sessionController', { modelCatalog }]))).toEqual(catalog)
  expect(modelCatalog).not.toHaveBeenCalled()
})

it('says the catalog is unavailable rather than reporting an empty one', async () => {
  await expect(readModelCatalog(contextOf())).rejects.toThrow(/no model catalog service/)
})
