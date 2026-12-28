# AGENTS.md

本文件是项目的最高协作规范。任何 Agent 只需读本文件和相关模块的 README 即可接手，不依赖之前的对话。不确定时先问用户，不要猜。

## 项目信息
- 技术栈：TypeScript、Node.js（跟随目标 DSH 的最低要求）、官方飞书 Node SDK、SQLite、DSH 插件组合包；管理界面中文。
- 当前状态：以官方原型完整实现为基线进行通用适配；架构见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)，上游与差异见 [docs/UPSTREAM.md](docs/UPSTREAM.md)。
- 安装依赖：`pnpm install`；类型检查：`pnpm typecheck`；测试：`pnpm test`；构建：`pnpm build`；完整检查：`pnpm check`；打包：`pnpm pack --pack-destination dist`。
- Node.js ^22.19.0 或 >=24，pnpm 11.7.0；测试沿用官方 `tests/**/*.spec.{ts,tsx}`，参考仓库不参与构建和测试。
- 使用说明和已知边界见 [docs/USER-GUIDE.md](docs/USER-GUIDE.md)；提示词作用、规则派工和技能配置见 [docs/PROMPTS.md](docs/PROMPTS.md)。
- 已确认：通用任务为默认能力；翻译、项目拆解、知识收录等场景要求作为 Worker 上下文配置。在用户配置权限内自动执行并汇报。
- 上游基线和适配差异见 [docs/UPSTREAM.md](docs/UPSTREAM.md)。参考仓库和文章目录作为本地输入，不纳入根仓库。

## 从零开始（模块索引为空时）
1. 检查项目仓库状态；首次先完成规划并更新本文件，再运行 `git init`。
2. 根据产品需求给出模块划分方案，建立各模块文件夹及 README，填写本文件的「项目信息」和「模块索引」，提交 `chore: 初始化项目结构`。
3. 之后如果新需求让现有划分不合理，先向用户提出调整方案，不要自己默默重构。

## 模块
- 按能力分包：一个能力的界面、逻辑、数据、测试放在同一文件夹，不按技术层拆。
- 总被同一需求一起改的代码 = 同一模块；只是一起用到、但各自变化的 = 分开。
- 跨模块只调用对方 README 里列出的公开接口，不引用对方内部文件；需要更多能力时，先在对方模块加公开接口。
- `shared/` 是唯一的共享模块，需要时再创建；里面每一项都必须被 ≥2 个模块使用，否则移回使用它的模块。
- 出现 ≥2 次的展示内容抽成组件：只有本模块用就放本模块，跨模块用放 `shared/`。

## 文档
- 文档描述代码当前的样子：代码和对应文档在同一次提交里更新。
- 单一事实来源：每条信息只写在一处，其他地方用链接引用。
- 每个模块都有：
  - `README.md`：职责（负责什么、不负责什么）、公开接口、依赖、关键约定。
  - `CHANGELOG.md`：只记对外可见的变化，最新的在上面，按日期分组，每条以 新增 / 变更 / 修复 / 移除 开头。

## Git
- 主动提交，不需要用户提醒：每完成一个独立、可运行的小目标就提交一次，不把不相关的改动混在一起。
- 提交前运行测试/构建（如果有），失败就不提交。
- 最小改动：不顺手格式化、改名、升级依赖；发现的其他问题记下来告诉用户。
- 提交说明遵循 Conventional Commits：`<type>(<模块>): <中文说明>`，例如 `feat(order): 支持按标签筛选`。
- 默认不主动 push；但本仓及明确授权自动 PR 与自动合并的仓库，修改按「特性分支提交 → 三道硬闸（脱敏扫描零命中、检索并关联相关 Issue/讨论、前后验证证据）→ 开 PR → CI 与复核全绿后自动合并 → 本地 main 对齐」交付。任何情况下不直接向 `main` 裸推、不改写既有历史、不提交密钥或 `.env`；未获授权的仓库仍须用户明确要求才 push。

## 开发派工与构建

- 一张工单一个 `git worktree`，从当前的干净提交开出；不在共享 checkout 的工作区里并行改动，也不在别人的未提交改动上开发或构建。
- `lib/` 是构建产物，部署只有一个入口：`node scripts/deploy-lib.mjs deploy --ticket <工单>`（查当前归属用 `node scripts/deploy-lib.mjs status`）。它在一把锁内 `git fetch origin` → 本地 `main` 只做 ff-only 对齐 `origin/main`（本地领先或分叉即拒绝）→ 从 `main` 构建 → 对齐共享 checkout → 安装 → 记账；来源是特性分支时，必须已在 `origin/main` 里且有可查的已合并 PR，否则拒绝。不变量与恢复命令（互斥与持有者、只从 main、台账归属、共享 checkout 只承载 lib）写在 `scripts/deploy-lib.mjs` 的头注释里，不在这里复述。禁止绕过入口直接复制、镜像或 robocopy `lib/`，也不在共享 checkout `vendor/superagent-general` 里跑 `pnpm build` / `pnpm check`。报告写明构建所用的提交与产物。
- 提交只含本工单的文件：不 `--amend`、不改写既有历史、不用 `git add -A` / `git add .`，不带入别人暂存的文件。
- 共享 checkout 与它开出的每个 worktree 共用仓库级 `core.autocrlf=input`（2026-11-29 设置，落在 `.git/config`）。分布用 `git ls-files --eol` 现算（按 `i/lf`、`i/crlf`、`w/lf`、`w/crlf` 计数）：树内本来就是 CRLF 的只有这 12 个文件——`prompts/admission.md`、`prompts/work.md`、`src/app/passes.ts`、`src/app/runtime.ts`、`src/core/assignments.ts`、`src/core/engine.ts`、`src/core/tickets.ts`、`src/executor/dsh.ts`、`src/policy.ts`、`tests/panel-settings.spec.tsx`、`tests/passes.spec.ts`、`tests/policy.spec.ts`；这 12 个按原字节保留，Git 不转换它们，改动时不要 `git add --renormalize`、不要把行尾批量改成 LF。工作树里的 CRLF 副本对应的树内是 LF，它们只在比较与提交时归一为 LF，所以 `git status` 只报真实改动；也不要在共享 checkout 里把 CRLF 批量转成 LF 充作修复，或改回 `true`/`false`。选 `input` 而非 `true`，是因为它不改写 checkout 出的工作树字节——`true` 会在 checkout 时改写成 CRLF，`false` 会让那些副本全显示成改动。新 worktree 继承该配置，无需逐个设置；提交后用 `git ls-files --eol <path>` 确认入库状态。

## 收尾
结束前确认：README、CHANGELOG、模块索引都已同步，测试通过，已提交。然后向用户汇报：做了什么、提交了什么、还有哪些没处理的问题。

## 模块索引

沿用官方原型的内部职责划分，src 为一个完整 SuperAgent 能力模块。内部目录与上游一一对应，禁止另建平行的任务引擎、路由或面板。来源与差异见 [docs/UPSTREAM.md](docs/UPSTREAM.md)。

| 模块 | 路径 | 职责 |
|---|---|---|
| superagent | [src/](src/README.md) | 官方原型的编排、订阅、持久化、Router/Worker 会话和原生面板，以及通用任务与飞书 SDK 适配。 |
