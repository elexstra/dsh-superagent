/** Validation bounds shared between host schemas and management panel forms. */
export const LIMITS = {
  ruleName: 100,
  ruleInstruction: 2000,
  evalTimeoutSeconds: { min: 30, max: 600 },
  maxWorkers: { min: 1, max: 16 },
  prepareCommand: 4000,
  /** 执行器兜底模型链最多这么长（主模型之外）。 */
  modelFallbacks: 5,
  /** 一个 follow-up 标签最多这么长（一个能定义性质的词），标签集最多这么多个。 */
  followupTag: 24,
  followupTags: 60,
  promptMaxChars: { min: 1000, max: 1_000_000 },
  admissionContextMaxPages: { min: 1, max: 100 },
  admissionContextTimeoutMs: { min: 1, max: 90_000 },
  /**
   * 每轮固定前缀的静态上限，口径见 `tests/tax.spec.ts`：组合后的默认提示词分段、内置技能注册行、
   * 本插件注册的工具说明，orchestrator / worker / review 三个角色各一组。review 只计 `reviewPrompt` 与它拿到的
   * `REVIEW_TOOLS` 那些工具说明（review 会话不挂 policy 段、不注册技能）。只量静态可控部分，宿主的系统提示、
   * 工具 schema、会话历史不在内。上限按实测留余量，不是实测值本身。
   * 2026-12-07：核查判据（follow-up 进池前必须核过）进 Router 提示词与 `orchestrator_verify` 说明，字符仍在上限内，
   * 判据几乎全是中文，字节升到 37_390，于是字节上限从 36_000 调到 38_000；字符上限不变。
   * 2026-12-08：review 的提示词补一句「等已订阅的外部触发时不重派」，review 由 3_793 升到约 3_873 字符，原 3_800 的
   * 上限不够，调到 3_950；字节同步从 6_400 调到 6_700。
   * 2026-12-21（0f79746b）：按角色拆固定前缀——只对单一角色成立的规则移出共享段，同一事实只留一处定义，重复措辞压缩。
   * 合入 main 793073f 后：worker 14_125/20_227 → 8_903/14_493，orchestrator 28_982/37_074 → 25_734/33_652，
   * review 3_781/6_193 → 3_555/5_967（review 的上限没动）。上限按实测只降不升，没有一处上调：
   * worker 余 11.9%、orchestrator 余 11.0%、review 余 10.0%。
   * 2026-12-21（0f1662e2，0f79746b 的后续）：只压措辞，同一事实一处定义、另一处引用：admission 的 requires_design_decision
   * 不再复述「定时任务的频率、时间与实现方式属于执行方法」（上文已定义），reviewPrompt 的两句 send_message 合成一句。
   * orchestrator 26_015/33_933 → 26_001/33_891，review 3_555/5_967 → 3_537/5_939，worker 不变 8_903/14_493；上限一个都没动。
   * 2026-12-27（工单 d3d9646501f2d2a0ccb22f5812078e9b）：目标 orchestrator 静态前缀低于 90%；在合流 main 3351f85（b093a008 的 origin/main 提示词）与本次 hold/队列改动后实测 25992/28900 字符、31518/37900 字节（89.9%/83.2%），worker 8376/10100、12780/16600，review 3116/3950、5576/6700；9fca4a4 的旧基线措辞收敛因 origin/main 提示词覆盖按主线语义解冲突，不抬上限、不改语义。
   * 2026-12-30（工单 f21b82b26cec4d8503679f0c17da0805 / RSI rsi-20261230-1402-206）：收敛 orchestrator 静态税至 90% 以下；只压 orchestrator-only 提示词措辞（dispatch/replies 同义压缩），不改逻辑/工具/技能/共享段/上限。orchestrator 26331/28900 字符、32103/37900 字节（91.1%/84.7%）→ 25989/28900、31763/37900（89.9%/83.8%），worker 8496/10100、13204/16600，review 3201/3950、5813/6700 不变。
   * 余量与最新实测见 `docs/PROMPTS.md` 的静态税段落（单一来源）；本文件只记上限与调整依据。
   */
  staticPrefix: { orchestrator: { chars: 28_900, bytes: 37_900 }, worker: { chars: 10_100, bytes: 16_600 }, review: { chars: 3_950, bytes: 6_700 } },
} as const
