# 第七维架构扫描与离线基线（8128f31d）口径对照

- 本单：89ade4af706bd5254f79136df4b03b27（执行席位 arch-align，worktree `wt-arch`，分支 `agent/89ade4af-arch`，基于 `main` = `d3548e6`）
- 基线单：8128f31d63d1；产物 `arch-baseline/`（内核快照 HEAD `d5d2199`，热路径 `e8f64fe`，见 `README.md:6`、`REPORT.md:3`）
- 对照材料：本机运行中的真实快照（`<stateDir>/superagent-general/orchestrator.sqlite` → KV `maintenance-architecture`，2026-12-23T05:33:17.987Z）与当天指标行
- 一次性探针（工单目录）：`probe-arch.mjs`、`probe-large.mjs`、`probe-live-arch.mjs`；输出在 `probe-out/`

## 0. 结论

1. **两类东西**：运行时第七维是**有界、每周一次的文件采样**，写 KV 快照供 RSI 立项（`architecture.ts:1-13`、`:11-12`）；基线是**一次性离线深检**：全量静态盘点 + 微基准 + 候选排序（`arch-baseline/README.md:1-8`、`:95-168`、`REPORT.md:147-154`）。运行时从不导入基线（`src` 内对 `arch-baseline` 零引用），基线脚本也只在工单目录里跑。
2. **13 个 `arch.*` 指标**（`telemetry.ts:138-150`）里，体量四项（`arch.maxModuleLines` / `arch.largeModules` / `arch.sourceLines` / `arch.sourceFiles`）在基线的体量维度上有同义读法；`arch.duplicateGroups` 与基线的三种重复判据都不同口径；`arch.maintenanceRoundMs` / `arch.eventLoopLagP90Ms` / `arch.idlePolledThreads` 是运行时或线程态读数，基线对应的是静态盘点；`arch.growthStreak` / `arch.snapshotAgeHours` / `arch.snapshotFresh` / `arch.snapshotStale` 只在运行时存在（基线是一次性快照，没有时间序列）。
3. **共享定义 10 项**（§4）：真正同值的只有千行巨石阈值 1000；「第三方依赖不计」两边意图相同、机制不同；其余在扩展名、排除目录、行数公式、重复判据、junction、构建产物、插件根范围上都有实际差异。行数公式在当前所有被扫文件上数值相同（探针：内核 149 个 + profile 364 个文件，零差异）。
4. **修了一处真实不一致**：活动 profile 把部署仓库本身挂成 `@local` 包，运行时把内核的 tests/scripts 当成插件代码计入（实测 151 个文件、37 470 行，占修复前 `arch.sourceLines` 98 639 的 38%）。现在部署仓库只由源码根计一次：合并读数 364 文件 / 98 639 行 → **213 文件 / 61 169 行**，巨石模块 16 → 11（`architecture.ts:185-194`、`:242-259`）。
5. **阈值不调**（§6）：按基线底数与本机真实快照推演，7 条提案线里 4 条越线（`largeModules` 权重 8、`idlePolledThreads` 2、`maxModuleLines` 约 1.85、`maintenanceRoundMs` 约 1.59），规则按权重只取前 2 条（large-modules、idle-polling）；`duplicateGroups`、`growthStreak` 不越线，`eventLoopLagP90Ms` 缺读数。`maintenanceRoundMs` 只有一天的单次读数、基线无对应物 → 是否合适未核，不据此调线。

## 1. 定位

### 1.1 运行时第七维（有界周采样 → KV → RSI）

- 模块自述：只读、确定性、有界；走有上限的文件表、读有上限的字节、文件间让出、不调用模型（`src/maintenance/architecture.ts:1-13`，下文 `architecture.ts` 均指该文件）。
- 文件半边是**周快照**：一周一次全扫，中间每天只读快照与年龄（`architecture.ts:11-12`、`:310-317`）；快照写在 `KV.maintenance.architecture`（`:323`、`:341`）。
- 数据入口：`Maintenance.archSources()` 给源码根（`<shared>/src`）、profile 根、文件 seam、线程表与上一轮耗时（`service.ts:439-446`）；`ArchSources` 的定义在 `architecture.ts:94-110`。
- 指标定义唯一出处：`telemetry.ts` 的 `METRICS`（`:138-150` 是 13 个 `arch.*`，全部 `dimension: 7`），由 `architectureMetrics` 合并进当天行（`:577`）。
- 规则：`arch.optimize` 只在新鲜快照上评估，只在实测瓶颈越线时立项，按「读数 / 阈值」取最重的前 `ARCH_MAX_PATHS=2` 条（`rsi/rules.ts:262-322`；行表 `rsi/dimensions.ts:18-26`；陈旧判定 `rsi/dimensions.ts:35-38`；维度状态 `rsi/dimensions.ts:131`）。
- 模块文档：`src/maintenance/README.md` 的「第七维“架构精简与性能提效”」（扫描根与去重、五个覆盖面、门槛与节奏）。

