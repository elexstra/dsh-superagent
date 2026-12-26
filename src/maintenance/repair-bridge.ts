/**
 * Turns probe mismatches into standardized repair requests for the orchestrator, without letting the inspection feed
 * itself (架构 §2.3).
 *
 * The bridge never opens a maintenance ticket itself: the orchestrator owns every repair ticket. On a mismatch it
 * reads the ticket table, and
 * - a live maintenance ticket of the same error class already exists: it links that ticket and appends the newest
 *   evidence to it as a note, so a recurrence never opens a second ticket;
 * - no live ticket: after the cool-down (a problem whose ticket just closed, or that a person ignored) it relays one
 *   repair request carrying the anomaly fingerprint, the first-hand probe evidence, the source sheet, the dedupe key
 *   and the severity. The orchestrator dedupes by that key, merges into a live ticket or opens one.
 * A request already relayed stays in flight for `REPAIR_REQUEST_GRACE_MS` before another is sent for the same
 * fingerprint, so a 30-minute round cannot turn one problem into a relay storm.
 *
 * Grading (架构 §2.2) is unchanged: a high-certainty runtime mismatch (a duplicate mount, a lib/ledger difference, a
 * channel double-send, a stalled ticket) triggers on the first hit, while a transient one (budget pressure, a
 * process-error count, a tail backlog) must be seen `MAINTENANCE_OCCURRENCES` times, counted per fingerprint in KV.
 *
 * The rest of the gates:
 * - a fake hold is released and woken first, with the anti-storm streak kept; only a hold that keeps coming back is
 *   escalated, and the escalation is relayed;
 * - when a later inspection finds the problem gone, a first-hand re-green credential is pushed to the main Session so
 *   the orchestrator can close the ticket with `orchestrator_maintenance_close`;
 * - the ticket table is reconciled every round: a repair ticket that ended is written back onto its fingerprint
 *   record (`closedAt`) and starts the cool-down; a ticket whose record never learned its id (the probe went green
 *   first) is matched by its error class and the request it answered - the request id, source sheet or fingerprint its
 *   detail names, else the newest request before it opened - so the same closure still happens;
 * - a maintenance ticket's own repair closes it, and the follow-ups it lists when closing become ordinary follow-up
 *   tickets: nothing here calls the follow-up path.
 */
import { holdReleaseStreak, HOLD_WAKE_LIMIT, liveMaintenance, MAINTENANCE_OCCURRENCES, releasedHold, type Ticket } from '../core/index.ts'
import { KV, type MaintenanceCooldown, type MaintenanceMismatch } from '../kv.ts'
import type { Store } from '../app/store.ts'
import type { MaintenanceProbeFinding } from '../app/views/maintenance.ts'

/** How long a problem whose ticket closed (or that a person ignored) stays quiet before it may be reported again. */
export const REPAIR_COOLDOWN_MS = 6 * 60 * 60 * 1000
/**
 * How long a relayed repair request counts as in flight: while it waits for the orchestrator to open or merge the
 * ticket, the same fingerprint relays nothing more. Two inspection rounds, so a lost request is repeated.
 */
export const REPAIR_REQUEST_GRACE_MS = 60 * 60 * 1000
/** How long a solved fingerprint is remembered before its record is pruned. */
const RECORD_RETENTION_MS = 30 * 86_400_000
/**
 * Probes whose finding is a fact about the installation right now rather than a count of a transient fault: they
 * trigger a repair on the first hit. Everything else needs `MAINTENANCE_OCCURRENCES` hits.
 */
export const HIGH_CERTAINTY_PROBES: ReadonlySet<string> = new Set(['config.duplicate-mount', 'config.lib-ledger', 'config.settings-drift',
  'session.stale-ticket', 'session.leftover-archive', 'channel.double-send', 'channel.injected-block'])
