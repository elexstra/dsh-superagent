/**
 * Session Source: turns a DSH Session into a SuperAgent source.
 *
 * 上游的两个来源（飞书、GitHub）都是「外面有人说话 → 归一化成 Trigger → Router 开单 →
 * Executor 起 worker → Outbox 把结果投回那个来源」。这里把「外面」换成 DSH 自己的一个
 * Session——交流层。于是同一条链不用改：交流层说一句，Router 开单，worker 干完，Outbox
 * 把结果投回交流层。
 *
 * 两处与上游不同：
 * 1. 投递走 `AgentDelivery` 而不是 CLI。幂等键、跨重启去重、来源标成 `dsh-superagent`
 *    这三件事它已经做好了，不用重写。
 * 2. 回来的消息要过滤掉 `dsh-superagent` 自己的来源，否则 Router 投回去的那条会被当成
 *    新的一次「有人说话」，形成自激循环。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { AgentDelivery } from '../app/delivery.ts'
import type { ChannelRef, OutboundMessage, Trigger } from '../core/index.ts'
import { KV } from '../kv.ts'
import { endedWithoutReply, plain, textOf, userAuthored } from '../infra/session-message.ts'
import { AllowedSchema, noticeLead } from '../policy.ts'
import { sourceContext, sourceRunner } from './host.ts'
import type { Localized, SourceKind } from './kind.ts'

export { userAuthored }

export const inject = ['orchestrator', 'agents', 'sessionPersistence']

/**
 * 一个被监听会话的读游标：下一个要读的事件 seq，以及写下它的时间。
 *
 * 只在 `turn/end` 处理完之后推进，所以重载总是从轮次边界续读：半轮的 user 消息与 assistant 回复
 * 会被整轮重放，而 Trigger id 的既有去重（`src/core/intake.ts` 的 `receive`）不会让同一轮出第二张单。
 * 首次安装没有游标时把游标定在当前末尾，不回放旧对话。
 */
export interface SessionCursor { seq: number; at: string }

/** 回扫每批读的事件数：后端按连续切片返回。 */
const BACKFILL_BATCH = 256

/** 会话来源处理的一件事：会话事件本体，`seq` 是它在会话日志里的序号（测试夹具里可以没有）。 */
type SessionEventLike = { type?: string; data?: unknown; seq?: number }

/**
 * 一行的 owner 会话标记。面板的 rows 列只有文本输入（`settings-kit.tsx:211` 的 `<Input>`），编辑出来的永远是字符串，
 * 新增一行时那一格还是空串（同文件 `:189` 的 `blank`）；直接写 `z.boolean()` 会让整份来源配置校验失败，`resolve()`
 * 随即回落到默认值并停用这个来源（`registry.ts:141`）。所以字符串按真值读，缺省仍是 `false`。
 */
const OwnerFlag = z.preprocess(value => typeof value === 'string' ? value.trim().toLowerCase() === 'true' : value,
    z.boolean().default(false))

/** 一个实例 = 一个被当作来源的 Session。未填写时留空，runner 比对会话 id 时自然跳过。 */
const Config = z.object({
    /**
     * 来源列表：每项是 DSH 会话 UUID 或 JSON 文件路径，混在同一个「新增」列表里。
     * UUID 的会话消息进 Router；文件路径每 30 秒读一次，内容变化就作为推断候选送进 Router。
     */
    sessionIds: z.array(z.object({ id: z.string(), owner: OwnerFlag }).strict()).default([])
        .describe('DSH 会话 ID 或 JSON 文件路径，可混合添加。标记 owner 的会话视为 owner 所在会话，它的 agent 回复按人待。'),
    /** 回复集中投递的会话：留空时回触发会话；填了就把所有回复都集中到这一个会话（多会话监控时用）。 */
    replySessionId: z.string().default('').describe('回复集中投递的会话 ID；留空回触发会话。'),
    /**
     * 会话派发提醒的指定收件会话。
     *
     * 派发链路（「会话派发 · 有轮次需要看一眼」这类提醒）原按「最近说话 → 参谋台 → 其余根会话」挑收件人，可能落到不该接收提醒的会话。
     * 填了这个字段，派发插件优先投它；同时写进 `~/.dsh/superagent-general/dispatch-target.json`
     * 供 `dsh-session-dispatch` 读取。reminder 文件链路也优先投它，留空时回 replySessionId。
     */
    dispatchSessionId: z.string().default('').describe('派发/提醒的指定收件会话 ID；留空按原规则。'),
    /**
     * 只有 `direct` 才算「对着 agent 说」；默认交给策略判定。
     * 会话里没有「@」这回事，所以 `scope()` 声明整条会话都可观测，
     * 让准入表能按 `listedUnaddressed` 把消息接成推断的候选。
     */
    addressed: z.enum(['auto', 'direct']).default('auto'),
    /**
     * 会话里 agent 自己说的话也并进去。
     *
     * 为什么必须有：需求常常是「用户开个头、agent 把对象补齐」两半——
     * 「自主程序这事儿要早点落实」加「有现成的闸门和回执放着」，单看前半句只是表态，
     * 合起来才是「闸门和回执还没落地」。只收用户消息时，Router 拿到的是残句，
     * 只能判「目标不明确」而忽略掉。
     * 2026-12-06 起不是另送一条，而是与这一轮人的话合成一条 Trigger（`turnText`）：
     * 同一轮只评估一次。只有没有人说话、只被通知唤醒的轮次，回复才按 `agent_reply`
     * 单独成为候选（强度按 `policy.ts` 的 `machineGate` 走 explicit 分支，2026-11-13 用户决定）。
     */
    replies: z.boolean().default(true).describe('把会话里 agent 的回复并入同一轮用户消息一起送进 Router。'),
    /**
     * 投进会话的形态。
     *
     * 默认 `notice`：Router 的话不是人说的，写进历史就够了，不必把会话从一轮对话里叫醒。
     * 叫醒的代价是角色会话会顺着这条系统消息开口——卷宗、回执、工单编号一进 user 槽位，
     * 模型就按「有人在跟我说话」接盘，声线当场漂走（2026-11-14 的分界点排查）。
     * 要恢复「当作下一条用户消息」的老行为，把它设成 `message`。
     */
    delivery: z.enum(['notice', 'message']).default('notice').describe('历史字段：投递形态已统一为显性消息并唤醒，此值仅保留以兼容存量配置，不再影响行为。'),
})