### 1.2 离线基线（一次性深检，不进运行包）

- 定位：对内核与 44 个插件做**只读**架构体检，产出结构化 JSON、人读摘要与运行证据；本目录是可复现的基线产物（`arch-baseline/README.md:1-8`）。
- 四个维度：体量 `measure-size`、重复 `measure-dupes`、热路径 `measure-hotpath`（静态热度 + 运行时微基准）、轮询 `measure-polling`；另有 `measure-env` 钉环境、`run-all.ps1` 编排、`check-consistency.mjs` 核对（`README.md:29`、`:36-93`）。
- 不随运行包发布：脚本是纯 node、无第三方依赖的独立 `.mjs`（`README.md:7`、`:36-93`），产物在 maintenance 工单目录、不在内核仓库或 `bundles` 下；运行时 `src` 对它零引用（grep 无匹配）。
- 它能做运行时不能做的事：全量静态盘点、多轮微基准（本机约 8 分钟，`REPORT.md:177`）、候选排序（`REPORT.md:147-154`）。

### 1.3 为什么会有两套

运行时必须每轮廉价、可复现、有界，读数要能进遥测与规则；离线体检可以慢、可以全量、可以跑微基准，结论是给人看的候选排序。两者扫描对象重叠（同一内核、同一批插件），但目的不同，所以**同名指标也需要逐条核对口径**，这正是本文件的内容。

## 2. 指标对照表（以 `telemetry.ts:138-150` 的 METRICS 为准，取全 13 个）

判定用语：**同口径** = 定义与对象相同，数值可直接比；**口径不同** = 抓的是同一类现象但定义不同，数值不可直接比；**仅一边** = 另一边没有对应读数。

| # | 指标 | 运行时定义 | 阈值 | 基线对应 | 判定 |
| ---: | --- | --- | --- | --- | --- |
| 1 | `arch.maxModuleLines` | 单个源文件最大行数，`scanRoot` 读入时取最大（`architecture.ts:215-218`），写行 `:346` | `ARCH_MAX_MODULE_LINES=1500`（提案线）、`ARCH_LARGE_MODULE_LINES=1000`（目标线）（`thresholds.ts:96-98`） | `size.json` → `kernel.summary.maxLines`（`measure-size.mjs:202`；`size.md:39`）与 `kernel.megamodules[0]`（`:177-179`） | 同口径（仅内核 src 半边）；运行时根集合更大，数值不同（见 §5 D10） |
| 2 | `arch.largeModules` | ≥ 1000 行源文件数（`architecture.ts:218`），写行 `:347` | `ARCH_LARGE_MODULES=2`（`thresholds.ts:99-100`） | `kernel.summary.megamoduleCount` / `kernel.megamodules[]`（`measure-size.mjs:177-179`、`:203-204`） | 同口径（阈值同为 1000）；范围不同 |
| 3 | `arch.duplicateGroups` | 同名导出且**归一化实现体完全相同**、实现体 ≥10 行、出现在 ≥2 个文件（`architecture.ts:118-161`、`:219-224`、`:227-237`），写行 `:348` | `ARCH_DUPLICATE_GROUPS=3`、`ARCH_DUPLICATE_MIN_LINES=10`（`thresholds.ts:101-104`） | `dupes.json` → `exportSymbols[]`（只比名字，`measure-dupes.mjs:671-695`）、`exactDuplicateGroups[]`（整文件 hash，`:548-570`）、`nearDuplicate.clusters[]`（5-gram Jaccard，`:572-661`） | 口径不同（三种基线判据都不等价，见 §4 第 6 项） |
| 4 | `arch.maintenanceRoundMs` | 上一张已结巡检单的耗时（`service.ts:442`；`architecture.ts:360`） | `ARCH_ROUND_MS=120000`（`thresholds.ts:105-106`） | 无（热路径微基准测的是函数，不是维护轮） | 仅运行时 |
| 5 | `arch.eventLoopLagP90Ms` | 20 次 `setImmediate` 排队延迟的 P90（`architecture.ts:283-295`、`:362-363`） | `ARCH_EVENT_LOOP_LAG_P90_MS=50`、`ARCH_LAG_SAMPLES=20`（`thresholds.ts:107-109`） | 无（基线热路径是静态热度 + 函数级微基准，`REPORT.md:50-99`） | 仅运行时 |
| 6 | `arch.idlePolledThreads` | 仍被订阅、但最新触发早于 7 天窗口（或从未有）的线程数，读 Store 线程表（`architecture.ts:276-281`、`:361`） | `ARCH_IDLE_POLLED_THREADS=5`、`ARCH_IDLE_THREAD_WINDOW_MS=7d`（`thresholds.ts:110-112`） | `polling.json` → `records[]`、`aggregates`、`overlaps`（静态循环盘点，`measure-polling.mjs:523-697`、`:813-877`） | 口径不同（运行时线程态 vs 静态循环清单） |
| 7 | `arch.sourceLines` | 扫描到的源文件物理行合计（`architecture.ts:216`），写行 `:349` | 参与增长判定（`ARCH_GROWTH_STREAK`，`thresholds.ts:113-114`） | `size.json` → `kernel.summary.totalLines` + `plugins.summary.totalCodeLines`（`measure-size.mjs:195`、`:317`） | 口径不同（根、扩展名、排除都不同） |
| 8 | `arch.sourceFiles` | 实际读到的源文件数（`architecture.ts:214`），写行 `:350` | — | `kernel.summary.fileCount` + 插件 `codeFileCount` 合计（`measure-size.mjs:194`、`:292`） | 口径不同（同上） |
| 9 | `arch.growthStreak` | 连续几期「行数变多且文件数没少」（截断期沿用上期）（`architecture.ts:333-336`），写行 `:351` | `ARCH_GROWTH_STREAK=3`（`thresholds.ts:114`） | 无（一次性快照，无时间序列） | 仅运行时 |
| 10 | `arch.snapshotAgeHours` | 快照年龄（小时，四舍五入）（`architecture.ts:353-356`） | `ARCH_SNAPSHOT_STALE_MS=8d`（`thresholds.ts:115-117`） | 无 | 仅运行时 |
| 11 | `arch.snapshotFresh` | 年龄 ≤ 8 天时写 1，否则缺键（`:357`） | 同上 | 无 | 仅运行时 |
| 12 | `arch.snapshotStale` | 与 11 互斥，写 1 或缺键（`:358`） | 同上 | 无 | 仅运行时 |
| 13 | `arch.unreadableFiles` | 读失败的源文件数（扫描里容错并记为下界，`architecture.ts:206-212`、`:270`），写行 `:352` | — | `dupes.json` → `meta.unreadable[]`（`measure-dupes.mjs:502`、`:514`、`:907`）；`size.json` → 插件 `items[].errors/walkErrors`（`measure-size.mjs:241-249`、`:302`） | 部分对应（同为 I/O 错误计数，对象与单位不同：运行时是「文件数」，基线是错误条目数组） |

