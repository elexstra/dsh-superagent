# Changelog

Notable public changes to `dsh-superagent-general`.

## 0.2.2

- Public baseline for the DSH SuperAgent runtime package.
- Provides the orchestrator/worker prompt runtime, source integrations, ticket and contract bus, swarm coordination, and management panel.

## 2026-12-28
- 修复：蜂群里还有席位在跑时，review 结束本轮会被完成通知的 stamp 门槛打回（`review-081e329e`，同一张单两轮各打回一次）。
  - **判据**：`pendingReview` 只要读到 `KV.executor.review.settled`（某个席位的 `subagent-settled` 到了）就判欠 `verdict`；review 当时在等其余席位，本轮只检查了进度、没有调戳工具，`reviewIdle` 于是把它当成漏戳打回。
  - **修法**：`ExecutorSwarm.seatsActive` 沿 DSH 父链找本单 review 下仍 `running` 的子会话（并读看板已登记席位；宿主会话表读不到时回落看板 `busy`）；`pendingReview` 在席位活跃时不把 `settled` 判成欠 `verdict`，最后一个席位收工的完成通知再叫醒 review 后门槛照旧生效。重载续接与 stall 重叫读同一个 `pendingReview`，也不在席位活跃时叫醒。`swarmRunning` 的席位占槽判据改用同一函数。
  - **测试**：`tests/swarm-resume.spec.ts` 增 2 条（席位还在跑时无戳结束不打回，重载也不续接；最后一个席位收工后照旧打回、结论仍欠）。

## 2026-12-27
- 修复：review 会话刚结束一轮就被两条不同的激活通知重复叫醒（`reviewIdle` 的 stamp 门槛打回 + `stallReview` / `queueHealth` 的静默续接；message id 不同，投递层无法去重）。
  - **判据**：review 自己的状态 / 工具活动已记在 `swarmActivity` 里，但两个静默入口只按 `ticket.updatedAt` 起算；轮次结束的同一瞬间两条路径都满足，实测相差 32ms 各插一条 user message，同一待办连续开两轮。
  - **修法**：两个静默续接入口都从 `swarmActivity[reviewId]` 与 `ticket.updatedAt` 的较晚者起算窗口；刚结束的轮次由 `reviewIdle` 的 stamp 门槛当场打回，stall / queue 只接真正静默超过窗口的工单。两条静默入口另有按工单的 `reviewWakes` 认领：先到的通道叫醒后，同一窗口内另一条不再发（`stopSwarm` / dispose 清理）。`resumeReview` 的 `delivering` 互斥与消息 id 去重不变。
  - **测试**：`tests/swarm-resume.spec.ts` 增 2 条（刚结束的 review 轮次只收到 stamp 门槛一条、不收到 stall；`reconcile` 不因旧 `updatedAt` 追加 queue-health 续接）；`tests/self-heal-flow.spec.ts` 的 stall 回归把活动时间一并老化。
- 修复：队列里仍标为「执行中」的蜂群工单，在 review 只回文字或用 `orchestrator_review_result(passed=false)` 写下不会投递的返工指令后永久静默；被驳回 / 要求改法的调度暂停也无法被后续新授权解除（本机多张工单静默 2–3 小时）。
  - **判据**：`DshExecutor.reconcile()` 原来只在非蜂群路径补回队列效果；蜂群的 `working` 工单在最新 Assignment 已 `endedReason=decided`、无 running/pending 输入、review 会话空闲时，`stallReview` 读不到欠步，30 秒 tick 又只会重问已用满 `reviewAttempts` 的复核请求。调度器 `paused` 在 `dropEscalation` 移出升级包后保留，而之后更新的 `Ticket.authorizedAt` 从未被读来解除它。
  - **修法**：新增 `ExecutorSwarm.queueHealth()`，每个 pass 检查无 hold / attention / 预结案 / 待投递输入、无 launch 或 delivery 效果且本单执行器会话均不在运行的 `working` 蜂群工单，静默 ≥ 10 分钟后给 review 投一次带看板摘要的「工单队列续接」提示（请求 id 含 `stepOf`，投递层按消息 id 去重）。`stepScheduler` 在无触顶任务、唤醒预算尚有余量且 `authorizedAt` 晚于最后一次审批判决时解除残留暂停。`Runtime.reconcileMaintenanceReports` 同一处轮询为停住的维修 blocked / failed 报告补「维修单待指令」提醒，明确要 orchestrator authorize 复测并在报 ready 后才能关单。
  - **测试**：`tests/swarm-scheduler.spec.ts` 新增新授权解除驳回暂停（早于或没有授权仍保持暂停）；`tests/swarm-resume.spec.ts` 新增无活会话、无待投递输入的 working 工单触发一次队列续接且重复扫描不重投；`tests/self-heal-flow.spec.ts` 新增维修单 blocked 报告空闲后的待指令提醒（同一窗口只发一次）。