/** Characters a request id, a sheet id or a fingerprint is made of: a key in a detail counts only as a whole token. */
const KEY_CHAR = /[A-Za-z0-9_.:-]/
/** What one round of the bridge did, by ticket id, request id and fingerprint. */
export interface RepairOutcome {
  /** Live repair tickets this round linked a fingerprint to (opened by the orchestrator, found in the ticket table). */
  linked: string[]
  /** Evidence appended to a live repair ticket as a note. */
  appended: string[]
  /** Fingerprints left alone by a cool-down after their ticket closed. */
  cooled: string[]
  /** Repair tickets whose re-green credential was pushed. */
  greened: string[]
  /** Holds released automatically instead of opening a repair (2026-12-19, hold-wake), by ticket id. */
  woken: string[]
  /** Tickets whose streak of automatic releases is full: the repair path ran and the escalation was relayed. */
  escalated: string[]
  /** Repair requests relayed to the orchestrator this round, by request id. */
  requested: string[]
  /** Repair tickets found ended this round: their closure was written back to the fingerprint record. */
  closed: string[]
  /**
   * Fingerprints whose repair ended this round and need one immediate targeted re-test (架构 §3.2): the service re-runs
   * their probe and re-greens them if it passes, instead of waiting for the next round.
   */
  recheck: { ticketId: string; fingerprint: string; probeId: string }[]
}
/** Everything the bridge reads and writes: the Store's KV and tickets, the Engine's note entry point, and the main Session relay. */
export interface RepairBridgeHost {
  store: Pick<Store, 'tickets' | 'get' | 'set' | 'keys' | 'delete' | 'maintenance'>
  engine: { note(ticketId: string, text: string): unknown }
  /** Queues a message to the main Session (`Sessions.relay`), delivered once per request id. */
  relay: (requestId: string, text: string) => void
  now?: () => Date
}
/** What one round tells the bridge besides its findings. */
export interface RepairOptions {
  /** false only observes: no request, no ticket note and no cool-down is written. */
  autoRepair?: boolean
  /** The inspection sheet this round stores: every repair request names it as its source. */
  sheetId?: string
  /**
   * Fingerprints the round's pre-request re-verification found healed (架构 §3.2): their record keeps this round's
   * reading but no repair request is relayed for them.
   */
  healed?: ReadonlySet<string>
}

/**
 * Applies the grading and gates above to one inspection's findings. Called by the maintenance service with every
 * finding of the round, after the inspection was stored.
 */
export class RepairBridge {
  constructor(private readonly host: RepairBridgeHost) {}

  private now(): string { return (this.host.now?.() ?? new Date()).toISOString() }

