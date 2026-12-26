/**
 * Runtime settings schemas, assessment validation, and policy gate evaluation.
 * Who may originate work is configured per Source in that Source's own identities; the Policy never maps a person across Sources.
 */
import { LIMITS } from './limits.ts'
import { z } from 'zod'
import { ADMISSION_DEFAULTS, type Admission, type AdmissionCell, type AdmissionRow } from './admission.ts'
import { DEFAULT_FOLLOWUP_TAGS, key, type AssessmentOutcome, type Mandate, type Policy, type PolicyEffect, type SourceScope, type Strength, type Thread, type Ticket,
  type Trigger, type ActorRef, type GateResult } from './core/index.ts'
import { sameName } from './infra/text.ts'
import { WORKER_COMMANDS } from './infra/environment.ts'

export const RuleIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/)
export const RuleMatchSchema = z.object({ rule_id: RuleIdSchema, reason: z.string().trim().min(1).max(500) }).strict()
export type RuleMatch = z.infer<typeof RuleMatchSchema>
export const RuleAssessmentSchema = RuleMatchSchema.extend({ matched: z.boolean() }).strict()
export type RuleAssessment = z.infer<typeof RuleAssessmentSchema>
export const AdmissionDirectionSchema = z.object({
  implementation_requested: z.boolean(),
  target_basis: z.enum(['specified', 'existing-standard', 'undetermined']),
  requires_design_decision: z.boolean(),
  evidence: z.string().trim().min(1).max(700),
}).strict()
export type AdmissionDirection = z.infer<typeof AdmissionDirectionSchema>
/** Check whether an assessment established implementation intent and a settled target without open design decisions. */
export function directionAllowed(value: unknown): value is AdmissionDirection {
  const result = AdmissionDirectionSchema.safeParse(value)
  return result.success && result.data.implementation_requested && result.data.target_basis !== 'undetermined' && !result.data.requires_design_decision
}
export interface Assessment {
  decision: 'accept' | 'ignore' | 'unavailable'; rule_assessments: RuleAssessment[]; direction: unknown
  title: string; scope: string; reason: string; intent_evidence?: string | null; facts?: string | null; acknowledgement?: string | null; worktree_name?: string
  workspace?: string | null
  /** The separate requests this message carries, each opening its own ticket; `title` and `scope` describe the first one. */
  split?: { title: string; scope: string; worktree_name?: string; workspace?: string | null }[]
}
/**
 * Validate an assessment against enabled rules and convert it into an engine `AssessmentOutcome`.
 * Acceptance requires a settled direction, at least one matched enabled rule, and `intent_evidence`, and accepts an
 * inferred candidate only in `auto` mode (otherwise recording it as `would_accept`).
 * @throws when `rule_assessments` does not cover every enabled rule exactly once, or an accept omits `intent_evidence`.
 */