## 2026-12-24
- 修复：蜂群模式下执行器槽位计数与排队读数恒为 0——`maxWorkers` 并发闸、`launch` 排队与 `executor-idle` 一起失灵，面板恒显「执行中 0/8、排队 0」（工单 e26a8bc8）。
  - **判据**（`src/executor/dsh/delivery.ts`、`src/app/views/tickets.ts`、`src/app/runtime.ts`）：蜂群模式的工单不启动 worker 会话，干活的是 `review-<id>` 与它派出的席位；旧 `running()` 先看 `runningAssignment(ticket)`，而蜂群下 Assignment 恒为 pending，于是 `activeCount()` 恒为 0。`executorLoad` 在蜂群下把 `queued` 硬编码成 `swarm ? 0 : store.tickets.open().filter(queued).length`；`agent/status` 变 idle 时无条件发 `executor-idle`；`runtime-status.json` 只有 `ready` / `health`，没有 `load` / `attention`，席位读不到面板 `/api`（401）时没有实机读数。
  - **修法**：`running()` 在非维修单且蜂群模式时改走 `liveTicket(ticket) && swarmRunning(ticket)`——`settling` 收尾期、`review-<id>` 轮次 running、看板 `seatOrder` 里有存活席位任一成立即占槽；宿主会话表 `liveSessions` 读得到时只认其中仍 running 的席位，读不到才保守回落看板 `busy`；维修单照旧按 worker 判，`activeCount()` 与 `WorkerSlots` 注入仍用这一个谓词。`executorLoad` 去掉 `swarm ? 0 :`，蜂群下 `queued` 统计「无 hold / 无 attention / 未预结案且 `undelivered` 非空」的打开工单，`running` 仍取调用方 `activeCount()`。`executor-idle` 加前置 `this.executor.activeCount() === 0`。`RuntimeStatusView` 增 `load`（与面板 `/api` 的 `load` 同一份 `executorLoad(store, activeCount(), settings.executor.swarm)` + `maxWorkers`）与 `attention`（打开工单上仍挂着的提问，`question` 预览截断 200 字符）；`docs/ARCHITECTURE.md` 字段表补这两行。
  - **测试**：`tests/runtime-concurrency.spec.ts` 新增蜂群槽位用例（review 在跑、活席位、死席位不计、读不到会话表回落 busy、settling、`WorkerSlots` 达上限抛 `Later`、`executor-idle` 不误发）；`tests/views.spec.ts` 改写 `executorLoad` 的蜂群用例；`tests/runtime-status.spec.ts` 新增 `load` / `attention` 用例。
  - **验证**：`pnpm typecheck` exit 0；定向 5 个 spec 文件（`runtime-concurrency` / `views` / `runtime-status` / `contract-bus` / `self-heal-flow`）126 passed；`tests/tax.spec.ts` 1 passed；全量 `pnpm test` 2327 passed / 4 failed / 22 skipped，失败的 5 个文件（`bundle-patch`、`review-history`、`runtime` 三个导入失败，`maintenance-rsi-cycle` 3 条日期窗口用例，`session-reload` 1 条席位工具断言）与同一时刻 main@`20c8c31` 的 worktree 上原样复现的基线逐条一致，不是本单引入（`evidence/land2-full-20261226-101506.log`、`evidence/land-baseline-main-20261226-1025.log`）。
  - **启动核正**：旧 attention 残留的启动清理由 2026-12-26 条目「旧 attention 清理」记录（`settleStaleAttention` 在 `executor.resume()` 前调用），本工单不重复实现、不重复记账。