  /**
   * Follows one round's findings.
   * @param options.autoRepair - false opens no ticket and records no ticket or cool-down, only the observation counts.
   * @param options.sheetId - the sheet this round is storing, stamped into every repair request.
   */
  handle(findings: readonly MaintenanceProbeFinding[], options: RepairOptions = {}): RepairOutcome {
    const outcome: RepairOutcome = { linked: [], appended: [], cooled: [], greened: [], woken: [], escalated: [], requested: [], closed: [], recheck: [] }
    const repair = options.autoRepair !== false
    const now = this.now()
    // Findings only exist for probes that ran, so this is exactly the set of probes that returned something this round.
    const ran = new Set(findings.map(finding => finding.probeId))
    const current = new Map(findings.map(finding => [finding.fingerprint, finding]))
    /** Findings that cleared grading, cool-down and in-flight checks: one request per error class packages them. */
    const due: { finding: MaintenanceProbeFinding; count: number; forced: boolean }[] = []
    for (const finding of findings) {
      if (finding.severity !== 'mismatch') continue
      // 2026-12-19（hold-wake）：假挂起先解冻并唤醒；连续解冻到上限仍卡死才走维修。
      let forced = false
      if (finding.probeId === 'session.dead-hold') {
        const thaw = this.thawHold(finding, outcome)
        if (thaw === 'thawed') continue
        forced = thaw === 'escalate'
      }
      const name = KV.maintenance.mismatch(finding.fingerprint)
      let record = this.host.store.get(name)
      // The ticket table is the truth about a repair's state: the orchestrator owns the ticket now. An ended one
      // closes the cycle, writes the closure back onto the record and starts the cool-down.
      if (repair && record?.ticketId) {
        const owner = this.host.store.tickets.get(record.ticketId)
        if (!owner || owner.ended) {
          if (owner?.ended) {
            this.cool(owner.ended.at, finding.fingerprint)
            this.closed(owner.id, outcome)
            this.writeBack(owner.id, finding.code)
            this.markWatermark(record.probeId, owner.ended.at, owner.id)
            outcome.recheck.push({ ticketId: owner.id, fingerprint: finding.fingerprint, probeId: record.probeId })
            record = { ...record, closedAt: owner.ended.at }
          }
          record = { ...record, ticketId: undefined }
          this.host.store.set(name, record)
        }
      }
      // A live repair ticket of this class: the one the record knows, or one the orchestrator opened for this code.
      const owner = record?.ticketId === undefined ? undefined : this.host.store.tickets.get(record.ticketId)
      const live = repair ? (owner && !owner.ended ? owner : liveMaintenance(this.host.store.tickets.list(), finding.code)) : undefined
      if (live) {
        let next = record ?? this.blank(finding)
        if (next.ticketId !== live.id) { next = { ...next, ticketId: live.id }; outcome.linked.push(live.id) }
        if (next.evidence !== finding.evidence) {
          this.append(live.id, finding, outcome)
          next = { ...next, appendedAt: now, evidence: finding.evidence }
        }
        this.host.store.set(name, { ...next, count: next.count + 1, lastAt: finding.checkedAt, severity: finding.severity, greenAt: undefined })
        continue
      }
      if (repair) {
        const cooldown = this.host.store.get(KV.maintenance.cooldown(finding.fingerprint))
        if (cooldown && cooldown.until > now) {
          outcome.cooled.push(finding.fingerprint)
          this.host.store.set(name, { ...record ?? this.blank(finding), lastAt: finding.checkedAt })
          continue
        }
      }
      const count = record?.lastAt === finding.checkedAt ? record.count : (record?.count ?? 0) + 1
      const next: MaintenanceMismatch = { probeId: finding.probeId, code: finding.code, severity: finding.severity, count,
        firstAt: record?.firstAt ?? finding.checkedAt, lastAt: finding.checkedAt, evidence: finding.evidence,
        ...record?.greenAt ? { greenAt: record.greenAt } : {}, ...record?.requestedAt ? { requestedAt: record.requestedAt } : {},
        ...record?.requestId ? { requestId: record.requestId } : {}, ...record?.closedAt ? { closedAt: record.closedAt } : {} }
      const isDue = forced || HIGH_CERTAINTY_PROBES.has(finding.probeId) || count >= MAINTENANCE_OCCURRENCES
      // 派单前实时复核已判自愈（架构 §3.2）：记录留这一轮的读数，但不发维修请求。
      if (options.healed?.has(finding.fingerprint)) {
        this.host.store.set(name, next)
        continue
      }
      // A request relayed a moment ago is still in flight: the orchestrator may not have opened its ticket yet.
      if (!repair || !isDue || this.inFlight(record, now)) {
        this.host.store.set(name, next)
        continue
      }
      this.host.store.set(name, next)
      due.push({ finding, count: Math.max(MAINTENANCE_OCCURRENCES, count), forced })
    }
    if (repair) this.reconcileClosures(outcome)
    if (repair) this.request(due, options.sheetId, now, outcome)
    if (!repair) return outcome
    this.regreen(ran, current, now, outcome)
    this.prune(now)
    return outcome
  }

