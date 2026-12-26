/**
 * 核查（2026-12-07 主人定案）：orchestrator 负责单据层面的调度而不负责工作，follow-up 是建单入口，所以 review 列出的
 * 每条 follow-up 进池前必须过 `orchestrator_verify`。四个结论各管一件事——confirmed 进池，rejected 是断言不成立，
 * invalid 是现象为真但设计本意如此（design 必须指出依据的 文件:行），unverified 是还没有一手来源；后三者都不进池，
 * 且不重开 review。
 *
 * 最后一组用例是真实案子的回归：源单 4f5a0801 的 review 把 state/verify-all.mjs 的一行提醒抄成了 follow-up
 * （「最近一次启动没有 proxy 装载行，web_search 会直连 api.tavily.com 吃 ECONNRESET；查 profile 里 - id: proxy 是否
 * 在启用清单」），它在 01:40 被派出去核了 85 秒、15 分钟后建单作废。这条按判据该是 invalid，design 指向
 * bundles/dsh-proxy/index.js 的模块注释。
 */
import { afterEach, beforeEach, expect, it } from 'vitest'
import { feishu, startRuntime, type Host , tagged} from './fixtures/host.ts'
import { designProblem, factsProblem, citationOf, type Ticket } from '../src/core/index.ts'
import { verifyDecision } from '../src/app/notices.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })

let sequence = 0
/** 一张结束的工单，review 列出 `items`。 */
async function endedWith(items: readonly string[]) {
  sequence += 1
  const { ticket, sessionId } = await h.acceptedTicket(feishu(`check-${sequence}`, '@bot 修一下回归'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done.' })
  await h.runTool(`review-${ticket.id}`, 'orchestrator_review_result', { ticket_id: ticket.id, passed: true, followups: tagged([...items]) })
  // 2026-12-20：review 只交预结案，orchestrator 正式关单后条目才等核验。
  h.runtime.engine.closeTicket(ticket.id)
  await h.runtime.idle()
  return ticket.id
}
/** 主会话给一条结论。 */
const judge = (ticketId: string, verdicts: Record<string, unknown>[]) =>
  h.runTool(h.runtime.masterId, 'orchestrator_verify', { ticket_id: ticketId, verdicts }) as Promise<{ pool: string[]; unjudged: string[]
    verdicts: { state: string; items: string[] }[] }>
const check = (followups: string[], state: string, extra: Record<string, unknown> = {}) => ({ followups, state,
  facts: '清单说回归测试没补 → file:tests/stage.spec.ts:1 → 读得到这一行，测试在', reason: '看过一手来源。', ...extra })

/** 等这张工单的 review 会话注册好（开单之后要等它起来才能派工）。 */
const reviewReady = async (id: string) => {
  for (let turn = 0; turn < 200; turn++) {
    if (h.tools.get(`review-${id}`)?.has('orchestrator_authorize')) return
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error(`review-${id} never registered`)
}

const issue = '最近一次启动没有 proxy 装载行，web_search 会直连 api.tavily.com 吃 ECONNRESET；查 profile 里 `- id: proxy` 是否在启用清单'
const design = 'bundles/dsh-proxy/index.js:1-14 模块注释：本机中间设备会重置 api.tavily.com 的连接——2026-10-01 实测，'
  + '直连报「基础连接已经关闭: 发送时发生错误」（TLS 握手中被 RST），经 7897 才通，所以 Tavily 搜索必须走本机代理。'

it('lands an invalid verdict with its design ground, keeping the item out of the pool', async () => {
  const ticketId = await endedWith([issue])
  const judged = await judge(ticketId, [check([issue], 'invalid', { design, reason: '装载行在，代理本就是设计的一部分：无效需求。' })])
  expect(judged).toMatchObject({ verdicts: [{ state: 'invalid', items: [issue] }], pool: [], unjudged: [] })
  const stored = h.runtime.store.tickets.get(ticketId)!
  expect(stored.followupVerdicts).toEqual([expect.objectContaining({ state: 'invalid', design, items: [issue] })])
  // 判死的条目开不出单，也不再欠主会话一条核查决策。
  await expect(h.runTool(h.runtime.masterId, 'orchestrator_followup', { ticket_id: ticketId, followups: [issue] })).rejects.toThrow(/not confirmed/)
  expect(verifyDecision(stored, h.runtime.store.tickets.list())).toBeUndefined()
})

it('separates rejected from invalid: the same item is judged one way or the other, never both', async () => {
  const ticketId = await endedWith([issue])
  // L1 不过：断言点名的行读不到 → rejected。
  const rejected = await judge(ticketId, [check([issue], 'rejected',
    { facts: '清单说这一行在 → file:state/verify-all.mjs:999999 → 文件没有这一行', reason: '现象读不到，事实不成立。' })])
  expect(rejected).toMatchObject({ verdicts: [{ state: 'rejected' }], pool: [] })
  expect(h.runtime.store.tickets.get(ticketId)!.followupVerdicts![0]).not.toHaveProperty('design')
  // 同一条已终判：换一个结论再判被拒，两种判法的痕迹不会混在一处。
  await expect(judge(ticketId, [check([issue], 'invalid', { design })])).rejects.toThrow(/already has its verdict/)
  expect(h.runtime.store.tickets.get(ticketId)!.followupVerdicts).toHaveLength(1)
})

it('records an unverified item as invalid once the chain is at its deepest layer, instead of sending it back', async () => {
  // 开单闸到两代（2026-12-12 第 6 条），新链再也走不到第五层，所以这条兜底只有库里已有的旧记录会碰到：
  // 直接落一条第五层的单，再判它一条没有一手来源的条目。
  const at = '2026-12-01T00:00:00.000Z'
  for (let layer = 0; layer <= 4; layer++) {
    const id = `chain-${layer}`
    h.runtime.store.tickets.save({ id, title: id, decisionId: `decision-${id}`, createdAt: at, updatedAt: at,
      mandate: { scope: layer ? `链条第 ${layer} 层` : '链根', strength: 'explicit' }, channels: [], assignments: [], inputs: [],
      undelivered: [], ended: { at, by: 'executor', outcome: 'completed' },
      origin: { triggerId: 'chain-trigger', triggerIds: [], ...layer ? { followupOf: `chain-${layer - 1}` } : {} },
      ...layer === 4 ? { followups: ['链条第 5 层'] } : {} } as unknown as Ticket)
  }
  const deepest = await judge('chain-4', [check(['链条第 5 层'], 'unverified', {
    facts: '这一条只在 review 的措辞里 → ticket:chain-4 的 review 正文 → 回溯不到更早的一手行', reason: '没找到一手来源。' })])
  const verdict = h.runtime.store.tickets.get('chain-4')!.followupVerdicts!.at(-1)!
  expect(verdict.state).toBe('invalid')
  expect(verdict.reason).toContain('链已到第 5 层')
  expect(deepest.pool).toEqual([])
})

it('refuses an invalid verdict whose design ground is not a path and line inside the closed scope', async () => {
  const ticketId = await endedWith([issue])
  await expect(judge(ticketId, [check([issue], 'invalid', { design: '设计上本来就是这样的' })]))
    .rejects.toThrow(/needs the path and line/)
  await expect(judge(ticketId, [check([issue], 'invalid', { design: 'src/app/runtime.ts:1 这里写着它是这么设计的' })]))
    .rejects.toThrow(/outside that scope/)
  // 同一份依据写进 design 才算数：没被判死的条目仍在池外，但没有留痕。
  expect(h.runtime.store.tickets.get(ticketId)!.followupVerdicts).toBeUndefined()
})

it('refuses a verdict with no first-hand source, and one that names an item the ticket does not list', async () => {
  const ticketId = await endedWith([issue])
  await expect(judge(ticketId, [check([issue], 'rejected', { facts: 'review 说这一行不在，我信它' })]))
    .rejects.toThrow(/fact check it rests on/)
  await expect(judge(ticketId, [check(['清单上没有的这一条'], 'confirmed')])).rejects.toThrow(/lists no such follow-up/)
})

it('admits a confirmed item to the pool, and the ticket is then open to a new ticket as before', async () => {
  const ticketId = await endedWith(['补一条回归测试', '更新 CHANGELOG'])
  const judged = await judge(ticketId, [check(['补一条回归测试'], 'confirmed'), check(['更新 CHANGELOG'], 'invalid', {
    design: 'prompts/orchestrator.md:10 CHANGELOG 由每次提交一并带出，不在 follow-up 里单独做',
    reason: '这条按设计已由本单的改动覆盖，无效。',
  })])
  expect(judged).toMatchObject({ pool: ['补一条回归测试'], unjudged: [], verdicts: [{ state: 'confirmed', items: ['补一条回归测试'] },
    { state: 'invalid', items: ['更新 CHANGELOG'] }] })
  const opened = await h.runTool(h.runtime.masterId, 'orchestrator_followup', { ticket_id: ticketId,
    followups: ['补一条回归测试'] }) as { ticket_id: string }
  expect(h.runtime.store.tickets.get(opened.ticket_id)!.mandate.scope).toBe('补一条回归测试')
})

/**
 * 真实案子的回归：一条提醒被当成缺陷事实、做成建单需求。判据三问里第 3 问就把它拦住——
 * 现象即使为真（`web_search` 直连 Tavily 确实不通），设计也明说 Tavily 必须经本机代理。
 */
it('judges the 4f5a0801 proxy-reminder follow-up invalid against the dsh-proxy module comment', async () => {
  const ticketId = await endedWith([issue])
  const judged = await judge(ticketId, [check([issue], 'invalid', { design,
    facts: '装载行在最近一次启动的日志里 → log:desktop-next-2026-12-06.1.jsonl:22 → dsh-proxy: 默认直连，仅 api.tavily.com 经 7897\n'
      + '同一 runId 的请求行仍在 → log:desktop-next-2026-12-07.0.jsonl:00:38:36 → POST api.tavily.com 经 127.0.0.1:7897\n'
      + 'Tavily 必须走代理是设计 → file:bundles/dsh-proxy/index.js:1 → 直连报「基础连接已经关闭」，经 7897 才通',
    reason: '现象不成立，且代理本就是设计的一部分：这条提醒不构成建单需求。' })])
  expect(judged).toMatchObject({ verdicts: [{ state: 'invalid' }], pool: [], unjudged: [] })
  const verdict = h.runtime.store.tickets.get(ticketId)!.followupVerdicts![0]!
  expect(citationOf(verdict.design!)).toEqual({ path: 'bundles/dsh-proxy/index.js', line: 1 })
  expect(verdict.design).toContain('Tavily 搜索必须走本机代理')
  // 没有下文：不开单、不重开 review、不再欠决策。
  await expect(h.runTool(h.runtime.masterId, 'orchestrator_followup', { ticket_id: ticketId, followups: [issue] })).rejects.toThrow(/not confirmed/)
  expect(verifyDecision(h.runtime.store.tickets.get(ticketId)!, h.runtime.store.tickets.list())).toBeUndefined()
})

it('reads the two machine-checked halves the same way in the schema and in the ticket', () => {
  // 判据的封闭清单：design 只能引 prompts/、docs/、AGENTS.md、README.md、bundles/<name>/index.js、state/*.mjs、profile/、cordis.patch.yml。
  expect(designProblem('prompts/dispatch.md:39-40 这里写着读只是取证')).toBeUndefined()
  expect(designProblem('state/verify-all.mjs:1226 代理缺席是部署状态，不是代码错误')).toBeUndefined()
  expect(designProblem('profile/package.json:13 @local/dsh-proxy 一直就在')).toBeUndefined()
  expect(designProblem('cordis.patch.yml:481 插件在这里装载')).toBeUndefined()
  expect(designProblem('bundles/dsh-proxy/index.js:1-14 模块注释')).toBeUndefined()
  expect(designProblem('docs/ARCHITECTURE.md:7')).toBeUndefined()
  expect(designProblem('AGENTS.md:27')).toBeUndefined()
  expect(designProblem('README.md:3')).toBeUndefined()
  expect(designProblem('src/core/tickets.ts:714 这是实现不是设计')).toContain('outside that scope')
  expect(designProblem('bundles/dsh-proxy/src/route.ts:9 不是模块注释的那份')).toContain('outside that scope')
  expect(designProblem('没有指明出处的一句话')).toContain('path and line')
  // facts 每行一条「断言 → 一手来源 → 结论」，来源必须是这几种前缀之一。
  expect(factsProblem('装载行在 → log:desktop-next-2026-12-06.1.jsonl:22 → 默认直连')).toBeUndefined()
  expect(factsProblem('断言 → file:a.ts:1 → 成立\n断言 → cmd:ls → 输出为空')).toBeUndefined()
  expect(factsProblem('断言 → 报告里写着 → 成立')).toContain('names no first-hand source')
  expect(factsProblem('只有一句话')).toContain('does not read as')
})
