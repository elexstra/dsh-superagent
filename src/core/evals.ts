/** Evals: the Thread-level assessments of queued Triggers, and the Decisions they end with. */
import { wordSegmenter } from '../infra/text.ts'
import { key } from './ids.ts'
import { UserError } from './errors.ts'
import { liveTicket, threadKey, worktreeOf } from './model.ts'
import type { Decision, DecisionKind, Evaluation, Mandate, MandateBasis, Strength, Thread, Trigger } from './model.ts'
import type { AssessmentOutcome, Candidate, Policy, SplitRequest } from './ports.ts'
import { said, type Reason } from './reasons.ts'
import { EnginePart, type EngineOptions } from './part.ts'
import type { Tickets } from './tickets.ts'

/** An outcome for the Eval that holds a Trigger; `evalId` names the Eval it was judged for, so a later Eval refuses it. */
export type Outcome = AssessmentOutcome & { evalId?: string }
/** What an Eval ends with, as its Decision records it. */
interface Finished { kind: DecisionKind; reason: Reason[]; audit?: Record<string, unknown>; ticketId?: string; ticketIds?: string[]; mandate?: Mandate }
/** An outcome's reason: a code it carries, else the words its assessor or person wrote. */
const reasonOf = (reason: string | Reason): Reason[] => [typeof reason === 'string' ? said(reason) : reason]
const stronger = (a: Strength, b: Strength): Strength => a === 'explicit' || b === 'explicit' ? 'explicit' : 'inferred'
/** How many times in a row an expired Eval queues its Triggers again before it is recorded unavailable. */
const REQUEUES = 2
/**
 * The file paths a scope names, sorted and unique: the mechanical stand-in for「同一处代码」 in the cross-ticket check.
 * A scope that names no path yields `[]`, so the check never fires on prose alone.
 */
const touched = (scope: string): string[] =>
  [...new Set(scope.match(/(?:[\w.-]+\/)+[\w.-]+\.(?:ts|tsx|mjs|cjs|md|json|ya?ml)/g) ?? [])].sort()
/** 分词用 `src/infra/text.ts` 的共享实例（与 `wordCount` 同一口径，Node 自带全量 ICU）：全仓只此一个 `Intl.Segmenter`，不再各建一个。 */
/** 虚词只表达语法：换个语序、换掉「把/的」不代表另一件事，它们不进内容词集合。 */
const FUNCTION_WORDS = new Set(['的', '了', '把', '并', '与', '和', '在', '里', '中', '对', '将', '为', '是', '要', '一个', '这', '那', '个', '有', '按',
  '从', '到', '上', '下', '只', '不', '也', '都', '就', '让', '给', '用', '即', '其', '该', '每', '各', '本', '些', '而', '后', '前', '再', '又', '且', '则',
  '被', '由', '以', '及', '地', '得', '着', '过', '会', '能', '可', '需要', '可以'])
/** 同一动作的常见说法归一到一个词：同一件事换个动词（停掉/关掉）仍判得出，不同动作（日志/告警）仍是两个词。 */
const ACTION_WORDS: Readonly<Record<string, string>> = { 修复: '改', 修好: '改', 修改: '改', 改正: '改', 纠正: '改', 改成: '改', 改为: '改',
  停掉: '停', 停用: '停', 停止: '停', 关掉: '停', 关闭: '停', 撤掉: '停', 增加: '加', 新增: '加', 加上: '加', 补上: '加', 补充: '加', 添加: '加',
  提高: '调大', 调大: '调大', 增大: '调大', 上调: '调大', 放大: '调大', 延长: '调大', 降低: '调小', 调小: '调小', 减小: '调小', 下调: '调小', 缩小: '调小',
  缩短: '调小', 列出: '列', 显示: '列', 展示: '列', 调整: '改', 修: '改', 改: '改', 停: '停', 加: '加', 列: '列' }
/** 按词长从长到短匹配：`Intl.Segmenter` 对「停掉」与「关掉」的切法不一致（一个切成两段、一个整体），先归一再说。 */
const ACTIONS = new RegExp(Object.keys(ACTION_WORDS).sort((a, b) => b.length - a.length).join('|'), 'g')
/** 判为同一件工作的内容词重合度。2026-12-05 只读查真实库（快照 15:30、333 张工单）里，语义不同的对子最高 0.947
 *  （「检修 session-4735db50 第 257 轮…」vs「检修路由第 812、813 轮与 session-4735db50 第 258 轮…」）；同一 origin 的
 *  「每日调研…」对子 0.969 也低于阈值。同一件事换语序、换同一动作的动词是 1.000。0.98 让真实误伤对子都落在外边，又容得下这些换法。
 *  同义改写（「商店搬空」/「清空库存」）没有共同内容词，仍判不出。 */