  /**
   * Relays one standardized repair request per error class: the orchestrator dedupes by that class, so several
   * fingerprints of it in one round are one package instead of a storm. A class whose own record is in flight, or
   * whose problem is cooling down, sends nothing: the next round retries instead of piling up.
   */
  private request(due: readonly { finding: MaintenanceProbeFinding; count: number; forced: boolean }[], sheetId: string | undefined,
    now: string, outcome: RepairOutcome): void {
    const groups = new Map<string, typeof due>()
    for (const item of due) groups.set(item.finding.code, [...groups.get(item.finding.code) ?? [], item])
    for (const [code, group] of groups) {
      const recordOf = (fingerprint: string) => this.host.store.get(KV.maintenance.mismatch(fingerprint))
      if (group.some(item => this.inFlight(recordOf(item.finding.fingerprint), now))) continue
      if (group.some(item => { const cooldown = this.host.store.get(KV.maintenance.cooldown(item.finding.fingerprint)); return cooldown !== undefined && cooldown.until > now })) continue
      // One request per class and round: the request id is the same for a retried relay, and the relay delivers it once.
      const requestId = `repair-request:${code}:${group[0]!.finding.checkedAt}`
      this.host.relay(requestId, this.requestText(group, sheetId))
      outcome.requested.push(requestId)
      // Every fingerprint of the package is marked requested: none of them relays again inside the grace.
      for (const item of group) {
        const record = recordOf(item.finding.fingerprint)
        if (record) this.host.store.set(KV.maintenance.mismatch(item.finding.fingerprint), { ...record, requestedAt: now, requestId })
      }
    }
  }

  /** Whether a relayed request is still waiting for the orchestrator: the same fingerprint relays nothing meanwhile. */
  private inFlight(record: MaintenanceMismatch | undefined, now: string): boolean {
    return record?.requestedAt !== undefined && Date.parse(now) - Date.parse(record.requestedAt) < REPAIR_REQUEST_GRACE_MS
  }

  /** Records one repair ticket as closed once: several findings of a round may reconcile the same ticket. */
  private closed(ticketId: string, outcome: RepairOutcome): void {
    if (!outcome.closed.includes(ticketId)) outcome.closed.push(ticketId)
  }

  /**
   * Closes every fingerprint record whose repair ticket ended since the last round, even when its probe no longer
   * reports it - which is exactly the good case an immediate re-test exists for (架构 §3.2): cool-down, sheet
   * write-back, history watermark, and the fingerprint handed to the service for one targeted re-test. Records this
   * round's findings already reconciled are skipped (their `ticketId` is cleared by then).
   *
   * 2026-12-22（收口缺口）：探针先转绿、维修单后结束时，下一轮不再报同一个 fingerprint，`ticketId` 因此从未关联，上面
   * 这条就漏了。维修单自己带着 error_code 与关闭记录，记录带着它那次请求的 request id
   * （`repair-request:<code>:<checkedAt>`）：按 error_code 与 detail 点名的请求（没有确定键时取建单前最新一次已中继
   * 的请求）找回，同一次结束只收口一次（`closedAt` 就是标记），同类的其他指纹不动。
   */
  private reconcileClosures(outcome: RepairOutcome): void {
    for (const name of this.host.store.keys(KV.maintenance.mismatch)) {
      const record = this.host.store.get(name)
      if (!record?.ticketId) continue
      const owner = this.host.store.tickets.get(record.ticketId)
      if (!owner?.ended) continue
      const fingerprint = name.slice(KV.maintenance.mismatch.prefix.length)
      this.cool(owner.ended.at, fingerprint)
      this.closed(owner.id, outcome)
      this.writeBack(owner.id, record.code)
      this.markWatermark(record.probeId, owner.ended.at, owner.id)
      this.host.store.set(name, { ...record, ticketId: undefined, closedAt: owner.ended.at })
      if (!outcome.recheck.some(item => item.fingerprint === fingerprint)) outcome.recheck.push({ ticketId: owner.id, fingerprint, probeId: record.probeId })
    }
    // Oldest first: when two ended tickets could answer the same request, the one opened first is the one that did.
    const ended = this.host.store.tickets.list().filter(ticket => ticket.ended && ticket.maintenance?.closed)
      .sort((left, right) => left.maintenance!.at.localeCompare(right.maintenance!.at))
    // A record already closed out by a ticket carries that ticket's end as its `closedAt`: that is the idempotence mark.
    const closedEnds = new Set(this.host.store.keys(KV.maintenance.mismatch)
      .map(name => this.host.store.get(name)?.closedAt).filter((at): at is string => at !== undefined))
    for (const ticket of ended) {
      const end = ticket.ended!.at
      if (closedEnds.has(end)) continue
      for (const { name, record } of this.unlinkedOf(ticket)) {
        const fingerprint = name.slice(KV.maintenance.mismatch.prefix.length)
        this.cool(end, fingerprint)
        this.closed(ticket.id, outcome)
        this.writeBack(ticket.id, record.code)
        this.markWatermark(record.probeId, end, ticket.id)
        // An older re-green never certifies this request: clear it so the targeted re-test can push the new one.
        const stale = record.greenAt !== undefined && record.requestedAt !== undefined && record.greenAt < record.requestedAt
        this.host.store.set(name, { ...record, ticketId: undefined, closedAt: end, ...stale ? { greenAt: undefined } : {} })
        closedEnds.add(end)
        if (!outcome.recheck.some(item => item.fingerprint === fingerprint)) outcome.recheck.push({ ticketId: ticket.id, fingerprint, probeId: record.probeId })
      }
    }
  }