type Config = z.infer<typeof Config>

/**
 * 把会话里的一条消息（或一轮对话的两半）归一化成 Trigger。`channel` 决定回执去哪：默认回到这条会话，也可以改道到微信。
 *
 * 人的一轮只有一条 Trigger：`turnText` 已把人的话与这一轮助手的最后一条回复排在一起（2026-12-06）。
 * `id` 取本轮第一条人消息的 id，`actor` 为 `user`、`human: true`，`addressed` 按配置。
 *
 * 只被通知唤醒、没有用户消息的轮次，回复仍走 `fromAgent` 这条「无发送者」路（`actor.id` 为空、`human: false`）。
 * `machineGate` 看到 `meta.agent_reply` 就按明确请求准入（2026-11-13 用户决定）；其余无发送者的来源事件
 * 才只给推断候选，成不了明确请求或停止。它不带 `agent` 这个 id，是因为那样会被当成
 * 外部机器人名单里的一员，而这条会话的 agent 不是外部发送者，只是这条来源自己的回声。
 *
 * `owner`（2026-12-13）：这条回复出自被标成 owner 的那个会话（配置里 `sessionIds[].owner`）。它不是人类用户，但按 owner 身份对待——
 * 借 `Trigger.owner` 让核心按人待（`person`）。只有 `agent_reply` 这一支传它：人在 owner 标记的窗口里打字时说话的是人，
 * 那一条本来就是 `human: true`，标成 owner 会把这个区别抹掉。
 */
function triggerOf(sessionId: string, messageId: string, text: string, direct: boolean, channel?: ChannelRef, fromAgent = false,
    notice?: string, owner = false): Trigger {
    const meta = fromAgent ? { sessionId, agent_reply: true, ...notice ? { noticeText: notice } : {} } : { sessionId }
    return {
        id: messageId,
        source: 'session',
        threads: [{ source: 'session', id: sessionId }],
        actor: { source: 'session', id: fromAgent ? '' : 'user' },
        human: !fromAgent,
        ...owner ? { owner: true as const } : {},
        ...direct ? { addressed: 'direct' as const } : {},
        at: new Date().toISOString(),
        // agent 回复先剥掉 markdown 标记再进 Router，免得排版符号干扰评估判据（见 plain()）。
        text: fromAgent ? plain(text) : text,
        channel: channel ?? { source: 'session', thread: sessionId, address: { sessionId } },
        meta,
    }
}

/**
 * 一轮对话的两半：人的话在前、这一轮助手的最后一条回复在后。两半都照录原文，只加可见分节。
 * 同一轮里人多说几句按到达顺序以空行相接；没有回复时只留人那半，不留空的「助手回复：」。
 * 分节是给评估模型看清谁说了什么，不是改写原话。
 */
function turnText(human: readonly { text: string }[], reply?: string): string {
    const said = human.map(message => message.text).join('\n\n')
    return reply === undefined ? said : `用户消息：\n${said}\n\n助手回复：\n${reply}`
}

/**
 * 把来源列表分流：UUID 归会话，其余归文件，并算出被标成 owner 的会话。
 *
 * `owners` 只收会话 UUID 上标了 `owner` 的那些（文件类条目不进），它决定这支来源的 agent 回复该不该按人待
 * （见 `triggerOf` 的 `owner` 参数与 `core/model.ts` 的 `person`）。
 */
function watched(config: Config): { sessions: string[]; files: string[]; owners: Set<string> } {
    const sessions: string[] = []
    const files: string[] = []
    const owners = new Set<string>()
    for (const entry of config.sessionIds) {
        const value = entry.id.trim()
        if (!value) continue
        if (/^(session-)?[0-9a-f-]{36}$/.test(value)) {
            sessions.push(value)
            if (entry.owner) owners.add(value)
        } else files.push(value)
    }
    return { sessions: [...new Set(sessions)], files: [...new Set(files)], owners }
}

/** 回复投递的 channel：配置了 `replySessionId` 就集中到它，否则回触发会话。 */
function replyChannel(config: Config, sessionId: string): { source: string; thread: string; address: Record<string, string> } {
    const target = config.replySessionId || sessionId
    return { source: 'session', thread: target, address: { sessionId: target } }
}

