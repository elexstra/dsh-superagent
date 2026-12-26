/**
 * The host services DshExecutor depends on, narrowed to what it uses.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { EngineForExecutor, Ticket, Trigger } from '../../core/index.ts'
import type { Machine } from '../../deployment.ts'
import type { Store } from '../../app/store.ts'
import { type Effects } from '../../app/effects.ts'
import { type Variable } from '../../app/execution-environment.ts'
import type { Sessions } from '../../app/sessions.ts'
import type { SwarmRuntime } from '../../app/swarm.ts'
import type { HealthEntry } from '../../infra/health.ts'
/** Host dependencies used by `DshExecutor`. */
export interface ExecutorHost {
  /** DSH Cordis context: agents and their events, and the subprocess service used to run prepare commands. */
  readonly context: Context
  /** Where the Executor reports what happened to Assignments and Inputs. */
  readonly engine: Pick<EngineForExecutor, 'assignmentStarted' | 'inputsDelivered' | 'inputsRead' | 'turnEnded' | 'deliveryFailed' | 'report'
    | 'assignmentInterrupted' | 'resubmitReviewSettled'> & { reviewResult(ticketId: string, passed: boolean, instruction?: string): unknown
      reviewGateFailed(ticketId: string, summary: string): Ticket }
  readonly store: Pick<Store, 'tickets' | 'triggers' | 'get' | 'set' | 'delete' | 'settings' | 'atomic' | 'afterCommit'>
  /** Durable effect queue through which launches and input deliveries run. */
  readonly effects: Pick<Effects, 'enqueue' | 'handle' | 'pending'>
  /** The `worker` health entry, which reports whether background worker event handling failed. */
  readonly health: HealthEntry
  readonly machine: Pick<Machine, 'stateDir'>
  readonly lifetime: AbortSignal
  /** Session manager for worker sessions and for relaying worker reports to the main Session. */
  readonly sessions: Pick<Sessions, 'ensure' | 'prompt' | 'promptedId' | 'relay' | 'holds' | 'deliverSeat' | 'executorSessions' | 'liveSessions'>
  /** 蜂群的看板与调度状态：与 `Sessions` 共用同一份，席位登记和调度动作读写同一条事件流。 */
  readonly swarm: SwarmRuntime
  closing(): boolean
  /** Whether processing is paused, which holds launches and input deliveries. */
  paused(): boolean
  /** Execution environment variables for `ticket`, passed to its workspace prepare command. */
  environment(ticket: Ticket): Variable[]
  sourceLink(trigger: Trigger, signal?: AbortSignal): Promise<{ source_url?: string; source_url_read?: string }>
  /** Stored Trigger of the message `trigger` replies to, when it replies to one. */
  repliedTo(trigger: Trigger): Trigger | undefined
}