  /**
   * The records an ended repair ticket asked for but never learned the id of: the same error class, a request relayed
   * before it was opened, and no closure since that request.
   *
   * 2026-12-22（确定键）：维修单的 `detail` 就是 error_detail 原文，而维修请求正文带着来源巡检单、请求 id 与指纹列表。
   * 只按「建单前最新一次请求」认领，在同类的多次请求之间会认错（e1fix 报告 §7）：先处理的单拿走最新请求，后处理的
   * 单回头认领旧请求。所以先认 detail 里完整出现的确定键（请求 id、来源巡检单的 `repairRequestIds`、指纹）；
   * detail 有 4000 字上限、可能被截断，只有整段出现才算数（`names`）。
   *
   * 一个确定键都没有时才退回时间启发式：只认最新一次请求（一次请求可打包多个指纹），同类更旧的请求不动。
   * 历史单的 detail 早于这些键，detail 也可能被 orchestrator 改写，兜底让它们照旧收口。
   */
  private unlinkedOf(ticket: Ticket): { name: string; record: MaintenanceMismatch }[] {
    const code = ticket.maintenance!.problem.code
    const opened = ticket.maintenance!.at
    const candidates: { name: string; record: MaintenanceMismatch }[] = []
    for (const name of this.host.store.keys(KV.maintenance.mismatch)) {
      const record = this.host.store.get(name)
      if (!record || record.ticketId !== undefined || record.code !== code || !record.requestId || !record.requestedAt) continue
      // The request must be one this ticket can answer: relayed before it was opened.
      if (record.requestedAt > opened) continue
      // A record already closed since its request belongs to another ticket's cycle: never claim it twice.
      if (record.closedAt !== undefined && record.closedAt >= record.requestedAt) continue
      candidates.push({ name, record })
    }
    const named = this.namedOf(candidates, ticket.maintenance!.problem.detail)
    if (named.length) return named
    const inGrace = candidates.filter(item => Date.parse(opened) - Date.parse(item.record.requestedAt!) <= REPAIR_REQUEST_GRACE_MS)
    const newest = inGrace.map(item => item.record.requestedAt!).sort().at(-1)
    return newest === undefined ? [] : inGrace.filter(item => item.record.requestedAt === newest)
  }