export function assessmentOutcome(assessment: Assessment, settings: Pick<Settings, 'policy' | 'eval'>, strength: Strength): AssessmentOutcome {
  const enabled = settings.policy.rules.filter(rule => rule.enabled)
  const judged = assessment.rule_assessments
  const ids = new Set(judged.map(item => item.rule_id))
  if (judged.length !== enabled.length || ids.size !== judged.length || enabled.some(rule => !ids.has(rule.id))) {
    throw new Error('Exactly one assessment for every enabled rule is required; disabled, unknown or missing rule IDs are not allowed')
  }
  const matches = judged.filter(item => item.matched).map(({ rule_id, reason }) => ({ rule_id, reason }))
  const evidence = assessment.intent_evidence ? { intent_evidence: assessment.intent_evidence } : {}
  const audit = { matches, rule_assessments: judged, direction: assessment.direction, ...evidence }
  if (assessment.decision !== 'accept') return { kind: assessment.decision, reason: assessment.reason, audit }
  if (!directionAllowed(assessment.direction)) return { kind: 'ignore', audit, reason: { code: 'directionUnsettled' } }
  if (!matches.length) return { kind: 'ignore', audit, reason: { code: 'noRuleMatched' } }
  if (!assessment.intent_evidence) throw new Error('Acceptance requires intent_evidence')
  // 事实核对与 intent_evidence 分工固定：前者核对消息里的现状、历史与他人说法（每条对一手来源），后者只证明目标与意图；
  // 两个字段都随 accept 进工单，review 复核 facts 时不必再猜它指的是哪一半。
  if (!assessment.facts) throw new Error('Acceptance requires facts: the fact check its scope rests on')
  const { title, scope, worktree_name: name, workspace, facts } = assessment
  if (strength === 'inferred' && settings.eval.mode !== 'auto') {
    const proposal = { title, scope, worktree_name: name, workspace }
    return { kind: 'ignore', audit: { ...audit, would_accept: true, proposal }, reason: { code: 'observed', values: { text: assessment.reason } } }
  }
  const split = assessment.split?.length
    ? { split: assessment.split.map(part => ({ title: part.title, scope: part.scope,
      ...(part.worktree_name ? { name: part.worktree_name } : {}), ...(part.workspace ? { workspace: part.workspace } : {}) })) }
    : {}
  return { kind: 'accept', title, scope, reason: assessment.reason, facts, ...(assessment.acknowledgement ? { acknowledgement: assessment.acknowledgement } : {}),
    rules: matches.map(match => match.rule_id), audit, ...(name ? { name } : {}), ...(workspace ? { workspace } : {}), ...split }
}
/** 绝对路径：POSIX 的 `/x`，或 Windows 的 `X:/x`、`X:\x`；这台机器两种都要收。 */
const isAbsolutePath = (path: string): boolean => path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path)
const DEFAULT_RULES = [
  { id: 'copy', name: 'Copy fixes', enabled: true, instruction: 'Explicit requests to correct a typo, wording, punctuation or existing translation. Preserve product promises and business meaning.' },
  { id: 'visual', name: 'Visual fixes', enabled: true, instruction: 'Explicit implementation requests for local spacing, alignment, overflow or styling, with a specified target or an objectively established existing standard/correct state to restore. Locating an element or calling it inconsistent, unattractive or hard to understand does not establish a target. Do not invent visual style, information hierarchy, rendering or interaction decisions. No redesign, new interaction or behavior. A known spacing defect does not authorize adjacent undefined restyling; assess only a clearly separable authorized scope. If direction or scope is unsettled, observe only: no acknowledgement, worker or unsolicited question.' },
]
/** An assessment rule; its instruction may also specify PR reviewers and whether to wait for their approval. */
export const RuleSchema = z.object({ id: RuleIdSchema, name: z.string().trim().min(1).max(LIMITS.ruleName), enabled: z.boolean(),
  instruction: z.string().trim().min(1).max(LIMITS.ruleInstruction) }).strict()
export type Rule = z.infer<typeof RuleSchema>
export const RoleModelSchema = z.object({ provider: z.string().trim().min(1), model: z.string().trim().min(1), reasoningEffort: z.string().trim().min(1).optional() }).strict()
export type RoleModel = z.infer<typeof RoleModelSchema>
export const AllowedSchema = z.object({ id: z.string().trim().min(1).max(200), name: z.string().trim().max(100).optional() }).strict()
const Weak = z.enum(['inferred', 'ignore'])
export const AdmissionRowSchema: z.ZodType<AdmissionRow> = z.object({ listedUnaddressed: Weak.optional(), unlistedAddressed: z.enum(['explicit', 'inferred', 'ignore']).optional(), unlistedUnaddressed: Weak.optional() }).strict()
export const AdmissionTableSchema = z.record(z.string(), AdmissionRowSchema)
export const SourcePolicySchema = z.object({ allowed: z.array(AllowedSchema).default([]), admission: AdmissionTableSchema.default({}) }).catchall(z.unknown())
export type SourcePolicy = z.infer<typeof SourcePolicySchema>
export const PolicyConfigSchema = z.object({
  rules: z.array(RuleSchema).refine(rules => new Set(rules.map(rule => rule.id)).size === rules.length, 'Duplicate rule IDs').default(DEFAULT_RULES),
  sources: z.record(z.string().regex(/^[a-z][a-z0-9-]*$/), SourcePolicySchema).default({}),
}).strict()
export const EvalConfigSchema = z.object({
  mode: z.enum(['off', 'observe', 'auto']).default('observe'),
  timeoutSeconds: z.number().int().min(LIMITS.evalTimeoutSeconds.min).max(LIMITS.evalTimeoutSeconds.max).default(120),
  model: RoleModelSchema.nullable().default(null),
}).strict()
const CommandNameSchema = z.string().regex(/^[A-Za-z0-9._-]+$/).refine(name => name !== '.' && name !== '..', 'Not a command name')
  .refine(name => !WORKER_COMMANDS.includes(name), `${WORKER_COMMANDS.join(', ')} cannot be blocked`)
