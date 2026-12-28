# 把外部来源接进来（个人聊天桥）

SuperAgent 的「来源」不是一个会话，而是一个插件：它把外面世界的一条消息归一化成 `Trigger` 交给 Engine，再把 Engine 的回复经自己的 `channel.send` 发出去。飞书就是这么做的，个人聊天桥照同一份契约写即可。

## 飞书是怎么做的

`src/sources/feishu.ts` 注册一个 kind，`feishu-loops.ts` 用 Lark SDK 的 WebSocket 长连接直接订阅飞书事件流，`feishu-read.ts` 补读线程上下文，收到消息就地归一化成 `Trigger`，调 `context.receive(trigger)`。

整条链上**没有 DSH 会话**：不经过任何 agent，所以一次请求只会发生一次模型调用（Router 判断要不要接单）和一次执行（Worker 干活）。回复经 `channel.send` 回到飞书原消息，也不复活会话。

## 为什么不用 DSH 会话中转

会话中转会同时发生两件事：

- 会话里的 agent 先按它自己的提示词把消息处理一遍 —— 模型调用 1。
- SuperAgent 的 `session` 来源再扫这条会话，把同一条消息变成 `Trigger` —— 模型调用 2。

两条路各自都会执行：会话做一次，工单的 Worker 再做一次。桥越像「一个人」，重复越明显。所以桥不该走会话，应该像飞书一样直接进 Engine。

## 桥插件的最小形态

`ctx.orchestrator` 是 SuperAgent 注册的 `SourceHost`，只暴露两件事：`sources.register(kind)` 和 `context(kind)`。桥插件实现一个 `SourceKind`，注册进去，然后自己决定消息从哪来。

```ts
import { z } from 'zod'
import type { Context } from '@deepseek-ai/cordis'
import type { SourceKind } from 'dsh-superagent-general'

export const inject = ['orchestrator']

const kind: SourceKind<{ token: string }> = {
  kind: 'wechat-bridge',
  title: { zh: '个人微信', en: 'WeChat (personal)' },
  description: { zh: '把个人微信的私聊当成来源。', en: 'Treats personal WeChat chats as a source.' },
  schema: z.object({ token: z.string().default('') }),
  fields: [{ key: 'token', label: { zh: '登录令牌', en: 'Login token' }, type: 'text', secret: true }],
  health: ['wechat-bridge'],
  // 整条会话都可观测：消息交给准入表判断，而不是只认同 @ 的那种。
  scope: () => ({ listened: true, observed: true }),
  channel: {
    allowed: (_address, config) => config.token.trim() !== '',
    // 出站：把回复发回微信。第三个参数是这个来源自己的配置。
    send: async (_host, message) => { await sendToWechat(message.channel.address.thread, message.text); return 'sent' },
    link: () => ({ url: '', label: { zh: '微信私聊', en: 'WeChat chat' } }),
  },
}

export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(kind), 'wechat-bridge: source kind')
  const context = ctx.orchestrator.context({ kind: 'wechat-bridge', health: ['wechat-bridge'] })

  // 微信 SDK 收到一条消息时：
  context.receive({
    id: messageId,
    source: 'wechat-bridge',
    threads: [{ source: 'wechat-bridge', id: chatId }],
    actor: { source: 'wechat-bridge', id: senderId },
    human: true,
    at: new Date().toISOString(),
    text,
    channel: { source: 'wechat-bridge', thread: chatId, address: { thread: chatId } },
    meta: { chatId },
  })
}
```

## 几处容易踩的

- `context.receive` 同步进 Engine，并且会顺手踢一次 pass；不要自己再调度。
- 上准入名单：`settings.policy.sources['wechat-bridge'].allowed` 里要列上发送者，否则消息进来了也开不了单。
- `scope()` 决定「没被 @ 的消息算不算可观测」。桥没有 @ 这个概念，返回 `observed: true`，否则 `auto` 模式下消息会被判 `no_mention` 丢掉。
- 出站不要回灌自己的入站口，否则一次回复会变成新的一条需求。`channel.send` 只发不回调。
- 桥自己的会话上下文靠 `threadContext` 补，不补也能跑，只是评估时看不到前文。
- `channel.link(address)` 的 `ChannelLink` 除 `url` / `label`（可选 `triggerId`）外还可带 `sessionId`：DSH 会话来源用它把面板的「去…回答」按钮接到 `openSession`；`url` 为空又没有 `sessionId` 时面板不渲染链接，别造空链接。