  /**
   * The candidates the ticket detail names: its request id, a request id carried by a source sheet it names, or its
   * fingerprint. A named request wins over the grace window - the key says which request it was, not the distance.
   */
  private namedOf(candidates: readonly { name: string; record: MaintenanceMismatch }[], detail: string): { name: string; record: MaintenanceMismatch }[] {
    if (!detail) return []
    // A sheet id names the request(s) that sheet carried: the archived row is the request's own record.
    const sheetRequests = new Set<string>()
    for (const sheet of this.host.store.maintenance.sheets.list()) {
      if (!sheet.repairRequestIds?.length || !this.names(detail, sheet.sheetId)) continue
      for (const id of sheet.repairRequestIds) sheetRequests.add(id)
    }
    return candidates.filter(({ name, record }) => (record.requestId !== undefined && this.names(detail, record.requestId))
      || (record.requestId !== undefined && sheetRequests.has(record.requestId))
      || this.names(detail, name.slice(KV.maintenance.mismatch.prefix.length)))
  }

  /**
   * Whether `key` appears in `text` as a whole token: both neighbours are outside `KEY_CHAR` (or the text ends there).
   * The detail can be cut at any character, so a truncated prefix of a key - `config:lib-led` of `config:lib-ledger` -
   * must never count as the key.
   */
  private names(text: string, key: string): boolean {
    if (!key) return false
    for (let at = text.indexOf(key); at >= 0; at = text.indexOf(key, at + 1)) {
      const before = text[at - 1]
      const after = text[at + key.length]
      if ((before === undefined || !KEY_CHAR.test(before)) && (after === undefined || !KEY_CHAR.test(after))) return true
    }
    return false
  }

  /**
   * Writes a repair ticket's closure back onto the archived inspection sheets that asked for it (卷宗 §2.3.2，2026-12-20）：
   * 请求记在巡检单上，闭环也要落在同一行，不能只留在本轮的内存结果里。按工单号或（同一错误码 + 该轮发过请求）认领。
   */
  private writeBack(ticketId: string, code: string): void {
    for (const sheet of this.host.store.maintenance.sheets.list()) {
      if (sheet.repairClosedTicketIds?.includes(ticketId)) continue
      const asked = sheet.repairTicketIds?.includes(ticketId)
        || (!!sheet.repairRequestIds?.length && sheet.findings.some(item => item.code === code))
      if (!asked) continue
      this.host.store.maintenance.sheets.save({ ...sheet,
        repairClosedTicketIds: [...sheet.repairClosedTicketIds ?? [], ticketId] })
    }
  }

  /** Adds one round's evidence to an owning ticket as a note input, which grants nothing and wakes no follow-up. */
  private append(ticketId: string, finding: MaintenanceProbeFinding, outcome: RepairOutcome): void {
    try { this.host.engine.note(ticketId, `巡检证据（${finding.checkedAt}）：${finding.evidence}`); outcome.appended.push(ticketId) }
    catch { /* The ticket may have ended between the reads; the record still keeps the evidence. */ }
  }