/**
 * Executor settings: worker model, concurrency, ticket directory root (empty defaults to `<stateDir>/work`), `prepare`
 * command, blocked commands, and whether a review layer dispatches through its own subagents (the swarm) instead of
 * authorizing a worker Session (2026-12-07 主人定案：review 与执行体合成蜂群，派发不再经过 worker 会话)。
 */
export const ExecutorConfigSchema = z.object({
  model: RoleModelSchema.nullable().default(null),
  // 兜底链：主模型不可用（下架、限流、路由失效）时按序尝试，最多 LIMITS.modelFallbacks 条。
  modelFallbacks: z.array(RoleModelSchema).max(LIMITS.modelFallbacks).default([]),
  maxWorkers: z.number().int().min(LIMITS.maxWorkers.min).max(LIMITS.maxWorkers.max).default(3),
  // 默认值只补缺失字段：显式保存的 false 是回滚开关（docs/USER-GUIDE.md「蜂群」），迁移不把它改写。
  swarm: z.boolean().default(true),
  directory: z.string().trim().refine(path => path === '' || isAbsolutePath(path), 'An absolute path, or empty for <stateDir>/work').default(''),
  prepare: z.string().max(LIMITS.prepareCommand).default(''),
  blockedCommands: z.array(CommandNameSchema).default([]),
}).strict().superRefine((value, ctx) => {
  // 同一条路由只算一次：provider/model 相同即重复（含与 model 本身重复）。reasoningEffort 是同一路由上的
  // 请求参数，不是另一条备用路由，所以判重忽略它；否则冷却表会对同一条路由记两遍、链上也不会真的多一个选择。
  const entries = [{ route: value.model, path: ['model'] as (string | number)[], where: 'the primary model' },
    ...value.modelFallbacks.map((route, index) => ({ route, path: ['modelFallbacks', index] as (string | number)[], where: `fallback ${index + 1}` }))]
  const seen = new Map<string, string>()
  for (const { route, path, where } of entries) {
    if (!route) continue
    const label = `${route.provider}/${route.model}`
    const first = seen.get(label)
    if (first === undefined) { seen.set(label, where); continue }
    ctx.addIssue({ code: 'custom', path, message: `Duplicate model route ${label}: it is already listed as ${first}` })
  }
})
export const SourceInstanceSchema = z.object({ enabled: z.boolean().default(true), config: z.record(z.string(), z.unknown()).default({}) }).strict()
/** A follow-up tag: one word that names a nature — no whitespace, and ASCII written in one lower-case spelling. */
export const FollowupTagSchema = z.string().trim().min(1).max(LIMITS.followupTag)
  .refine(tag => !/\s/.test(tag), 'A follow-up tag is one word naming a nature: no spaces')
  .transform(tag => /^[\x20-\x7e]+$/.test(tag) ? tag.toLowerCase() : tag)