/**
 * reminder 文件的投递 channel：优先显式指定的「派发会话」，其次「回复集中到」。
 *
 * reminder 与派发提醒要能指定收件会话，不再按最近说话随机落。
 * 两处都留空时退回空地址——文件类 reminder 没有会话地址，按永久失败落终态（与旧行为一致）。
 */
function reminderChannel(config: Config): { source: string; thread: string; address: Record<string, string> } {
    const target = config.dispatchSessionId || config.replySessionId || ''
    return { source: 'session', thread: target, address: { sessionId: target } }
}

/** 把 reminder 文件的内容归一成一条推断候选 Trigger：没有会话发送者，回执地址为空（不投递）。 */
function reminderTrigger(id: string, text: string, channel?: { source: string; thread: string; address: Record<string, string> }): Trigger {
    return {
        id,
        source: 'session',
        threads: [{ source: 'session', id: 'agi-papers-reminder' }],
        actor: { source: 'session', id: '' },
        human: false,
        at: new Date().toISOString(),
        text,
        channel: channel ?? { source: 'session', thread: 'agi-papers-reminder', address: {} },
        meta: { reminder: true },
    }
}

/**
 * 任务执行内部回执（作业结束、子代理收工等）会把空闲会话叫醒、让它续写一轮；这一轮只有助手回话，没有人的话。
 * 它不是新的需求入口：`userAuthored` 已挡住把它拼进人的半段，这里再让 `turn/end` 不要把这类纯回执唤醒的回复
 * 当成 `agent_reply` 候选（2026-12-20：否则每次派发起的后台作业结束，都会再生成一张候选卡/第二张单）。
 * `dsh-superagent` 的 relay 是审查层要人看的消息，不走这里；定时提醒等其它唤醒也保留原有 `agent_reply` 判法。
 */
function internalCompletionNotice(message: { source?: { kind?: string; form?: string }; content?: unknown }): boolean {
    const kind = message.source?.kind
    if (kind === 'dsh-superagent') return false
    if (message.source?.form === 'notice' || kind === 'tool-jobs' || kind === 'subagent-settled' || kind === 'model-selection') return true
    const text = textOf(message.content)
    return text.startsWith('background job ') || text.startsWith('Background subagent ')
}

/**
 * 把 `session/event` 的 `data` 归一成消息体。
 *
 * `user/message` 的 data 就是消息体；`assistant/message` 的 data 是 `{ turn, step, message }`，
 * 消息体在 `data.message` 里（2026-11-13 从会话事件里核出来的形状）。取错层级会让 `id` 为空，
 * agent 回复在 `if (!id) return` 处被整批丢掉，`agent_reply` 永远进不了 Router。
 */
export function messageOf(event: { type?: string; data?: unknown }): { id?: string; content?: unknown; source?: { kind?: string; form?: string } } {
    const fromAgent = event.type === 'assistant/message'
    const data = event.data as { message?: unknown } | undefined
    return ((fromAgent ? data?.message : data) ?? {}) as {
        id?: string
        content?: unknown
        source?: { kind?: string; form?: string }
    }
}

/**
 * Router 投进会话的消息带的首行引导语。
 *
 * 引导语从 settings（主通道，热更新后每次读取即生效）读取；未配置时回退到 env，再回退到中性默认值。
 * 只改引导语不改正文——正文里的工单编号、路径、报错原文都是要照录的事实。
 */

/**
 * 投进会话的正文：首行是引导语，说明这不是会话里人的原话。
 *
 * 为什么引导语要进正文：`source.form` 与 `summary` 是元数据，模型看不到——它看到的仍是
 * 一条 `role:'user'` 的消息，与人直接输入的文字同形。回执若以工程口吻落在 user 槽位，
 * 可能被当成人的台词接住。正文首行是模型唯一可见分界（DSH 的 API 只有 user/model 两种角色，改不了角色）。
 *
 * 只加引导语，不改正文：工单编号、路径、报错原文都是要照录的事实。
 *
 * @param text - 回执原文
 * @returns 带引导语的正文
 */
export function noticeText(text: string): string {
    return `${noticeLead()}\n${text}`
}

/**
 * 一条 Outbox 消息投进会话的形态。
 *
 * **既定决策：一律显性 message 并唤醒。** 三类消息——工单创建（`acknowledgement`）、
 * 工单完成（`notice`）、需要决策（`reply`）——都走 `queue`，当作下一条用户消息投进去，会话被叫醒。
 * 不再有「注入、不唤醒」的静默分支：静默意味着会话要等自己下一轮才看见工单进展，而人在这头
 * 等着答复。分界仍由 `noticeText` 无条件加，唤醒不等于让它把回执当成人直接说的话。
 *
 * `delivery` 配置保留、不再影响投递形态：历史值 `message` 本来就是唤醒，行为不变；历史值 `notice`
 * 也不再降级、不报错，按同一规则走唤醒。删掉配置字段会让存量配置解析失败，所以只改行为。
 *
 * @param kind - Outbox 消息的用途（仅用于文档与调用方对照，不再决定形态）
 * @param delivery - 来源配置里的历史形态值，保留以兼容存量配置
 */
