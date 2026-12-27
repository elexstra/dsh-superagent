/**
 * Launching, delivering to and stopping a ticket's Sessions: workspace preparation, the launch / delivery effect
 * handlers, Input delivery and the stop that ends an Assignment's background work.
 */

import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mkdir, rmdir, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { latestAssignment, liveTicket, maintenanceTicket, PREPARE_FAILED, processErrorCode, runningAssignment, waitsForPerson } from '../../core/index.ts'
import type { AssessmentOutcome, Assignment, InterruptionCause, Ticket, TicketInput } from '../../core/index.ts'
import { runAsWorker, verifyDirectory } from '../../infra/environment.ts'
import { noticeText } from '../../infra/text.ts'
import { KV } from '../../kv.ts'
import { Later } from '../../app/effects.ts'
import { executionRoot } from '../../app/execution-environment.ts'
import { reanchorScheduler } from '../../swarm/scheduler.ts'
import { agentsOf, collectJob, runningJobs, stopBackground, stopSubagents, until } from '../background.ts'
import { bindForgeChangeRequest } from '../forge-cr.ts'
import { ASSIGNMENT_CHARS, PREPARE_TIMEOUT_MS, REARM_MS, SHUTDOWN_STOP_MS } from './constants.ts'
import { now } from './core.ts'
import { type ExecutorHost } from './host.ts'
import { deliveryMode, reviewOfSession, reviewSessionId, ticketOfSession, workerSessionId } from './ids.ts'
import { RETRIED, batchLine, batchOf, capped, inputMessage, inputResource, sourceTrigger, ticketExecution, triggerMessage } from './messages.ts'
import { WorkerSlots } from './slots.ts'
import { ExecutorSwarm } from './swarm.ts'
import { openTurn } from './turns.ts'
/**
 * True when an input comes from a person: a non-context human or owner trigger. Text never counts (see
 * `TicketInput.by`): the engine's context lines and the review's or orchestrator's instructions are text
 * too, and counting every text as an answer is what let the review answer itself (2026-12-23,
 * 维修单 6d1fda14).
 */
const fromPerson = (input?: TicketInput): boolean => input?.kind === 'trigger'
  ? (!!input.human || !!input.owner) && !input.context
  : false

/**
 * Internal error thrown when a ticket's workspace prepare command fails during launch.
 * DshExecutor catches it to mark the ticket failed immediately rather than retrying automatically, because an existing directory counts as prepared and an automatic retry would treat whatever a failed prepare command left behind in the directory as a prepared workspace.
 */
class PrepareFailed extends Error {}

/** Launch, input delivery, stop and ticket-lifecycle wiring for the DSH executor. */
export abstract class ExecutorDelivery extends ExecutorSwarm {
  protected readonly slots: WorkerSlots

  /** Registers the `launch` and `delivery` effect handlers; both are held (concurrency limit 0) while processing is paused. */
  constructor(host: ExecutorHost) {
    super(host)
    this.slots = new WorkerSlots(() => host.store.tickets.open().filter(ticket => this.running(ticket)).map(ticket => ticket.id),
      () => host.store.settings().executor.maxWorkers)
    // Each launch reserves a worker slot so launches run concurrently while slots are free. One runs even with no slot
    // free, as it hands the ticket to its review layer first, which takes no worker slot, and then waits for one.
    host.effects.handle('launch', payload => this.launchQueued(payload), { limit: () => host.paused() ? 0 : Math.max(1, this.slots.launches()),
      retry: [5000, 300_000] })
    // Failed input deliveries are recorded on the ticket itself rather than reported through the `delivery` effect health entry (`quiet: true`).
    host.effects.handle('delivery', payload => this.deliverQueued(payload.ticketId), { limit: () => host.paused() ? 0 : 4, quiet: true })
  }

  /** Populates a newly accepted ticket's `execution` attributes (worktree name, workspace directory, and assignment text). */
  prepare(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>): Ticket {
    return { ...ticket, execution: ticketExecution(ticket, outcome, this.host.store.settings(), this.host.machine.stateDir) }
  }

  /**
   * Binds the ticket's worktree branch to its Forge change request on one Session, when the profile mounts Forge.
   * Best-effort: a missing service, an unserved checkout or a failed lookup leaves the ticket unchanged, and the
   * save re-reads the ticket inside the store's atomic step so the worker and review bindings cannot overwrite each other.
   */
  private bindForge(ticket: Ticket, sessionId: string): void {
    const agent = agentsOf(this.host.context)?.get(sessionId as SessionId)
    if (!agent) return
    void this.background(bindForgeChangeRequest({
      context: this.host.context, ticket, session: agent.session, signal: this.host.lifetime,
      report: message => { this.host.health.set({ state: 'ready', detail: message, at: now() }) },
      save: updated => {
        this.host.store.atomic(() => {
          const current = this.host.store.tickets.get(updated.id)
          if (current && current.forgeCr?.url !== updated.forgeCr?.url) this.host.store.tickets.save(updated)
        })
      },
    }))
  }