/**
 * follow-up 的标签集（2026-12-12 主人定稿第 1、2 条）：review 列出条目时每条至少带一个标签，标签按这张表精确匹配，
 * 英文统一成小写一种写法（`FollowupTagSchema` 归一，所以「Build」存成「build」，不会另算一组）。可增删；`未分类`
 * 不在这里——它是迁移标记（`UNTAGGED_FOLLOWUP`），不参与聚合，新条目也不许用。
 */
export const FollowupConfigSchema = z.object({
  tags: z.array(FollowupTagSchema).min(1).max(LIMITS.followupTags).default(() => [...DEFAULT_FOLLOWUP_TAGS])
    .refine(tags => new Set(tags).size === tags.length, 'Duplicate follow-up tags: English is one lower-case spelling of each'),
}).strict()
/**
 * 本机/部署侧的中性身份覆盖：默认全空串（表示“未配置”），读取时按“settings 非空值 -> env 兜底 -> 中性默认值”解析。
 * 主通道是 settings（DB，可经既有管理接口热更新、每次读取最新值）；env 仅作兜底，不在模块加载时固化为常量。
 */
export const SuperagentConfigSchema = z.object({
  /** 主会话标题；空串表示未配置，交由解析器回退到 env/中性默认值。 */
  mainSessionTitle: z.string().trim().default(''),
  /** speaking 角色使用的 preset id；空串表示未配置。 */
  voicePreset: z.string().trim().default(''),
  /** 维修单外派维修 agent 的 preset id；空串表示未配置。 */
  maintenancePreset: z.string().trim().default(''),
  /** 投进会话的系统通知首行前缀；空串表示未配置。 */
  noticeLead: z.string().trim().default(''),
}).strict()
export type SuperagentConfig = z.infer<typeof SuperagentConfigSchema>
export const SettingsSchema = z.object({
  paused: z.boolean().default(false),
  sources: z.record(z.string().regex(/^[a-z][a-z0-9-]*$/), SourceInstanceSchema).default({}),
  policy: PolicyConfigSchema.default(() => PolicyConfigSchema.parse({})),
  eval: EvalConfigSchema.default(() => EvalConfigSchema.parse({})),
  executor: ExecutorConfigSchema.default(() => ExecutorConfigSchema.parse({})),
  followup: FollowupConfigSchema.default(() => FollowupConfigSchema.parse({})),
  superagent: SuperagentConfigSchema.default(() => SuperagentConfigSchema.parse({})),
}).strict()
export type Settings = z.infer<typeof SettingsSchema>
/** Read the value at a Zod issue path in a raw or parsed settings object. */
const atPath = (root: unknown, path: readonly PropertyKey[]): unknown =>
  path.reduce<unknown>((node, key) => (node as Record<PropertyKey, unknown> | undefined)?.[key], root)
/**
 * Parse a settings snapshot another running version may have written: an HMR reload swaps the plugin in place, and an
 * older build can meet a snapshot saved by a newer one. Keys this version does not know are kept on the result instead
 * of rejecting the snapshot, so a later save writes them back unchanged; any other validation error still throws.
 */
export function parseSettingsSnapshot(value: unknown): Settings {
  const parsed = SettingsSchema.safeParse(value)
  if (parsed.success) return parsed.data
  const unknown = parsed.error.issues.filter(issue => issue.code === 'unrecognized_keys')
  if (unknown.length === 0 || unknown.length !== parsed.error.issues.length) throw parsed.error
  const stripped = structuredClone(value)
  for (const issue of unknown) {
    const node = atPath(stripped, issue.path) as Record<PropertyKey, unknown> | undefined
    for (const key of issue.keys) if (node) delete node[key]
  }
  const known = SettingsSchema.parse(stripped)
  for (const issue of unknown) {
    const source = atPath(value, issue.path) as Record<PropertyKey, unknown>
    const target = atPath(known, issue.path) as Record<PropertyKey, unknown>
    for (const key of issue.keys) target[key] = source[key]
  }
  return known
}
export type SettingsBlock = 'policy' | 'eval' | 'executor' | 'followup' | 'superagent' | `source:${string}`
export type SettingsSave = SettingsBlock | 'pause'
export type SettingsOrigin = 'panel' | 'tool' | 'sync'

