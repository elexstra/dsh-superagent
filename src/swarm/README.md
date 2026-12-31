# swarm

工单内部「蜂群执行区」的纯领域内核：共享看板、宿主调度器与集中审批的数据结构。设计原文见
`state/superagent-swarm-sublayer-arch.md`（架构卷宗 §2），本模块是它的阶段一实现。

## 职责

- 负责：无锁事件流的投影与收敛、依赖 / 写域调度、停滞回收、交叉复核触发、熔断升级、
  审批包分级与未决队列。全部是纯 TypeScript：无 IO、无模型调用、确定性输出。
- 不负责：会话与工具注册、Store/KV 落盘、唤醒席位、把审批包递给交流层、读取配置。
  这些由宿主在阶段二 / 阶段三接线（`DshExecutor`、`Sessions`、`src/policy.ts`）。

## 公开接口

- `board.ts`：`SwarmEvent` 八类事件的形态、`before` / `orderEvents` 全序、`project` 投影、
  `settled` / `dependenciesMet` 结案与依赖判据、`SwarmBoard`（注入 `SwarmJournal` 的日志式看板）与 `BoardState` / `TaskView` 等只读视图。
- `scheduler.ts`：`SchedulerConfig`、`SchedulerState`、`SchedulerAction` 与纯状态机 `stepScheduler`；
  同一份看板的复核请求（交叉复核、看板死锁、空看板）按 `reviewRetryMs` 重问、最多 `reviewAttempts` 次，看板一变重新起算；
  `pathsOverlap` / `overlapsAny` 是写域互斥的唯一判据；`answerEscalation` / `dropEscalation` 是熔断审批包被
  答复（approved / rejected·revise）之后的状态迁移；`reanchorScheduler` 是重载 / 重启后的再起算（见下）。
- `approval.ts`：`ApprovalPacket` / `ApprovalVerdict`、`RED_LINES` 与 `classifyTier` 分级、
  `ApprovalQueue` 未决队列与批复回写，以及两条路径共用的批复不变量 `checkVerdict`。

## 依赖

只依赖 TypeScript 标准库、本目录内的文件与纯叶模块 [src/attention.ts](../attention.ts)（attention 判据的唯一定义处，
无任何依赖）。按约束不 import `src/app/*`、`src/executor/*`、`src/core/*`；
需要审批包形态时由 `approval.ts` 自己定义，需要宿主类型时由阶段二在接线处转换。

## 宿主接线（阶段二）

本目录仍是纯模块；接线都在外层，读写同一份状态：

- 持久化：[src/kv.ts](../kv.ts) 的 `KV.swarm` 键族。`swarm:<ticketId>` 存只追加的事件流，`swarm:<ticketId>:scheduler`
  存每次 tick 后的 `SchedulerState`（持有、提醒、重试、授权窗口、预算、暂停）。[src/app/swarm.ts](../app/swarm.ts) 的
  `StoreSwarmJournal` 负责单条事件的原子追加，`SwarmRuntime` 按工单缓存 `SwarmBoard` 投影并在写入后通知调度器。
- 调度：[src/executor/dsh/swarm.ts](../executor/dsh/swarm.ts) 的 `swarmTick`（由 [src/executor/dsh.ts](../executor/dsh.ts) 门面承载）是唯一入口。触发点是看板追加、执行体完成通知
  （`subagent-settled`）、人的回答 / 输入投递、review 轮次收尾，以及有活干时每 30 秒一次的定时器（停滞判定需要时间流逝）。
  动作按 `stepScheduler` 的纯输出执行：`push`（交给席位）、`nudge`、`reclaim`（写回 `open` 并释放写域）、
  `request-review`、`seal`、`escalate`（审批包递给 review）。热重载后 `resume()` 从 KV 重放同一份看板与调度状态继续，
  已 hold / 在等人的工单不唤醒，执行体（席位的子代理）不停。重载后的第一次调度前，`reanchorScheduler` 把仍被持有
  任务的静默窗口起点置为重载时刻并作废旧提醒（`retries` 不动）：重载前的静默不是这一实例判过的。传给
  `stepScheduler` 的 `activity` 除内存里的工具 / 状态事件外，还包括存活且 `running` 的席位（`swarmLiveActivity`），
  所以正在干活的席位不算静默；空闲或消失的席位仍走提醒 → 回收的安全网。