  /**
   * Puts a follow-up ticket beside the ticket it takes up after, under the same parent as `<source name>-followup-<8
   * characters of its id>`, so the pair sorts together and the id in the name stays unique. The domain opens a follow-up
   * only for a source with an Execution (`Tickets.createFollowup` refuses a source without one, maintenance tickets
   * included), so the source has one.
   */
  prepareFollowup(ticket: Ticket, source: Ticket): Ticket {
    const from = source.execution!
    const name = `${from.name}-followup-${ticket.id.slice(0, 8)}`
    // A source that sits directly in the execution root has no workspace folder (the pre-floor layout). Keeping the
    // follow-up in that same root would pile more ticket dirs there, so fall back to `maintenance` like ordinary accepts.
    const root = executionRoot(this.host.store.settings(), this.host.machine.stateDir)
    const parent = dirname(from.directory)
    const inRoot = process.platform === 'win32'
      ? resolve(parent).toLowerCase() === resolve(root).toLowerCase()
      : resolve(parent) === resolve(root)
    const directory = join(inRoot ? join(root, 'maintenance') : parent, name)
    return { ...ticket, execution: { name, directory,
      assignment: `Take up what ticket ${source.id} listed as follow-ups outside its mandate; this ticket's first Input carries them.` } }
  }

