/**
 * The guardrails the inspection probes, the inspection sheets and the RSI rules both judge on, defined once here so a
 * warning boundary and the proposal that reacts to it cannot drift apart. They depend on nothing in this module.
 */

/** Static-prefix pressure at or above this share of `LIMITS.staticPrefix` warns in the inspector and proposes in RSI. */
export const TAX_PRESSURE = 0.9
/** The pooled follow-up count from which the tail backlog warns in the inspector and aggregation is proposed in RSI. */
export const FOLLOWUP_BACKLOG = 20
/** The most sheets one assessment merges: a cap, not a trigger - the dynamic schedule (卷宗 §4.1) decides when. */
export const RSI_BATCH_SHEETS = 24
/** The idle floor's first step: a waiting queue is scanned once it has waited this long (the panel shows it as the next merge). */
export const RSI_MERGE_INTERVAL_MS = 12 * 60 * 60 * 1000
/**
 * The rolling window's three layers (卷宗 §4.1) and the dynamic schedule over them: an anomaly spike is judged in the
 * last 24 hours, a recurrence in 72 (`RSI_RECURRENCE_WINDOW_MS`), a trend over the panel's 7 days.
 */
export const RSI_SPIKE_WINDOW_MS = 24 * 60 * 60 * 1000
/** One cause class recurring across this many different instances inside the spike window is an anomaly spike. */
export const RSI_SPIKE_MIN_INSTANCES = 3
/** After one spike triggered an assessment, the same class waits this long before it triggers another. */
export const RSI_SPIKE_DEBOUNCE_MS = 30 * 60 * 1000
/** The rework share of the last this-many ended tickets that makes a spike on its own (against `REWORK_RATE`). */
export const RSI_SPIKE_TICKETS = 10
/** Active cadence: this many completed tickets since the last assessment, and at least this long since it. */
export const RSI_ACTIVE_BATCH = 8
export const RSI_ACTIVE_MIN_GAP_MS = 4 * 60 * 60 * 1000
/** The idle floor's outer bound: however quiet it is, the rule scan runs at least this often. */
export const RSI_IDLE_MAX_MS = 24 * 60 * 60 * 1000
/** An assessment waiting for the front hall is reminded after this long, and every interval after each reminder. */
export const RSI_REVIEW_REMIND_MS = 12 * 60 * 60 * 1000
export const RSI_REVIEW_REMIND_INTERVAL_MS = 24 * 60 * 60 * 1000
/** The most optimization paths one RSI batch carries, and how often a path must recur before it counts as evidence. */
export const RSI_MAX_PATHS = 5
export const RSI_EVIDENCE_MIN_OCCURRENCES = 2
/** A sheet slower than this (or than `INSPECTION_DURATION_REGRESSION` times the earlier median) is an optimization path. */
export const INSPECTION_SLOW_MS = 10 * 60 * 1000
export const INSPECTION_DURATION_REGRESSION = 1.5
/** Reworked tickets at or above this share of completed ones mean the review gate sends work back too often. */
export const REWORK_RATE = 0.3
/** The smallest denominator a rate rule accepts: a ratio over a handful of events is noise, not evidence. */
export const RSI_MIN_SAMPLES = 10
/** Review returns at or above this share of the reviewed reports mean the report gate and the worker disagree. */
export const REVIEW_RETURN_RATE = 0.3
/** Interrupted assignments at or above this count are a reload hotspot; recovery below the share is a resume failure. */
export const RELOAD_INTERRUPT_MIN = 3
export const RELOAD_RECOVER_RATE = 0.5
/** Open held tickets at or above this count are a hold hotspot; one stuck fingerprint seen this often is a zombie. */
export const HOLD_HOTSPOT = 3
export const HOLD_ZOMBIE_RECURRENCE = 3
/**
 * Class-only gate (卷宗 §4.2 门禁一): instance fingerprints (one ticket, trigger or session) never enter RSI on their
 * own. One cause class needs this many different instances - or a full continuous recent window of sheets - to qualify.
 */
export const RSI_CLASS_MIN_INSTANCES = 3
export const RSI_CLASS_FULL_SAMPLES = 3
/**
 * The sliding window a recurrence is judged in (卷宗 §4.1's middle layer): a fingerprint whose latest round is still
 * mismatch but whose repeats are older than this is history, not a live recurrence.
 */
