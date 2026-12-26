/**
 * The failure primitives every tool shares, kept in a leaf module with no imports of its own.
 *
 * `resources.ts` raises tool failures too, and importing them from the tool layer put it inside the
 * tools → resources → executor cycle: at a cold entry (a spec importing `resources.ts` or a tool module first)
 * the schema it read was still undefined. One leaf both sides import breaks that cycle.
 */

/**
 * The failure families every tool shares, so a log can group failures across tools without parsing their text.
 * A domain refusal keeps its own `UserError` code instead; sessions.ts maps that one to uppercase snake case.
 */
export type ToolFailureCode =
  /** An argument this operation needs is missing, or its value is malformed. */
  | 'INVALID_ARGUMENT'
  /** The id names no task, ticket, approval or other target this caller can act on. */
  | 'UNKNOWN_TARGET'
  /** The target exists, but its state does not allow this operation. */
  | 'WRONG_STATE'
  /** Another seat or holder owns the target. */
  | 'NOT_YOURS'
  /** A dependency list, or a task blocking this one, is wrong. */
  | 'DEPENDENCY'
  /** Two things cannot be held or written at once. */
  | 'CONFLICT'
  /** A first-hand check is owed before the call can count. */
  | 'EVIDENCE_REQUIRED'
  /** A rule, or a person's decision, refuses it. */
  | 'REFUSED'
  /** An unexpected error from the tool's own work, which changing an argument does not fix. */
  | 'TOOL_FAILED'

/** The one text shape of a tool failure: the reason, then the step the caller can take. */
export const failureText = (reason: string, next: string): string => `${reason} Next: ${next}`
/**
 * A tool failure the caller can recover from: a machine-readable `code` and one message, the `reason` then the
 * concrete `next` step. Tools raise it through {@link fail}; sessions.ts turns it into the HarnessError the result keeps.
 */
export class ToolFailure extends Error {
  constructor(readonly code: ToolFailureCode, reason: string, next: string) {
    super(failureText(reason, next))
    this.name = 'ToolFailure'
  }
}
/** Throws a {@link ToolFailure}: the one exit for a recoverable tool failure. */
export function fail(code: ToolFailureCode, reason: string, next: string): never {
  throw new ToolFailure(code, reason, next)
}
