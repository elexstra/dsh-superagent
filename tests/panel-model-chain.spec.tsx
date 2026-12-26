// @vitest-environment jsdom
// 执行器兜底模型链的面板编辑器：增删、上下移动、保存与「可能已下架」标记。
import { expect, it } from 'vitest'
import { zh } from '../src/client/locales.ts'
import { all, click, find, mount, tab, text, type, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()

/** Open the Execution settings group, where the executor model and its chain live. */
async function openExecutor() {
  await mount()
  await click(tab(zh['tab.execution']))
  await click(find(zh['tab.settings'], '.dt-status-head button'))
}
/** The inputs of chain row `row`, in order: provider, model, effort. */
const rowInput = (row: number, column: number) => all('.dt-chain-item')[row]!.querySelectorAll<HTMLInputElement>('input')[column]!
/** Whether each `.dt-model` (the primary first, then the chain rows) shows the delisted mark. */
const marked = () => all('.dt-model').map(element => element.textContent?.includes(zh.modelDelisted) ?? false)

it('edits the fallback chain: add, reorder, remove, and saves it with the executor block', async () => {
  await openExecutor()
  expect(text()).toContain(zh.executorFallbacksEmpty)
  const add = () => find(zh.addRow, '.dt-chain-field .dt-subhead-actions button')
  await click(add())
  await click(add())
  expect(all('.dt-chain-item')).toHaveLength(2)
  // The catalog lists worker-provider/worker-model only: the second row names a model that is not there.
  await type(rowInput(0, 0), 'worker-provider'); await type(rowInput(0, 1), 'worker-model')
  await type(rowInput(1, 0), 'worker-provider'); await type(rowInput(1, 1), 'gone-model')
  expect(marked()).toEqual([false, false, true])
  // Moving the second row up reorders the chain, and the marks move with their rows.
  await click(all('.dt-chain-item')[1]!.querySelector<HTMLElement>(`button[aria-label="${zh.moveUp}"]`)!)
  expect(marked()).toEqual([false, true, false])
  await click(zh.save)
  expect(server.settings.executor.modelFallbacks).toEqual([
    { provider: 'worker-provider', model: 'gone-model' },
    { provider: 'worker-provider', model: 'worker-model' },
  ])
  // Removing a row drops it from the next save; the last one can go too, leaving an empty chain.
  await click(find(zh.removeRow.replace('{name}', 'worker-provider/gone-model')))
  await click(zh.save)
  expect(server.settings.executor.modelFallbacks).toEqual([{ provider: 'worker-provider', model: 'worker-model' }])
  await click(find(zh.removeRow.replace('{name}', 'worker-provider/worker-model')))
  await click(zh.save)
  expect(server.settings.executor.modelFallbacks).toEqual([])
})

it('drops a row left entirely empty instead of saving an invalid model', async () => {
  await openExecutor()
  await click(find(zh.addRow, '.dt-chain-field .dt-subhead-actions button'))
  expect(all('.dt-chain-item')).toHaveLength(1)
  await click(zh.save)
  expect(server.settings.executor.modelFallbacks).toEqual([])
})