export const RSI_RECURRENCE_WINDOW_MS = 72 * 60 * 60 * 1000
/**
 * Live re-verify (卷宗 §4.2 门禁二): the sub-window a metric (or the latest probe round) must still be over its line
 * in before a candidate becomes an assessment; a candidate that went green inside it is dropped.
 */
export const RSI_LIVE_WINDOW_MS = 6 * 60 * 60 * 1000
/**
 * After a matching ticket deployed, its class stays out of RSI for this long: the change has not run through the
 * minimum observation samples yet, so re-proposing it would be duplicate work.
 */
export const RSI_DEPLOY_OBSERVATION_MS = 24 * 60 * 60 * 1000
/** 维1 阶段瓶颈的提案线：待关单→关单中位（分钟）与施工 P90（分钟），越线先说清是哪一段。 */
export const STAGE_CLOSE_LAG_MIN = 60
export const STAGE_WORK_P90_MIN = 120
/** 维3 蜂群效能：一单的产出比下限，与同一张看板上续跑提醒的热点线。 */
export const SWARM_OUTPUT_RATIO = 0.5
export const SWARM_NUDGE_HOTSPOT = 3
/** 维4 工具摩擦：最高一类失败占全部失败调用的份额线（过了就是「集中」，否则是「分散」）。 */
export const TOOL_FAILURE_SHARE = 0.5
/** 维5 上下文健康：每单派工轮次中位线与一次窗口内的 compaction 次数线。 */
export const CONTEXT_ASSIGNMENTS_MEDIAN = 3
export const CONTEXT_COMPACTIONS = 5
/** 维6 模型稳定：格式错 + 超时 + 限流占失败报告的份额线。 */
export const MODEL_ERROR_SHARE = 0.5
/** 分级验效窗（卷宗 §4.4）：快验最早 24h、最晚 48h、新样本数；长验最短 5 天。7 天仍是兜底（`OBSERVATION_DAYS`）。 */
export const RSI_VERIFY_FAST_MS = 24 * 60 * 60 * 1000
export const RSI_VERIFY_FAST_MAX_MS = 48 * 60 * 60 * 1000
export const RSI_VERIFY_FAST_SAMPLES = 10
export const RSI_VERIFY_LONG_MS = 5 * 24 * 60 * 60 * 1000

/**
 * 维7 架构健康（architecture.ts 的扫描口径与 arch.optimize 规则共用）：全部是「实测瓶颈」的线和扫描的有界上限。
 * 扫描有界是硬要求：一轮体检最多读这么多文件、这么多字节，超过就截断并在快照上记 truncated，绝不无限读下去。
 */
/** 一个模块算巨石的源码行数线（最大模块行数的「拆到多小」目标也是它）。 */
export const ARCH_LARGE_MODULE_LINES = 1000
/** 最大模块行数的提案线：单文件超过它就先拆。 */
export const ARCH_MAX_MODULE_LINES = 1500
/** 巨石模块数的提案线。 */
export const ARCH_LARGE_MODULES = 2
/** 重复实现的最小归一化实现体行数：更短的同名同体导出是巧合，不是重复。 */
export const ARCH_DUPLICATE_MIN_LINES = 10
/** 重复实现组的提案线。 */
export const ARCH_DUPLICATE_GROUPS = 3
/** 维护轮耗时（毫秒）的提案线。 */
export const ARCH_ROUND_MS = 120_000
/** 事件循环延迟 P90（毫秒）的提案线，以及一轮采样的次数。 */
export const ARCH_EVENT_LOOP_LAG_P90_MS = 50
export const ARCH_LAG_SAMPLES = 20
/** 仍被订阅、窗口内无新触发的线程数的提案线，与判定「无新触发」的窗口。 */
export const ARCH_IDLE_POLLED_THREADS = 5
export const ARCH_IDLE_THREAD_WINDOW_MS = 7 * 86_400_000
/** 连续几期源码只增不减判为膨胀。 */
export const ARCH_GROWTH_STREAK = 3
/** 周快照有效期：7 天内同一快照不重扫；超过 8 天算不新鲜，规则不再评估（有效期 + 1 天余量）。 */
export const ARCH_SNAPSHOT_TTL_MS = 7 * 86_400_000
export const ARCH_SNAPSHOT_STALE_MS = 8 * 86_400_000
/** 一轮扫描的硬上限：最多文件数、单文件字节、总字节。 */
export const ARCH_SCAN_MAX_FILES = 2000
export const ARCH_SCAN_MAX_FILE_BYTES = 512 * 1024
export const ARCH_SCAN_MAX_TOTAL_BYTES = 8 * 1024 * 1024
/** 一轮 arch.optimize 最多带出的路径数：只啃最重的一到两处。 */
export const ARCH_MAX_PATHS = 2
/**
 * 组件画像榜单（快照 `components[]`）最多保留的组件数：按源码行数降序取前这么多。
 * 整次扫描覆盖的组件总数另记 `componentsTotal`，所以榜单之外仍有几件一眼可见。
 */