const SAME_WORK = 0.98
/** 短于这个字符数的 scope 不比：两三个字的短句内容词太少，怎么比都容易撞上，交给候选卡的 open_tickets 提示。 */
const SHORT_SCOPE = 8
/** 否定词：折叠文本里一侧有、另一侧没有，就不是同一件事——「不要停掉主会话的开办通知」与「停掉主会话的开办通知」是相反的要求。
 *  在去虚词之前判，因为「不」本身在虚词表里，判完再去虚词就分不出来了。 */
const NEGATION = /不|别|勿|未|没|无需|无须/
/** 小写并去掉标点与空白，只留字面：比较数字与分词前的文本。 */
const folded = (text: string): string => text.toLowerCase().replace(/[\s，。、；：！？,.;:!?"'“”‘’（）【】《》<>|~—+=\/\\]+/g, '')
/** 数字是日期、轮次、版本，不承载「做什么」：判同一件工作时既不比它，也不让它把词集合拆开。 */
const withoutNumbers = (text: string): string => text.replace(/\d/g, '')
/**
 * 两张单是不是同一件工作（工单 2071a2083 的后续单 f81e8064）：scope（连同 title）的内容词重合度达到 SAME_WORK 即算。内容词是分词后
 * 去掉虚词、归并同一动作说法的词集合，只看「同一对象 + 同一动作」，所以同一对象上的另一件事（日志输出 vs 重试逻辑）
 * 会多出不同词而分开。只差数字与标点的两段（日期、轮次、版本）是同一件例行工作的不同一次，不判重；一侧带否定词、另一侧没有的
 * （「不要停掉…」与「停掉…」）是相反的要求，也不判重。
 * @returns 重合度，未达阈值或不该比时为 undefined。
 */
const sameWork = (a: { title: string; scope: string }, b: { title: string; scope: string }): number | undefined => {
  const scopeA = folded(a.scope), scopeB = folded(b.scope)
  if (scopeA.length < SHORT_SCOPE || scopeB.length < SHORT_SCOPE) return undefined
  if (NEGATION.test(folded(`${a.title} ${a.scope}`)) !== NEGATION.test(folded(`${b.title} ${b.scope}`))) return undefined
  if (folded(withoutNumbers(a.title.trim())) === folded(withoutNumbers(b.title.trim()))
    && folded(withoutNumbers(a.scope.trim())) === folded(withoutNumbers(b.scope.trim()))) return undefined
  const content = (text: string): Set<string> => new Set([...wordSegmenter.segment(withoutNumbers(text).replace(ACTIONS, word => ACTION_WORDS[word]!))]
    .filter(part => part.isWordLike && !FUNCTION_WORDS.has(part.segment)).map(part => part.segment))
  const wordsA = content(folded(a.title + a.scope)), wordsB = content(folded(b.title + b.scope))
  if (wordsA.size < 3 || wordsB.size < 3) return undefined
  let shared = 0
  for (const word of wordsA) if (wordsB.has(word)) shared++
  const overlap = 2 * shared / (wordsA.size + wordsB.size)
  return overlap >= SAME_WORK ? overlap : undefined
}

/**
 * Evals runs the Evals of Threads: it batches a Thread's queued Triggers into one Eval, takes its strength, actor, and basis
 * from the gate, asks the assessor, keeps its deadline through a pause, and records the Decision it ends with: accept, stop,
 * ignore, or unavailable. It depends on Tickets to create the ticket an accept decides and to end the one a stop names; the
 * Engine routes the main Session's decisions, people's replays, worker handbacks, and the pass's Eval work here.
 */
export class Evals extends EnginePart {
  constructor(options: EngineOptions, private readonly tickets: Tickets) { super(options) }

  /**
   * Expire a Thread's Eval past its deadline (see `expire`), unless processing is paused: then the Eval notes when the
   * processing pause began, and once processing resumes its deadline moves forward by the pause's length. An Eval whose
   * candidate has not reached the assessor's Session does not expire; `lost` recovers one whose card can never arrive.
   */
  due(thread: Thread, policy: Policy): void {
    const evaluation = thread.evaluating
    if (!evaluation || (policy.paused && evaluation.pausedAt)) return
    const now = this.now()
    if (policy.paused) evaluation.pausedAt = now
    else if (evaluation.pausedAt) {
      evaluation.deadline = new Date(Date.parse(evaluation.deadline) + Date.parse(now) - Date.parse(evaluation.pausedAt)).toISOString()
      delete evaluation.pausedAt
    } else if (evaluation.delivered && evaluation.deadline <= now) { this.expire(thread); return }
    else return
    this.repo.threads.save(thread)
  }
  /**
   * The assessor's card for an Eval went out as message `card`. The deadline still counts from when that message
   * enters the Session's history (`seen`), not from this send: an inbox can hold the card through maintenance, a
   * paused turn, or a restart.
   */
  sent(evalId: string, card: string): void {
    const thread = this.repo.threads.active().find(item => item.evaluating?.id === evalId)
    if (!thread?.evaluating || thread.evaluating.delivered || thread.evaluating.card === card) return
    thread.evaluating.card = card
    this.repo.threads.save(thread)
  }
  /** The assessor's Session took the card `card` into its history at `at`: each Eval it carried counts its deadline from then. */
  seen(card: string, at: string, policy: Policy): void {
    for (const thread of this.repo.threads.active()) {
      if (thread.evaluating?.card !== card || thread.evaluating.delivered) continue
      thread.evaluating.delivered = at
      thread.evaluating.deadline = new Date(Date.parse(at) + policy.evalTimeoutMs).toISOString()
      this.repo.threads.save(thread)
    }
  }
  /**
   * The card `card` can never be assessed any more: it never reached the assessor's Session (dropped by a refused step,
   * cleared, or gone with it), or the turn that took it into the history ended before assessing it (a model request
   * failed, see `Runtime.watchCards`). Requeue its Evals within `REQUEUES` instead of holding the deadline.
   */
  lost(card: string): void {
    for (const thread of this.repo.threads.active()) {
      if (thread.evaluating?.card !== card) continue
      this.expire(thread)
    }
  }
  /**
   * An Eval past its deadline queues its Triggers again for a fresh Eval, up to `REQUEUES` times in a row, so a busy
   * assessor does not drop requests; after that it is recorded unavailable.
   */
  private expire(thread: Thread): void {
    const expired = (thread.expired ?? 0) + 1
    if (expired > REQUEUES) { this.finish(thread, thread.evaluating!, { kind: 'unavailable', reason: [{ code: 'timeout' }] }); return }
    const { id, triggerIds } = thread.evaluating!
    delete thread.evaluating
    thread.expired = expired
    thread.pending = [...triggerIds, ...thread.pending.filter(item => !triggerIds.includes(item))]
    this.repo.threads.save(thread)
    this.options.assessor.release?.(id)
  }
  /** Start one Eval of the Triggers queued on a Thread, judged by the gate, and ask the assessor for it. */
  start(threadKeyValue: string, policy: Policy): void {
    const thread = this.repo.threads.get(threadKeyValue)!
    const at = this.now()
    // A person's follow-up a ticket still decides is that ticket's: one an older version queued leaves the queue without a Decision.
    const delivered = (id: string) => {
      const trigger = this.repo.triggers.get(id)
      return !!trigger && this.owners(trigger).length > 0
    }
    if (thread.pending.some(delivered)) {
      const followups = thread.pending.filter(delivered)
      thread.pending = thread.pending.filter(id => !followups.includes(id))
      this.repo.threads.save(thread)
      for (const triggerId of followups) this.emit('trigger.followup', { triggerId })
      if (!thread.pending.length) return
    }
    // Triggers that already originated a ticket cannot lend authority to a new evaluation or spawn a duplicate ticket.
    const accepted = this.accepted(thread.key)
    const started = thread.pending.filter(id => accepted.has(id))
    const startedTicket = (id: string): Reason => ({ code: 'startedTicket', triggerId: id, values: { ticket: accepted.get(id)!.ticketId! } })
    if (started.length) this.ignore(thread, started, started.map(startedTicket), policy, at)
    const triggers = thread.pending.flatMap(id => { const trigger = this.repo.triggers.get(id); return trigger ? [trigger] : [] })
    const tickets = this.ticketsOnThread(thread)
    const reasons: Reason[] = []
    let strongest: { trigger: Trigger; strength: Strength; basis: MandateBasis } | undefined
    for (const trigger of triggers) {
      const gate = policy.gate(trigger, thread, tickets)
      if (!gate.admissible) { reasons.push({ code: gate.reason, triggerId: trigger.id }); continue }
      const later = gate.strength === strongest?.strength && trigger.at >= strongest.trigger.at
      const weaker = !strongest || stronger(strongest.strength, gate.strength) !== strongest.strength
      if (weaker || later) strongest = { trigger, strength: gate.strength, basis: gate.basis }
    }
    if (!strongest) {
      if (thread.pending.length) this.ignore(thread, [...thread.pending], reasons.length ? reasons : [{ code: 'noAdmissible' }], policy, at)
      this.repo.threads.save(thread)
      return
    }
    const evalId = key('eval', thread.key, policy.version, at, ...thread.pending)
    const deadline = new Date(Date.parse(at) + policy.evalTimeoutMs).toISOString()
    const { strength, trigger: { actor }, basis } = strongest
    thread.evaluating = { id: evalId, threadKey: thread.key, triggerIds: thread.pending, primary: strongest.trigger.id, strength, actor, basis,
      policyVersion: policy.version, startedAt: at, deadline }
    thread.pending = []
    this.repo.threads.save(thread)
    for (const trigger of triggers) {
      this.repo.triggers.saveDisposition(trigger.id, { ...(this.repo.triggers.disposition(trigger.id) ?? { fanout: [], at }), evalId })
    }
    this.emit('eval.started', { evalId, threadKey: thread.key, triggerIds: thread.evaluating.triggerIds, strength: strongest.strength })
    this.options.assessor.request(this.candidateOf(thread))
  }
  /** The candidate of the Eval that holds `triggerId`, or undefined while no Eval holds it. */
  candidate(triggerId: string): Candidate | undefined {
    const thread = this.holding(triggerId)
    return thread && this.candidateOf(thread)
  }
  /**
   * Decide a Trigger: the Eval that holds it, or a direct Eval of it alone when none does.
   * @throws UserError when the Trigger is unknown or not admissible, `outcome.evalId` names an Eval that has finished, a
   * ticket's worker still decides the Trigger and the outcome is not a stop, or an inferred candidate is accepted outside `auto`
   * mode or without enabled matching rules.
   */
  decide(triggerId: string, outcome: Outcome): Decision {
    const trigger = this.repo.triggers.get(triggerId)
    if (!trigger) throw new UserError('unknownTrigger')
    const held = this.holding(triggerId)
    if (outcome.evalId && held?.evaluating?.id !== outcome.evalId) throw new UserError('evalFinished', { eval: outcome.evalId })
    // Prevent a replayed trigger that already created a ticket from spawning a second one.
    const earlier = outcome.kind === 'accept' ? this.accepted(threadKey(trigger.threads[0]!)).get(triggerId) : undefined
    if (earlier) {
      // Only an Eval started by an earlier version can still hold it; reassess the remaining triggers without it, or ignore it if alone.
      const others = held?.evaluating?.triggerIds.filter(id => id !== triggerId) ?? []
      if (held && others.length) this.reassess(held, { code: 'acceptedBefore', values: { trigger: triggerId } }, [triggerId])
      else if (held) {
        this.finish(held, held.evaluating!, { kind: 'ignore', reason: [{ code: 'startedTicket', triggerId, values: { ticket: earlier.ticketId! } }] })
      }
      return earlier
    }
    // A follow-up that reached a ticket is its worker's to judge: the main Session may only stop the work on it.
    if (outcome.kind !== 'stop') this.leftToWorkers(trigger)
    const thread = held ?? this.thread(trigger.threads[0]!)
    const evaluation = held?.evaluating ?? this.directEval(thread, trigger, outcome.kind, outcome.kind === 'stop' ? outcome.ticketId : undefined)
    // An inferred candidate is accepted only on enabled rules its assessment matched, while assessments may accept.
    if (outcome.kind === 'accept' && evaluation.strength !== 'explicit' && !this.policy().admitsInferred(outcome.rules ?? [])) {
      throw new UserError('notExplicit')
    }
    return this.decideEval(thread, evaluation, outcome)
  }
  /**
   * Queue a stored Trigger for a fresh Eval on its primary Thread and emit `trigger.requeued`; returns false while an Eval holds it.
   * @throws UserError when the Trigger is unknown.
   */
  reevaluate(triggerId: string): boolean {
    if (!this.requeue(triggerId)) return false
    this.emit('trigger.requeued', { triggerId })
    return true
  }
  /** Queue a Trigger for a fresh Eval on its primary Thread; false while an Eval holds it. */
  private requeue(triggerId: string): boolean {
    const trigger = this.repo.triggers.get(triggerId)
    if (!trigger) throw new UserError('unknownTrigger')
    if (this.holding(triggerId)) return false
    this.queueForEval(trigger)
    const disposition = this.repo.triggers.disposition(triggerId) ?? { fanout: [], at: this.now() }
    this.repo.triggers.saveDisposition(triggerId, { ...disposition, requeued: true })
    return true
  }
  /**
   * Record that a ticket's Executor hands back a Trigger that reached it as beyond the ticket, and queue it for a fresh Eval
   * when the ticket decided it and no other ticket still does (see `handBack`): the gate judges it as any message on its
   * Thread, and its candidate carries the reasons, so no requeue notice comes before it. The ticket keeps its Subscription,
   * and hands a Trigger back once.
   * @returns whether it was queued: false while another ticket decides it, and for one the ticket did not decide.
   */
  handback(ticketId: string, triggerId: string, reason: string): boolean {
    const ticket = this.require(ticketId)
    if (!ticket.inputs.some(input => input.kind === 'trigger' && input.triggerId === triggerId)) throw new UserError('notReached')
    if (this.repo.triggers.disposition(triggerId)?.handbacks?.some(item => item.ticketId === ticketId)) throw new UserError('handedBack')
    return this.handBack(ticketId, this.repo.triggers.get(triggerId)!, reason)
  }
  /**
   * Marks an `unavailable` Decision dismissed so the overview lists it no more.
   * @throws UserError when the Decision is unknown or not `unavailable`.
   */
  dismiss(decisionId: string): Decision {
    const decision = this.repo.decisions.get(decisionId)
    if (decision?.kind !== 'unavailable') throw new UserError('unknownProblem')
    decision.dismissed = true
    this.repo.decisions.save(decision)
    return decision
  }
  /** Take a Trigger out of its Thread's queue because it was routed by hand. */
  withdraw(trigger: Trigger): void {
    const thread = this.repo.threads.get(threadKey(trigger.threads[0]!))
    if (!thread?.pending.includes(trigger.id)) return
    thread.pending = thread.pending.filter(id => id !== trigger.id)
    this.repo.threads.save(thread)
  }
  /**
   * End the Eval that holds a Trigger routed to a ticket, since the ticket has it now: one that holds other Triggers too
   * queues them again for a fresh Eval without it.
   */
  routed(triggerId: string, ticketId: string): void {
    const held = this.holding(triggerId)
    const reason: Reason = { code: 'routed', values: { ticket: ticketId } }
    if (held?.evaluating?.triggerIds.length === 1) this.finish(held, held.evaluating, { kind: 'ignore', reason: [reason] })
    else if (held) this.reassess(held, { ...reason, triggerId }, [triggerId])
  }
  /** Start the Evals in progress again under the new Policy version, and say that it changed. */
  policyChanged(from: string, to: string): void {
    for (const thread of this.repo.threads.active()) if (thread.evaluating) this.reassess(thread, { code: 'policyChanged' })
    this.emit('policy.changed', { from, to })
  }
  /** End a Thread's Eval as unavailable for `reason` and queue its Triggers, except `without`, for a new Eval ahead of the others. */
  private reassess(thread: Thread, reason: Reason, without: string[] = []): Decision {
    const ids = thread.evaluating!.triggerIds.filter(id => !without.includes(id))
    const decision = this.finish(thread, thread.evaluating!, { kind: 'unavailable', reason: [reason] })
    const current = this.repo.threads.get(thread.key)!
    current.pending = [...ids, ...current.pending.filter(id => !ids.includes(id))]
    this.repo.threads.save(current)
    return decision
  }
  /** The Thread whose Eval holds a Trigger: an Eval runs on the primary Thread of each Trigger it holds. */
  private holding(triggerId: string): Thread | undefined {
    const trigger = this.repo.triggers.get(triggerId)
    const thread = trigger && this.repo.threads.get(threadKey(trigger.threads[0]!))
    return thread?.evaluating?.triggerIds.includes(triggerId) ? thread : undefined
  }
  private candidateOf(thread: Thread): Candidate {
    const evaluation = thread.evaluating!
    const triggers = evaluation.triggerIds.flatMap(id => { const trigger = this.repo.triggers.get(id); return trigger ? [trigger] : [] })
    const { id: evalId, strength, policyVersion } = evaluation
    return { evalId, thread, triggers, strength, policyVersion, tickets: this.ticketsOnThread(thread) }
  }
  /**
   * Record that the queued Triggers `ids` of a Thread start no Eval, for `reason`, and take them out of its queue. Its id
   * differs from an Eval's, so it never replaces the Decision of an earlier Eval of the same Triggers.
   */
  private ignore(thread: Thread, ids: string[], reason: Reason[], policy: Policy, at: string): void {
    const evaluation = { id: key('eval', thread.key, 'ignored', policy.version, at, ...ids), threadKey: thread.key, triggerIds: ids, strength: 'inferred' as const,
      actor: { source: thread.ref.source, id: '' }, basis: { via: 'followup' as const }, policyVersion: policy.version, startedAt: at, deadline: at }
    this.record(thread, evaluation, { kind: 'ignore', reason })
    thread.pending = thread.pending.filter(id => !ids.includes(id))
    delete thread.expired
  }
  /**
   * The accept Decisions of the Triggers whose primary Thread is `threadKey`, by Trigger: what each one started. An Eval and
   * its Decision run on its Triggers' primary Thread, so the Thread's Decisions, read by their index, hold them all.
   */
  private accepted(threadKey: string): Map<string, Decision> {
    const accepted = new Map<string, Decision>()
    for (const decision of this.repo.decisions.byThread(threadKey)) {
      if (decision.kind !== 'accept' || !decision.ticketId) continue
      for (const id of decision.triggerIds) if (!accepted.has(id)) accepted.set(id, decision)
    }
    return accepted
  }
  /**
   * A gate-only Eval of one Trigger, for an outcome decided without a queued Eval, such as on a follow-up that reached a
   * ticket. It is decided at once, beside an Eval its Thread may have in progress, and takes the Trigger out of the queue.
   * Its id names the outcome's kind, so a stop and an accept of one message at the same moment are two Decisions.
   */
  private directEval(thread: Thread, trigger: Trigger, kind: AssessmentOutcome['kind'], ticketId?: string): Evaluation {
    const policy = this.policy()
    const gate = policy.gate(trigger, thread, this.ticketsOnThread(thread))
    if (!gate.admissible) throw new UserError('notAdmissible', { reason: gate.reason })
    const at = this.now()
    if (thread.pending.includes(trigger.id)) { thread.pending = thread.pending.filter(id => id !== trigger.id); this.repo.threads.save(thread) }
    const id = key('eval', thread.key, 'direct', trigger.id, kind, ...ticketId ? [ticketId] : [], at)
    return { id, threadKey: thread.key, triggerIds: [trigger.id], primary: trigger.id,
      strength: gate.strength, actor: trigger.actor, basis: gate.basis, policyVersion: policy.version, startedAt: at, deadline: at }
  }
  /** Apply an outcome to an Eval of a Thread: the one in progress, or a gate-only one. */
  private decideEval(thread: Thread, evaluation: Evaluation, outcome: AssessmentOutcome): Decision {
    const audit = outcome.audit ? { audit: outcome.audit } : {}
    // Requeue if Policy changed without a live policyChanged call (such as across an upgrade or restart).
    if (this.policy().version !== evaluation.policyVersion) {
      if (thread.evaluating?.id === evaluation.id) return this.reassess(thread, { code: 'policyChanged' })
      return this.finish(thread, evaluation, { kind: 'unavailable', reason: [{ code: 'policyChanged' }], ...audit })
    }
    // An inferred candidate ignored without an assessment, from its card, says so beside the reason given.
    const unassessed = outcome.kind === 'ignore' && evaluation.strength !== 'explicit' && !outcome.audit ? [{ code: 'ignoredFromCard' }] : []
    if (outcome.kind === 'ignore' || outcome.kind === 'unavailable') return this.finish(thread, evaluation, { kind: outcome.kind,
      reason: [...unassessed, ...reasonOf(outcome.reason)], ...audit })
    if (outcome.kind === 'stop') {
      const ticket = this.repo.tickets.get(outcome.ticketId)
      if (!ticket || !liveTicket(ticket)) return this.finish(thread, evaluation, { kind: 'ignore', reason: [{ code: 'stopUnknown' }],
        ...audit })
      if (evaluation.strength !== 'explicit') return this.finish(thread, evaluation, { kind: 'ignore',
        reason: [{ code: 'stopNotExplicit' }], ...audit })
      const decision = this.finish(thread, evaluation, { kind: 'stop', reason: reasonOf(outcome.reason), ticketId: ticket.id, ...audit })
      this.tickets.end(ticket.id, 'human', 'stopped', this.now(), typeof outcome.reason === 'string' ? outcome.reason : undefined)
      return decision
    }
    return this.accept(thread, evaluation, outcome)
  }
  /**
   * 跨单去重（工单 2071a2083 与后续单 f81e8064）：同一件事已有在办工单时，accept 不再开第二张并行单。代码判四种碰撞——
   * 相同的 worktree 名（两者会落到同一个执行目录）、逐字相同的 scope（同一条需求被抄进第二张单）、scope 点名的文件集合
   * 完全相同（同一处代码被两个线程各修一遍），以及内容词重合的换措辞（同一对象同一动作换了语序、虚词或动词说法），含本次
   * accept 的多个请求之间的碰撞。判重都在这一处、按同一份在办单数据判：`sameWork` 只看词，不认同义改写，也不猜「商店搬空」
   * 与「清空库存」；过短或只差数字的 scope 不比，交由候选卡的 `open_tickets` 提示。
   * @throws UserError `duplicateTicket` naming the ticket to attach to, or `duplicateRequest` inside one accept.
   */
  private refuseDuplicates(requests: readonly SplitRequest[]): void {
    const open = this.repo.tickets.open()
    const names = new Set<string>(), scopes = new Set<string>(), targets = new Set<string>()
    const earlier: SplitRequest[] = []
    for (const request of requests) {
      const name = request.name?.trim(), scope = request.scope.trim()
      const files = touched(scope)
      if (name && names.has(name)) throw new UserError('duplicateRequest', { kind: 'worktree_name' })
      if (scope && scopes.has(scope)) throw new UserError('duplicateRequest', { kind: 'scope' })
      if (files.length && targets.has(files.join(' '))) throw new UserError('duplicateRequest', { kind: 'file set' })
      const twin = earlier.map(other => [other, sameWork(other, request)] as const).find(([, overlap]) => overlap !== undefined)
      if (twin) throw new UserError('duplicateRequest', { kind: `scope, reworded (similarity ${twin[1]!.toFixed(2)})` })
      // 同名目录：两张单的 worker 按同一个 worktree 名工作（执行目录名还带工单 id 后缀，比较的是请求的基名）。
      const sameName = name ? open.find(ticket => ticket.execution && worktreeOf(ticket.execution.name) === name) : undefined
      if (sameName) throw new UserError('duplicateTicket', { ticket: sameName.id, kind: `worktree name ${name}` })
      // 逐字相同的 scope：同一条需求被两个线程各接了一次。
      const sameScope = scope ? open.find(ticket => ticket.mandate.scope.trim() === scope) : undefined
      if (sameScope) throw new UserError('duplicateTicket', { ticket: sameScope.id, kind: 'scope' })
      // 同一组文件：说法不同、改的是同一处代码，两个 worker 会覆盖彼此的修复。
      const sameFiles = files.length
        ? open.find(ticket => touched(ticket.mandate.scope).join(' ') === files.join(' ')) : undefined
      if (sameFiles) throw new UserError('duplicateTicket', { ticket: sameFiles.id, kind: `files ${files.join(', ')}` })
      // 同一件工作换措辞：不点文件也认得出，指回那张在办单。
      const reworded = open.map(ticket => [ticket, sameWork({ title: request.title, scope }, { title: ticket.title, scope: ticket.mandate.scope })] as const)
        .find(([, overlap]) => overlap !== undefined)
      if (reworded) throw new UserError('duplicateTicket', { ticket: reworded[0].id, kind: `scope, reworded (similarity ${reworded[1]!.toFixed(2)})` })
      earlier.push(request)
      if (name) names.add(name)
      if (scope) scopes.add(scope)
      if (files.length) targets.add(files.join(' '))
    }
  }
  /** Record an accept with the Mandate the Eval gives, and have Tickets create its tickets: a message that carries several separate requests opens one ticket each, all from the same Triggers. */
  private accept(thread: Thread, evaluation: Evaluation, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>): Decision {
    const at = this.now()
    const basis = { ...evaluation.basis, ...(outcome.rules ? { rules: outcome.rules } : {}) }
    const { strength, policyVersion, actor } = evaluation
    const requests: SplitRequest[] = outcome.split?.length
      ? outcome.split
      : [{ title: outcome.title, scope: outcome.scope, ...(outcome.name ? { name: outcome.name } : {}), ...(outcome.workspace ? { workspace: outcome.workspace } : {}) }]
    this.refuseDuplicates(requests)
    const ticketIds = requests.map((_, index) => index === 0 ? key('ticket', evaluation.id) : key('ticket', evaluation.id, String(index)))
    // 事实核对记录随授权进 Mandate（工单 bdbdf04d）：scope 里的事实断言要能被 review 按一手来源复核；split 的每张票
    // 继承同一条记录，都由这一条消息里的断言而来。
    const mandate: Mandate = { strength, policyVersion, basis, actor, scope: outcome.scope, ...(outcome.facts ? { facts: outcome.facts } : {}) }
    const audit = outcome.audit ? { audit: outcome.audit } : {}
    const decision = this.finish(thread, evaluation, { kind: 'accept', reason: reasonOf(outcome.reason), ...audit, mandate, ticketId: ticketIds[0]!,
      ...ticketIds.length > 1 ? { ticketIds } : {} })
    requests.forEach((request, index) => {
      // Each ticket carries its own request's scope in its Mandate, so the review layer judges it against what that ticket
      // asked for; the Decision's Mandate keeps the accept's scope (the first request's).
      const ticketMandate: Mandate = { ...mandate, scope: request.scope }
      // One reply per message, not one per ticket: the acknowledgement goes out with the first ticket only.
      this.tickets.create(ticketIds[index]!, decision.id, ticketMandate, evaluation, { ...outcome, title: request.title, scope: request.scope,
        ...(index === 0 ? {} : { acknowledgement: undefined }), name: request.name, workspace: request.workspace }, at)
    })
    return decision
  }
  /** Record an Eval's Decision; the Thread's own Eval ends with it, while a gate-only one leaves the Thread's Eval going. */
  private finish(thread: Thread, evaluation: Evaluation, outcome: Finished): Decision {
    const decision = this.record(thread, evaluation, outcome)
    // Direct (gate-only) evaluations do not clear the thread's active evaluation.
    if (thread.evaluating?.id !== evaluation.id) return decision
    delete thread.evaluating; delete thread.expired
    this.repo.threads.save(thread)
    this.options.assessor.release?.(evaluation.id)
    return decision
  }
  private record(thread: Thread, evaluation: Evaluation, outcome: Finished): Decision {
    const at = this.now()
    const decision: Decision = { id: key('decision', evaluation.id), evalId: evaluation.id, threadKey: thread.key, triggerIds: evaluation.triggerIds,
      policyVersion: evaluation.policyVersion, at, kind: outcome.kind, reason: outcome.reason, strength: evaluation.strength,
      ...(outcome.ticketId ? { ticketId: outcome.ticketId } : {}), ...(outcome.ticketIds?.length ? { ticketIds: outcome.ticketIds } : {}),
      ...(outcome.mandate ? { mandate: outcome.mandate } : {}), ...(outcome.audit ? { audit: outcome.audit } : {}) }
    this.repo.decisions.save(decision)
    for (const id of evaluation.triggerIds) {
      const disposition = this.repo.triggers.disposition(id) ?? { fanout: [], at }
      this.repo.triggers.saveDisposition(id, { ...disposition, evalId: evaluation.id, decisionId: decision.id })
    }
    this.emit('decision.recorded', { decisionId: decision.id, kind: decision.kind, threadKey: thread.key })
    return decision
  }
}
