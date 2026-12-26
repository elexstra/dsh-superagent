/**
 * A worker's background work in DSH: the shell jobs its Session owns (`ctx.jobs`) and its subagents (`ctx.subagents`). They
 * keep the worker busy after its turn ended, and they stop with its Assignment. A profile without either service has none.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'

/** What the Executor uses of DSH's job registry: the jobs a Session can see, their events, a wait for one and a kill. */
interface Jobs {
  list(caller: string): readonly { id: string; owner?: string; status: string; label?: string }[]
  wait(id: string, timeoutMs: number, caller: string, signal?: AbortSignal): Promise<{ status: string }>
  kill(id: string, caller: string, reason?: string): unknown
  readonly events: { subscribe(filter: { owner: string }, listener: (event: { type: string }) => void): () => void }
}
/** What the Executor uses of DSH's subagents: joining the work of a worker's subagents, the tree they form, and a stop of one. */
interface Subagents {
  waitForTreeWork(root: Agent): Promise<boolean>
  listDescendants(rootSessionId: string, signal?: AbortSignal): Promise<readonly { kind: string; id: string }[]>
  interrupt(targetSessionId: string, authority: { kind: 'ancestor'; agent: Agent }): void
}
/** How long a stop waits for a killed job to end, collecting its end so the worker is not woken to hear of it. */
const KILL_WAIT_MS = 10_000
/** How long a release of subagents may take; it can hold up a shutdown, so DSH's own callers bound it too. */
const DRAIN_LIMIT_MS = 10_000
/** How long one wait that collects a job's end runs; one that ends with the job running is followed by the next. */
const COLLECT_WAIT_MS = 10 * 60_000

const registry = (ctx: Context): Jobs | undefined => ctx.get('jobs') as Jobs | undefined
const subagentsOf = (ctx: Context): Subagents | undefined => ctx.get('subagents') as Subagents | undefined
/** What the Executor uses of DSH's agent registry: resolving a Session's agent by id. */
interface Agents { get(id: SessionId): Agent | undefined }
/**
 * DSH's agents service, read without this fiber's inject check. A reload disposes the plugin's fiber while a stop it
 * started still runs: `ctx.agents` then throws "inactive context", while the host's service outlives the fiber and
 * `ctx.get` still finds it (it answers undefined only once the service itself is gone).
 */
export const agentsOf = (ctx: Context): Agents | undefined => ctx.get('agents') as Agents | undefined
const running = (status: string) => status === 'running' || status === 'stopping'
/** The jobs the Session owns that run, but those in `except`, such as the ones left to a person. */
const owned = (jobs: Jobs, sessionId: string, except?: ReadonlySet<string>) =>
  jobs.list(sessionId).filter(job => job.owner === sessionId && running(job.status) && !except?.has(job.id))
/** `work`, or false once `signal` aborts or `ms` pass first. */
export function until<T>(work: Promise<T>, signal?: AbortSignal, ms?: number): Promise<T | false> {
  if (signal?.aborted) return Promise.resolve(false)
  let stop!: () => void
  const stopped = new Promise<false>(resolve => { stop = () => { resolve(false) } })
  signal?.addEventListener('abort', stop, { once: true })
  const timer = ms === undefined ? undefined : setTimeout(stop, ms)
  timer?.unref?.()
  return Promise.race([work, stopped]).finally(() => { signal?.removeEventListener('abort', stop); clearTimeout(timer) })
}
/** The workers whose turn a stop of their subagents cancelled, whose next idle ends that turn rather than one of their own. */
export const cancelled = new WeakSet<Agent>()
/** The pending join of each worker's subagents, which DSH cannot cancel, so a later look joins the same one. */
const joins = new WeakMap<Agent, Promise<boolean>>()
function childrenEnd(subagents: Subagents, agent: Agent): Promise<boolean> {
  let join = joins.get(agent)
  if (!join) {
    join = subagents.waitForTreeWork(agent).finally(() => { joins.delete(agent) })
    joins.set(agent, join)
  }
  return join
}