export function deliveryMode(_kind: OutboundMessage['kind'], _delivery: Config['delivery'] | undefined): 'queue' {
    return 'queue'
}

export function apply(ctx: Context): void {
    // 每个 kind 一个 delivery 实例。Sessions 内部那个是私有的，而且目标是主 Session；
    // 这里的目标是交流层，另起一个更干净。多一份 `session/event` 订阅没有副作用——
    // 它只是把见过的 message id 记进自己的集合，幂等。
    const delivery = new AgentDelivery(ctx)

    const kind: SourceKind<Config> = {
        kind: 'session',
        title: { zh: 'DSH 会话', en: 'DSH session' },
        description: {
            zh: '把本机的一个 DSH 会话当作来源：它说的话进 Router，Router 的答复投回它。',
            en: 'Treats a DSH Session on this machine as a source: what it says enters the Router, and replies go back to it.',
        },
        schema: Config,
        fields: [{
            key: 'sessionIds',
            label: { zh: '会话或文件', en: 'Sessions or files' },
            hint: { zh: '每行一个：DSH 会话 UUID 或 JSON 文件路径；会话消息与文件内容都会进 Router。', en: 'One per row: a DSH Session UUID or a JSON file path; session messages and file contents both enter the Router.' },
            type: 'rows',
            columns: [
                { key: 'id', label: { zh: 'ID 或路径', en: 'ID or path' }, type: 'text' },
                { key: 'owner', label: { zh: 'owner 会话', en: "Owner's session" }, type: 'text', optional: true },
            ],
        }, {
            key: 'replySessionId',
            label: { zh: '回复集中到', en: 'Reply to' },
            hint: { zh: '可选：所有回复都投到这个会话；留空时回触发会话。多会话监控时填一个固定会话。', en: 'Optional: every reply goes to this Session; empty replies to the triggering one. Set it when watching several Sessions.' },
            type: 'text',
        }, {
            key: 'dispatchSessionId',
            label: { zh: '派发会话', en: 'Dispatch session' },
            hint: {
                zh: '可选：会话派发提醒（如「会话派发 · 有轮次需要看一眼」）与 reminder 文件提醒都投到这个会话；留空时 reminder 回「回复集中到」，派发按最近说话规则。',
                en: 'Optional: dispatch reminders (such as "会话派发 · 有轮次需要看一眼") and reminder-file notices go to this Session; empty falls back to Reply to, and dispatch picks by recent speaker.',
            },
            type: 'text',
        }, {
            key: 'addressed',
            label: { zh: '算作直接对话', en: 'Count as direct address' },
            hint: { zh: '开启后每条消息都算「对着 agent 说」，不依赖策略判定。', en: 'When on, every message counts as addressed to the agent.' },
            type: 'select',
            advanced: true,
            options: [
                { value: 'auto', label: { zh: '由策略判定', en: 'Decided by policy' } },
                { value: 'direct', label: { zh: '一律算直接对话', en: 'Always direct' } },
            ],
        }, {
            key: 'replies',
            label: { zh: '接收 agent 回复', en: 'Receive agent replies' },
            hint: {
                zh: '把会话里 agent 的回复并进这一轮的用户消息，作为同一条输入送进 Router；只有没有人说话、只被通知唤醒的轮次，回复才单独成为候选。',
                en: 'Merges the agent replies of this Session into the same input as the turn\'s user messages; only a turn with no user message starts a reply-only candidate.',
            },
            type: 'switch',
            advanced: true,
        }, {
            key: 'delivery',
            label: { zh: '投进会话的形态', en: 'Delivery into the Session' },
            hint: {
                zh: '已统一：三类消息（工单创建、工单完成、需要决策）都当作下一条用户消息投进去并唤醒会话，正文仍带首行分界。此字段仅保留兼容，改它不再影响投递形态。',
                en: 'Unified: all three kinds (ticket created, ticket completed, decision needed) are queued as the next user message and wake the Session; the body keeps its first-line boundary. This field is kept for compatibility and no longer changes delivery.',
            },
            type: 'select',
            advanced: true,
            options: [
                { value: 'notice', label: { zh: '历史值 notice（行为同 message）', en: 'Legacy notice (same as message)' } },
                { value: 'message', label: { zh: '消息（唤醒）', en: 'Message (wakes)' } },
            ],
        }],
        // 会话来源监听的就是整条会话：没有「@」的收窄条件，所有用户消息都算可观测，
        // 交给准入表（`listedUnaddressed` 默认 `inferred`）和评估判断是不是需求。
        scope() {
            return { listened: true, observed: true }
        },
        // 人的一轮本身就是一条 Trigger（正文含两半），不需要再指回被回复的消息；`repliesTo` 只留给
        // 飞书这类「回复消息单独一条」的来源。
        health: ['session-delivery'],
        // 准入名单：会话来源的发送者恒为 `user`（见 triggerOf），名单里列上它，这条会话的请求才算被允许发起工作。
        policy: {
            unnamed: { person: { zh: '会话用户', en: 'Session user' }, bot: { zh: '会话里的机器人', en: 'Bot in the session' } },
            schema: z.object({
                allowed: z.array(AllowedSchema).refine(entries => new Set(entries.map(entry => entry.id)).size === entries.length, 'Duplicate senders').default([]),
            }).strict(),
            fields: [{
                key: 'allowed', type: 'rows', label: { zh: '能发起工作的会话发送者', en: 'Session senders who may originate work' },
                hint: {
                    zh: 'DSH 会话来源的发送者固定叫 `user`：把 `user` 列进名单，这条会话的请求才会成为工单。',
                    en: "The Session Source always names its sender `user`; list `user` so this Session's requests can become tickets.",
                },
                columns: [
                    { key: 'id', type: 'text', label: { zh: '发送者', en: 'Sender' }, pattern: '[^\\s]+' },
                    { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true },
                ],
            }],
            explicit: {
                zh: '名单里的 `user` 在会话里说话；`addressed` 选「一律算直接对话」时每条都算明确的请求，选「由策略判定」时交给准入表。有用户消息的一轮已把人的话与助手回复合成同一条 Trigger，走同一行规则；只有没有人说话、只被通知唤醒的轮次，回复才以无发送者的 `agent_reply` 按明确请求准入（2026-11-13 用户决定）；superagent 自己投回的回执由来源过滤掉。标记为 owner 的会话里 agent 的回复按人待（能授权、能就恢复、能被回执），未标记的 agent 回复仍只按 `agent_reply` 准入。',
                en: "The listed `user` speaks in the Session; with `addressed` set to always-direct every message is an explicit request, otherwise the admission table decides. A turn with user messages carries the reply in that same Trigger and follows the same row; only a turn with no user message, woken by a notice, reaches the gate as a senderless `agent_reply`, which it admits as an explicit request (the user's decision of 2026-11-13). In a Session marked as the owner's, the agent's reply counts as a person's — it can authorize, resume a ticket, and be acknowledged — while an unmarked reply stays admitted as an `agent_reply` only. The superagent's own notices back into the Session are filtered out by the Source.",
            },
        },
        channel: {
            async send(_host, message, config): Promise<'sent' | 'gone'> {
                const sessionId = message.channel.address.sessionId
                // 文件类 reminder 没有会话地址：没有可投递的目标，按永久失败落终态。
                if (!sessionId) return 'gone'
                const agent: Agent | undefined = ctx.agents.get(sessionId as SessionId)
                // 目标会话已经不在（被归档、被删、重启后没恢复）——这是永久失败，
                // 返回 'gone' 让 receipt 落终态，不然会一直重试。
                if (!agent) return 'gone'
                const mode = deliveryMode(message.kind, config?.delivery as Config['delivery'] | undefined)
                // 引导语与正文一起进会话：正文里的工单编号、路径、报错原文照录。正文首行是模型唯一可见分界。
                const text = noticeText(message.text)
                await delivery.send(agent, message.id, text, mode, new AbortController().signal)
                return 'sent'
            },
            // 会话没有浏览器地址。给一个空 url：`link()` 的契约允许 url 为空
            // （`ChannelLink` 的注释：「`url` is empty when `links` lack the required deployment info」）。
            // 地址里有会话时给出 `sessionId`，面板据此用 `openSession` 打开会话；文件类 reminder 的地址为空，不给。
            link(address) {
                return { url: '', label: { zh: 'DSH 会话', en: 'DSH session' },
                    ...address.sessionId ? { sessionId: address.sessionId } : {} }
            },
        },
    }

    ctx.effect(() => ctx.orchestrator.sources.register(kind), 'session: source kind')

    // runner 的 abort 接两条线：插件卸载（`ctx.effect` 的 disposer）与 runtime 停止（`lifetime`）；接法见 host.ts。
    ctx.effect(() => sourceRunner(ctx.orchestrator, signal => runSession(ctx, sourceContext(ctx.orchestrator, kind), kind, signal)), 'session: source runner')
}