### 2.1 仅基线有的读数（按四维）

- **体量**：字节合计、export/import 计数、每文件行数中位/P90、按目录聚合、插件代码/文档/资源分项与 Top 文件（`size.md:29-53`、`:91-102`、`:104`；`measure-size.mjs:192-209`、`:314-329`）。
- **重复**：完全相同文件组与冗余行、近似重复对/簇与可回收行、同名导出符号明细（`file:line`）、插件依赖重叠、插件同功能簇（`dupes.md:14-25`、`:27-60`；`measure-dupes.mjs:548-695`）。
- **热路径**：静态热度 Top 20（引用次数 × 函数行数）、6 个纯函数的运行时微基准与两遍偏差/验收（`REPORT.md:50-99`；`measure-hotpath.mjs:1-40`）。
- **轮询**：每条轮询的 `file:line`、间隔、唤醒/时、同资源/同间隔重叠、tick 成本微基准、盘点哈希（`polling.md:9`、`:14-16`、`:30-34`；`measure-polling.mjs:523-697`、`:813-877`）。

## 3. 基线四个维度 → 运行时有没有对应

| 基线维度 | 基线产物 | 运行时对应 | 对应程度 |
| --- | --- | --- | --- |
| 体量（size） | `size.json` / `size.md` | `arch.maxModuleLines`、`arch.largeModules`、`arch.sourceLines`、`arch.sourceFiles`；辅助 `arch.growthStreak`、`arch.snapshotAgeHours`、`arch.snapshotFresh`、`arch.snapshotStale` | 内核半边同口径；插件半边根不同（§5 D10），且基线多出字节/导出/分布等读数 |
| 重复（dupes） | `dupes.json` / `dupes.md` | `arch.duplicateGroups` | 只覆盖「重复」这一现象，判据不同；基线的整文件/近似/依赖重叠在运行时没有对应 |
| 热路径（hotpath） | `hotpath.json` / `hotpath.md` | `arch.eventLoopLagP90Ms`、`arch.maintenanceRoundMs` | 现象相关（卡顿），读数不同：运行时测事件循环排队与维护轮耗时，基线测函数静态热度与微基准吞吐 |
| 轮询（polling） | `polling.json` / `polling.md` | `arch.idlePolledThreads` | 现象相关，读数不同：运行时数「订阅了却没新触发」的线程，基线数「代码里注册了多少定时器、多久醒一次」 |