  /**
   * Runs the configured `executor.prepare` command for a new ticket workspace in its parent directory with the ticket's
   * execution environment variables, then verifies the directory as the worker sees it.
   * A failed prepare command throws `PrepareFailed`, which is not retried automatically; an empty directory it left is removed, a non-empty one kept.
   * @throws PrepareFailed with the command's output when the prepare command fails.
   */
  private async prepareDirectory(ticket: Ticket): Promise<void> {
    const directory = ticket.execution?.directory ?? ''
    await mkdir(dirname(directory), { recursive: true })
    const command = this.host.store.settings().executor.prepare.trim()
    const env = Object.fromEntries(this.host.environment(ticket).map(variable => [variable.key, variable.value]))
    // Enforce a timeout so a hung prepare command (such as on a credential prompt) fails the ticket instead of holding a worker slot indefinitely.
    const signal = AbortSignal.any([this.host.lifetime, AbortSignal.timeout(PREPARE_TIMEOUT_MS)])
    if (command) await runAsWorker(this.host.context.subprocess, ['sh', '-c', command], dirname(directory), signal, env)
      .catch(async (error: unknown) => {
        // Remove an empty directory left by a failed prepare command so a later retry does not treat it as already prepared.
        await rmdir(directory).catch(() => { /* Absent, or holding what the command wrote, which the output explains. */ })
        throw new PrepareFailed(`The prepare command failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    await mkdir(directory, { recursive: true })
    await verifyDirectory(directory, this.host.context.subprocess, this.host.lifetime)
  }

  /**
   * Re-arms work whose queue entry was lost: a pending Assignment with no launch effect left in the table is queued again,
   * and waiting Inputs of a running Assignment get their delivery. Every pass calls it, and the effect table itself is the
   * dedupe (one row per kind and key), so an effect that is queued or backing off is never doubled. The same Assignment is
   * re-armed at most once per `REARM_MS`; a new Assignment re-arms at once. In the swarm a pending Assignment is the
   * chain's normal record and its scheduler owns the next step, so nothing is queued there.
   */
  reconcile(): void {
    this.holdHealth()
    this.queueHealth()
    if (this.host.closing() || this.host.paused() || this.swarm()) return
    const now = Date.now()
    for (const ticket of this.host.store.tickets.open()) {
      if (ticket.hold || ticket.attention || waitsForPerson(ticket)) continue
      const latest = latestAssignment(ticket), running = runningAssignment(ticket)
      if (latest?.state === 'pending' && !this.host.effects.pending('launch', latest.id)) {
        // 已授权的派工是真在等 worker 口子：丢了就立刻补。未授权的先交给 review，同一 Assignment 至多每 `REARM_MS` 试一次。
        if (ticket.authorizedAt) this.start(ticket, latest)
        else {
          const last = this.rearmed.get(ticket.id)
          if (last?.assignment !== latest.id || now - last.at >= REARM_MS) {
            this.rearmed.set(ticket.id, { assignment: latest.id, at: now })
            this.start(ticket, latest)
          }
        }
      }
      if (running && ticket.undelivered.length && !this.host.effects.pending('delivery', ticket.id)) this.deliver(ticket, running)
    }
  }

  /** Enqueues a `launch` effect for an accepted or resumed assignment; launches start in queue order as worker slots free up. */
  start(ticket: Ticket, assignment: Assignment): void {
    this.host.effects.enqueue('launch', assignment.id, { ticketId: ticket.id, assignmentId: assignment.id })
  }

  /** Enqueues a `delivery` effect to steer pending inputs into `ticket`'s running worker session. */
  deliver(ticket: Ticket, _assignment: Assignment): void { this.host.effects.enqueue('delivery', ticket.id, { ticketId: ticket.id }) }

  /**
   * A ticket resumed after its end (2026-12-20): in the swarm, reopen its board projection and scheduling and hand the
   * reopen instruction to review. The runtime calls it on `ticket.resumed`, after restoring the archived Sessions.
   * Deferred past the commit that resumed the ticket, so the board and the delivery read the stored state.
   */
  resumed(ticket: Ticket): void {
    if (maintenanceTicket(ticket)) return
    this.host.store.afterCommit(() => {
      const current = this.host.store.tickets.get(ticket.id)
      if (!current || !liveTicket(current) || this.host.closing()) return
      const assignment = latestAssignment(current)
      if (!this.swarm()) {
        // 非蜂群重开（2026-12-20）：归档恢复后 review 会话可能已经不在了，而 authorize 排的 launch 会在补建 review
        // 后直接返回，toReview 的指令就永远留在 undelivered 里。这里先把 review 补建出来，再用同一个 assignment 的
        // launch 键重排一次启动（幂等），由 `assignment.started` 把待投的输入继续投出去。
        if (!assignment || !current.undelivered.length) return
        const relaunch = (): void => { this.start(current, assignment) }
        if (this.host.context.agents.get(reviewSessionId(current.id) as SessionId)) { relaunch(); return }
        void this.ensureReview(current).then(relaunch).catch(error => {
          this.host.context.logger.warn('dsh-superagent: recreating the review Session of resumed ticket %s failed: %s', current.id, String(error))
        })
        return
      }
      // 看板与调度从 KV 重放后重新起算静默窗口（与 `resumeSwarm` 同一条再起算），再把重开指令投给 review。
      this.openSwarm(current)
      this.host.swarm.save(current.id, reanchorScheduler(this.host.swarm.state(current.id), Date.now()))
      if (assignment) this.deliver(current, assignment)
      this.requestSwarmTick(current.id)
    })
  }

  /**
   * A ticket formally ended (2026-12-20): write the swarm's closing record while the board still reads, then drop its
   * timer and in-memory projection. The KV event stream stays for an audit or a later reopen.
   */
  closed(ticket: Ticket): void {
    if (!this.swarm()) return
    this.host.store.afterCommit(() => {
      this.finishSwarm(ticket.id)
      this.stopSwarm(ticket.id)
    })
  }

  /**
   * Hands a ticket that has no review Session yet to its review layer: creates `review-<ticketId>`, which owns the
   * ticket chain and dispatches workers. Returns true when the caller must not start the worker itself.
   */
  private async startReview(ticket: Ticket): Promise<boolean> {
    const reviewId = reviewSessionId(ticket.id)
    // 蜂群：工单开始（或 review 建立）时写 open 事件，看板从这里知道目标、判据、目录与分支 / worktree。
    // 幂等：重载、重投与 resume 都会走到这里，只有最早一条生效。
    if (this.swarm()) this.openSwarm(ticket)
    // 2026-11-14：review 会话存在不等于它已经派过工。插件重载后 `resume()` 会把同一个 launch 再入队一次，
    // 旧判定只认「会话存在」，于是 worker 在 review 尚未 authorize 时被放行启动（工单 842008808693 的实测时序：
    // review 会话 02:29:18.790Z 创建，worker 会话 02:29:29.139Z 创建，review 期间没有任何 orchestrator_authorize 调用）。
    // 2026-12-19：蜂群下 worker 不再启动，但拦截在 `launchQueued` 的 `swarm()` 判定，不在这里：输入投递
    // （`deliverQueued`）复用这个返回值，授权过的人的 answer 还要继续交给 review，一律返回 true 会让它永远投不出去。
    const review = this.host.context.agents.get(reviewId as SessionId)
    if (review) return !ticket.authorizedAt
    await this.ensureReview(ticket)
    this.bindForge(ticket, reviewId)
    // 2026-12-07 蜂群：派发面从「authorize 一个 worker」换成「起自己的子代理 + 在任务板上记任务」。
    // 2026-12-19：灰度已通过，旧路退役，这里只留蜂群的一份说明。
    const dispatch = '请先读工单（mandate 与判据），把分析做完整，再派执行体：先用 orchestrator_authorize 把计划写清（蜂群模式下它只把计划记进工单、不启动 worker），再用 subagent 起执行体：一个执行体一个 worktree，改同一批文件的执行体不要同时在跑，安装/部署类任务排在所有执行体之后独占。席位自带 dsh-superagent-swarm 技能与看板工具：在给它们的 prompt 里说清任务，让它们用 swarm_board 拆卡、认领并推进；宿主调度器按依赖与写域派发、停滞回收，你不用逐条催。派完结束本轮，不要 wait——子代理的回话与完成通知会自己到你这里；看进度用 list_agents 与看板摘要（续接消息里会带），改主意用 send_message 直接插进去，等结果用 wait_agent；blocked/failed 也先到你这里，能自行解除就用 send_message 写成下一步'
    const advance = '执行体的结果回到你这里后必须用工具推进，不能只回文字：给结论用 orchestrator_review_result；要它继续改就用 send_message；要加执行体就 subagent。看板摘要随消息带来，宿主调度器会继续派发，不需要你手动改任务状态；无法自解就用 orchestrator_review_result 标注 blocked（带一手核实依据），订单是否挂起由 orchestrator 裁决，只发消息不算'
    await this.host.sessions.prompt(reviewId, `review-start:${ticket.id}`, `工单 ${ticket.id} 已创建：${ticket.title}\n\n你是这张工单的 review 层，负责它的链条直到问题修复闭环。${dispatch}。确认问题真正修复才调 orchestrator_review_result passed=true 结束工单；报告里超出本次工单范围、需要后续处理的事项放进 followups 数组，由 orchestrator 用 orchestrator_followup 开新工单承接。\n\n${advance}。只回文字不调工具，等于把工单停在这里：工单还在等你这一步时，这种轮次会被 Executor 的门槛打回重跑，连着两次仍没有成功调用工具就把工单记成一次 failed（2026-11-24 上报门槛；那次 failed 本身不再被反复追打）。`, 'queue')
    return true
  }

  /**
   * Ensures a ticket's review Session exists in the ticket's own directory. The launch's prepare command creates that
   * directory: nothing is made here, so the launch still finds it unprepared and runs that command. Only when no
   * prepare command is configured does `ensure` create the directory itself — otherwise DSH's session create would fail
   * with ENOENT before the launch's prepare ever runs (2026-11-17, agi-papers-1117 / daily-research-1117).
   */
  protected async ensureReview(ticket: Ticket): Promise<void> {
    await this.host.sessions.ensure(reviewSessionId(ticket.id), ticket.execution?.directory ?? '', `review:${ticket.id}`, 'reviewer',
      !this.host.store.settings().executor.prepare.trim())
  }

  /** Launches a queued assignment unless its ticket ended or a newer assignment replaced it meanwhile. */
  private async launchQueued({ ticketId, assignmentId }: { ticketId: string; assignmentId: string }): Promise<void> {
    const ticket = this.host.store.tickets.get(ticketId)
    const assignment = ticket && latestAssignment(ticket)
    if (!ticket || !liveTicket(ticket) || assignment?.id !== assignmentId || assignment.state !== 'pending') return
    // 2026-11-14：工单首次启动先交给这张工单的 review 层，由它派 worker 分类修复；review 会话已在（它自己派 worker 时）则放行。
    // 维修单不建 review 层（2026-12-06 主人定案）：它由开单的 orchestrator 直接派工、核对并关闭，worker 立刻启动。
    if (!maintenanceTicket(ticket) && await this.startReview(ticket)) return
    // 2026-12-07 蜂群：review 层自己派 subagent 执行，工单不再启动 worker 会话；维修单没有 review 层，照旧直接启动。
    if (!maintenanceTicket(ticket) && this.swarm()) return
    this.slots.reserve(ticketId, 'launch')
    try { await this.launch(ticket, assignment); this.transient.delete(`launch:${assignmentId}`) }
    catch (error) {
      // Shutdown or pause re-queues the launch for resume, and transient network/provider errors retry with backoff.
      // A failed prepare command is not retried automatically because an existing directory counts as prepared, so retrying
      // would treat whatever a failed prepare command left behind in the directory as a prepared workspace; instead the
      // ticket is marked failed and waits until new human input or an explicit retry arrives.
      if (this.host.closing() || error instanceof Later) throw error
      if (!(error instanceof PrepareFailed) && this.retries(`launch:${assignmentId}`, error)) throw error
      this.launchFailed(ticketId, assignmentId, error)
    } finally { this.slots.free(ticketId) }
  }

  /**
   * The Assignment queued inputs may still go to. In the swarm the chain is the latest one, except a segment an
   * interruption ended: that is history, and only a new authorization resumes the work (`Tickets.authorize` creates
   * the next segment), so its queued inputs wait for it instead of waking the ended segment.
   */
  private target(ticket: Ticket): Assignment | undefined {
    if (!this.swarm()) return runningAssignment(ticket)
    const latest = latestAssignment(ticket)
    return latest?.state === 'ended' && latest.endedReason === 'interrupted' ? undefined : latest
  }

  /**
   * Delivers queued inputs to a running assignment one by one, re-reading ticket state before each delivery so delivery
   * stops immediately if the ticket ended or another assignment took over.
   */
  private async deliverQueued(ticketId: string): Promise<void> {
    // A stop of the worker's background work ends with a cancel, which would drop what is delivered meanwhile.
    await this.stopped(ticketId)
    const first = this.host.store.tickets.get(ticketId)
    // 蜂群模式下工单没有 running 的 Assignment（worker 不启动），输入投给 review 层（见 `deliverInput` 的 `toReview`）。
    const target = first && liveTicket(first) ? this.target(first) : undefined
    if (!first || !target || !first.undelivered.length) return
    // review 层尚未接手时先交给它，而不是把新工单的输入直接投给 worker。维修单没有 review 层，输入直接到工人。
    if (!maintenanceTicket(first)) {
      const started = await this.startReview(first)
      // In the swarm the input's destination is the review layer itself: holding it until the ticket is authorized
      // strands an orchestrator note behind a review that works without ever authorizing (2026-12-20, 4b76385c).
      if (started && !this.swarm()) return
    }
    let woken = false
    try {
      for (;;) {
        const ticket = this.host.store.tickets.get(ticketId)
        const assignment = ticket && liveTicket(ticket) ? this.target(ticket) : undefined
        const inputId = ticket?.undelivered[0]
        if (!ticket || !assignment || inputId === undefined) return
        // Waking an idle worker reserves a slot (including the extra slot reserved for human follow-ups).
        const sessionId = workerSessionId(ticketId)
        if (!woken && !this.swarm() && !this.running(ticket)) {
          // A person's message wakes its worker ahead of new launches, in the slot kept for it. A direct text Input
          // (the status request) takes that slot too, as it always has: it is urgent, not because a person wrote it
          // (`fromPerson` judges origin only, 2026-12-23).
          const person = ticket.undelivered.some(id => {
            const input = ticket.inputs.find(item => item.id === id)
            return fromPerson(input) || input?.kind === 'text'
          })
          this.slots.reserve(ticketId, person ? 'person' : 'wake')
          woken = true
        }
        const input = ticket.inputs.find(item => item.id === inputId)
        try {
          // Recreate the worker session if it was externally deleted; the swarm has no worker session, its input goes to review.
          if (!this.swarm() && !this.host.context.agents.get(sessionId as SessionId)) {
            await this.host.sessions.ensure(sessionId, ticket.execution?.directory ?? '', ticket.title, 'worker')
          }
          if (input) await this.deliverInput(ticket, assignment, input)
        } catch (error) {
          if (this.host.closing() || error instanceof Later) throw error
          const current = this.host.store.tickets.get(ticketId)
          if (!current || !liveTicket(current) || this.target(current)?.id !== assignment.id) return
          this.host.engine.deliveryFailed(ticketId, assignment.id, String(error))
          throw error
        }
        this.host.engine.inputsDelivered(ticketId, assignment.id, [inputId])
      }
    } finally { if (woken) this.slots.free(ticketId) }
  }

  private async deliverInput(ticket: Ticket, assignment: Assignment, input: TicketInput): Promise<void> {
    // Re-check right before session delivery because the ticket may have ended while awaiting `sourceLink`.
    const swarm = this.swarm()
    const live = () => {
      const current = this.host.store.tickets.get(ticket.id)
      // 蜂群下执行体是 review 的子代理，工单里没有 running 的 Assignment：认最新的那一个，且它仍是这次投递的目标。
      const holds = this.target(current ?? ticket)?.id === assignment.id
      if (!current || !liveTicket(current) || !holds) throw new Error('The ticket ended or another Assignment took it over')
      // A stop of the worker's background work that started meanwhile ends with a cancel, which would drop the Input.
      if (this.stopping.has(ticket.id)) throw new Later('The worker\'s background work is stopping')
    }
    live()
    const trigger = input.kind === 'trigger' ? await this.triggerCard(ticket, input.triggerId, input.note) : undefined
    const message = inputMessage(input, trigger)
    if (message === undefined) return
    const text = message.length > ASSIGNMENT_CHARS ? noticeText(capped(message, ASSIGNMENT_CHARS, inputResource(ticket.id, input.id))) : message
    // 2026-11-16 主人定稿：人的回答（attention 的 answer）先回 review 会话，由 review 落成 instruction
    // 再下发 worker——人工管线只在 review 决定不了时才被占用，且回答不会绕过 review 直落 worker。
    // 2026-11-20 主人指出：主会话的退回（orchestrator_authorize 的 instruction）在工单有 review 层时也要先回 review，
    // 否则主会话越过 review 直接把退回落到 worker（越级）。2026-12-06 复核：那条定案此前靠 `input.id.includes('authorize')`
    // 判断，而 id 是 `key()` 的哈希，从未命中；现在只认显式标记——主会话的 authorize 在 `orchestrator_authorize` 打上
    // `toReview`，review 自己的 authorize 派工不带它，直接到 worker。定案那句「工单有 review 层时」由工具在打标记前
    // 判定（`orchestrator_authorize` 看 review 会话在不在），这里不再看一次：launch 补建 review 会话发生在判定之后，
    // 在这儿再判会把一条已决定直达 worker 的指令又折回 review。
    // 2026-12-07 蜂群：没有 worker 会话可以投，所有输入都先到 review 层，由它决定派给哪个执行体。
    // 维修单没有 review 层（2026-12-06 主人定案）：蜂群「输入先交 review」只对普通工单成立，照用会凭空建出 review 会话。
    // 2026-12-20 实测：维修单 117f0b6b 的一条 note 输入就起了一个 review-117f0b6b，与 worker 并行。
    const toReview = !maintenanceTicket(ticket) && (swarm || (input.kind === 'text' && input.toReview === true)
      || (fromPerson(input) && !!ticket.attention))
    const sessionId = toReview ? reviewSessionId(ticket.id) : workerSessionId(ticket.id)
    if (toReview && !this.host.context.agents.get(sessionId as SessionId)) {
      await this.host.sessions.ensure(sessionId, this.host.machine.stateDir, ticket.title, 'reviewer')
    }
    // A person's answer is a step the review owes at once, which `pendingReview` shows it until it acts on one. Only a
    // real person's input counts (`fromPerson`): an orchestrator instruction or the engine's own text is no answer.
    if (toReview && fromPerson(input)) this.keepReviewDebt(ticket.id, { ...this.reviewDebt(ticket.id), answer: now() })
    // Only a running Session has an open Turn for a steer; a followup certainly wakes an idle one (`deliveryMode`).
    const session = this.host.context.agents.get(sessionId as SessionId)
    await this.host.sessions.prompt(sessionId, input.id, text, deliveryMode(session?.status), live)
    // 输入（含人的回答）已交给 review：它是蜂群调度的一个触发点。
    if (swarm) this.requestSwarmTick(ticket.id)
  }

  /** Formats a trigger on `ticket` for the worker, including a preview of the replied-to message when the worker has not yet seen it. */
  private async triggerCard(ticket: Ticket, triggerId: string, note?: string): Promise<object | undefined> {
    const trigger = this.host.store.triggers.get(triggerId)
    if (!trigger) return undefined
    const parent = this.host.repliedTo(trigger)
    const seen = parent && (parent.id === ticket.origin.triggerId || ticket.inputs.some(item => item.kind === 'trigger' && item.triggerId === parent.id))
    return triggerMessage(trigger, await this.host.sourceLink(trigger), note, seen ? undefined : parent)
  }

  /**
   * After the ending transaction commits (so a rollback leaves the worker working, and a launch the same transaction queued
   * starts after it): ends the look at its background work, cancels its turn unless its last word was a `ready` or `dropped`
   * report with no Input delivered since, and stops its shell jobs and subagents, including jobs it left to a person.
   */
  stop(ticket: Ticket, assignment: Assignment, reason: string): void {
    this.transient.delete(assignment.id); this.transient.delete(`launch:${assignment.id}`)
    const report = assignment.report
    const busy = !!assignment.deliveredAt && !!report && assignment.deliveredAt >= report.at
    const ownTurn = (report?.state === 'ready' || report?.state === 'dropped') && !busy
    const sessionId = workerSessionId(ticket.id)
    this.host.store.afterCommit(() => {
      this.settling.get(ticket.id)?.abort()
      if (!ownTurn) agentsOf(this.host.context)?.get(sessionId as SessionId)?.cancel({ kind: 'user' }, { keepInbox: false })
      // Its shell jobs and subagents stop with it, also those of a worker that ends its own turn.
      this.stopWork(ticket.id, reason)
      this.left.get(ticket.id)?.collect.abort(); this.left.delete(ticket.id); this.personal.delete(ticket.id)
      // The bounced turns go with the Assignment, which a later one starts counting afresh; they live in the Store, so the
      // record is deleted there too instead of waiting for `gaveUp` to notice it is stale.
      for (const ended of [sessionId, reviewSessionId(ticket.id)]) {
        this.calls.delete(ended); this.turn.delete(ended); this.keepGate(ended, {})
      }
      this.keepReviewDebt(ticket.id, {}); this.repinned.delete(workerSessionId(ticket.id)); this.repinned.delete(reviewSessionId(ticket.id)); this.rounds.delete(ticket.id)
      // 工单结束：蜂群的定时器与内存投影一起清掉；看板事件留在 KV 里供追溯或续做。
      if (this.host.store.tickets.get(ticket.id)?.ended) this.stopSwarm(ticket.id)
    })
  }

  /**
   * Stop what a ticket's worker runs in the background (see `stopBackground`), and in the swarm the review layer's own
   * executors with it. `review` is false only for a reload in `resume()`: the executors are real work that goes on, and
   * the review turn that drives them is continued instead (see `resumeReview`), so only the worker side stops there.
   */
  protected stopWork(ticketId: string, reason: string, keepInbox = false, review = true): void {
    // 蜂群模式的执行体是 review 的子代理，挂在 review 会话下：结束工单时连它一起停，否则工单结了、子代理还在跑。
    const sessionIds = review && this.swarm() ? [workerSessionId(ticketId), reviewSessionId(ticketId)] : [workerSessionId(ticketId)]
    for (const sessionId of sessionIds) {
      // A stop that fails is reported, not raised as a runtime error: the ticket is already ending, and its background work
      // dying with it is the expected outcome, not a failure of the executor.
      this.track(ticketId, stopBackground(this.host.context, sessionId, reason, keepInbox)
        .catch(error => { this.host.context.logger.warn('dsh-superagent: stopping the background work of %s failed: %s', sessionId, String(error)) }))
    }
  }

  /** A stop of a ticket's background work, which a launch or a delivery of the ticket waits for while it runs. */
  private track(ticketId: string, stop: Promise<void>): void {
    const entry: Promise<void> = Promise.all([this.stopping.get(ticketId), stop.catch(() => {})]).then(() => {})
      .finally(() => { if (this.stopping.get(ticketId) === entry) this.stopping.delete(ticketId) })
    this.stopping.set(ticketId, entry)
    void this.background(stop)
  }

  /** Wait for a stop of the ticket's background work that runs, unless the host stops first. */
  private async stopped(ticketId: string): Promise<void> {
    const stopping = this.stopping.get(ticketId)
    if (stopping) await until(stopping, this.host.lifetime)
  }

  /**
   * On a host stop, for a bounded time: stop each loaded worker's background work, keeping its inbox; then end the collecting
   * of the jobs left to a person, which were killed, and cancel a worker turn that started meanwhile, keeping its inbox.
   *
   * With `keepExecutors`, the unload is a reload of dsh-superagent inside the running host process that a successor instance
   * follows (see `Runtime.keepingExecutors`): the worker and review Sessions keep their turns, shell jobs and subagents for
   * that instance, which `resume()` adopts. Only the collecting of the jobs left to a person ends here: its continuation
   * writes through this instance's Sessions and Store, which the reload disposes, while the jobs go on and the successor's
   * idle handling collects their ends again.
   */
  async shutdown({ keepExecutors = false }: { keepExecutors?: boolean } = {}): Promise<void> {
    // 蜂群的定时器先清：关停后它们不该再叫醒任何席位，也不该在 Runtime 释放 Store 之后再碰 KV。
    this.stopSwarmAll()
    if (keepExecutors) {
      // 有后继的重载：worker 与 review 的轮次、作业与子代理都不停（判据只在 Runtime.keepingExecutors 一处，
      // 这里把它的决定记给后继实例读，见 `resume` 与 `KV.executor.kept`）。
      this.host.store.set(KV.executor.kept, process.pid)
      for (const { collect } of this.left.values()) collect.abort()
      return
    }
    const ids = this.host.store.tickets.list().flatMap(ticket => this.swarm() && !maintenanceTicket(ticket)
      ? [workerSessionId(ticket.id), reviewSessionId(ticket.id)] : [workerSessionId(ticket.id)])
    const service = agentsOf(this.host.context)
    const agents = ids.map(id => service?.get(id as SessionId)).filter((agent): agent is Agent => agent !== undefined)
    // 关停开始时就在跑的轮次才归这次关停：清理可能超过上限、在后台继续（见下），期间重载后的新实例
    // 会续接 review（`resumeReview`），把它刚投出的续接轮次取消掉等于让工单再也接不上
    // （2026-12-19，ca14ef43）。新起的 worker 轮次仍按原意取消。
    // 按轮次而不是按会话记：同一 review 会话上的续接是新一轮，旧实例的清理不能拿它开刀（2026-12-20，6072168b）。
    const running = new Map(agents.filter(agent => agent.status !== 'idle').map(agent => [agent, openTurn(agent)] as const))
    const stop = async () => {
      await Promise.allSettled(agents.map(agent => stopBackground(this.host.context, agent.id, 'dsh-superagent stopped', true)))
      for (const { collect } of this.left.values()) collect.abort()
      const cancelling = agents.filter(agent => agent.status !== 'idle'
        && (reviewOfSession(agent.id) === undefined || running.get(agent) === openTurn(agent)))
      for (const agent of cancelling) agent.cancel({ kind: 'user' }, { keepInbox: true })
      await Promise.allSettled(cancelling.map(agent => agent.whenIdle()))
    }
    // The cleanup goes on after the cap; it must not reject later, when the runtime has disposed what it touches.
    const pending = stop().catch(error => console.error('[superagent] executor 关停清理出错', error))
    if (await until(pending, undefined, SHUTDOWN_STOP_MS) === false) console.error('[superagent] executor 关停超过上限，剩余清理在后台继续：', SHUTDOWN_STOP_MS, 'ms')
  }

  /** Number of open tickets that hold a worker slot: their turn runs, or their background work still runs after it ended. */
  activeCount(): number { return this.host.store.tickets.open().filter(ticket => this.running(ticket)).length }

  /**
   * Whether a ticket holds a worker slot: its turn runs, or its shell jobs or subagents do after its turn ended.
   *
   * 蜂群模式（非维修单）里没有 worker 会话，干活的是 review 层与它派出的席位，所以占槽判据换成那一层（见
   * `swarmRunning`）。旧判据先看 `runningAssignment`，而蜂群下 Assignment 恒为 pending，于是恒为 0，`maxWorkers`
   * 并发闸、`launch` 排队与 `executor-idle` 一起失灵（2026-12-24，工单 e26a8bc8）。维修单没有 review 层，照旧按 worker 判。
   */
  protected running(ticket: Ticket): boolean {
    if (!maintenanceTicket(ticket) && this.swarm()) return liveTicket(ticket) && this.swarmRunning(ticket)
    if (!runningAssignment(ticket)) return false
    return this.host.context.agents.get(workerSessionId(ticket.id) as SessionId)?.status === 'running' || this.settling.has(ticket.id)
  }

  /**
   * 蜂群里一张打开的工单是否占槽：review-<id> 的轮次在跑、看板上还有**存活**的席位、或处在 `settling` 收尾期，
   * 任一条成立即占槽。
   *
   * 席位是否在跑，宿主会话表读得到时只认仍 `running` 的会话：看板的 `busy` 只在子代理正常收尾时才回 idle，
   * 席位被 kill 或随重载消失时会永远留着 `busy`，按它判会把死席位永久计成占槽（8 张单的死席位就能占满
   * `maxWorkers`，`launch` 永远 `Later`、`activeCount()` 永不回 0）。会话表读不到（`liveSessions` 的 undefined）
   * 时保守回落看板的 `busy`，与 `swarmLiveActivity` 同一套口径：读不到不等于没有活会话。
   */
  private swarmRunning(ticket: Ticket): boolean {
    if (this.settling.has(ticket.id)) return true
    if (this.host.context.agents.get(reviewSessionId(ticket.id) as SessionId)?.status === 'running') return true
    const board = this.host.swarm.board(ticket.id).state
    const live = this.host.sessions.liveSessions(board.seatOrder)
    return live === undefined
      ? board.seatOrder.some(seatId => board.seats[seatId]?.state === 'busy')
      : board.seatOrder.some(seatId => live.has(seatId))
  }

  /** Marks a ticket failed after its launch fails; the ticket waits until new human input or an explicit retry arrives. */
  private launchFailed(ticketId: string, assignmentId: string, error: unknown): void {
    const ticket = this.host.store.tickets.get(ticketId)
    if (!ticket || !liveTicket(ticket) || latestAssignment(ticket)?.id !== assignmentId) return
    this.failed(ticketId, String(error), undefined, error instanceof PrepareFailed ? PREPARE_FAILED : processErrorCode(error))
  }

  private async launch(ticket: Ticket, assignment: Assignment): Promise<void> {
    const current = () => {
      if (this.host.closing()) throw new Error('dsh-superagent is stopping')
      if (this.host.paused()) throw new Later('Processing is paused')
      const stored = this.host.store.tickets.get(ticket.id)
      return !!stored && liveTicket(stored) && latestAssignment(stored)?.id === assignment.id
    }
    const source = sourceTrigger(this.host, ticket)
    const workspace = ticket.execution?.directory ?? ''
    if (!current()) return
    // Prepare the workspace directory once; an existing directory counts as already prepared, including worktrees created before `prepare` commands existed.
    if (!await stat(workspace).then(() => true, () => false)) {
      await this.prepareDirectory(ticket)
      if (!current()) return
    }
    if (!current()) return
    const sessionId = workerSessionId(ticket.id)
    const agent = await this.host.sessions.ensure(sessionId, workspace, ticket.title, 'worker')
    this.bindForge(ticket, sessionId)
    if (!current()) return
    // The background work of the Assignment this one replaces stops first, so its end does not clear this one's message.
    await this.stopped(ticket.id)
    if (!current()) return
    // A message put back for this Assignment may still wait in the Session, kept by a restart's cancel or persisted across a
    // crash, where this launch's message would take it into a step beside the copy delivered next: that copy is the only one.
    for (const id of this.host.store.tickets.get(ticket.id)?.undelivered ?? []) agent.inbox.remove(this.host.sessions.promptedId(id))
    // The first message holds the assignment and the source Trigger; a later Assignment's says only what is new, unless the
    // Session lost the first, such as when someone deleted it.
    const first = `assignment:${ticket.id}`
    const later = ticket.assignments.length > 1
    const told = later && await this.host.sessions.holds(sessionId, first)
    if (!current()) return
    const retried = ticket.assignments.at(-2)?.endedReason === 'retried' ? { note: RETRIED } : {}
    const assignmentText = ticket.execution?.assignment ?? ''
    const { text: brief, chars, read } = capped(assignmentText, ASSIGNMENT_CHARS, `ticket/${ticket.id}/assignment`)
    // A follow-up ticket has no Trigger that opened it (`origin.triggerIds` is empty and `origin.followupOf` names the
    // source ticket, though `origin.triggerId` names the conversation): its work is its first Input, and showing the source
    // ticket's trigger as its own would send the worker back over the finished ticket's request.
    const card = told || !source || !ticket.origin.triggerIds.length ? undefined : await this.triggerCard(ticket, source.id)
    if (!current()) return
    const batch = told ? [] : batchOf(this.host, ticket).map(batchLine)
    const text = told ? noticeText({ ticket_id: ticket.id, assignment: ticket.assignments.length, ...retried })
      : noticeText({ ticket_id: ticket.id, title: ticket.title, ...(brief ? { assignment: brief } : {}),
        ...(read ? { assignment_chars: chars, assignment_read: read } : {}), ...(card ? { trigger: card } : {}),
        ...(batch.length ? { batch } : {}), ...retried })
    const requestId = later ? `assignment:${ticket.id}:${assignment.id}` : first
    await this.host.sessions.prompt(sessionId, requestId, text, 'queue',
      () => { if (!current()) throw new Error('Launch authorization changed before worker delivery') },
      () => { this.host.engine.assignmentStarted(ticket.id, assignment.id) })
    this.host.engine.assignmentStarted(ticket.id, assignment.id)
  }

  /** Returns the stored ticket for `agent` when it is a worker session, or undefined otherwise. */
  protected ticketOf(agent: Agent): Ticket | undefined {
    const ticketId = ticketOfSession(agent.id)
    return ticketId === undefined ? undefined : this.host.store.tickets.get(ticketId)
  }

  /**
   * Takes over a running Assignment after an in-process reload that has a successor instance: the unloading instance's
   * `shutdown` kept its turn, shell jobs and subagents, so nothing is cancelled, stopped or recorded as interrupted.
   * What lived only in that instance's memory is rebuilt here: a worker whose turn still runs needs nothing, since its
   * slot is its status; one whose turn ended in the reload's gap gets the idle handling it lost (`workerIdle`, which
   * looks at its background work again and holds its slot meanwhile, and hands off as the lost idle would have).
   */
  protected adopt(ticket: Ticket, assignment: Assignment): void {
    const agent = agentsOf(this.host.context)?.get(workerSessionId(ticket.id) as SessionId)
    if (!agent || agent.status !== 'idle') return
    void this.background(this.workerIdle(ticket, assignment, agent))
  }

  /**
   * Whether this apply follows a host restart or a reload of dsh-superagent inside the running host process, which is what
   * the recovery note and the ended Assignment's reason say. The plugin's own pid is the host process's identity: an hmr
   * reload and `ctx.fiber.restart()` keep the process, a restarted host comes up under a new one, so the pid recorded by the
   * last `resume()` matches only after a reload. The comparison is the only place that decides it.
   *
   * The first apply that reaches `resume()` after an upgrade reads no record, because the code that would have written one
   * was not running yet: that apply honestly reports a host restart once (2026-12-01). A pid the OS later reuses for a new
   * host would read as a reload; both residuals are in the ticket's report.
   */
  protected interruptionCause(): InterruptionCause {
    const previous = this.host.store.get(KV.executor.hostPid)
    this.host.store.set(KV.executor.hostPid, process.pid)
    return previous === process.pid ? 'pluginReloaded' : 'hostRestarted'
  }

  /**
   * A worker that handed off to a person frees its slot: its subagents stop, and its shell jobs, such as a server for the
   * person, are left to the person until the Assignment ends. They hold no slot and run past any limit; their ends are
   * collected, so none wakes the worker outside a slot, and the worker reads of each at its next turn.
   */
  protected handOff(ticketId: string, agent: Agent): void {
    this.track(ticketId, stopSubagents(this.host.context, agent, true))
    const left = this.left.get(ticketId) ?? { jobs: new Set<string>(), collect: new AbortController() }
    this.left.set(ticketId, left)
    for (const job of runningJobs(this.host.context, agent.id, left.jobs)) {
      left.jobs.add(job.id)
      void this.background(collectJob(this.host.context, agent.id, job, left.collect.signal).then(async ended => {
        if (!ended) return
        const note = `Your background job ${ended.name} ended: ${ended.status}.`
        await this.host.sessions.prompt(agent.id, `ended:${job.id}`, note, { inject: 'Background job ended' })
      }))
    }
  }
}
