/** Maintenance and RSI verdict tools of the main Session: open or close a maintenance ticket and record the RSI review. */
import { z } from 'zod'
import { ERROR_CODE_LIMIT, MAINTENANCE_OCCURRENCES, UserError, liveMaintenance } from '../../core/index.ts'
import type { Maintenance } from '../../maintenance/service.ts'
import { tool, type Tool } from './tool.ts'
import type { MainToolsHost } from './main.ts'

/** The three maintenance tools of the main Session, in the order `mainTools` registers them. */
export function mainMaintenanceTools(host: MainToolsHost): Tool[] {
  return [
    tool({
      name: 'orchestrator_maintenance',
      description: 'Open a maintenance ticket for one recurring flow error: one live ticket per error_code, a recurrence pins back to it, closed by orchestrator_maintenance_close after a passing recheck. With a fingerprint it re-checks that problem first: one that healed or is already covered opens nothing.',
      schema: z.object({
        error_code: z.string().trim().min(1).max(ERROR_CODE_LIMIT).describe('The error class, stable across occurrences.'),
        error_detail: z.string().trim().min(1).max(4000).describe('What happened, with timestamps.'),
        occurrences: z.number().int().min(MAINTENANCE_OCCURRENCES).describe(`Times it stopped the run, at least ${MAINTENANCE_OCCURRENCES}.`),
        fingerprint: z.string().trim().min(1).max(1000).optional()
          .describe('The anomaly fingerprint a repair request names: re-checked before opening, so a healed or already-covered problem opens nothing.'),
      }).strict(),
      execute: async args => {
        // 建单前实时复核（架构 §3.2）：有指纹就先重跑一次定向探针。已自愈的静默销账，已被在办单覆盖的只回既有单；
        // 复核读不到（抛错）按仍要建单处理，复核不能变成漏修的理由。
        let detail = args.error_detail
        let checked: Awaited<ReturnType<Maintenance['recheck']>> | undefined
        if (args.fingerprint) {
          try { checked = await host.maintenance.recheck(args.fingerprint) } catch { checked = undefined }
          if (checked?.status === 'healed') {
            return { state: 'written_off', error_code: args.error_code, fingerprint: args.fingerprint, recheck: checked.status,
              reason: 'the probe no longer reports this fingerprint: no repair ticket is needed' }
          }
          if (checked?.status === 'covered') {
            const live = liveMaintenance(host.store.tickets.list(), checked.finding?.code ?? args.error_code)
            // 在办单在本轮之间结束（竞态）时不销账：回落成正常建单，宁可多一张也不漏修。
            if (live) {
              return { ticket_id: live.id, state: live.ended ? 'completed' : 'working', error_code: live.maintenance?.problem.code ?? args.error_code,
                occurrences: live.maintenance?.occurrences ?? args.occurrences, recheck: checked.status }
            }
          }
          if (checked?.status === 'live' && checked.finding) {
            detail = `${args.error_detail}\n建单前复核（${checked.finding.checkedAt}，探针 ${checked.finding.probeId}）仍上报，一手证据：${checked.finding.evidence}`
          }
        }
        const ticket = host.engine.maintenanceTicket(args.error_code, detail, args.occurrences)
        return { ticket_id: ticket.id, state: ticket.ended ? 'completed' : 'working', error_code: ticket.maintenance?.problem.code ?? args.error_code,
          occurrences: ticket.maintenance?.occurrences ?? args.occurrences, ...checked ? { recheck: checked.status } : {} }
      },
    }),
    tool({
      name: 'orchestrator_maintenance_close',
      description: 'Close a maintenance ticket once the failing flow re-runs clean; recheck carries the command and its output. List out-of-scope system gaps found along the way in followups, each tagged, so they go back to the ordinary ticket flow instead of dying with the repair.',
      schema: z.object({
        ticket_id: z.string().min(1).describe('The maintenance ticket.'),
        recheck: z.string().trim().min(1).max(4000).describe('Command and output now.'),
        followups: z.array(z.object({
          text: z.string().trim().min(1).max(2000).describe('One gap found outside this repair, word for word.'),
          tags: z.array(z.string().trim().min(1).max(24)).min(1).max(4)
            .describe('At least one tag from the followup settings block (read settings/followup), matched word for word: the nature of this item, such as 维护 or 测试. 未分类 is the migration marker and is refused.'),
        }).strict()).max(20).optional()
          .describe('Out-of-scope gaps found during the repair: each is recorded on the ticket as an ordinary follow-up, taken up like any other follow-up ticket once the main Session verifies it.'),
      }).strict(),
      execute: async args => {
        const ticket = host.engine.closeMaintenance(args.ticket_id, args.recheck, args.followups)
        return { ticket_id: ticket.id, state: 'completed', closed: ticket.maintenance?.closed ?? null, followups: ticket.followups ?? [] }
      },
    }),
    // 2026-12-21（cbe55e2a）：前厅的裁决只有一个落库入口，就是维护面的 `reviewAssessment`（→ `Rsi.review`）；
    // 这个工具只做参数整形，不复制状态机、不直接碰 store。
    tool({
      name: 'orchestrator_rsi_review',
      description: 'Record the front hall\'s RSI verdict.',
      schema: z.object({
        assessment_id: z.string().min(1).describe('The RSI assessment id.'),
        verdict: z.enum(['approved', 'revise', 'partial', 'rejected']).describe('approved: all paths or the selected; partial: path_fingerprints only; revise: keep pending; rejected: cool down.'),
        anchor: z.string().trim().min(1).optional().describe('The front-hall message id; omitted, main-session time.'),
        constraints: z.string().trim().min(1).optional().describe('Extra constraints on the approved package.'),
        path_fingerprints: z.array(z.string().min(1)).optional().describe('For partial: the fingerprints that passed; empty means all.'),
        reason: z.string().trim().min(1).optional().describe('Why the unpassed paths are returned.'),
      }).strict(),
      execute: async args => {
        // `Rsi.review` stamps an omitted anchor as a panel click; this call is the main Session, so say so instead.
        const anchor = args.anchor ?? `main-session:${new Date().toISOString()}`
        const assessment = host.maintenance.reviewAssessment(args.assessment_id, {
          verdict: args.verdict,
          anchor,
          ...args.constraints === undefined ? {} : { constraints: args.constraints },
          ...args.path_fingerprints === undefined ? {} : { pathFingerprints: args.path_fingerprints },
          ...args.reason === undefined ? {} : { reason: args.reason },
        })
        if (!assessment) throw new UserError('rsiAssessmentNotAwaiting', { assessment: args.assessment_id })
        return { assessment }
      },
    }),
  ]
}