## 4. 共享定义清单与唯一出处

每一项：运行时定义（`architecture.ts`，必要时 `thresholds.ts`）↔ 基线定义（脚本行）↔ 实测差异。

1. **源码扩展名**
   - 运行时：`.ts .tsx .js .mjs .cjs`，两个根同一套（`architecture.ts:30-32`）。
   - 基线：内核只 `.ts .tsx`（`measure-size.mjs:36`、`measure-env.mjs:43`、`measure-hotpath.mjs:95`）；插件代码 `.ts .tsx .js .mjs .cjs`（`measure-size.mjs:37`）；重复维度另加 `.jsx .py .sh .ps1`（`measure-dupes.mjs:44-54`）；轮询另加 `.jsx`（`measure-polling.mjs:30`）。
   - 差异：运行时对内核 src 也会算 `.js/.mjs/.cjs`，基线体量/环境/热路径不会；基线重复/轮询会算 `.jsx/.py/.sh/.ps1`，运行时不会。当前内核 src 没有 `.js/.mjs/.cjs/.jsx` 文件、bundles 没有 `.jsx`，所以**今天扩展名集合本身不产生数值差**（探针：内核 src 扩展名只有 .ts/.tsx/.md/.css）。
2. **`.d.ts` / `.min.js` 排除**
   - 运行时：明确排除（`architecture.ts:32-33`，注释 `:30`「shipped code, not declarations or minified bundles」）。
   - 基线：体量/环境/热路径/重复没有排除（`.d.ts` 按 `.ts` 计）；轮询只额外跳过 `.min.`（`measure-polling.mjs:49-50`）。
   - 差异：内核 src 现有 1 个 `.d.ts`（`src/client/css.d.ts`，5 行）。同一根上基线 149 文件 / 35 090 行，运行时 148 / 35 085（探针根 A）。插件侧 `dsh-agy-link/assets/mermaid.min.js` 被基线体量计入、被运行时排除；该插件当前未挂载，所以今天没有运行时数值差。
3. **排除目录**
   - 运行时：`node_modules` 只走 `@local`；跳过 `.pnpm`、`.git`；某目录同时有 `src` 与 `lib`/`dist` 时只走 `src`（`architecture.ts:62-75`）。
   - 基线：体量列了 15 个排除目录（`measure-size.mjs:41-57`）；重复 5 个（`measure-dupes.mjs:41-42`）；轮询 10 个（`measure-polling.mjs:29`）；热路径/环境只扫内核 src、无排除（`measure-hotpath.mjs:90-98`）。
   - 差异：基线在插件根排除 `dist/build/...`，运行时只在 `src` 同时在旁时排除 `lib/dist`；两边都没有在内核 src 命中排除目录（探针：内核 src 无 node_modules 等）。基线记录的命中是 `dsh-agy-link/dist`（7 文件）与 `dsh-upgrade-center/.git`（47 文件）（`size.md:24-25`）。
4. **行数口径**
   - 运行时：`split(/\r?\n/)`，末尾空行不计（`architecture.ts:112-116`）。
   - 基线：先 CRLF/CR 归一为 LF 再切分，末尾换行不计（`measure-size.mjs:128-130`、`measure-env.mjs:77-83`；重复维度只数 `\n`，`measure-dupes.mjs:68-74`）。
   - 差异：只在「只有 CR 的旧式换行」上不同（基线算多行，运行时算一行）。探针在 149 个内核 src 文件与 364 个 profile 文件上逐文件比较两个公式：**零差异**；内核 src 也没有含 CR 而无 LF 的文件。
5. **千行巨石阈值**
   - 运行时：`ARCH_LARGE_MODULE_LINES = 1000`（`thresholds.ts:95-96`）。
   - 基线：`MEGAMODULE_THRESHOLD = 1000`（`measure-size.mjs:59`；`size.md:14`）。
   - 差异：**同值**。范围不同：基线只判内核，运行时判两个根（所以本机快照 16 个，基线内核 6 个）。
6. **重复实现判据**
   - 运行时：同名导出 + 归一化实现体（去空行/注释、折叠空白）完全相同 + ≥10 行 + ≥2 文件（`architecture.ts:118-161`、`:206-237`；阈值 `thresholds.ts:101-102`）。
   - 基线：整文件规范化 hash 相同（`measure-dupes.mjs:548-570`）；同名导出只比名字不比实现体（`:671-695`）；近似重复按 token 5-gram、Jaccard ≥ 0.8 且两文件都 ≥40 行、单链接聚类（`:56-58`、`:572-661`）。
   - 差异：三种基线判据都不等价于运行时判据。基线 `exportSymbols` 133 个（`dupes.md:23`），运行时 `duplicateGroups` 0（本机快照与探针）。运行时的判据更严，且能直接给出可合并的实现体与目标文件（`rsi/rules.ts:286-294`）；基线同名判据是 133 个符号、为 `ARCH_DUPLICATE_GROUPS=3` 的 44 倍，直接对齐会让规则几乎长期越线（推断，依据这两个数）。