- 修复：工单结案后侧栏残留空工作区壳子——注册还在，可见会话却一个都看不到（工单 b6082fa28e53）。
  - **现象**（现场一手证据，`evidence/ghost-shell-audit-2026-12-24T11-52-45-837Z.txt`）：`~/.dsh/storages/workspace.json` 的 20 条注册逐条核过；侧栏可见会话 = 宿主 `Workspace.sessionIds`（`record.sessionIds.filter(candidateMatches)`，`evidence/asar/…dsh-workspace__src__entity.ts:110-111`，`candidateMatches` 见同目录 `__index.ts:275`），可见为空而注册还在就是一个空文件夹。
  - **机制**（`src/app/sessions/manager.ts`）：结案路径 `archiveTicket` 的 `mine` 取 `Sessions.ticketSessions`（只有 review 与 worker，旧 :310），而注册 record 会被本单 seat/子分身会话粘住（它们按目录 `attachSession`），`raw.every(id => mine.has(id))`（旧 :340）因此永不成立；启动清理 `pruneEndedRegistrations` 又要求每个会话都在 `archivedSessionIds` 里（旧 :393）且名字匹配 `review|worker-<32hex>`（旧 :394-397），而 `archiveTicket` 只归档 review 与 worker，seat 永远进不了归档集合——两条旧判据互相兜不住，这类注册既不在结案时删掉，也熬过每次启动。
  - **修法**：「属于本单的会话」只留一处定义 `executorSessions(ticketId)`（`manager.ts:264-266`，worker + review + 蜂群看板 `seatOrder`）。`archiveTicket` 的 `mine` 与 `pruneEndedRegistrations` 的归属判断都改用它，旧的两份名单（`Sessions.ticketSessions` 当 `mine`、`review|worker` 正则）删除。删除依据是会话归属而不是路径：记录里全部会话都属同一张已结束工单的执行体就删，含任何别人的会话（用户自己的会话、主会话目录、共享 worktree）一律保留；路径只做空注册兜底。可见与否不再参与判断，所以「只挂着已归档会话」与「可见会话全被过滤」两种空壳落在同一条判据里。只删注册，不碰会话日志与工单目录，工单照样 resume（`restoreTicket` 重建注册）；`archiveSession` / `unarchiveSession` / `putBack` / ended 工单拒投递语义不变。
  - **门禁恢复并收窄**（2026-12-27，恢复 2026-12-06 的 `d87b4138` / `6754d6f`）：归档集合这条门禁回来，但只对本单的 `review-<ticketId>` / `worker-<ticketId>` 生效——它们不在 `archivedSessionIds` 里就是用户 unarchive 过，注册整条保留；seat/子分身会话从不由 `archiveTicket` 归档、永远不在集合里，因此不阻塞删除。判据收在 `manager.ts` 的 `keepsUnarchivedOwn`，`archiveTicket` 与 `pruneEndedRegistrations` 同口径。
  - **测试**（`tests/session-archive.spec.ts`）：新增 7 条——① record 含本单 seat 会话的注册在结案时被删（改前保留）；② 含用户会话的注册在结案路径保留；③ 同一形态在启动清理里被删；④ 注册 path 与 `execution.directory` 不一致时仍按会话归属删（改前被路径兜底漏掉）；⑤ 含用户会话的注册在启动清理里保留；⑥ 用户 unarchive 过的本单 review 会话让注册整条保留（恢复 2026-12-06 语义）；⑦ record = 未归档的 review + 本单 seat 时同样保留。改前定向 4 failed | 29 passed，改后 33 passed（`evidence/red-20261226.log`、`evidence/green-20261226.log`）；2026-12-27 门禁恢复后改前 2 failed | 32 passed、改后 34 passed（`evidence/red-20261227.log`、`evidence/green-20261227.log`）。