/** A job by its id and the first line of its label. */
const named = (job: { id: string; label?: string }) => { const line = job.label?.split('\n')[0]?.trim(); return line ? `${job.id} (${line})` : job.id }
/**
 * Report one job or subagent a stop could not stop, naming what it was and why, so the rest of the stop goes on and a worker
 * that ends never turns its own cleanup into an executor error.
 */
function report(ctx: Context, what: string, error: unknown): void {
  const why = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  const code = (error as { code?: unknown } | undefined)?.code
  ctx.logger.warn('dsh-superagent: %s failed: %s%s', what, why, typeof code === 'string' ? ` (${code})` : '')
}
/** The shell jobs the Session owns that still run, but those in `except`, with their names. */
export const runningJobs = (ctx: Context, sessionId: string, except?: ReadonlySet<string>): { id: string; name: string }[] => {
  const jobs = registry(ctx)
  return jobs ? owned(jobs, sessionId, except).map(job => ({ id: job.id, name: named(job) })) : []
}

/**
 * Wait until no shell job the Session owns runs; false at once when none ran, or when `signal` aborts first. The wait is
 * no waiter on any job, so each job's end still reaches the worker.
 */
function jobsEnd(ctx: Context, sessionId: string, signal: AbortSignal, except?: ReadonlySet<string>): Promise<boolean> {
  const jobs = registry(ctx)
  if (!jobs || !owned(jobs, sessionId, except).length) return Promise.resolve(false)
  return new Promise(resolve => {
    let settled = false
    const done = (value: boolean) => {
      if (settled) return
      settled = true; unsubscribe(); signal.removeEventListener('abort', aborted); resolve(value)
    }
    const aborted = () => { done(false) }
    // Only an end can leave no job running; a job's output does not.
    const unsubscribe = jobs.events.subscribe({ owner: sessionId }, event => {
      if ((event.type === 'settled' || event.type === 'removed') && !owned(jobs, sessionId, except).length) done(true)
    })
    signal.addEventListener('abort', aborted, { once: true })
    if (signal.aborted) aborted()
  })
}

/**
 * Wait until nothing runs for a worker that went idle: its shell jobs, but those in `except`, and its subagents. A job's or a
 * subagent's end wakes the worker with its result, which ends this look: the turn it starts ends with an idle of its own,
 * which looks afresh.
 * @returns true once all of it ended with the worker idle; false when the worker runs again, or when `signal` aborts first,
 * as when the host stops or the look's time is up.
 */
export async function untilQuiet(ctx: Context, agent: Agent, signal: AbortSignal, except?: ReadonlySet<string>): Promise<boolean> {
  for (;;) {
    const subagents = subagentsOf(ctx)
    const children = subagents ? await until(childrenEnd(subagents, agent), signal) : false
    const jobs = await jobsEnd(ctx, agent.id, signal, except)
    if (signal.aborted || agent.status !== 'idle') return false
    if (!children && !jobs) return true
  }
}

/**
 * Kill the shell jobs the Session owns, but those in `except`, collecting each end so the worker is not woken to hear of it.
 * One failure stops none other.
 */
export async function killJobs(ctx: Context, sessionId: string, reason: string, except?: ReadonlySet<string>): Promise<void> {
  const jobs = registry(ctx)
  const live = jobs ? owned(jobs, sessionId, except) : []
  const failures: { job: { id: string; label?: string }; error: unknown }[] = []
  // The waits start before the kills, so each end counts as collected.
  const collected = live.map(job => jobs!.wait(job.id, KILL_WAIT_MS, sessionId).catch(() => undefined))
  for (const job of live) try { jobs!.kill(job.id, sessionId, reason) } catch (error) { failures.push({ job, error }) }
  await Promise.all(collected)
  // A job that already ended needs no kill, and its end is the goal of this stop: one that cannot be killed is reported by
  // name, as when it ended between the listing and its kill, so one failure stops none other.
  for (const failure of failures) report(ctx, `killing job ${named(failure.job)} of ${sessionId}`, failure.error)
}

/**
 * Collect the end of a shell job the Session owns, so it wakes no one, until `signal` aborts.
 * @returns the job's name and status once it ended; undefined when `signal` aborted first.
 */
