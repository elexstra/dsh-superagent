/**
 * Human-authored message detection shared by the Session Source and the front-hall attention binding.
 * The rules are the Session Source's: a bridge's own kind must count as a person unless it is an injection, and
 * content prefixes guard against hosts that changed or omitted the source kind/form.
 */
/**
 * 判断一条 `user/message` 是不是人说的话。
 *
 * 这个字段的实际取值（2026-11-12 从会话事件里数出来的）：
 * `user`（人打的字）、`agent-instructions`（AGENTS.md 注入）、`runtime-context`（运行时上下文）、
 * `situation`（案头）、`worldbook`（世界书）、`inner-state`（内在状态）、`dsh-superagent`（本插件自己的回执）、
 * `schedule`（宿主定时任务的到期提醒）。
 *
 * 用黑名单而不是白名单：个人聊天桥把微信消息投进来时，`kind` 由桥自己定（`wechat`、`bridge` 之类），
 * 不在已知注入之列，就该被当成话，而不是要求桥去猜一个白名单里的名字。
 *
 * `context-rescue` 的折叠摘要也走 `user/message`，`source.kind` 是 `context-rescue`。2026-11-13 实测：
 * 两条这样的摘要被当成用户需求收进工单，worker 回「又是会话折叠摘要，不是新指令」。所以 kind 之外
 * 再按内容特征挡一道——kind 名是别人的实现细节，措辞变了这道还能挡。
 *
 * 2026-12-05 加 `schedule`：宿主把到期提醒以 `user/message` 投进目标会话，正文首行是
 * `[SCHEDULE REMINDER BATCH]`（批次）或 `[SCHEDULE REMINDER]`（单次）。这条提醒的执行体就是被投递的
 * 那个会话（`maa-driver/docs/定时任务.md` §谁执行日常 的单一口径），它再进 Router 就成了第二路执行体：
 * 2026-12-05 20:00 那档，日常会话按提醒起了 `maa.py`（20:20:16，pid 5396），Router 又从同一条提醒
 * 开局出工单、worker 也起了 `maa.py`（20:18:12，pid 25568），20:20:19 撞在 `state/run.lock` 上。
 * 会话自己跑完之后的回复仍照常进 Router（同一轮有人的话就并进那条 Trigger；只被通知唤醒、没有人的话
 * 才走 `triggerOf(..., true)` 的 `agent_reply`），不经这里，清单派单与 `*:store` 特例都挂在那条回复上，不受影响。
 */
const INJECTED = new Set([
    'agent-instructions', 'runtime-context', 'situation', 'worldbook', 'inner-state', 'dsh-superagent',
    'context-rescue', 'schedule', 'tool-jobs', 'subagent-settled',
    'ptc-mode', 'memory-tdai', 'web-passive', 'loop-guard', 'story-state',
    'time-context', 'skill-catalog', 'model-selection', 'system-reminder',
    'working-directory', 'working-context', 'tool-catalog', 'plan-mode',
    'tool-goal', 'synthetic', 'dsh-session-title-llm', 'repeat-tool-reminder',
    'tmux-context', 'user-approval',
])

/**
 * 宿主与插件注入上下文快照/指令/目录/转达消息/完成通知时在 `source.form` 上挂这几类标记（实查 `memory-tdai`、
 * `worldbook`、`web-passive`、`loop-guard`、`inner-state`、`runtime-context`、`agent-instructions`、
 * `dsh-superagent`、`tool-jobs`、`subagent-settled`）。真人打字与聊天桥消息不挂这些 form，用它挡住未来新增插件的注入。
 *
 * 2026-12-20：`notice` 漏在这里，`tool-jobs` 的作业完成与 `subagent-settled` 的子代理结束回执被拼成人的请求：
 * 主语音 `session-fb51a2e3` 2026-12-18T03:12:55Z 的 trigger `e21e5259` 正文就以「用户消息：background job …」开头；
 * 监督会话的历史里这类触发器一共 19 条。一次派发的真实请求之外又对完成回执评估一张候选卡，正是重复单与重复通知的入口。
 */
const INJECTED_FORMS = new Set(['snapshot', 'catalog', 'instructions', 'relay', 'notice'])

/** 内容前缀兜底：防宿主或插件改了 `source.kind` 或未填 `form` 时把系统/记忆注入当成人说的话拼进 Trigger。 */
const INJECTED_PREFIXES = [
    '以下内容替代了本会话更早的一段历史',
    '[SCHEDULE REMINDER',
    '<system-reminder>',
    '（以下记忆',
    'Time sampled while preparing',
    'Current runtime context',
    '[model changed:',
    // 完成通知若被插件改了 kind 或漏了 form，仍按正文首行挡掉（实查 tool-jobs / subagent-settled 的两种开头）。
    'background job ',
    'Background subagent ',
]

export function userAuthored(message: { source?: { kind?: string; form?: string }; content?: unknown }): boolean {
    const kind = message.source?.kind
    const form = message.source?.form
    if (form && INJECTED_FORMS.has(form)) return false
    if (kind && (INJECTED.has(kind) || kind.endsWith('-working-context') || kind.endsWith('-tool-catalog'))) return false
    const text = textOf(message.content)
    return !INJECTED_PREFIXES.some(prefix => text.startsWith(prefix))
}

/** DSH 的 `user/message` 内容是多段结构，只取正文段（`type: 'text'`）：推理块、工具调用块等过程内容不进 trigger。 */
export function textOf(content: unknown): string {
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) return ''
    return content
        .map(part => (part && typeof part === 'object' && (part as { type?: unknown }).type === 'text'
            && typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text : ''))
        .join('')
        .trim()
}

/**
 * turn/end 的结束原因是否表示这一轮没有最终回复：`blocked`、`aborted`、`error`。
 * 宿主内建 DSH 的 TurnEndReasonMap 是 completed/aborted/blocked/error/max-tokens/interrupted/forked；
 * 前三种没有可交付的答复，其余保留已记下的 assistant 文本。Session Source 与 Runtime 的 attention 回复绑定共用这一判据。
 */
export function endedWithoutReply(reason: unknown): boolean {
    const kind = typeof reason === 'string' ? reason : (reason as { kind?: unknown } | undefined)?.kind
    return typeof kind === 'string' && ['blocked', 'aborted', 'error'].includes(kind)
}

/**
 * 把 agent 回复里的 markdown 标记剥成纯文本（Session Source 的 agent_reply 与 Runtime 晚绑定都用同一种文本）。
 * 只剥标记、不动文字——工单编号、路径、报错原文照录。
 */
export function plain(text: string): string {
    return text
        .replace(/`{1,3}([^`]*)`{1,3}/g, '$1')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/__([^_]+)__/g, '$1')
        .replace(/^#{1,6}\s+/gm, '')
        .replace(/^>\s?/gm, '')
        .replace(/^\s*[-*+]\s+/gm, '')
        .replace(/\|/g, ' ')
        .trim()
}