- 席位工具：[src/app/tools/swarm.ts](../app/tools/swarm.ts) 的 `swarm_board` / `swarm_peer` / `swarm_ask`，
  只在席位（review 起的子代理）自己的 Session scope 里注册（[src/app/sessions.ts](../app/sessions.ts) 的 `bindSeat`），
  长细则在 `skills/dsh-superagent-swarm/SKILL.md`。不进 `mainTools` / `executorTools` / `REVIEW_TOOLS` / `bundledSkills`，
  所以 `tests/tax.spec.ts` 的三行不变。
- 已知边界：review 自己没有看板工具（静态税），看板摘要随续接 / 调度消息带给它。审批包的批复由 `swarm_decide`
  回写（阶段三）：它是 review 与会话主层各自 Session scope 里的工具，三个结论是结构化参数；owner 级的
  `human_trigger_id` 由宿主从主人的消息取，不由代理填写。看板上的 `ask` 事件随之带上 `verdict`，不再是 pending。

## 只读投影与鉴权边界

`GET /orchestrator/api/tickets/:id/swarm` 是给面板的只读投影，但它落在宿主 web 鉴权之内：

- 插件侧：[src/app/http.ts](../app/http.ts) 第 281 行注册 `/orchestrator` 前缀路由时只给了 `kind` / `path` / `handler`，
  没有声明 `auth`；`GET tickets/:id/swarm`（同文件 210 行）就在这个前缀下。
- 宿主侧：`@deepseek-ai/dsh-host-webserver` 的 `authPolicy` 对未声明 `auth` 的路由取 `'required'`
  （asar 内 `node_modules/@deepseek-ai/dsh-host-webserver/src/index.ts:780-781`），未通过时回 401、body `unauthorized`
  （同文件 639 行）；`WebAuthPolicy` 只有 `anonymous` / `required` / `deny` 三种（同文件 95 行）。
- 凭据来源：宿主只认浏览器会话 cookie（v1）或 API operator cookie（v2），两者都由进程启动 token 换取
  （`node_modules/@deepseek-ai/dsh-host-authentication-token/src/browser-auth.ts` 的 `TOKEN_QUERY` / `authenticatedUrl` /
  `authorizeIndex` / `authorizeConnect`，入口在 `src/index.ts` 的 index 与 `/connect` 路由）。token 是进程内随机值，
  只出现在启动 URL 的 `?token=` 里；`DSH_WEB_URL` 与模型上下文刻意不带它
  （`node_modules/@deepseek-ai/dsh-web-app/README.md:93,125`）。
- 实测（2026-12-19T07:07:17Z，本机 53844）：
  `curl.exe -s -D - -o NUL http://127.0.0.1:53844/orchestrator/api/tickets/ed54519dbb35ae97f87128667fa25577/swarm`
  → `HTTP/1.1 401 Unauthorized`、`Cache-Control: no-store`；body `unauthorized`（字节
  `117 110 97 117 116 104 111 114 105 122 101 100`）。

结论：401 是宿主 web 鉴权边界的设计结果，不是插件缺陷。不为此放宽 `auth`、不加匿名旁路、不改宿主 asar，
也不把启动 token 当绕过手段。

agent 侧读同一份投影不需要 web 凭据：席位工具 `swarm_board` 的 `summary`（[src/app/swarm.ts](../app/swarm.ts) 的
`boardSummary`），以及 review 续接与调度 / 复核消息里随附的 `boardSummary`。摘要输出任务、席位、未决审批、
已决审批（verdict 原文，带约束 / 人令时一并输出）与调度器的 `wakes` / `paused`，全部重放自同一份事件流。