7. **`@local` junction 去重**
   - 运行时：跟随 junction，按 `realpath` 去重（`architecture.ts:49`、`:56-58`、`:66-67`；测试 `tests/maintenance-arch.spec.ts` 的「lists only first-party source…」）。
   - 基线：不跟随。体量/环境遍历显式跳过符号链接（`measure-size.mjs:77-80`、`measure-env.mjs:69`），重复/轮询/热路径只下探 `isDirectory()` 的项；junction 在 Dirent 上是 `isSymbolicLink()=true, isDirectory()=false`（本机 profile 实测），因此整个 `@local` 在基线里都不可见。
   - 差异：运行时能看到 31 个挂载（30 个插件包 + 内核仓库），基线看到 0 个；基线直接扫 `bundles/*`，绕过 junction。
8. **构建产物优先**
   - 运行时：包目录同时有 `src` 与 `lib`/`dist` 时只扫 `src`；只有 `lib` 时照扫（已装插件的发布代码）（`architecture.ts:62-68`，注释 `:41-45`）。
   - 基线：插件根**总是**排除 `dist/build/out/...`，但**不排除 `lib`**（`measure-size.mjs:41-57`），也没有「有 src 就弃 lib」的规则。
   - 差异：`src+lib` 包：运行时只算 src，基线 src 与 lib 都算；`dist`-only 包：运行时算 dist，基线不算；`lib`-only 包：两边都算。当前 44 个插件里没有同时有 src 与 lib/dist 的（探针），所以今天没有数值差；这是为将来包结构留的口径差。
9. **第三方依赖不计**
   - 运行时：`node_modules` 下只走 `@local`，包内嵌套 `node_modules` 不再下探（`architecture.ts:38-40`、`:69-71`）。
   - 基线：体量/重复/轮询都排除 `node_modules`、`.pnpm`（`measure-size.mjs:41-57`、`measure-dupes.mjs:41-42`、`measure-polling.mjs:29`）。
   - 差异：**意图相同**，机制不同（运行时靠「只走 @local」，基线靠目录名排除）。基线因此也看不到 @local（第 7 项）。
10. **插件根范围**
    - 运行时：`pluginDir` = 活动 profile 根（`runtime.ts:455` 取 `ctx.baseUrl` 的目录；`index.ts:16-20` 与 `inspector.ts:164` 把同一目录当 profile 根读 `package.json` 与 YAML 层；`service.ts:443-444` 传入）。本机活动 profile `Cyber-Dragon` 的 `node_modules/@local` 有 31 个 junction：30 个指向 `bundles/<目录>`，1 个指向 `superagent-general` 仓库。
    - 基线：`bundles/*` 共 44 个目录（`measure-size.mjs:32-34`、`:306-310`）。
    - 差异：44 个基线插件目录里只有 30 个被挂载，14 个未挂载（`dsh-agy-link`、`dsh-boot-suite`、`dsh-brand-shimmer`、`dsh-effort-bars`、`dsh-evidence-links`、`dsh-inner-state`、`dsh-quota-bars`、`dsh-send-keys`、`dsh-sidebar-badges`、`dsh-subagent-closing`、`dsh-upgrade-center`、`dsh-web-passive`、`dsh-web-search-tavily`、`dsh-workspace-order`，按 junction 目标与 `size.json` 插件名比对）；运行时还会经内核 junction 看到部署仓库（已在本单修正，见 §5 D10）。因此基线的插件底数（67 421 代码行、684 文件）与运行时的插件半边**不可直接相减比较**。

## 5. 不一致裁决

每条：现象 → 裁决 → 依据。

