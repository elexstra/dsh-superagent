/**
 * 人令溯源：一条工作指令若把人抬出来当依据——说人「已确认、同意、批准或授权」，或说人「要求、让我做、要、需要、
 * 决定、交代」——就必须绑定一条人说过的原话锚点。owner 会话里那条 agent 回复同样按人待（见 `person`，2026-12-13）：
 * 它不是人类用户，但其确认同样算数。
 *
 * 工单 2071a2083（2026-12-05）：8e237895 的账本里写着「主人当面确认商店已搬空」，而人从未确认过；主会话的分析稿
 * （trigger 40182143）指出流程从不核验这类确认出自哪一条 human:true 的 trigger。这里只判两件事——指令是否作出这种
 * 声称（文本），以及声称引用的锚点是否真是人写的、真能从这个工单到达（事实源）。它不判断声称的内容真假，也不增加
 * 任何人的授权：放行之后，锚点连同原话摘录写进工单 Input，worker 与 review 读得到是谁让谁做、依据是哪句话。
 */
import { UserError } from './errors.ts'
import { key } from './ids.ts'
import { person, reached, type Thread, type Ticket, type TicketInput, type Trigger } from './model.ts'

/**
 * 指令里把人抬出来作依据的动词：确认类，加上「人让我/要我做某事」这类命令类表述——两者都是把责任推给一个未必说过话
 * 的人。多字词排在前面，正则先试长的（「需要」先于「要」）；常见同义写法（要、需要、想要、决定、交代、叮嘱、催、请）
 * 都在表里，生僻表达仍可能漏，漏了就按普通指令放行，不误当成声称。
 */
const VERBS = '确认|確認|同意|批准|授权|认可|答应|拍板|要求|需要|想要|决定|交代|叮嘱|指示|命令|吩咐|催|让|叫|要|请'
const EN_VERBS = 'confirmed|approved|authorized|instructed|commanded|requested|demanded|decided|requires|wants|needs|asks|asked|told|ordered'
const CLAIM = new RegExp(`(?:用户|主人|人类|对方)\\s*(?:本人|自己)?\\s*(?:已|已经|当面|亲口|当时)?\\s*(?:${VERBS})|(?:the\\s+)?(?:user|owner|person)\\s+(?:has\\s+|had\\s+)?(?:already\\s+)?(?:${EN_VERBS})\\b`, 'i')
/**
 * 否定的说法不是声称：「用户尚未确认」「主人没批准」「用户没有要」是在说还没有，先把它剥掉再判断，否则这类正常的证据
 * 说明会被当成假传。剥掉之后同一句里若另有肯定说法，仍然算声称。
 */
const NEGATED = new RegExp(`(?:未|没|并不|尚未|从未|不会|没有|未曾|并未)\\s*(?:经)?\\s*(?:${VERBS})`, 'g')
/** Whether `text` claims that a person confirmed, approved, authorized, instructed, or asked for what it says. */
export const humanClaim = (text: string): boolean => CLAIM.test(text.replace(NEGATED, ' '))
/** 锚点原话摘录的字符上限：够 worker 认出是哪一句，又不把整段对话搬进 Input。 */
const EXCERPT = 240
/** Who relayed the anchor: a person's own instruction (`human`), or the review layer turning a person's words into one. */
export type AnchorBy = 'human' | 'review'
/** What an instruction carries when it says a person confirmed, authorized, commanded or asked for it: the message it points at, and who relays it. */
export interface AnchorRequest { triggerId: string; by: AnchorBy }
/** The person's message an instruction is anchored to — a person's own, or the owner Session's reply (`person`): the trigger, its words, and who wrote the instruction. */
export interface Anchor { triggerId: string; excerpt: string; by: AnchorBy }
/**
 * The anchor a message names, checked against the ticket it authorizes: it is a person's message, and it reached the
 * ticket — on its thread, among its inputs, as its origin, or as the message that raised its question. Nothing else counts:
 * a bot's message, another ticket's conversation, or an id that is not a trigger refuses the instruction, whether the
 * instruction claims confirmation, authorization or a command.
 * @throws UserError `unknownTrigger`, `authorityNotHuman`, or `authorityUnreachable`.
 */
export function anchorOf(ticket: Ticket, trigger: Trigger | undefined, by: AnchorBy,
  threadOf: (key: string) => Thread | undefined): Anchor {
  if (!trigger) throw new UserError('unknownTrigger')
  const triggerId = trigger.id
  if (!person(trigger)) throw new UserError('authorityNotHuman', { trigger: triggerId, ticket: ticket.id })
  // `context=false`：只挂在 context-only 线程上的人消息不进 worker 的收件箱，不能当「人已确认」的依据（`reached` 的注释）。
  const reachedTicket = reached(ticket, trigger, threadOf, false) || ticket.attention?.triggerId === triggerId
  if (!reachedTicket) throw new UserError('authorityUnreachable', { trigger: triggerId, ticket: ticket.id })
  return { triggerId, excerpt: trigger.text.replace(/\s+/g, ' ').trim().slice(0, EXCERPT), by }
}
/** The Input that records `anchor` on the ticket, written before the instruction it anchors so a worker reads both in order. */
export const authorityInput = (ticketId: string, anchor: Anchor, at: string): TicketInput =>
  ({ id: key('input', ticketId, 'authority', anchor.triggerId), kind: 'authority', triggerId: anchor.triggerId, excerpt: anchor.excerpt, by: anchor.by, at })

/**
 * The latest message a person wrote that reached this ticket, from its origin trigger or its trigger Inputs, at or after
 * `since` (ISO 8601). Host-side approvals use it to fill in `human_trigger_id` themselves: the id comes from the person's
 * own message on the ticket, never from the agent's claim, so an owner-level approval cannot be spoken for by a proxy.
 * The same criteria as `anchorOf`'s `reached`: origin or Input, and `person` for who wrote it.
 */
export function latestPersonMessage(ticket: Ticket, triggerOf: (id: string) => Trigger | undefined, since?: string): Trigger | undefined {
  const candidates: { at: string; trigger: Trigger }[] = []
  const origin = triggerOf(ticket.origin.triggerId)
  if (origin) candidates.push({ at: ticket.createdAt, trigger: origin })
  for (const input of ticket.inputs) {
    if (input.kind !== 'trigger') continue
    const trigger = triggerOf(input.triggerId)
    if (trigger) candidates.push({ at: input.at, trigger })
  }
  return candidates
    .filter(item => person(item.trigger) && (since === undefined || item.at > since))
    .sort((left, right) => left.at < right.at ? -1 : left.at > right.at ? 1 : 0)
    .at(-1)?.trigger
}