/**
 * 订阅 `session/event`，把配置里那个会话的用户消息喂进 Engine。
 *
 * 只订一次、不轮询：配置每次事件现读，所以改配置立刻生效，不用重启插件。
 * 上游 `runFeishu` 用轮询是因为飞书那边没有推送；这里本来就有事件流。
 */
async function runSession(
    ctx: Context,
    context: ReturnType<typeof sourceContext>,
    kind: SourceKind<Config>,
    signal: AbortSignal,
): Promise<void> {
    // 等 setup 解析完再开始收：和上游一致的次序，`configured()` 之前收进来的 Trigger
    // 会堆在一个还没准备好的 Engine 前面。
    await context.ready.catch(() => undefined)
    if (signal.aborted) return

    // 一轮人说过的消息（按到达顺序）：turn/end 时与这一轮助手的最后一条回复合成一条 Trigger。
    const pendingUser = new Map<string, { id: string; text: string }[]>()
    // agent 回复只在 turn/end 时取本轮最后一条：中间步骤的文本是过程，不是需求，
    // 每个 step 都送会循环开单、拖慢工单进度（2026-11-13）。
    const lastAssistant = new Map<string, { id: string; text: string }>()
    // 每个会话最近一条 Router 通知：只被通知唤醒的轮次，回复常常只是「通过/拒绝/调整边界」这种表态，没有通知原文就不知道它在回应什么。
    const lastNotice = new Map<string, string>()
    // 本轮被工具/子代理收工回执叫醒的会话：它的助手续话不是 agent_reply 候选（见 internalCompletionNotice）。
    // 同一轮还收到 dsh-superagent 的 relay 或 schedule 提醒时以直接唤醒为准：那条要人（或日程）表态，回复仍要成为候选。
    const internalWake = new Set<string>()
    const directWake = new Set<string>()
    // 阶段二同轮防重（卷宗 §2.3、§四.4）：本回合调过交办爪的轮次，按会话记 turn。
    // `dragon_decide` / `dragon_command` 已经把交办结构化地送下去了，这一轮的纯文本不再进 Router，免得同一件事建出重复候选；
    // `dragon_inbox` 只是只读，不算。
    const contractTurns = new Map<string, Set<number>>()

    // 每条事件最多处理一次：回扫与实时监听会重叠，seq 单调，记下已处理到的最大 seq。
    const lastSeen = new Map<string, number>()
    const cursorOf = (sessionId: string) => context.state.get(KV.sessions.cursor(sessionId))
    /** 只前进不后退：回扫与实时处理交错时，晚到的旧 seq 不能把游标写回去。 */
    const advance = (sessionId: string, seq: number) => {
        const current = cursorOf(sessionId)
        if (current && current.seq >= seq) return
        context.state.set(KV.sessions.cursor(sessionId), { seq, at: new Date().toISOString() })
    }
    /**
     * 处理一条会话事件。正文与原监听回调逐行相同，只多了两道：
     * 已处理过的 seq 不再处理（回扫与实时会重叠），以及 turn/end 处理完后推进读游标。
     */
    const handle = (session: { id: string }, event: SessionEventLike): void => {
        if (signal.aborted) return
        const seq = typeof event.seq === 'number' ? event.seq : undefined
        if (seq !== undefined && (lastSeen.get(session.id) ?? -1) >= seq) return
        if (seq !== undefined) lastSeen.set(session.id, seq)
        const config = context.config<Config>(kind.kind)
        if (!config) return
        const watching = watched(config)
        if (!watching.sessions.includes(session.id)) return

        if (event.type === 'assistant/message') {
            if (config.replies === false) return
            const data = event.data as { turn?: number } | undefined
            const message = messageOf(event)
            // superagent 自己投回去的那条要挡掉，否则 Router 的答复会让交流层 agent 再回一句，又变成新的一条。
            if (message.source?.kind === 'dsh-superagent') return
            const id = message.id
            if (!id) return
            const text = textOf(message.content)
            if (text === '') return
            lastAssistant.set(`${session.id}:${data?.turn ?? 0}`, { id, text })
            return
        }
        if (event.type === 'turn/end') {
            const data = event.data as { turn?: number; reason?: unknown } | undefined
            const turn = data?.turn ?? 0
            const key = `${session.id}:${turn}`
            const cached = lastAssistant.get(key)
            lastAssistant.delete(key)
            const human = pendingUser.get(session.id) ?? []
            pendingUser.delete(session.id)
            const internalOnly = internalWake.delete(session.id)
            const relayed = directWake.delete(session.id)
            // 这一轮调过 dragon_decide / dragon_command：前厅已经结构化交办，纯文本只当台词，不再成为候选。
            const structured = (contractTurns.get(session.id)?.delete(turn) ?? false)
                && config.replySessionId !== '' && session.id === config.replySessionId
            // 一轮对话只送一条 Trigger：人的话在前，这一轮助手的最后一条回复在后。回复已进正文，
            // 不再单独送一条（2026-12-06）。blocked / aborted / error 的轮次没有最终回复。
            const reply = cached && !endedWithoutReply(data?.reason) ? cached.text : undefined
            try {
                if (!structured) {
                    if (human.length) {
                        // 人在 owner 标记的窗口里打字：说话的是人类用户，不是 owner 代理身份——这一支不传 `owner`。
                        const trigger = triggerOf(session.id, human[0]!.id, turnText(human, config.replies === false ? undefined : reply),
                            config.addressed === 'direct', replyChannel(config, session.id))
                        // 2026-12-31：前厅会话（replySessionId 非空且就是本会话）里人直接回话、本轮没调 dragon_decide /
                        // dragon_command 时，若全局恰好一张未结束工单挂着 attention，这句话就是那张工单在等人的回答：
                        // 确定性挂到该工单（它的 review 层收到 Input），不再先当 Eval 候选。0 张、≥2 张或非前厅会话仍走
                        // 原来的 receive → Eval。只解除「前厅人话回到工单」这一件，不恢复 2026-11-14 取消过的按 thread
                        // 订阅自动 fanout。structured 的回合同样保持跳过（见上面的 `if (!structured)`）。
                        const asking = config.replySessionId !== '' && session.id === config.replySessionId
                            ? context.tickets.open().filter(ticket => ticket.attention) : []
                        context.receive(trigger, asking.length === 1 ? asking[0]!.id : undefined)
                    } else if (cached && reply !== undefined && !(internalOnly && !relayed)) {
                        // 只被通知唤醒、没有说话的一轮：回复仍按既有 `agent_reply` 成为候选；owner 会话里的这条回复才按人待。
                        // 工具/子代理收工回执唤醒的续话不在此列：那只是同一次派发的收尾，不是新的一轮需求。
                        context.receive(triggerOf(session.id, cached.id, cached.text, config.addressed === 'direct', replyChannel(config, session.id), true, lastNotice.get(session.id),
                            watching.owners.has(session.id)))
                    }
                }
            } catch (error) {
                context.report('session-delivery', { state: 'error', detail: `接收失败：${String(error)}` })
            }
            // 这一轮处理完（不抛）才推进游标：重载从轮次边界续读，半轮不会被只读一半。
            if (seq !== undefined) advance(session.id, seq + 1)
            return
        }
        // 交办爪的调用记在回合上：turn/end 据此跳过同一轮纯文本的重复评估。
        if (event.type === 'tool/call') {
            const data = event.data as { name?: string; turn?: number } | undefined
            if (data?.name === 'dragon_decide' || data?.name === 'dragon_command') {
                const turn = data.turn ?? 0
                const turns = contractTurns.get(session.id) ?? new Set<number>()
                turns.add(turn)
                contractTurns.set(session.id, turns)
            }
            return
        }
        if (event.type !== 'user/message') return
        const message = messageOf(event)
        // 通知不是需求：记下原文，让紧随其后的 agent 回复能带上「它在回应什么」，但不进 Router 成候选。
        if (message.source?.kind === 'dsh-superagent') {
            const notice = textOf(message.content)
            if (notice !== '') lastNotice.set(session.id, notice)
            // 审查层的 relay 是给人看的，随后 owner 的表态仍要作为 agent_reply 候选；与工具回执同轮时以它为准。
            directWake.add(session.id)
            return
        }
        // 工具/子代理的执行回执会叫醒会话续话，但续话只是同一次派发的收尾：记下它，turn/end 不把纯续话当成新候选。
        if (internalCompletionNotice(message)) {
            internalWake.add(session.id)
            return
        }
        // 用户消息要过注入过滤。定时提醒虽不算人的话，仍会叫醒目标会话执行日常；它的续话照旧按 agent_reply 交差。
        if (!userAuthored(message)) {
            if (message.source?.kind === 'schedule') directWake.add(session.id)
            return
        }
        const id = message.id
        if (!id) return
        const text = textOf(message.content)
        if (text === '') return
        // 人的话先攒着，turn/end 时与回复合成一条；早送一次、回复再送一次就是两道评估。
        const human = pendingUser.get(session.id)
        if (human) human.push({ id, text })
        else pendingUser.set(session.id, [{ id, text }])
    }

    // 回扫期间到达的实时事件先按到达顺序缓存：否则实时事件会抢在历史前面，游标一跳就把中间的事件当成旧的丢掉。
    let backfilling = true
    const buffered: [{ id: string }, SessionEventLike][] = []
    const dispose = ctx.on('session/event', (session: Session, event: SessionEventLike) => {
        if (signal.aborted) return
        if (backfilling) { buffered.push([session, event]); return }
        handle(session, event)
    })
    signal.addEventListener('abort', () => dispose(), { once: true })

    // 先按持久化游标补上重载空窗里落盘的历史，再从游标处接实时事件；读不到历史就记一条健康错误、实时照常（降级）。
    await backfill(ctx, context, kind, signal, handle)
    backfilling = false
    for (const [session, event] of buffered.splice(0)) handle(session, event)

    // 自动化任务（AGI 论文调研等）把 reminder 写进配置的文件；读它并作为推断候选送进 Router。
    // 轮询而不是 watch：文件可能被整文件替换，watch 在 Windows 上会丢事件。
    startReminderPolling(context, kind, signal)
}