- **D1 `.d.ts` 计不计** → **有意不同，不改**。运行时排除声明文件，是「只优化真正发布的代码」；基线是体检快照，多算 1 个 5 行的声明文件不影响任何结论。依据：`architecture.ts:30-33` 的注释、探针根 A（149 vs 148 文件、35 090 vs 35 085 行）。
- **D2 `.min.js` 计不计** → **有意不同，不改**。压缩产物不可维护；基线轮询也跳过 `.min.`（`measure-polling.mjs:49-50`），体量没跳是体量的口径。依据：`architecture.ts:32-33`、`dsh-agy-link/assets/mermaid.min.js` 存在。
- **D3 扩展名集合** → **有意不同，不改**。内核 src 是纯 TS/TSX，基线只取其体量；运行时扫描对象包含已安装插件的 JS 产物，必须认 `.js/.mjs/.cjs`。依据：`architecture.ts:31` vs `measure-size.mjs:36-37`；当前无数值差。
- **D4 排除目录** → **有意不同，不改**。两个根的性质不同：基线是构建目录的静态盘点，运行时是「已安装」的文件视图。依据：`architecture.ts:62-75` vs 各基线脚本的排除表。
- **D5 行数公式** → **有意近似，不改**。差只对 lone-CR 文件成立，仓库内没有这种文件。依据：探针逐文件比较零差异；`architecture.ts:112-116` vs `measure-size.mjs:128-130`。
- **D6 千行阈值** → **已一致**（1000 = 1000）。不改。
- **D7 重复判据** → **口径不同，两边都保留**。运行时的判据服务于「给 RSI 一个可合并的实现体 + 目标文件」，基线服务于「给人一份全量重复清单」。依据：`architecture.ts:118-161`、`measure-dupes.mjs:671-695`；基线同名导出 133 个（`dupes.md:23`，Top 是 `apply`/`name`/`inject` 这类惯例名，`dupes.md:45-51`），运行时「同名且同实现体」实测 0 组（本机快照与探针）——同名不等于可合并，把基线判据搬进运行时会大面积误报（推断，依据这两个数）。
- **D8 junction** → **有意不同，不改基线**。基线是离线只读快照，不跟随链接更安全、也可复现；运行时必须看到正在加载的包。依据：`architecture.ts:66-67`、`measure-size.mjs:77-80`、Dirent 实测。
- **D9 构建产物** → **有意不同，不改**。运行时「有源码就不看产物」；基线体量要盘全，只排除确定的构建目录。依据：`architecture.ts:62-68`、`measure-size.mjs:41-57`；当前无 `src+lib` 包。
- **D10 插件根范围** → **一半是设计，一半是 bug：已修**。
  - 设计不同：profile 是运行时实际加载的集合（30 个插件），bundles 是全量构建目录（44 个）；两者不可互换，不改基线。
  - 真实 bug：profile 把部署仓库本身挂成 `@local/superagent-general`，插件根因此把内核的 `tests/`、`scripts/`、`examples/` 当作插件代码。修复前实测：插件根 364 文件里 299 个来自内核 junction，其中 151 个在 `src` 之外、共 37 470 行；合并读数 364 文件 / 98 639 行 / 16 个巨石模块，其中 5 个巨石是内核测试文件（`tests/runtime.spec.ts` 2 313、`tests/core-engine.spec.ts` 2 219、`tests/sources.spec.ts` 2 075、`tests/maintenance-rsi-cycle.spec.ts` 1 271、`tests/runtime-concurrency.spec.ts` 1 010）。
  - 修法：`scanRoot` 在插件根上过滤「部署根之下、源码根之外」的文件（`architecture.ts:179-194`）；`scanArchitecture` 只在同时给了 `sourceDir` 时把 `dirname(sourceDir)` 作为部署根（`:248-252`）。没有第二套扫描实现，也没有新增指标。
  - 修后：合并 213 文件 / 61 169 行 / 11 个巨石模块 / 重复组 0 / 未截断；内核 src 仍只计一次。依据：`probe-arch.mjs` 修复前后输出（`probe-out/probe-arch-run.txt`）、测试「never counts the deployment repository outside its source root as plugin code」。
  - 边界（有意）：只给 `pluginDir`（例如直接从 profile 运行时），没有源码根就不知道部署根，内核挂载仍会被完整扫描（该情形下它是唯一的内核来源）；测试里钉住了这一边界。
- **D11 阈值** → **不改**，理由见 §6。

## 6. 阈值校准（用基线真实底数 + 本机真实快照推演）

数据：
- 基线冻结（`d5d2199`）：最大模块 1 943（`maintenance/rsi.ts`），巨石 6（`size.md:55-64`、`REPORT.md:23-26`）。
- 当前内核（`5368c98`）：最大 2 098、巨石 6（探针重跑）。
- 本机真实快照（`Cyber-Dragon` profile，修复前，快照 at=`2026-12-23T05:33Z`）：`maxModuleLines=2773`（`bundles/dsh-worldbook/index.js`）、`largeModules=16`、`sourceLines=98639`、`sourceFiles=364`、`duplicateGroups=0`、`growthStreak=0`；当天行（读取时的最新值）另有 `maintenanceRoundMs=191395`、`idlePolledThreads=10`、`snapshotAgeHours=1`、`snapshotFresh=1`（`probe-out/live-arch.txt:10`、`:13`）。

