/** Reliable outbound message delivery backed by persistent receipts and retried reply effects. */
import type { DomainEvent, OutboundMessage, Outbox as OutboxPort, ReplyStatus } from '../core/index.ts'
import type { Commands } from '../infra/commands.ts'
import { checkedImText } from '../infra/text.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import { FAILURES_BEFORE_ERROR, Later, type Effects } from './effects.ts'
import { outboundProblem } from './outbound.ts'
import type { Store } from './store.ts'

/** Whether `message` reports the chain's own state (a ticket opened or ended) rather than answering the person. */
const isStatus = (message: OutboundMessage): boolean => message.lifecycle === true || message.kind === 'notice'
export interface OutboxHost {
  readonly store: Pick<Store, 'atomic' | 'receipts'>
  readonly effects: Pick<Effects, 'enqueue' | 'cancel' | 'handle' | 'idle'>
  readonly sources: Pick<SourceRegistry, 'instance' | 'channelAllowed' | 'send'>
  readonly commands: Commands
  /** The main Session's id: it takes decisions, so a channel addressed to it gets no lifecycle status. */
  readonly masterId: string
  /** Receives the domain events the Outbox raises itself: a real delivery failure (`outbox.failed`). */
  readonly emit?: (event: DomainEvent) => void
  paused(): boolean
  /** Whether a contract of this kind exists for the ticket, in any status. For `attention`, `ref` is the attention id. */
  hasContract?: (ticketId: string, kind: 'followup_tail' | 'attention', ref?: string) => boolean
  /**
   * The conversations the person reads the chain in: the main Session and the Session Source's concentrated reply
   * conversation (`replySessionId`) — 2026-12-01: the guard knew only `masterId`, which names the Router Session
   * (`orchestrator-…`), and the person's own `session-4735db50` kept receiving ticket start and end as a Source session.
   * Required injection: `src/app/runtime.ts` holds the only implementation, so the gate, the lifecycle guard and
   * `EngineOptions.mainConversations` all read that one definition and cannot drift apart.
   */
  mainConversations: () => ReadonlySet<string>
}

/**
 * Persists outbound channel messages as receipts and delivers them sequentially through `Effects` and `SourceRegistry`.
 * Implements the core `Outbox` port for `Engine` and source contexts, ensuring per-conversation ordering for each ticket until an earlier message fails repeatedly.
 * Messages wait while processing is paused or their source is unavailable, and settle as dropped when the target conversation is ignored or gone.
 */