/**
 * 按持久化游标回扫每个被监听会话已落盘的历史，把事件交给 `handle`。
 *
 * 首次安装（没有游标）只把游标定在当前末尾（`sessionEnd`），不回放旧对话：装插件不该把之前的
 * 对话重新变成候选。有游标时从它读起，一批一批交给处理函数；游标由 `handle` 在 turn/end 处理完后推进。
 * 读历史失败不静默：记一条健康错误，实时监听照常（降级）。
 */
async function backfill(
    ctx: Context,
    context: ReturnType<typeof sourceContext>,
    kind: SourceKind<Config>,
    signal: AbortSignal,
    handle: (session: { id: string }, event: SessionEventLike) => void,
): Promise<void> {
    const config = context.config<Config>(kind.kind)
    if (!config) return
    let persistence: SessionPersistence
    try { persistence = ctx.sessionPersistence } catch (error) {
        context.report('session-delivery', { state: 'error', detail: `读不到会话历史接口，只能实时监听：${String(error)}` })
        return
    }
    for (const sessionId of watched(config).sessions) {
        if (signal.aborted) return
        try {
            const stored = context.state.get(KV.sessions.cursor(sessionId))
            if (!stored) {
                // 安全的初始游标：当前末尾。历史一条都不处理，免得旧对话被当成新需求。
                const end = await sessionEnd(persistence, sessionId)
                // 读末尾期间实时事件可能已经推进了游标：只在还没有游标时写，不把它写回去。
                if (context.state.get(KV.sessions.cursor(sessionId)) === undefined) {
                    context.state.set(KV.sessions.cursor(sessionId), { seq: end, at: new Date().toISOString() })
                }
                continue
            }
            const handleLog = await persistence.open(sessionId as SessionId, 'read')
            try {
                let offset = stored.seq
                for (;;) {
                    if (signal.aborted) return
                    const { events } = await handleLog.read(offset, BACKFILL_BATCH)
                    if (!events.length) break
                    for (const event of events) handle({ id: sessionId }, event as SessionEventLike)
                    offset += events.length
                }
            } finally { await handleLog.close() }
        } catch (error) {
            context.report('session-delivery', { state: 'error', detail: `会话 ${sessionId} 回扫失败：${String(error)}` })
        }
    }
}