| 阈值 | 值 | 实测 | 会不会立项 | 评价 |
| --- | ---: | --- | --- | --- |
| `ARCH_LARGE_MODULE_LINES` | 1000 | 基线 6 个 / 当前 6 个 / 快照 16 个 | 计数线（不是提案线） | 与基线 `MEGAMODULE_THRESHOLD` 同值，合适 |
| `ARCH_MAX_MODULE_LINES` | 1500 | 1 943 / 2 098 / 2 773 | 越线（权重 1.30 / 1.40 / 1.85）；当天快照按权重排第 3，被 `ARCH_MAX_PATHS` 挤出 | 线合适：2 773 远高于 1 500 与 1 000 目标；不立项是 cap 的结果，不是线的问题 |
| `ARCH_LARGE_MODULES` | 2 | 6 / 6 / 16 | 越线（权重 3 / 3 / 8），当天排第 1 → 立项 | 线偏低但语义是「巨石不止一处」；按权重它会把相关的 `module-lines` 挤到第 3 |
| `ARCH_DUPLICATE_GROUPS` | 3 | 基线同名导出 133（不同判据）/ 运行时 0 / 快照 0 | 不会 | 合适：运行时可合并的重复确实是 0；基线同名判据 133 个是线的 44 倍，说明不能借基线判据 |
| `ARCH_ROUND_MS` | 120 000 | 当天行 191 395（单次读数） | 越线（权重约 1.59），排第 4 → 被 `ARCH_MAX_PATHS` 挤出 | 单次读数、仅一天样本、基线无对应读数 → **未核**，不据调线 |
| `ARCH_EVENT_LOOP_LAG_P90_MS` | 50 | 当天行缺键（未记到非零 P90） | 不会 | 没有真实读数，**未核** |
| `ARCH_IDLE_POLLED_THREADS` | 5 | 当天行 10 | 越线（权重 2），排第 2 → 立项 | 线有区分度（10 个空耗线程） |
| `ARCH_GROWTH_STREAK` | 3 | 快照 0 | 不会 | 需要 ≥3 周连续数据才能校准，**未核** |
| `ARCH_SNAPSHOT_TTL_MS` / `ARCH_SNAPSHOT_STALE_MS` | 7 天 / 8 天 | 快照年龄 1 小时 | 不会 | 合适：TTL 之后重扫，STALE 之前仍评估 |
| `ARCH_SCAN_MAX_FILES` | 2 000 | 基线轮询扫描 321 文件（内核 147 + 插件 174，`polling.md:8`）/ 当前内核 149 / profile 364 | 未截断 | 余量大 |
| `ARCH_SCAN_MAX_FILE_BYTES` | 512 KiB | 基线最大文件 `rsi.ts` 135 346 B（`size.md:59`） | 未截断 | 探针 profile 扫描 `截断 false`：没有文件因单个大小上限被跳过（否则最大模块不会是 2773 行的那一个，`architecture.ts:205-208`） |
| `ARCH_SCAN_MAX_TOTAL_BYTES` | 8 MiB | 基线内核 2 368 680 B（`size.md:34`） | 未截断 | 合适：探针 profile 扫描 `截断 false` |
| `ARCH_MAX_PATHS` | 2 | 当天有 4 条越线（large-modules 8、idle-polling 2、module-lines 1.85、round-time 1.59） | 只出最重 2 条（large-modules、idle-polling） | 合适：规则文档写明「只啃最重的一到两处」（`thresholds.ts:122-123`） |

结论：**不调阈值**。4 条越线里 `large-modules` 与 `module-lines` 都指向同一个最大文件（语义相关），`ARCH_MAX_PATHS=2` 最终只留 `large-modules` 与 `idle-polling`；`module-lines` 与 `round-time` 虽越线也被挤出，这是 cap 的设计，不是阈值错误。`round-time` 只有一天的一条读数（191 395 ms）、基线没有对应读数，无法校准 → 未核。若将来想避免多条线互斥，应改规则层的候选合并逻辑，而不是调阈值制造或抑制活动。

## 7. 验证

### 7.1 `pnpm check`（全绿）

命令与尾部（完整见 `probe-out/check.txt`）：

```
pnpm install --frozen-lockfile   → exit 0
$ pnpm check
$ pnpm typecheck && pnpm test && pnpm build
$ tsc --noEmit
$ vitest run
...
 Test Files  127 passed | 1 skipped (128)
      Tests  2223 passed | 22 skipped (2245)
   Duration  335.57s
...
✔ Build complete (12 085ms / 14 449ms)
exit: 0
```

`tests/maintenance-arch.spec.ts` 36 个用例全过（含本单新增的 1 个）。

### 7.2 探针（同一根上比较两边）

命令：`node probe-arch.mjs`（工单目录），输出原样落盘 `probe-out/probe-arch-run.txt`。要点：