const SUPERAGENT_DEFAULTS = {
  mainSessionTitle: 'SuperAgent',
  voicePreset: 'dsh-superagent-voice',
  maintenancePreset: 'dsh-superagent-maintenance',
  noticeLead: '系统通知：',
} as const

/** 中性公开默认主会话标题（代码/迁移判据复用同一常量，避免重复字面量）。 */
export const DEFAULT_MAIN_SESSION_TITLE = SUPERAGENT_DEFAULTS.mainSessionTitle

const SUPERAGENT_ENV = {
  mainSessionTitle: 'DSH_SUPERAGENT_MAIN_SESSION_TITLE',
  voicePreset: 'DSH_SUPERAGENT_VOICE_PRESET',
  maintenancePreset: 'DSH_SUPERAGENT_MAINTENANCE_PRESET',
  noticeLead: 'DSH_SUPERAGENT_NOTICE_LEAD',
} as const

type SuperagentKey = keyof typeof SUPERAGENT_DEFAULTS

let readSuperagentSettings: (() => Pick<Settings, 'superagent'> | undefined) | undefined

/** 由运行时在 store 就绪后安装；读取时调用 store.settings()，不缓存值（热更新后下一次读取即生效）。 */
export function bindSuperagentSettings(reader: () => Pick<Settings, 'superagent'> | undefined): void {
  readSuperagentSettings = reader
}

function resolveSuperagent(key: SuperagentKey): string {
  const configured = readSuperagentSettings?.()?.superagent?.[key]?.trim()
  if (configured) return configured
  const fromEnv = process.env[SUPERAGENT_ENV[key]]?.trim()
  if (fromEnv) return fromEnv
  return SUPERAGENT_DEFAULTS[key]
}

/** 主会话标题：settings（主通道）-> env 兜底 -> 中性默认值。每次读取都取最新 settings。 */
export function mainSessionTitle(): string { return resolveSuperagent('mainSessionTitle') }
/** speaking preset id：settings（主通道）-> env 兜底 -> 中性默认值。每次读取都取最新 settings。 */
export function voicePreset(): string { return resolveSuperagent('voicePreset') }
/** 维修 agent preset id：settings（主通道）-> env 兜底 -> 中性默认值。每次读取都取最新 settings。 */
export function maintenancePreset(): string { return resolveSuperagent('maintenancePreset') }
/** 会话通知首行前缀：settings（主通道）-> env 兜底 -> 中性默认值。每次读取都取最新 settings。 */
export function noticeLead(): string { return resolveSuperagent('noticeLead') }

export const POLICY_REVISION = 'mandate-v3'
/**
 * Compute a version hash for settings that affect work authorization.
 * Changes to models, concurrency, pause state, or polling intervals do not invalidate existing decisions.
 */
export function policyVersion(settings: Settings): string {
  const filters = Object.fromEntries(Object.entries(settings.sources).filter(([, source]) => source.config.positiveKeywords || source.config.negativeKeywords).map(([id, source]) => [id, { positiveKeywords: source.config.positiveKeywords ?? '', negativeKeywords: source.config.negativeKeywords ?? '' }]))
  return key(POLICY_REVISION, JSON.stringify({ rules: settings.policy.rules, mode: settings.eval.mode, sources: settings.policy.sources, filters }))
}
export function allowedSender(settings: Settings, actor: ActorRef): z.infer<typeof AllowedSchema> | undefined {
  return settings.policy.sources[actor.source]?.allowed.find(entry => sameName(entry.id, actor.id))
}
/** Look up `actor` in the Source's `bots` policy list (validated by the Source's kind), whose messages are admitted as inferred candidates at most. */
export function listedBot(settings: Settings, actor: ActorRef): z.infer<typeof AllowedSchema> | undefined {
  const bots = z.array(AllowedSchema).catch([]).parse(settings.policy.sources[actor.source]?.bots ?? [])
  return bots.find(entry => sameName(entry.id, actor.id))
}
export const anyoneAllowed = (settings: Settings): boolean => Object.values(settings.policy.sources).some(part => part.allowed.length > 0)
const senderName = (entry: z.infer<typeof AllowedSchema>): string => entry.name || entry.id

