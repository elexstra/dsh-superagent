/**
 * RSI (recursive self-improvement): the maintenance-side loop that turns telemetry into deterministic proposals,
 * hands them to the main Session for a verdict, and verifies every landed change against its baseline afterwards.
 * The implementation lives in ./rsi/ (ledger, cycle, engine); this file is only the public surface.
 */
export { Rsi } from './rsi/engine.ts'
export { OBSERVATION_DAYS, PROPOSAL_DISMISS_COOLDOWN_MS, RSI_BATCH_SIZE } from './rsi/constants.ts'
export { riskOfPath, classOfFingerprint, classKeyOf, probeIdOfClass, targetsOf, ticketOfPath, pathAliases } from './rsi/paths.ts'
export type { RsiRisk, FingerprintClass } from './rsi/paths.ts'
export { proposalView, archivedSheet } from './rsi/types.ts'
export type { RsiWindowSpan, RsiWindowPair, RsiIncomparable, RsiRecord, RsiProposalInput, RsiHost, RsiContext, RsiRuleOutput, RsiRule,
  StillLiveVerdict, RsiCandidate, RsiTriggerReason, RsiSpike, RsiTrigger, RsiReviewRequest } from './rsi/types.ts'
export { moveOf, verifyClassOf, dimensionStateOf } from './rsi/dimensions.ts'
export type { MetricMove, VerifyClass } from './rsi/dimensions.ts'
export { RSI_RULES } from './rsi/rules.ts'
