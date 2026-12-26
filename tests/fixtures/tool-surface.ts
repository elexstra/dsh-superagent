/**
 * The registered tool surface: the same `mainTools` / `executorTools` factories `src/app/runtime.ts:132` hands the runtime,
 * so a test can name tools without keeping a second copy of the list. Construction reads only the GitHub login and a ticket
 * id; `execute` never runs.
 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Ticket } from '../../src/core/index.ts'
import { executorTools, type ExecutorToolsHost } from '../../src/app/tools/executor.ts'
import { mainTools, type MainToolsHost } from '../../src/app/tools/main.ts'

export function toolSurface() {
  const github = { deployment: { github: { login: 'surface' } } }
  return {
    main: mainTools({ github, resources: {}, masterId: 'surface' } as unknown as MainToolsHost, { id: 'surface' } as Agent),
    worker: executorTools({ github } as unknown as ExecutorToolsHost, { id: 'surface' } as Ticket),
  }
}
