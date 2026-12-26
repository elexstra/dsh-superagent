/**
 * DSH executor: manages one persistent worker session and workspace directory per ticket.
 * The implementation lives in ./dsh/ (delivery, rounds, the model chain and swarm scheduling); this file is only the public surface.
 */
export { deliveryMode, reviewOfSession, reviewSessionId, ticketOfSession, workerSessionId } from './dsh/ids.ts'
export { malformed, retryAfterMs, routeUnavailable, transient } from './dsh/errors.ts'
export { STAMP_TOOLS } from './dsh/stamps.ts'
export { batchLine, batchOf, inputMessage, inputResource, mandateInstructions, sourceTrigger, ticketExecution, triggerMessage } from './dsh/messages.ts'
export { WorkerSlots } from './dsh/slots.ts'
export { DshExecutor } from './dsh/executor.ts'
export type { ExecutorHost } from './dsh/host.ts'
