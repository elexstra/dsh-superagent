/**
 * The tools a Session must call before its turn ends, by role, and how many turns in a row may miss them.
 */

/**
 * The tools a Session must call before its turn ends, by role: a worker stamps what became of its turn with
 * `orchestrator_report`, and a review layer moves the ticket with `orchestrator_review_result` or hands the step to its
 * executors with `subagent`.
 * 2026-11-24 工单：没拿工具盖戳交差的不许过门，轮次结束没上报的要直接打回重跑。此前 worker 的轮次没报告时 Executor
 * 直接写 `waiting` 过门，review 的轮次没调工具时整条链静默停住，两种漏报都只能靠人事后 request_status 才发现。
 * 2026-12-12：蜂群里 review 用 `subagent` 派执行体，给结论仍走 `orchestrator_review_result`；派工工具
 * `orchestrator_authorize` 也留着当戳——蜂群里它记 hold 与计划，回滚到 `swarm=false` 时它仍是唯一的派工路径
 * （2026-12-19 灰度已通过，旧路退役，只在回滚时保留，见 docs/USER-GUIDE.md）。
 * 2026-12-19：`swarm_decide` 是批复审批包的动作，同样算 review 的一步（它是会话 scope 的工具，不占静态税）。
 */
const STAMP_TOOLS = { worker: ['orchestrator_report'], review: ['orchestrator_review_result', 'subagent', 'orchestrator_authorize', 'swarm_decide'] } as const

/** 同上，导出给 `tests/swarm-review.spec.ts` 钉「review 的戳是给结论、派子代理或 authorize 派工」。 */
export { STAMP_TOOLS }

export type StampRole = keyof typeof STAMP_TOOLS

/** The turns in a row one step of a ticket takes without its stamping tool before the miss becomes a visible `failed` (2026-11-24). */
export const STAMP_LIMIT = 2