  /**
   * Releases a dead hold instead of requesting a repair at once (2026-12-19, hold-wake): the probe found a hold whose
   * wait is over, so the first answer is to release it and wake the ticket, with the release recorded on the ticket
   * (the same hold is released once, and releases close in time form the streak). A streak of `HOLD_WAKE_LIMIT` means
   * the ticket falls back into holds whatever is released: then the repair path runs, and the escalation is relayed.
   * @returns 'thawed' when it released the hold, 'escalate' when the streak is full, 'skip' when there is nothing to release.
   */
  private thawHold(finding: MaintenanceProbeFinding, outcome: RepairOutcome): 'thawed' | 'escalate' | 'skip' {
    const match = /^session:dead-hold:([^:]+):(.+)$/.exec(finding.fingerprint)
    if (!match) return 'skip'
    // A long declared wait is not a dead hold: releasing it is the orchestrator's call (continue with a deadline,
    // bypass, close or revoke), so the bridge only reports it.
    if (match[2] === 'long_hold' || match[2] === 'long_hold_workers') return 'skip'
    const ticketId = match[1]!
    const ticket = this.host.store.tickets.get(ticketId)
    if (!ticket || ticket.ended || !ticket.hold) return 'skip'
    const holdAt = ticket.hold.at
    const streak = holdReleaseStreak(ticket)
    if (streak >= HOLD_WAKE_LIMIT) {
      outcome.escalated.push(ticketId)
      this.host.relay(`hold-thaw-limit:${ticketId}:${holdAt}`, `假挂起连续自动解冻 ${streak} 次仍卡死：工单 ${ticketId} 的 hold（at ${holdAt}）又命中 ${finding.code}，`
        + `已停止自动解冻并转维修请求。\n一手证据：${finding.evidence}`)
      return 'escalate'
    }
    const at = this.now()
    const next = releasedHold(ticket, at, `巡检自动解冻第 ${streak + 1} 次（${finding.code}）：${finding.evidence}`)
    if (!next) return 'skip'
    this.host.store.tickets.save(next)
    outcome.woken.push(ticketId)
    this.host.relay(`hold-thaw:${ticketId}:${holdAt}`, `假挂起已自动解除：工单 ${ticketId} 的 hold（at ${holdAt}）等待对象已结束，已唤醒该单（第 ${streak + 1} 次）。\n`
      + `一手证据：${finding.evidence}\n`
      + (streak + 1 >= HOLD_WAKE_LIMIT ? '下一次仍命中就发维修请求。' : '请让该单继续推进；要重新等，用结构化 kind 的 hold。'))
    return 'thawed'
  }

  /**
   * The standardized repair request the orchestrator reads: dedupe key, source sheet, severity, the anomaly
   * fingerprints with their first-hand evidence, and the one rule it must apply (merge into a live ticket of the
   * class, or open one past the cool-down).
   */
  private requestText(group: readonly { finding: MaintenanceProbeFinding; count: number; forced: boolean }[], sheetId: string | undefined): string {
    const first = group[0]!.finding
    const occurrences = Math.max(...group.map(item => item.count))
    return [`【维修单请求】${first.code}`,
      `来源巡检单：${sheetId ?? '未标（手动轮次）'}`,
      `同类去重键（error_code）：${first.code}`,
      `严重级别：mismatch；已观测：${occurrences} 次；检查时间：${first.checkedAt}`,
      `异常指纹（${group.length} 条）：`,
      ...group.slice(0, 5).map(item => `- ${item.finding.fingerprint}：${item.finding.summary}｜一手证据：${item.finding.evidence}`),
      ...group.length > 5 ? [`- …其余 ${group.length - 5} 条指纹见维护页对应记录`] : [],
      // orchestrator_maintenance 的 fingerprint 参数原样传这一行：建单前会先复核该指纹，已自愈或已被在办单覆盖就不建单。
      `指纹参数（orchestrator_maintenance 的 fingerprint）：${first.fingerprint}${group.length > 1 ? `（同类共 ${group.length} 条指纹，取首个）` : ''}`,
      ...group.some(item => item.forced) ? ['升级原因：假挂起连续自动解冻到上限仍卡死，已停止自动解冻。'] : [],
      '处理规矩：先按 error_code 查在办维修单——有就并入原单补这条证据，不再开第二张；没有且已过冷却，再调 '
        + `orchestrator_maintenance 开维修单（error_code="${first.code}"，occurrences=${occurrences}，error_detail 附来源巡检单与一手证据）。`
        + '修完用一手探针复测转绿后由你调 orchestrator_maintenance_close 关单。'].join('\n')
  }

  private blank(finding: MaintenanceProbeFinding): MaintenanceMismatch {
    return { probeId: finding.probeId, code: finding.code, severity: finding.severity === 'mismatch' ? 'mismatch' : 'warn', count: 0,
      firstAt: finding.checkedAt, lastAt: finding.checkedAt, evidence: finding.evidence }
  }

  /** Records a cool-down after a closed ticket, keeping the later end when one is already recorded. */
  private cool(at: string, fingerprint: string): void {
    const until = new Date(Date.parse(at) + REPAIR_COOLDOWN_MS).toISOString()
    const existing = this.host.store.get(KV.maintenance.cooldown(fingerprint))
    if (existing && existing.until >= until) return
    const record: MaintenanceCooldown = { at, until, reason: 'closed' }
    this.host.store.set(KV.maintenance.cooldown(fingerprint), record)
  }