export const ARCH_COMPONENT_TOP = 12
/** 每份样例清单（死导出 `file:symbol`、孤儿文件、闲置包名）最多留多少条：只给定位线索，不是全量账本。 */
export const ARCH_SAMPLE_LIMIT = 8
/**
 * 一次体检所有组件共享的硬总预算：总共最多读这么多源码文件、这么多字节。
 * 单根上限（`ARCH_SCAN_MAX_FILES` / `ARCH_SCAN_MAX_TOTAL_BYTES`）继续各自生效，两者取小者；
 * 组件再多也不会让一次扫描越过这里，越过就截断并在快照上记 `truncated`。
 */
export const ARCH_SCAN_BUDGET_FILES = 6_000
export const ARCH_SCAN_BUDGET_BYTES = 32 * 1024 * 1024

/**
 * 维7 运行时性能与算力开销（perf.*，读当日遥测行）：维护轮耗时按当日滚动分布读 P50/P90。
 * 少于 `PERF_ROUND_MIN_SAMPLES` 个慢通道样本不写 P90 —— 一两次样本的 P90 只是毛刺，不能拿来判「轮次变慢」，
 * 规则判定用 P90（`perf.roundP90Ms`）替代单点末值 `arch.maintenanceRoundMs`（后者保留兼容，仍是最新一轮）。
 * P90 提案线沿用维护轮的历史线 `ARCH_ROUND_MS`（120000ms），不高于它。
 */
export const PERF_ROUND_MIN_SAMPLES = 5
export const PERF_ROUND_P90_MS = ARCH_ROUND_MS
/** 当日滚动轮耗时样本在 KV 里最多保留的条数（15 分钟一轮约 96 轮/日，留出余量）。 */
export const PERF_ROUND_SAMPLES_MAX = 128
/**
 * 维7 静态上下文冷面（surface.*）：事件流近这么多天里一次都没调用过的已注入工具/技能算「冷」。
 * 零调用的名称（按注册行长度从重到轻）最多在 KV 里留 `SURFACE_TOP` 条，供靶标与提案点名最该删的那几个。
 */
export const SURFACE_ZERO_CALL_DAYS = 30
export const SURFACE_TOP = 8
/**
 * 维3 蜂群异常回收门禁（Stage B 的规则读它）：调度器状态里一单的重试回收次数（跨看板累加）到这条线就立项查根因。
 * 续跑提醒热点线 `SWARM_NUDGE_HOTSPOT`（3）管的是一张看板的催促次数；重试回收是更重的浪费（一次回收 = 一次
 * 被打断/重启的重来），线取高一个量级（10）。只有阈值定义在这里，规则不在这里。
 */
export const SWARM_RECLAIMS_HOTSPOT = 10
/** 维7 减法与反熵增的提案线（arch.optimize 的候选）：死导出、孤儿文件、闲置未挂载包与净膨胀行数。 */
export const ARCH_DEAD_EXPORTS = 5
export const ARCH_ORPHAN_FILES = 3
export const ARCH_UNUSED_BUNDLES = 1
/** 相对上一份快照的净增行数到这条线就立项看「只加不删」。 */
export const ARCH_NET_LINE_GROWTH = 1_000
/** 维7 运行时性能的提案线（perf.overhead 规则）：RSS / 堆 / SQLite 体积（MB）与热重载耗时（ms）。 */
export const PERF_RSS_MB = 1024
export const PERF_HEAP_MB = 512
export const PERF_DB_MB = 256
export const PERF_RELOAD_MS = 5_000
/** 冷面静态税的提案线：近窗口内零调用的已注入工具 / 技能数量到这条线就点名列 Top 名称。 */
export const SURFACE_ZERO_CALL_MIN = 1
/** 外源进件转化（external_conversion 主轴）：投递到落地的最低转化率线。 */
export const INTAKE_LANDING_RATE = 0.5
/** 四主轴排序：每轮评估优先聚焦的最痛路径数（评估单仍最多带 RSI_MAX_PATHS 条，兼容旧口径）。 */
export const RSI_FOCUS_PATHS = 3