export class Outbox implements OutboxPort {
  constructor(private readonly host: OutboxHost) {
    host.effects.handle('reply', (_payload, id) => this.deliver(id), { limit: () => host.paused() ? 0 : 1, retry: [5000, 300_000] })
  }
  /** Record a message receipt and enqueue its delivery effect atomically; duplicate message IDs are ignored. */
  send(message: OutboundMessage): void {
    // Validate IM reply length here; acknowledgements are already validated when decided.
    if (message.kind === 'reply' && message.channel.source === 'feishu') checkedImText(message.text)
    const { store, effects } = this.host
    // 回复集中：session 源的回复一律按当前 replySessionId 投递，而不是触发时快照的会话。
    // 否则「回复集中到」改过之后，旧触发链的回执（开启通知、结果、结束通知）仍落在旧会话，
    // 人指定的那个会话永远收不到。
    const replyTo = message.channel.source === 'session'
      ? this.host.sources.instance<{ replySessionId?: string }>('session')?.config.replySessionId
      : undefined
    const delivered = replyTo && replyTo !== message.channel.thread
      ? { ...message, channel: { ...message.channel, thread: replyTo, address: { ...message.channel.address, sessionId: replyTo } } }
      : message
    // followup_tail and attention are surfaced to the front hall through the contract bus. A plain-text duplicate to a
    // front main session is dropped with a diagnostic receipt (no queue). Non-front channels still deliver normally.
    // The attention match is exact (same attention id) so a later fresh attention on the same ticket is not masked.
    if (this.contractBusDuplicate(delivered)) { store.atomic(() => { store.receipts.add(delivered); store.receipts.settle(delivered, 'contractBusDuplicate') }); return }
    // 2026-11-28 主人定稿：主会话只收决策，链条状态（工单开办与结案）目标是主会话时就在源头丢弃。
    // 2026-12-05 主人定稿：会话来源的工单，worker 的开办回执（`orchestrator_ack`）与 `purpose=result` 的结案回执同样是链条
    // 状态——它们报的是这条链开了、结了，不回答人的问题；回答真人问题的 `answer`、review 上报的人工问题与 followup 决策
    // 不受影响。线上反例：`session-4735db50` 收到「在查：DS 首通与活动任务…」（ack:d3bb439e…）与「工单 4d4b42f9 已完成」。
    // 判据按消息自己的 `lifecycle` 标记（自动开单回执、worker 的回执与 result 带它，通知按 `kind`），不按 `kind ===
    // 'acknowledgement'` 一刀切：2026-12-02 修的就是这里——12-01 把两种 acknowledgment 一起算成 status，worker 的回执被
    // 静默吞掉，没有 receipt，工具返回 undefined，DSH 报 `value is not lossless JSON`。现在标记由 `Replies` 按用途显式
    // 带上，`statusToMain` 只在目标是主会话时丢弃；别的会话、飞书、GitHub 照旧收。
    if (this.statusToMain(delivered)) return
    // 词闸是硬闸（见 outbound.ts）：命中就落一条 dropped receipt 并到此为止，不入队。不重试，因为同样的正文再试也一样被拦；
    // receipt 带着正文与 `leakBlocked` 原因，事后查得到，不会静默消失。
    if (outboundProblem(delivered)) { store.atomic(() => { store.receipts.add(delivered); store.receipts.settle(delivered, 'leakBlocked') }); return }
    store.atomic(() => { if (store.receipts.add(delivered)) effects.enqueue('reply', delivered.id, {}) })
  }
  status(id: string): ReplyStatus | undefined { return this.host.store.receipts.get(id)?.status }
  withdraw(id: string): void {
    const { store, effects } = this.host
    store.atomic(() => { if (store.receipts.withdraw(id)) effects.cancel('reply', id) })
  }
  sent(): Promise<void> { return this.host.effects.idle('reply') }
  /** Whether `message` is a front-hall plain-text duplicate of a contract already on the bus. */
  private contractBusDuplicate(message: OutboundMessage): boolean {
    if (message.purpose !== 'followup' && message.purpose !== 'attention') return false
    const ticketId = message.ticketId
    if (!ticketId) return false
    const session = message.channel.address.sessionId
    if (message.channel.source !== 'session' || session === undefined || !this.host.mainConversations().has(session)) return false
    if (message.purpose === 'followup') return this.host.hasContract?.(ticketId, 'followup_tail') ?? false
    // attention: only the contract for this exact attention id counts; a later fresh attention must not be masked.
    return !!message.attentionId && (this.host.hasContract?.(ticketId, 'attention', message.attentionId) ?? false)
  }
  /** Whether `message` reports the chain's state to a conversation the person reads the chain in: it gets the decisions, not the status. */
  private statusToMain(message: OutboundMessage): boolean {
    const session = message.channel.address.sessionId
    return isStatus(message) && message.channel.source === 'session' && session !== undefined && this.host.mainConversations().has(session)
  }
  private async deliver(id: string): Promise<void> {
    const { store, sources, commands } = this.host
    const receipt = store.receipts.get(id)
    if (receipt?.status !== 'pending') return
    // 投递时也按当前 replySessionId 改道：入队之后「回复集中到」可能又变过，
    // 旧 receipt 里的会话不再是接收方；只有投递时读当前值，新会话才接得到。
    const replyTo = receipt.channel.source === 'session'
      ? sources.instance<{ replySessionId?: string }>('session')?.config.replySessionId
      : undefined
    const target = replyTo && replyTo !== receipt.channel.thread
      ? { ...receipt, channel: { ...receipt.channel, thread: replyTo, address: { ...receipt.channel.address, sessionId: replyTo } } }
      : receipt
    if (!sources.instance(target.channel.source)?.enabled) throw new Later('The Source is off or not installed')
    // Hold later messages for the same ticket and conversation behind an earlier pending message until it exceeds the failure threshold.
    if (store.receipts.behind(id, FAILURES_BEFORE_ERROR)) throw new Later('An earlier message of this ticket to this conversation waits')
    if (!sources.channelAllowed(target.channel)) { store.receipts.settle(target, 'channelIgnored'); return }
    // 2026-11-15：目标会话不可达（gone）不再 settle 成 channelGone——那会把通知永久丢掉。
    // 保留 pending，用 Later 让 effect 按退避重试；等 replySessionId 指向一个可接收的会话时，
    // 上面的改道会把它投到新会话，整条链因此不会断。
    // 改道之后再判一次同一件事：入队之后「回复集中到」可能被改成主会话，那条状态通报于是落进主会话——
    // 源头丢弃的规则不能因为一次改道就绕过去（2026-12-01）。
    if (this.statusToMain(target)) { store.receipts.settle(target, 'channelIgnored'); return }
    // 入队之后才升级到这道闸的旧消息（或正文被改过的重试）在投递前再判一次：命中就落 dropped，不发、也不反复重试。
    if (outboundProblem(target)) { store.receipts.settle(target, 'leakBlocked'); return }
    // 契约总线去重闸同样在投递前再判一次（升级后重启时，旧 receipt 带 purpose 则可拦；新 receipt 总能拦）；followup 与 attention。
    if (this.contractBusDuplicate(target)) { store.receipts.settle(target, 'contractBusDuplicate'); return }
    // A real send failure is raised as the outbox domain event; a `Later` wait (paused, off Source, held behind an
    // earlier message) is not a failure and is left to the effect's own backoff.
    const result = await sources.send(target, commands).catch((error: unknown) => { this.failed(id, error); throw error })
    if (result === 'waiting') throw new Later('The Source is not installed')
    if (result === 'gone') throw new Later('The target conversation is gone; keep the message queued for the current reply conversation')
    store.receipts.settle(target, 'sent')
  }
  /** Raises `outbox.failed` for a real delivery failure; a `Later` is a wait, not a failure. */
  private failed(id: string, error: unknown): void {
    if (error instanceof Later) return
    this.host.emit?.({ type: 'outbox.failed', at: new Date().toISOString(), data: { messageId: id, error: String(error).slice(0, 300) } })
  }
}