/**
 * 一个会话日志当前的末尾 seq：优先用 `stat` 报的事件条数；后端报不出就只读不处理地读到末尾
 * （存储契约保证事件从 0 连续编号，见 `SessionPersistence` 的注释）。
 */
async function sessionEnd(persistence: SessionPersistence, sessionId: string): Promise<number> {
    const snapshot = await persistence.stat(sessionId as SessionId)
    if (snapshot?.eventCount !== undefined) return snapshot.eventCount
    const handleLog = await persistence.open(sessionId as SessionId, 'read')
    try {
        let offset = 0
        for (;;) {
            const { events } = await handleLog.read(offset, BACKFILL_BATCH)
            if (!events.length) return offset
            offset += events.length
        }
    } finally { await handleLog.close() }
}

/**
 * 把「派发会话」写进 `<stateDir>/dispatch-target.json`，供 `dsh-session-dispatch` 读取。
 *
 * 为什么要落文件：派发插件与 superagent 是两个包，不能互相 require；文件是唯一稳定的接口，
 * 与本仓其它跨包交换（`staff-console.json`、`sessions-ledger.jsonl`）同一路数。
 * 与 reminder 轮询同一个 30 秒 tick（2026-11-17 参谋 build 指出：两个同频定时器没必要），
 * 内容没变就不重写，清空字段时删文件。
 */