```
== 根 A：内核 src（同一根） ==
基线（冻结 d5d2199）: 147 文件 / 33990 行 / 最大 1943 / 巨石 6
基线（现在重跑）   : 149 文件 / 35090 行 / 最大 2098 / 巨石 6
运行时 scanArchitecture: 148 文件 / 35085 行 / 最大 2098 (…/src/maintenance/rsi.ts) / 巨石 6 / 重复组 0
文件数差: 基线 149 - 运行时 148 = 1   （唯一差异：src/client/css.d.ts）
行数公式差异: （无）

== 根 B：插件 ==
基线 bundles/*（44 个目录）: 代码 67421 行 / 代码文件 175 / 最大插件 19928 行
运行时 profile（31 个 @local 挂载，其中 bundle 30 个）: 列出 364 个源文件 / 行 98639 / 最大 2773 (…/dsh-worldbook/index.js) / 巨石 16 / 重复组 0
  （仅插件根、没有 sourceDir 的边界情形）
profile 里与内核 src 重叠（被 seen 去重）的文件: 148
profile 里在部署根下但不在内核 src 的文件（被 own 过滤）: 151
插件半边行数公式差异: （无）
合并双根 scan: 文件 213 / 行 61169 / 最大 2773 / 巨石 11 / 重复组 0 / 截断 false
文件数核对: 合并 213 = 内核 148 + 插件根列出 364 - 重叠 148 - 过滤 151 = 213
```

另有 `probe-large.mjs`（16 个 ≥1000 行模块的归属：内核 src 6、内核 tests 5、插件 5）与 `probe-live-arch.mjs`（只读查询运行库的 KV 快照与当天指标行）。

### 7.3 HEAD 漂移

- 基线钉住 `d5d2199`（体量/重复/轮询）与 `e8f64fe`（热路径），见 `arch-baseline/README.md:183-192`、`REPORT.md:156-169`。
- 当前共享检出 HEAD = `5368c98`；`main` = `d3548e6`（`5368c98` + 一笔只改 `docs/UPSTREAM.md` 的提交，`git diff --stat 5368c98..d3548e6`），本分支已合入它。`d5d2199` 是 `5368c98` 的祖先（`git merge-base --is-ancestor` exit 0），所以「基线 → 现在」的差值里含 HEAD 漂移，不能全归因于口径。探针数字不因合入 `d3548e6` 变化（内核 src 未动）。
- 本机真实快照 `2026-12-23T05:33Z` 是修复前的读数；修复后的代码要等下周快照或部署后重扫才会写回 KV。

## 8. 未核与遗留

1. **跨根重复组不合并**：`scanRoot` 的 `groups` 是每个根各自一份（`architecture.ts:199-237`），所以同名同体的导出若一个在内核 src、一个在插件里，不会被计成一组。基线没有对应判据；当前两处读数都是 0。本单不改（属于重复检测的内部口径，与基线对齐无关），记为遗留。
2. **`idlePolledThreads` 对坏 `lastAt` 不记空耗**：`Date.parse` 失败时 `NaN < since` 为 false（`architecture.ts:276-281`），与快照 `at` 的「坏值按陈旧处理」不一致。没有实测到坏值，未改。
3. **`arch.eventLoopLagP90Ms` 没有真实读数**（当天行缺键），阈值 50 ms 是否合适未核。
4. **`arch.growthStreak` 阈值**需要 ≥3 周连续快照才能校准，未核。
5. **基线 HEAD 漂移**：体量/重复/轮询冻结在 `d5d2199`，热路径在 `e8f64fe`，`env.json` 重钉到 `e8f64fe`，`check-consistency` 因此有 3 个 FAIL（`REPORT.md:174`）——是该单的如实记录，本单不修基线。
6. **基线插件字节漂移 +180**（`REPORT.md:165`）与本单无关，未核。
7. **微基准不可导入项**（`swarm/board.ts`、`swarm/scheduler.ts` 等，`REPORT.md:166`）未核。
8. **插件根集合差异**：基线 44 个目录 vs profile 挂载 30 个，原因（哪些插件为何未挂载）是 profile 配置，不是本单能核的范围；本单只记录可数的差异。

## 9. 复现

- 取 worktree：`git -C "...\vendor\superagent-general" worktree add "...\wt-arch" -b agent/89ade4af-arch main`
- 依赖：`pnpm install --frozen-lockfile`（worktree 内，`node_modules/` 与 `lib/` 均被 `.gitignore` 忽略）
- 全量检查：`pnpm check`
- 探针（工单目录，只读源码与基线数据）：
  - `node probe-arch.mjs` → `probe-out/probe-arch.json`、`probe-out/probe-arch-run.txt`
  - `node probe-large.mjs`
  - `node probe-live-arch.mjs` → `probe-out/live-arch.txt`（只读打开运行库）
- 基线重跑（只读，输出重定向到工单目录）：`$env:SIZE_OUT_DIR="...\probe-out"; node "...\arch-baseline\scripts\measure-size.mjs"`
- 基线原样复现：`pwsh -File scripts/run-all.ps1`（`arch-baseline/README.md:25-27`）