/** Check whether a thread has tickets of its own (excluding context-only subscriptions). */
const participating = (thread: Thread, tickets: Ticket[]): boolean =>
  [...thread.subscriptions, ...tickets.map(ticket => ticket.id)].some(id => !thread.context?.includes(id))
const listened = (sources: SourceScope, source: string, meta: Record<string, unknown>) => sources.scope({ source, meta })

function admissionCell(allowed: boolean, addressed: boolean): AdmissionCell | undefined {
  return allowed ? addressed ? undefined : 'listedUnaddressed' : addressed ? 'unlistedAddressed' : 'unlistedUnaddressed'
}
function admissionOf(settings: Settings, source: string, row: string | undefined, cell: AdmissionCell): Admission {
  return (row === undefined ? undefined : settings.policy.sources[source]?.admission[row]?.[cell]) ?? ADMISSION_DEFAULTS[cell]
}
const STRENGTH: Readonly<Record<Admission, number>> = { ignore: 0, inferred: 1, explicit: 2 }

/** Compute how a settings change from `old` to `now` affects the authorization or matched rules of each open ticket. */
export function policyEffects(tickets: readonly Ticket[], old: Settings, now: Settings, scope: (settings: Settings) => SourceScope):
  Map<string, PolicyEffect> {
  const before = settingsPolicy(old, scope(old)), after = settingsPolicy(now, scope(now))
  const effects = new Map<string, PolicyEffect>()
  for (const ticket of tickets) {
    const rules = (ticket.mandate.basis.rules ?? []).flatMap((id): NonNullable<PolicyEffect['rules']> => {
      const was = old.policy.rules.find(rule => rule.id === id), is = now.policy.rules.find(rule => rule.id === id)
      if (!is?.enabled) return was?.enabled ? [{ id, name: was.name, change: 'disabled' }] : []
      return JSON.stringify(was) === JSON.stringify(is) ? [] : [{ id, name: is.name, change: 'changed', instruction: is.instruction }]
    })
    const effect: PolicyEffect = rules.length ? { rules } : {}
    if (before.revalidate(ticket.mandate) && !after.revalidate(ticket.mandate)) {
      // With the previous accept mode and rules, the Mandate holds unless the sender or receiving scope lost authorization.
      const asBefore = { ...now, eval: old.eval, policy: { ...now.policy, rules: old.policy.rules } }
      if (!settingsPolicy(asBefore, scope(now)).revalidate(ticket.mandate)) {
        Object.assign(effect, { requesterAllowed: false, requester: ticket.mandate.actor })
      } else if (ticket.mandate.strength === 'inferred' && old.eval.mode === 'auto' && now.eval.mode !== 'auto') effect.proactive = false
    }
    if (Object.keys(effect).length) effects.set(ticket.id, effect)
  }
  return effects
}
/** Build the active Policy for gating incoming Triggers and revalidating existing Ticket Mandates. */
export function settingsPolicy(settings: Settings, sources: SourceScope): Policy {
  const version = policyVersion(settings)
  const mode = settings.eval.mode
  /** Gate non-human triggers: only listed bots (as inferred candidates) and senderless system/CI events may pass; other bots are rejected. */
  const machineGate = (trigger: Trigger): GateResult => {
    // 内部维护来源（维修单与 RSI 评估的 Trigger，2026-12-20）：这是 orchestrator 自己发出的内部事件，不是外部机器人，
    // 也不经 IM 名单与准入表。它照样走 Eval → Decision → 建单，只是不套用对外部发送者的准入。
    if (trigger.source === 'maintenance') return { admissible: true, strength: 'explicit', basis: { via: 'maintenance', source: 'maintenance', scope: trigger.meta } }
    // 前厅的契约爪（2026-12-23 阶段二，卷宗 §2.3）：`dragon_decide` / `dragon_command` 交办的内部 Trigger 是主人面前那条龙
    // 自己发出的受控事件，不经 IM 名单与准入表；依据是契约本身（`via: 'contract'`），不是维修单。
    if (trigger.source === 'contract') return { admissible: true, strength: 'explicit', basis: { via: 'contract', source: 'contract', scope: trigger.meta } }
    const bot = trigger.actor.id ? listedBot(settings, trigger.actor) : undefined
    if (trigger.actor.id && !bot) return { admissible: false, reason: 'not_human' }
    const scope = listened(sources, trigger.source, trigger.meta)
    if (!scope.listened || !(trigger.addressed || scope.observed)) return { admissible: false, reason: 'not_human' }
    const recorded = { source: trigger.source, scope: trigger.meta, ...scope.row === undefined ? {} : { row: scope.row } }
    const addressed = trigger.addressed ? { addressed: trigger.addressed } : {}
    if (bot) {
      if (mode === 'off') return { admissible: false, reason: 'admission_ignored' }
      const basis = { ...recorded, via: 'bot' as const, sender: senderName(bot), ...addressed, observation: { mode } }
      return { admissible: true, strength: 'inferred', basis }
    }
    // 2026-11-13：agent 回复也可以成为工单需求（用户要求）。2026-12-06 起会话来源把有用户消息的一轮合成
    // 一条 human Trigger（人的话 + 这一轮最后一条回复），这条分支只剩「只被通知唤醒、没有说话」的轮次；
    // superagent 自己的回执仍由 session.ts 按来源过滤，不会自激；其余按明确请求开单，再由规则与评估决定是否动手。
    if (trigger.meta.agent_reply === true) {
      if (mode === 'off') return { admissible: false, reason: 'admission_ignored' }
      return { admissible: true, strength: 'explicit', basis: { ...recorded, via: 'admission', cell: 'unlistedUnaddressed', observation: { mode } } }
    }
    const cell = 'unlistedUnaddressed' as const
    if (admissionOf(settings, trigger.source, scope.row, cell) !== 'inferred' || mode === 'off') {
      return { admissible: false, reason: 'admission_ignored' }
    }
    return { admissible: true, strength: 'inferred', basis: { ...recorded, via: 'admission', cell, observation: { mode } } }
  }
  return {
    version, paused: settings.paused, swarm: settings.executor.swarm, evalTimeoutMs: settings.eval.timeoutSeconds * 1000,
    gate(trigger: Trigger, thread, tickets) {
      const config = settings.sources[trigger.source]?.config ?? {}
      const words = (key: string) => String(config[key] ?? '').split(/[，,\n]/).map(x => x.trim().normalize('NFKC').toLowerCase()).filter(Boolean)
      const text = trigger.text.normalize('NFKC').toLowerCase(), negative = words('negativeKeywords'), positive = words('positiveKeywords')
      if (negative.some(word => text.includes(word)) || (positive.length > 0 && !positive.some(word => text.includes(word)))) return { admissible: false, reason: 'admission_ignored' }

      if (!trigger.human) return machineGate(trigger)
      const allowed = allowedSender(settings, trigger.actor)
      const scope = listened(sources, trigger.source, trigger.meta)
      const row = scope.listened ? scope.row : undefined
      const recorded = { source: trigger.source, scope: trigger.meta, ...row === undefined ? {} : { row }, ...allowed ? { sender: senderName(allowed) } : {} }
      if (allowed && trigger.addressed) return { admissible: true, strength: 'explicit', basis: { ...recorded, via: 'addressed', addressed: trigger.addressed } }
      const cell = admissionCell(!!allowed, !!trigger.addressed)!
      // Unaddressed messages only use the admission table when the Source observes all messages in that scope.
      const receivable = !!trigger.addressed || (scope.listened && scope.observed)
      const admission = receivable ? admissionOf(settings, trigger.source, row, cell) : 'ignore'
      const basis = { ...recorded, via: 'admission' as const, cell, ...trigger.addressed ? { addressed: trigger.addressed } : {} }
      // Check explicit admission cells before thread follow-ups so a thread's tickets never weaken an explicit request to a follow-up.
      if (admission === 'explicit') return { admissible: true, strength: 'explicit', basis }
      // Direct-message threads belong to one sender (no follow-up for others), and inferred follow-ups require an accept mode other than off (when off, the table decides).
      if (!(trigger.addressed === 'direct' && !allowed) && (allowed || mode !== 'off') && participating(thread, tickets)) {
        return { admissible: true, strength: allowed ? 'explicit' : 'inferred', basis: { ...recorded, via: 'followup' } }
      }
      if (admission === 'inferred' && mode !== 'off') return { admissible: true, strength: 'inferred', basis: { ...basis, observation: { mode } } }
      return { admissible: false, reason: !allowed ? 'not_a_member' : receivable && admission === 'ignore' ? 'admission_ignored' : 'no_mention' }
    },
    admitsInferred: rules => mode === 'auto' && rules.length > 0 && rules.every(id => settings.policy.rules.some(rule => rule.enabled && rule.id === id)),
    revalidate(mandate: Mandate) {
      // Revalidation rules follow docs/002 (Eval path; Resume revalidates).
      const { basis } = mandate
      // 维修单没有来源、也没有人的批准（2026-12-06 主人定案）：唯一依据是它记录的流程错误，只要工单在，这条授权就在。
      // 契约单同理：依据是前厅的契约爪交办的那件契约，没有外部来源可失效（2026-12-23 阶段二）。
      if (basis.via === 'maintenance' || basis.via === 'contract') return true
      const { source } = basis
      const current = source && basis.scope ? listened(sources, source, basis.scope) : undefined
      if (current && !current.listened) return false
      const rulesOn = (rules: string[] | undefined) => (rules ?? []).every(id => settings.policy.rules.some(rule => rule.enabled && rule.id === id))
      // Explicit follow-ups remain valid; inferred follow-ups require auto mode and enabled matched rules.
      if (basis.via === 'followup') return mandate.strength === 'explicit' || (mode === 'auto' && rulesOn(basis.rules))
      // A review follow-up is the source ticket's acceptance scoped to the work its review listed, not a new request on a
      // Thread: it holds as that acceptance does, so an explicit one outlives list and mode changes and an inferred one
      // needs auto mode and its matched rules (see `MandateBasis`' `review-followup`).
      if (basis.via === 'review-followup') return mandate.strength === 'explicit' || (mode === 'auto' && rulesOn(basis.rules))
      // A bot's candidate holds only while the bot remains on its Source's bot list and passes the observation checks below.
      if (basis.via === 'bot' && !listedBot(settings, mandate.actor)) return false
      // An admission-table Mandate holds while the sender's current cell still grants at least the original strength.
      if (basis.via === 'admission') {
        const { cell } = basis
        const listed = !!allowedSender(settings, mandate.actor)
        // A listed sender who addresses the agent is always explicit and uses no table cell.
        if (cell === 'unlistedAddressed' && listed) return true
        // A sender added to the allowed list since acceptance moves to the listed cell, and still undergoes observation checks below.
        const now = cell === 'unlistedUnaddressed' && listed ? 'listedUnaddressed' : cell
        if (now === 'listedUnaddressed' && !listed) return false
        const admission = admissionOf(settings, source ?? '', current?.listened ? current.row : undefined, now)
        if (STRENGTH[admission] < STRENGTH[mandate.strength]) return false
        if (mandate.strength === 'explicit') return true
      } else if (basis.via !== 'bot' && !allowedSender(settings, mandate.actor)) return false
      // Observed/inferred Mandates hold only while auto mode is active and all matched rules remain enabled.
      if ((basis.via === 'admission' || basis.via === 'listed' || basis.via === 'bot') && basis.observation) return mode === 'auto' && rulesOn(basis.rules)
      return true
    },
  }
}
