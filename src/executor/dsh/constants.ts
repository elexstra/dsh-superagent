/**
 * The one place the executor's numeric constants live: retry budgets, background and shutdown limits,
 * the swarm clock and the inline text caps, so no submodule owns another one's value.
 */

/** Maximum runtime for a workspace prepare command. */
export const PREPARE_TIMEOUT_MS = 10 * 60_000

/** Maximum transient retry attempts for a launch or worker turn, and the initial backoff before resuming a turn. */
export const TRANSIENT_TRIES = 3, TRANSIENT_BACKOFF_MS = 15_000

/**
 * The share of the exponential window a transient retry may give up: the retry wait is drawn uniformly from
 * [1 - ratio, 1] × the window, so workers and reviews that failed together spread out instead of retrying at
 * the same instant (bounded full jitter; see `transientBackoffMs` in ./model.ts).
 */
export const TRANSIENT_JITTER = 0.5

/** A provider-requested wait longer than this is not worth a review turn's retry budget: the turn stops instead of sleeping through it. */
export const RETRY_AFTER_CAP_MS = 60_000

/** How long a worker's background work may run on after its turn ended before it is stopped and the worker reported waiting. */
export const BACKGROUND_LIMIT_MS = 30 * 60_000

/** How long a host stop waits for the workers' background work to stop; the host's graceful window is 3s. */
export const SHUTDOWN_STOP_MS = 1_500

/** How long a worker that goes on after a passing failure waits for a worker slot, or for processing to resume, between looks. */
export const SLOT_WAIT_MS = 5000

/** 工单仍显示执行中却没有任何活会话或待投递输入时，静默到这么久后由队列给 review 补一条断点续接。 */
export const QUEUE_IDLE_REDRIVE_MS = 10 * 60_000

/**
 * How often a ticket with live swarm work is ticked when nothing else wakes the scheduler: a stall is judged by the
 * passage of time, so the host needs one clock of its own beside the event-driven ticks. Unref'd, cleared with the ticket.
 */
export const SWARM_TICK_MS = 30_000

/** How long one pending Assignment waits before an automatic re-arm tries its lost launch again (it fixes a dropped row, not a policy). */
export const REARM_MS = 10 * 60_000

/**
 * How long a review that owes a step may go unwoken before the host re-sends the continuation on its own: the turn that
 * ended on a model failure leaves neither an `aborted` tail nor a parked relay, so nothing else would wake it again.
 */
export const REVIEW_STALL_REDRIVE_MS = 10 * 60_000

/** How many immediate continuations an interrupted review turn may be sent for one step before the slower stall re-drive takes over. */
export const RESUME_INTERRUPT_LIMIT = 3

/** Character limits for inline assignment and trigger text in worker messages; longer text is read via its resource. */
export const ASSIGNMENT_CHARS = 1500, TRIGGER_CHARS = 600, FACTS_CHARS = 400
