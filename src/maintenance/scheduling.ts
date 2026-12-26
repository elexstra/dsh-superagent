/**
 * Cooperative scheduling for the maintenance round: its stages run on the same event loop as the management routes,
 * so between two synchronous stretches it yields, and a long list is walked in chunks instead of one block.
 */

/**
 * Lets the event loop run queued I/O, timers and HTTP requests between two synchronous stages. A zero timeout,
 * not an immediate: an immediate keeps the loop in its check phase, which starves the timer phase a request's
 * own timeout and the round's bookkeeping rely on.
 */
export const yieldTo = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0))

/** Runs `visit` over `items`, yielding every `every` items; a list shorter than one chunk never yields. */
export async function eachYielding<T>(items: readonly T[], every: number, visit: (item: T, index: number) => void | Promise<void>): Promise<void> {
  for (let index = 0; index < items.length; index++) {
    await visit(items[index]!, index)
    if ((index + 1) % every === 0) await yieldTo()
  }
}