function publishDispatchTarget(context: ReturnType<typeof sourceContext>, config: Config): void {
    const id = config.dispatchSessionId?.trim() ?? ''
    try {
        // `deployment` 在 setup 检查没通过时读取会抛（`Setup#deployment`），而这里跑在 30 秒定时器里：
        // 回调抛出去的异常没人接，直接是宿主的 fatal uncaught exception（2026-11-17 实测：GitHub Source
        // 的 cli 找不到时每 30 秒打死一次宿主）。读不到就跳过这一轮，旧文件留着不影响下一轮覆盖。
        const path = join(context.deployment.stateDir, 'dispatch-target.json')
        if (id === '') { rmSync(path, { force: true }); return }
        // 比较只看字段本身：`at` 每次都会变，拿整串比等于每次都重写（空转）。
        let existing: unknown
        try { existing = JSON.parse(readFileSync(path, 'utf8')) } catch { existing = undefined }
        if ((existing as { dispatchSessionId?: unknown } | undefined)?.dispatchSessionId === id) return
        const text = `${JSON.stringify({ dispatchSessionId: id, at: new Date().toISOString() }, null, 2)}\n`
        // 先写临时文件再改名：半截 JSON 会被派发侧当成 parse-error 退回原顺序，
        // 那一轮就投给了别人（参谋 build 2026-11-17 指出）。
        const tmp = `${path}.tmp`
        writeFileSync(tmp, text, 'utf8')
        renameSync(tmp, path)
    } catch { /* 写不出去只让派发读到旧值，不阻断 reminder 链路 */ }
}

/**
 * 轮询 reminder 文件：内容变化就把它归一成一条推断候选 Trigger 送进 Router。
 *
 * 推断候选（`human: false`、无发送者）不会单独成为明确请求或停止工单：主会话评估后决定要不要
 * 分派工单或上报主会话，与「用户说了一句」区分开。同一份内容只送一次，靠 `lastId` 去重。
 */
function startReminderPolling(
    context: ReturnType<typeof sourceContext>,
    kind: SourceKind<Config>,
    signal: AbortSignal,
): void {
    const seen = new Map<string, { text: string; id: string }>()
    const timer = setInterval(() => {
        if (signal.aborted) return
        const config = context.config<Config>(kind.kind)
        if (!config) return
        // 「派发会话」与 reminder 共用这一个 tick：两个同频定时器没有第二个用处。
        publishDispatchTarget(context, config)
        for (const file of watched(config).files) {
            let text: string
            try {
                text = readFileSync(file, 'utf8')
            } catch {
                continue
            }
            const before = seen.get(file)
            if (before?.text === text) continue
            let reminder: { date?: string; reportPath?: string; summary?: string }
            try {
                reminder = JSON.parse(text) as typeof reminder
            } catch {
                continue
            }
            const id = `reminder:${file}:${reminder.date ?? text.length}`
            seen.set(file, { text, id })
            if (before?.id === id) continue
            const body = `自动化任务提醒：${reminder.summary ?? text}${reminder.reportPath ? `（报告：${reminder.reportPath}）` : ''}`
            try {
                context.receive(reminderTrigger(id, body, reminderChannel(config)))
            } catch (error) {
                context.report('session-delivery', { state: 'error', detail: `reminder 接收失败：${String(error)}` })
            }
        }
    }, 30_000)
    signal.addEventListener('abort', () => clearInterval(timer), { once: true })
}