export async function collectJob(ctx: Context, sessionId: string, job: { id: string; name: string }, signal: AbortSignal):
  Promise<{ name: string; status: string } | undefined> {
  const jobs = registry(ctx)
  while (jobs && !signal.aborted) {
    const view = await jobs.wait(job.id, COLLECT_WAIT_MS, sessionId, signal).catch(() => undefined)
    if (!view) return undefined
    if (!running(view.status)) return { name: job.name, status: view.status }
  }
  return undefined
}

/**
 * Stop the worker's live subagents, for a bounded time. DSH interrupts one child's turn without disposing it, so the worker's
 * Session still admits subagents; once those turns end, the worker's own turn is cancelled, keeping its inbox when
 * `keepInbox`, and the stop ends with that turn.
 */
export async function stopSubagents(ctx: Context, agent: Agent, keepInbox = false): Promise<void> {
  const subagents = subagentsOf(ctx)
  if (!subagents) return
  // The tree lists every subagent the Session had; one that ended has no agent.
  const rows = (await subagents.listDescendants(agent.id)).filter(row => row.kind === 'child')
  if (!rows.length) return
  // Read the service after the listing: a reload may have made this context inactive meanwhile, and `ctx.get` does
  // not check this fiber's inject the way `ctx.agents` does.
  const agents = agentsOf(ctx)
  const live = rows.flatMap(row => {
    const child = agents?.get(row.id as SessionId)
    return child ? [child] : []
  })
  if (agents && !live.length) return
  try {
    if (agents) {
      // Interrupt by id, also a row whose agent cannot be resolved: the tree lists ended children too, and
      // interrupting one that is no longer resident returns without effect, so no live child is skipped.
      for (const row of rows) try { subagents.interrupt(row.id, { kind: 'ancestor', agent }) }
      catch (error) { report(ctx, `interrupting subagent ${row.id} of ${agent.id}`, error) }
      await until(Promise.all(live.map(child => child.whenIdle())), undefined, DRAIN_LIMIT_MS)
    } else {
      // No child can be resolved: interrupt each one by id, which needs only the parent Agent, and skip waiting for
      // ends this context can no longer observe. One line names the count and the refusals, rather than one per child.
      let stopped = 0
      const refused: string[] = []
      for (const row of rows) try { subagents.interrupt(row.id, { kind: 'ancestor', agent }); stopped++ }
      catch (error) { refused.push(`${row.id} (${error instanceof Error ? error.message : String(error)})`) }
      const named = refused.slice(0, 3).join(', ') + (refused.length > 3 ? ', …' : '')
      ctx.logger.warn('dsh-superagent: the agents service is unavailable while stopping the subagents of %s: interrupted %d of %d without waiting for them to end%s',
        agent.id, stopped, rows.length, refused.length ? `; refused: ${named}` : '')
    }
  } finally {
    if (agent.status !== 'idle') cancelled.add(agent)
    // A worker that already went idle needs no cancel; its idle is the goal of this stop, not a failure.
    try { agent.cancel({ kind: 'user' }, { keepInbox }) } catch (error) { report(ctx, `cancelling ${agent.id}`, error) }
    await until(agent.whenIdle(), undefined, DRAIN_LIMIT_MS)
  }
}

/**
 * Stop what a worker runs in the background once its Assignment ends: kill its shell jobs and stop its subagents (see
 * `stopSubagents`). A Session not loaded has no subagent at work. One failure stops nothing else, and one that cannot be
 * stopped is reported by name rather than failing the whole stop.
 */
export async function stopBackground(ctx: Context, sessionId: string, reason: string, keepInbox = false): Promise<void> {
  await killJobs(ctx, sessionId, reason).catch((error: unknown) => { report(ctx, `killing the shell jobs of ${sessionId}`, error) })
  const agents = agentsOf(ctx)
  const agent = agents?.get(sessionId as SessionId)
  if (agent) await stopSubagents(ctx, agent, keepInbox).catch((error: unknown) => { report(ctx, `stopping the subagents of ${sessionId}`, error) })
  else if (!agents) ctx.logger.warn('dsh-superagent: the agents service is unavailable; the subagents of %s could not be stopped', sessionId)
}
