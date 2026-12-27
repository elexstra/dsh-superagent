/** Reusable proactive-agent core: model, ports, engine and in-memory repositories. */
export * from './model.ts'
export * from './contracts.ts'
export * from './channels.ts'
export * from './process-errors.ts'
export * from './attention.ts'
export * from './authority.ts'
export * from './ports.ts'
export { Engine, type EngineForExecutor, type EngineForMainSession, type EngineForPeople, type EngineForSettings, type EngineForSources,
  type EngineOptions, type Outcome, type ReceiveResult, type Reply, type ReplyRequest, type WorkerReport } from './engine.ts'
export { UserError, USER_ERRORS, type UserErrorCode } from './errors.ts'
export { REASONS, reasonText, said, type InterruptionCause, type Reason, type ReasonCode } from './reasons.ts'
export { MemoryRepositories } from './memory.ts'
export { citationOf, designProblem, factsProblem } from './verdicts.ts'
export { canRetry, holdCovers, holdReleaseStreak, holdSilenceMs, HOLD_RELEASES_KEPT, HOLD_SCHEDULE_GRACE_MS, HOLD_UNSTRUCTURED_STUCK_MS,
  HOLD_UNSTRUCTURED_WARN_MS, HOLD_WAKE_LIMIT, HOLD_WAKE_WINDOW_MS, HOLD_WORKER_STALE_MS, judgeHold, openStatus, releasedHold, ticketStage,
  ticketStatus, ticketIdMatches, watchedTickets, type HoldJudgement, type HoldVerdict, type TicketStage } from './stage.ts'
export { key } from './ids.ts'