## 关键约定

- 事件只追加：`{ id, at: [clock, actor], time, by, kind, ... }`，全局全序按 `(clock, id)`；同一 id
  重复追加不改变看板，到达顺序不影响投影结果。
- 同一 `on` 分叉：终态优先（`done` 高于 `retired`）→ 推进步数多 → `before` 早，选出主分支；其余完成分支留在
  `TaskView.others` 作旁证，事件本身永不删除。
- 依赖是卡片元数据：`amend` 事件替换 `needs`，按全序最后一条生效，不进状态分支；写入口只收已存在的任务 id，
  拒绝自依赖、成环与已退役的目标。`retired` 是终态：不派发、不重试、不阻塞结案，但分叉收敛时 `done` 仍优先于它。
- 席位逻辑名：`seat` 事件可带 `name`（review 用 `subagent` 创建席位时给的逻辑名，DSH 记在 review 会话的 `subagent/catalog` 里）；投影后后续不带 `name` 的状态事件沿用最近一次的名字。任务卡的 `preferSeat` 写 seatId 或这个逻辑名都能点名（`stepScheduler` 的 `pickSeat` 两处都认）。
- 重试推送也算持有：`failed` 卡被重试推送后、席位答复前仍是 `failed`。`heldAlive` 把「同一 revision 的 failed 重试推送」算作持有，席位对账不会把 busy 的席位置回 idle 再重推同一张卡；席位再次失败会写新 revision，旧持有随之作废并照常再重试（到上限则熔断）。
- 写域互斥按路径段比较（`a/b` 与 `a/b/c` 重叠，`a/b` 与 `a/bc` 不重叠，Windows 大小写不敏感）；
  `isolatedWorktrees` 打开时改由独立 worktree 隔离，末置合流任务靠依赖串行。
- 写域占用的是 `doing` 与 `need` 两种状态：任务转 `need` 等审批时席位 worktree 里已经有改动，所以派发
  （`stepScheduler` 的写域集合）与席位工具 `take` 的占用检查都把它算在内。调度器的持有（`held`）不保留：
  席位可以继续做不重叠的卡，`need` 期间也不提醒、不回收（它是在等人 / 审批，不是静默）。
- 席位工具 `add` 在写卡前做同一项机械预检（[src/app/tools/swarm.ts](../app/tools/swarm.ts)）：与 `doing` / `need`
  重叠直接拒绝，与 `open` / `failed` 重叠只在返回里带 warning；判断与文案只有一处，`add` 与 `take` 共用，
  已被 `needs` 串行到那张卡之后的不算冲突。拆单粒度是席位操作规则，写在 `skills/dsh-superagent-swarm/SKILL.md`，
  本模块只约定写域判据。
- 审批分级只认结构化事实与路径，不读自由文本：任一条 `RED_LINES` 命中即 `owner`，否则 `bear`；
  `owner` 批复必须带 `human_trigger_id`，`revise` 必须带约束说明。
- 审批包证据沿用 `checkedAttention` 的结论行：最后一行以 `→ 仍在` 或 `→ 无阻塞` 收尾
  （判据唯一定义在纯叶 [src/attention.ts](../attention.ts)，本模块与 `src/core/attention.ts` 都从那里引用，
  不再各自镜像字面常量）。
- 所有时间都由调用方传入（`tick.now`、事件 `time`），模块内不读时钟，保证单测与重放可复现。
- 静默判定的锚点属于当前实例：内存活动表在重载后为空，所以重载后再起算（`reanchorScheduler`），
  活着的 running 席位由宿主补成当前活动；只有真正空闲或消失的席位才会被提醒并在下一个窗口后回收。
- 复核请求不是一次性的：同一签名（缘由 + 任务 revision）超过 `reviewRetryMs` 没有回音就重问，
  问满 `reviewAttempts` 次才停；看板有任何变化都会换签名，重新起算。空看板和「有任务但谁也推不动」
  也走这条路，而不是让工单永远挂在排队态。
