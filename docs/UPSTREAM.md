# 上游来源与适配边界

## 来源与许可

上游为 [DeepSeek Harness Team 的 dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype)，移植基线提交为 [`8c32a9dc5d72c033816c6a8110b37f40cf94fba4`](https://github.com/deepseek-ai/dsh-superagent-prototype/tree/8c32a9dc5d72c033816c6a8110b37f40cf94fba4)。上游采用 MIT 许可，根目录 [LICENSE](../LICENSE) 保留原始版权与许可。

本项目将插件实现及必要资源纳入自己的源码树，构建与运行使用本仓库文件和声明的包依赖。上游完整仓库、文章附件及内部研究记录不在发布清单中。

## 适配边界

- `src/core/` 保留基线的 Engine 和领域聚合、授权、订阅直通与恢复语义，但不再与基线逐文件一致：`evals.ts` 增加了跨单去重，其余文件也随本项目适配改过。对照基线 `8c32a9d` 的 15 个文件，只有 `ids.ts`、`memory.ts` 逐字相同，另新增 `authority.ts`。
- Session、Executor、Store、Effects、Outbox、Passes、MasterAssessor 及面板主体沿用原型实现。
- 适配集中在可选 GitHub、通用默认要求、飞书 SDK 接入、凭证存储、关键词与设置体验。公共角色、主动评估与执行提示按通用任务解释，来源技能保留平台衔接协议，团队专用流程交由用户配置；Worker 的额外主动授权提示同步以接单范围约束。
- 翻译、分析、知识库维护等场景通过团队技能提供给 Worker，所有任务统一进入原型派工与会话链路。
- 保留独立进程守护，并将 SDK 的终止连接失败交回原型的退避恢复循环。

相对原型的用户可见变化见 [README](../README.md)，当前代码职责见 [ARCHITECTURE.md](ARCHITECTURE.md)。

## 上游机制说明

源码注释沿用的文档编号对应以下上游资料：

| 编号 | 上游文档 |
|---|---|
| 000 | [理念](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/docs/000-philosophy.md) |
| 001 | [领域模型](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/docs/001-domain.md) |
| 002 | [授权](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/docs/002-authorization.md) |
| 003 | [执行与恢复](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/docs/003-execution.md) |
| 004 | [提示词](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/docs/004-prompts.md) |
| 005 | [管理面板](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/docs/005-panel.md) |
| 006 | [部署参考](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/docs/006-deployment.md) |
| 007 | [原型架构](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/docs/007-architecture.md) |
| 008 | [Source 扩展](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/docs/008-cookbook.md) |

这些文档描述上游基线。当前插件的安装、配置和限制以本项目使用指南为准。

## 上游回馈决定（2026-12-22）

**决定：暂缓，不向上游回馈新内容。** 登记处 `upstream.json` 的 `pullRequest` 维持 `false`；既有 PR [#5](https://github.com/comeonzhj/SuperAgent-General/pull/5)、[#7](https://github.com/comeonzhj/SuperAgent-General/pull/7) 保留并继续跟踪；不同步上游、不新提 PR 或 issue、不发版、不打 tag。

### 依据（2026-12-22 实测）

- 已与上游大幅分叉：`git rev-list --left-right --count origin/main...main` = `2	552`（origin/main `9c4049d`，main `a95beb9`）；同日 `git ls-remote origin main` 仍为 `9c4049de…`，计数不是过期引用。
- 分叉点取的是浅克隆边界 `aedd8ff`（2026-11-05，也是 fork 的 main 头）：登记基线 `8c32a9dc` 本地取不到（`git cat-file -e` 退出 1），所以「领先 552」是相对 `aedd8ff` 的口径，不是相对 `8c32a9dc`。
- 本地核心能力在上游没有对应：`origin/main:src` 没有 `swarm`、`maintenance`、`attention.ts`（`main:src` 有）；`origin/main` 整棵树搜 `swarm` 无匹配。
- 上游维护力度低：最后 push 2026-12-09（5 颗星），#5（CONFLICTING）、#7（MERGEABLE）自 12-08/12-09 起无人评审；但 12-09 合并过 #3、#4，并非完全拒收。
- 登记处 `upstream.json` 第 40 行 `pullRequest: false`；第 41 行 note 见登记处原文（2026-12-23 已追加一段口径记录，指向本文档），要点：主人令「不提 PR」、2026-12-02「superagent 已转向个人维护」、是否改 `pullRequest:true` 待人拍板。
- 2026-12-20 定稿卷宗 §二（第 20 行起）与 §五（第 92 行起）的自动回馈与放权以 `pullRequest: true` 和「中低风险明确修复」为前提；本条不满足前提，不能据此绕过登记处与主人令。

### 约束（将来若回馈）

- 只署名 `elexstra`；从 fork 分支提 PR，绝不推上游主分支；不发版、不打 tag，`package.json` 的 `version` 不动。
- 跨仓库 PR 的推送目标要写明 remote：head 分支在 fork（例 `elexstra/dsh-free-search`），推到 fork，**不是 `origin`**（`origin` = 上游，例 `DDDMUC/dsh-free-search`）。写同类 PR 工单的步骤时必须写清目标 remote。
- 须过卷宗 §2.2 四道门禁（设计评审、Issue/计划查重关联、干净单分支 + 上游测试、真人语气且不泄露内部名目）。

### 再议触发条件（任一发生即重议）

1. 主人拍板把 `pullRequest` 改为 `true`，或撤掉「不提 PR」的旧令；
2. PR #5 / #7 收到评审、被合并或关闭，需要回应；
3. 上游出现对应 issue 或维护者邀请贡献；
4. 出现单一、自包含、上游测试可跑通的通用缺陷修复（四门禁全过）；
5. 上游归档或长期失活，则转为「不回馈」，只保留 fork。

以上都没有时，2027-03-22（90 天）复核一次。

### 备选方案

- 现在回馈：与主人令冲突，552 个提交也无法作为一个 PR，且上游没有对应需求，暂不取。
- 永久不回馈：主人尚未定案，#5/#7 仍 open，暂不取。
- 暂缓并跟踪（本决定）：同时满足主人令与「自己提的 PR 要管」的既有责任。

## 2026-12-23 口径对齐

**口径：2026-12-23 的定向只解除上游 PR 的「前厅审批」，不解除 2026-12-22 的暂缓决定。** 本节只对齐口径，不重抄上一节的依据；与上一节冲突处以本节引用和登记处为准。

### 定向原文

主人 2026-12-23 定向（触发 `ddabf426-d299-4f28-b07f-c9d9e9331994`）：

> PR部分就按照正常规矩的PR就行，不用交给我点头了。之前的PR流程完成的就挺好的。

### 适用范围

- 只解除「提上游 PR 前需前厅审批」这一个环节：正常 PR 流程照旧（复核、门禁、防泄检查不减少），只是不再逐单等主人点头。
- 不撤销 2026-12-22 的暂缓决定，也不撤销更早的「不提 PR」旧令。
- 定案卷宗 `state/rsi-dim7-code-architecture-opt.md` 把这项授权限定在「对照 `state/upstream.json` 且 `pullRequest !== false`」的带上游插件（第 30 行；第 4、56 行同旨）。orchestrator 裁决 `c6401b18`（2026-12-23T03:43Z）同口径：该变更 = 去掉上游 PR 需前厅审批，未改登记 flag。
- `superagent-general` 的登记仍是 `pullRequest: false`（12-22 暂缓决定，见上一节），所以**不在** 12-23 授权范围内，继续暂缓。

### 提 PR 时的流程口径

对 `pullRequest !== false` 的插件，按正常规矩提 PR：

- **本地基准**：先在本地分支或沙盒跑齐改前/改后实测数据与全量回归测试，用基准证明收益，再谈外发。
- **关联链接**：先检索目标上游仓库的相关 Issue / Discussion / PR，确认无重复、无上游已修、无上游明确否决，并把关联链接贴全在 PR 说明里。
- **防外泄闸门**：过 `state/fix-github-workflow-leak.md` 的防外泄与去水印检查，不出现内部工单号、内部名目或工作流痕迹。
- **不报前厅**：上述复核与门禁通过后直接推进，不再逐单交主人点头；但对外发布的前置门禁一条不少。

**「能不能提」由登记处决定**：先看 `state/upstream.json` 该插件的 `pullRequest`；为 `false` 时不做上游回馈。

### 若要恢复上游回馈

主人显式把登记的 `pullRequest` 改为 `true`，或明说撤掉旧令即可，两者都会触发上一节「再议触发条件」第 1 条。改 flag 须主人点头；执行席位只改 note，不改 flag。