  /**
   * Advances the probe class's history watermark to a closed repair's end (架构 §3.2 历史表探针强制水位线): the next
   * scan reads max(this, now - 24h), so records older than a repair that already closed never report again. Keeps the
   * later time when one is already recorded.
   */
  private markWatermark(probeId: string, at: string, ticketId: string): void {
    const name = KV.maintenance.watermark(probeId)
    const existing = this.host.store.get(name)
    if (existing && existing.at >= at) return
    this.host.store.set(name, { at, reason: 'closed', probeId, ticketId })
  }

  /**
   * Pushes a re-green credential for every followed problem whose probe ran again and reported nothing this round,
   * once per problem: the repair held, and the orchestrator needs the first-hand proof to close the ticket.
   */
  private regreen(ran: ReadonlySet<string>, current: Map<string, MaintenanceProbeFinding>, now: string, outcome: RepairOutcome): void {
    for (const name of this.host.store.keys(KV.maintenance.mismatch)) {
      const record = this.host.store.get(name)
      if (!record?.ticketId || record.greenAt) continue
      const fingerprint = name.slice(KV.maintenance.mismatch.prefix.length)
      const ticket = this.host.store.tickets.get(record.ticketId)
      if (!ticket || !ran.has(record.probeId)) continue
      const again = current.get(fingerprint)
      if (again && again.severity !== 'ok') continue
      this.credential(ticket.id, fingerprint, record, now)
      this.host.store.set(name, { ...record, greenAt: now })
      outcome.greened.push(ticket.id)
    }
  }

  /**
   * Pushes the re-green credential for one repaired fingerprint right after its repair ended, from the service's
   * targeted re-test (架构 §3.2 维修修复后即时定向复测): the probe ran again and found the problem gone, so the
   * orchestrator gets the close credential in the same round instead of the next inspection. Once per record.
   * @returns whether a credential was pushed.
   */
  regreenNow(fingerprint: string, ticketId: string): boolean {
    const name = KV.maintenance.mismatch(fingerprint)
    const record = this.host.store.get(name)
    if (!record || record.greenAt) return false
    const now = this.now()
    this.credential(ticketId, fingerprint, record, now)
    this.host.store.set(name, { ...record, greenAt: now })
    return true
  }

  /** The one re-green credential: a note on the repair ticket and the relay the orchestrator closes it by. */
  private credential(ticketId: string, fingerprint: string, record: MaintenanceMismatch, now: string): void {
    try { this.host.engine.note(ticketId, `复绿凭据（${now}）：${record.evidence} 未再出现。`) } catch { /* Ended between reads; the relay carries the credential anyway. */ }
    this.host.relay(`maintenance-green:${ticketId}:${now}`, `探针复绿：维修单 ${ticketId} 的错配已复测通过（${now}）。\n`
      + `探针：${record.probeId}\n上次错配证据：${record.evidence}\n指纹：${fingerprint}\n`
      + `若修复成立，调 orchestrator_maintenance_close（ticket_id="${ticketId}"，recheck 写上面这条复绿凭据与复测时间）。`)
  }

  /** Deletes records nothing follows anymore: no ticket and untouched for the retention window. */
  private prune(now: string): void {
    const cutoff = new Date(Date.parse(now) - RECORD_RETENTION_MS).toISOString()
    for (const name of this.host.store.keys(KV.maintenance.mismatch)) {
      const record = this.host.store.get(name)
      if (record && !record.ticketId && record.lastAt < cutoff) this.host.store.delete(name)
    }
    for (const name of this.host.store.keys(KV.maintenance.cooldown)) {
      const record = this.host.store.get(name)
      if (record && record.until < cutoff) this.host.store.delete(name)
    }
  }
}
