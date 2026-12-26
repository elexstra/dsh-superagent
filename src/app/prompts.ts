/** Manages versioned role prompts, behavioral policies, and operational skills independently of access settings. */
import { z } from 'zod'
import { readdirSync } from 'node:fs'
import { UserError, key } from '../core/index.ts'
import { policyVersion, type Settings, type SettingsOrigin } from '../policy.ts'
import { masterPrompt, workerPrompt, sharedPrompt, guides, mainAdmissionPolicy, handoffPolicy, teamDefaults, sourceSkills, cliNotes } from './context.ts'
import { environmentLines, type Variable } from './execution-environment.ts'
import { promptsNotice } from './notices.ts'
import type { Sessions } from './sessions.ts'
import type { Store } from './store.ts'
import { Versions } from './versions.ts'
import { KV } from '../kv.ts'

/** Prompt sections the team writes; the built-in parts follow dsh-superagent's text until the team overrides them. */
export const TEAM_SECTIONS = ['communication', 'scope', 'delivery'] as const
export type TeamSection = typeof TEAM_SECTIONS[number]
/** Markdown headings for each team section; fixed prompt sections refer to them by these exact names. */
const TEAM_HEADINGS: Record<TeamSection, string> = { communication: 'Communication', scope: 'Ticket scope', delivery: 'Delivery requirements' }
export const SKILL_NAME = /^[a-z][a-z0-9-]*$/
/** Prefix prepended to skill names when registering them in DSH Sessions. */
export const SKILL_PREFIX = 'dsh-superagent-'
const SkillNameSchema = z.string().regex(SKILL_NAME).refine(name => !(Object.keys(sourceSkills) as string[]).includes(name),
  'This name belongs to a built-in skill')
/** The built-in parts a team may override, by key: both roles' parts, the Source skills, and the generated parts' templates. */
const PART_KEYS = ['runtime/shared', 'runtime/orchestrator', 'runtime/worker', 'runtime/subscriptions', 'runtime/replies', 'runtime/voice',
  'runtime/dispatch', 'runtime/work', 'runtime/admission', 'runtime/handoff/orchestrator', 'runtime/handoff/worker', 'runtime/environment',
  'runtime/policy', 'runtime/policy/none', 'skill/feishu', 'skill/github'] as const
export type PartKey = typeof PART_KEYS[number]
/** Pointers from one built-in part into another, as `[pointing, pointed at]`; overriding the target replaces the text a pointer names. */
const PART_POINTERS: ReadonlyArray<readonly [PartKey, PartKey]> = [['runtime/dispatch', 'runtime/admission'], ['runtime/admission', 'runtime/dispatch']]
/** A team's text for a built-in part, and `base`, the key of the built-in text it was edited from. */
const OverrideSchema = z.object({ text: z.string(),
  base: z.string().optional().describe('Key of the built-in text it was edited from; copy as read, or omit.') }).strict()
/**
 * A configuration, whose overrides may name a part a later version no longer has, which `Prompts.validate` drops when the
 * saved version holds it and refuses otherwise.
 */
export const PromptConfigSchema = z.object({ communication: z.string(), scope: z.string(), delivery: z.string(),
  skills: z.record(SkillNameSchema, z.string()), overrides: z.record(z.string(), OverrideSchema).optional()
    .describe('Text in place of a built-in part, by its key in prompts/defaults; a part not named follows its built-in text.') }).strict()
export type PromptConfig = z.infer<typeof PromptConfigSchema>
export interface PromptVersion { revision: number; previousRevision: number | null; savedAt: string; source: string; config: PromptConfig;
  /** Original unmigrated config preserved when differences cannot be compared across schema versions. */
  legacy?: { config: unknown } }
export const defaultPrompts = (): PromptConfig => ({ ...teamDefaults, skills: {} })

const ENVIRONMENT_HEADING = 'Execution environment (from this installation\'s settings; it takes precedence over any repository or account named elsewhere in these instructions; an empty value means that part is not configured here). The prepare command of a ticket directory reads the same variables:'
const POLICY_HEAD = '## Policy\nPolicy version {version}; accept mode {mode}. The accept mode and the rules decide proactive candidates only: an explicit request is routed as dispatch says, in any mode and whatever the rules.'
/** A rule name or instruction on one line, so it reads as no heading or rule of its own. */
const line = (text: string): string => text.replace(/\s*\n\s*/g, ' ')
/** The most workspace folders the Workspaces section lists; past it the section says how many it left out, so a subject missing from the list is checked against the root. */
const WORKSPACES_SHOWN = 60
/** The Workspaces section: the folder under the ticket root a ticket's directory goes in, maintenance work included. */
const WORKSPACES_HEAD = '## Workspaces\nThe ticket root is {root}. {folders}:\n{spaces}\n{omitted}'
  + 'Give every accepted ticket a workspace: the folder under that root the work belongs to, the existing one whose subject matches the request, and when none matches, a short folder named for the subject, which is created. '
  + 'Work that maintains this installation itself — its plugins, prompts, orchestrator, review and executor layers, scripts, settings, or the layout of the ticket root — always goes to the folder named `maintenance`, created when missing. '
  + 'Omit the workspace only for cross-cutting work that belongs under the root itself, which maintenance work is not.'
type Role = 'orchestrator' | 'worker'
/** A built-in part a team may override: the roles that read it, its text, and the placeholders a template's override keeps. */
interface BuiltInPart { roles: readonly Role[]; text: string; placeholders?: readonly string[] }
const BOTH: readonly Role[] = ['orchestrator', 'worker'], MAIN: readonly Role[] = ['orchestrator'], WORKER: readonly Role[] = ['worker']
let parts: Readonly<Record<PartKey, BuiltInPart>> | undefined
/**
 * The built-in parts of both roles' prompts, the two Source skills, and the templates of the generated parts, whose data the
 * system fills in, by the key an override names them by. Built on first use, as the texts it reads are imported in a cycle.
 */
export const builtInParts = (): Readonly<Record<PartKey, BuiltInPart>> => parts ??= {
  'runtime/shared': { roles: BOTH, text: sharedPrompt }, 'runtime/orchestrator': { roles: MAIN, text: masterPrompt },
  'runtime/worker': { roles: WORKER, text: workerPrompt },
  'runtime/subscriptions': { roles: BOTH, text: `## subscriptions\n${guides.subscriptions}` },
  'runtime/replies': { roles: MAIN, text: `## replies\n${guides.replies}` },
  'runtime/voice': { roles: MAIN, text: `## voice\n${guides.voice}` },
  'runtime/dispatch': { roles: MAIN, text: `## dispatch\n${guides.dispatch}` }, 'runtime/work': { roles: WORKER, text: `## work\n${guides.work}` },
  'runtime/admission': { roles: MAIN, text: mainAdmissionPolicy },
  'runtime/handoff/orchestrator': { roles: MAIN, text: handoffPolicy('orchestrator') },
  'runtime/handoff/worker': { roles: WORKER, text: handoffPolicy('worker') },
  'runtime/environment': { roles: BOTH, text: `${ENVIRONMENT_HEADING}\n{variables}`, placeholders: ['{variables}'] },
  'runtime/policy': { roles: MAIN, text: `${POLICY_HEAD} The enabled rules, by name and id:\n{rules}`, placeholders: ['{version}', '{mode}', '{rules}'] },
  'runtime/policy/none': { roles: MAIN, text: `${POLICY_HEAD} No rule is enabled: a proactive candidate can only be ignored.`,
    placeholders: ['{version}', '{mode}'] },
  'skill/feishu': { roles: BOTH, text: sourceSkills.feishu },
  'skill/github': { roles: BOTH, text: `${sourceSkills.github}\n\n## CLI usage\n${cliNotes}` },
}
/** The key of a built-in text, which an override's `base` records. */
export const builtInBase = (text: string): string => key('prompt-built-in', text)
/** The built-in part a key names, if any; a name an object's prototype has names none. */
export const builtInPart = (part: string): BuiltInPart | undefined =>
  Object.hasOwn(builtInParts(), part) ? builtInParts()[part as PartKey] : undefined
/** The text of a built-in part: the team's override, else the built-in one. */
const builtIn = (config: PromptConfig, part: PartKey): string =>
  (config.overrides && Object.hasOwn(config.overrides, part) ? config.overrides[part]!.text : undefined) ?? builtInParts()[part].text
/**
 * What a part adds at its end when team text replaced a part its pointers name: where the pointer's definitions went,
 * that whatever the team text leaves out is asked about rather than filled in, and that the host's checks stay.
 * When the pointing part itself is also overridden, the team owns both texts and no note is appended.
 */
const pointerNote = (config: PromptConfig, part: PartKey): string => {
  const overrides = config.overrides ?? {}
  const covered = PART_POINTERS
    .filter(([from, to]) => from === part && !Object.hasOwn(overrides, from) && Object.hasOwn(overrides, to))
    .map(([, to]) => to.slice('runtime/'.length))
  return covered.length ? `\n\n（团队已覆盖内置 ${covered.join('、')} 段：本段指向它的地方以团队文本为准；团队文本未保留的判据缺什么就向人说明，`
    + '不要自行补全。权限、准入与人工停止的要求不随覆盖改变。）' : ''
}
/** Fill a template's placeholders in one pass, so text filled in is not read for placeholders again. */
const fill = (template: string, values: Record<string, string>): string =>
  template.replace(/\{(\w+)\}/g, (match, name: string) => Object.hasOwn(values, name) ? values[name]! : match)
/** The execution environment part: its template with the variables, or, while setup waits, that it waits. */
export function environmentSection(config: PromptConfig, variables: Variable[] | undefined): string {
  return variables ? fill(builtIn(config, 'runtime/environment'), { variables: environmentLines(variables) })
    : 'Execution environment: dsh-superagent is waiting for setup; the management panel names what is missing.'
}
/**
 * The main Session's Policy section: the Policy version and accept mode it judges proactive candidates by, and every enabled
 * rule, as the settings hold them, each on one line, so a line of an instruction reads as no rule or heading of its own; the
 * settings bound each instruction (`LIMITS.ruleInstruction`). `key` names the template it was filled from.
 */
export function policySection(settings: Settings, config: PromptConfig = defaultPrompts()): { key: string; text: string } {
  const rules = settings.policy.rules.filter(rule => rule.enabled).map(({ id, name, instruction }) => `- ${line(name)} (${id}): ${line(instruction)}`)
  const part = rules.length ? 'runtime/policy' : 'runtime/policy/none'
  return { key: part, text: fill(builtIn(config, part), { version: policyVersion(settings), mode: settings.eval.mode, rules: rules.join('\n') }) }
}
/**
 * The ticket root and the workspace folders under it, read now, so routing can put a ticket beside the work it concerns
 * rather than in a fresh directory of its own; past `WORKSPACES_SHOWN` folders it lists the first of them and says how many
 * it leaves out, so a subject missing from the list is checked against the root rather than read as no folder existing.
 */
export function workspacesSection(settings: Settings): { key: string; text: string } {
  const root = settings.executor.directory.trim()
  if (!root) return { key: 'runtime/workspaces', text: '' }
  let spaces: string[] = []
  try {
    spaces = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory() && !entry.name.startsWith('.')).map(entry => entry.name).sort()
  } catch { /* The root may not exist yet; the first ticket creates it. */ }
  const listed = spaces.slice(0, WORKSPACES_SHOWN).map(name => `- ${name}`).join('\n') || '(none yet)'
  const leftOut = spaces.length - WORKSPACES_SHOWN
  const truncated = leftOut > 0
  const omitted = truncated ? `\nThis section lists ${WORKSPACES_SHOWN} of the ${spaces.length} workspace folders under the root; `
    + `the remaining ${leftOut} ${leftOut === 1 ? 'is' : 'are'} not shown. If no folder in the list matches the subject, `
    + 'list the ticket root\'s folders to check the full set before deciding whether to reuse a folder or create one.\n\n' : ''
  // Only a complete list can claim to show the existing folders; a truncated one states what it leaves out.
  const folders = truncated ? 'Workspace folders under it' : 'Existing workspace folders under it'
  return { key: 'runtime/workspaces', text: fill(WORKSPACES_HEAD, { root, folders, spaces: listed, omitted }) }
}
/**
 * Assemble a role's system prompt sections in order from fixed templates, team sections, the generated execution environment
 * and, last, the main Session's generated Policy section, which nothing follows, and whose change leaves the rest unchanged.
 */
export function promptParts(config: PromptConfig, role: Role, environment?: string, policy?: { key: string; text: string },
  workspaces?: { key: string; text: string }) {
  // A built-in part names the key its text is overridden by, which for the handoff names the role.
  const fixed = (name: string, part = name) => ({ name, kind: 'fixed' as const, key: part,
    text: builtIn(config, part as PartKey) + pointerNote(config, part as PartKey) })
  const team = (name: TeamSection) => ({ name, kind: 'team' as const, heading: `## ${TEAM_HEADINGS[name]}`,
    text: config[name] ? `## ${TEAM_HEADINGS[name]}\n${config[name]}` : '' })
  return [
    fixed('runtime/shared'), fixed(`runtime/${role}`),
    ...TEAM_SECTIONS.map(team),
    ...['subscriptions', ...role === 'orchestrator' ? ['replies', 'voice', 'dispatch'] : ['work']].map(name => fixed(`runtime/${name}`)),
    ...role === 'orchestrator' ? [fixed('runtime/admission')] : [],
    fixed('runtime/handoff', `runtime/handoff/${role}`),
    ...environment ? [{ name: 'runtime/environment', kind: 'generated' as const, key: 'runtime/environment', text: environment }] : [],
    ...role === 'orchestrator' && workspaces ? [{ name: 'runtime/workspaces', kind: 'generated' as const, ...workspaces }] : [],
    ...role === 'orchestrator' && policy ? [{ name: 'runtime/policy', kind: 'generated' as const, ...policy }] : [],
  ].filter(part => part.text)
}
export function composePrompt(config: PromptConfig, role: Role, environment?: string, policy?: { key: string; text: string },
  workspaces?: { key: string; text: string }): string {
  return promptParts(config, role, environment, policy, workspaces).map(part => part.text).join('\n\n')
}
/** The parts that say who a role is and how it speaks: the shared rules, its own prompt, and the main Session's voice. */
const identityPart = (role: Role, name: string): boolean =>
  name === 'runtime/shared' || name === `runtime/${role}` || (role === 'orchestrator' && name === 'runtime/voice')
/**
 * One role's prompt split into the identity text (who it is, what it manages, how it speaks) and the policy text of
 * every other part. Both come from one reading of the parts, each joined as `composePrompt` joins them, so every part
 * appears in exactly one half with no character added or lost. The main Session's voice part moves from after the
 * replies guide to right after its role prompt: the split buys the voice a place before the handbook, at the cost of
 * that one part's position in the joined text.
 */
export function composePromptSections(config: PromptConfig, role: Role, environment?: string, policy?: { key: string; text: string },
  workspaces?: { key: string; text: string }): { identity: string; policy: string } {
  const parts = promptParts(config, role, environment, policy, workspaces)
  const join = (isIdentity: boolean) => parts.filter(part => identityPart(role, part.name) === isIdentity).map(part => part.text).join('\n\n')
  return { identity: join(true), policy: join(false) }
}
export function composeSkill(config: PromptConfig, name: string): string {
  return name === 'feishu' || name === 'github' ? builtIn(config, `skill/${name}`) : config.skills[name] ?? ''
}

/** An override whose built-in text changed since its `base`, with that text when kept, or whose part this version no longer has. */
export interface DefaultChange { part: string; base?: string; previous?: string; removed?: true }
/**
 * Indicates an optimistic concurrency conflict when saving a prompt configuration against a stale base revision.
 * Thrown by `Prompts.save` and translated into an HTTP 409 response by the management routes.
 */
export class PromptConflict extends Error {}
/**
 * Stores numbered prompt configurations in `Store` via `Versions` and composes role system prompts and skills with the execution environment.
 * `Sessions` reads the composed prompts and skills for orchestrator and worker runs, while management routes and tools validate, preview, and save revisions through it.
 */
export class Prompts {
  private readonly versions: Versions<PromptVersion>
  constructor(private readonly store: Store, private readonly maxChars: () => number, private readonly environment: () => Variable[] | undefined,
    private readonly feishu: () => boolean) {
    this.versions = new Versions(store, KV.prompts.revision, KV.prompts.version)
  }
  /** A role's prompt; the main Session's Policy section follows the settings as they are now, at each model request. */
  compose(config: PromptConfig, role: Role, variables = this.environment()): string {
    return composePrompt(config, role, environmentSection(config, variables), role === 'orchestrator' ? policySection(this.store.settings(), config) : undefined,
      role === 'orchestrator' ? workspacesSection(this.store.settings()) : undefined)
  }
  /** The identity and policy texts of a role's prompt, from one reading of the environment, the Policy and the workspaces. */
  composeSections(config: PromptConfig, role: Role, variables = this.environment()): { identity: string; policy: string } {
    return composePromptSections(config, role, environmentSection(config, variables), role === 'orchestrator' ? policySection(this.store.settings(), config) : undefined,
      role === 'orchestrator' ? workspacesSection(this.store.settings()) : undefined)
  }
  /** Returns skills to register in every Session: built-in Source skills (`feishu` only when a Feishu bot is configured) followed by team skills. */
  skills(config: PromptConfig): [string, string][] {
    return [...this.feishu() ? ['feishu'] : [], 'github', ...Object.keys(config.skills)].map(name => [name, composeSkill(config, name)])
  }
  current(): PromptVersion {
    const revision = this.versions.revision()
    return revision ? this.version(revision) : { revision: 0, previousRevision: null, savedAt: '', source: 'defaults', config: defaultPrompts() }
  }
  /** Reads a revision by number; revision 0 resolves to built-in defaults before the first save persists it. */
  version(revision: number): PromptVersion {
    const version = this.versions.get(revision) ?? (revision === 0 && this.versions.revision() === 0 ? this.current() : undefined)
    if (!version) throw new UserError('unknownPromptRevision', { revision: String(revision) })
    return version
  }
  /**
   * Parse a configuration: an override names a built-in part, holds text and keeps its template's placeholders, and records the
   * built-in text it was edited from: the saved override's unless it names one, else the current one. It goes once its text is
   * the built-in text again, and so does one of a part this version no longer has, which the saved version holds.
   */
  validate(value: unknown): PromptConfig {
    const { overrides, ...config } = PromptConfigSchema.parse(value)
    const saved = this.current().config.overrides ?? {}
    const kept = Object.entries(overrides ?? {}).flatMap(([name, override]) => {
      const part = builtInPart(name)
      if (!part && Object.hasOwn(saved, name)) return []
      if (!part) throw new UserError('unknownPromptPart', { part: name })
      if (!override.text.trim()) throw new UserError('promptPartEmpty', { part: name })
      const missing = (part.placeholders ?? []).filter(placeholder => !override.text.includes(placeholder))
      if (missing.length) throw new UserError('promptPlaceholders', { part: name, placeholders: missing.join(', ') })
      const base = override.base ?? (Object.hasOwn(saved, name) ? saved[name]!.base : undefined) ?? builtInBase(part.text)
      return override.text === part.text ? [] : [[name, { text: override.text, base }] as const]
    })
    const result: PromptConfig = { ...config, ...kept.length ? { overrides: Object.fromEntries(kept) } : {} }
    const limit = this.maxChars()
    if (JSON.stringify(result).length > limit) throw new UserError('promptTooLong', { limit: String(limit) })
    return result
  }
  /**
   * The overrides of `config` whose built-in part changed since the team edited it, by the `base` they were edited from, each
   * with the built-in text of that base when this installation kept it, and those of a part this version no longer has.
   */
  defaultChanged(config: PromptConfig): DefaultChange[] {
    return Object.entries(config.overrides ?? {}).flatMap(([part, { base }]): DefaultChange[] => {
      const now = builtInPart(part)
      if (!now) return [{ part, ...base === undefined ? {} : { base }, removed: true as const }]
      if (base === undefined || base === builtInBase(now.text)) return []
      const previous = this.store.get(KV.prompts.builtIn(base))
      return [{ part, base, ...previous === undefined ? {} : { previous } }]
    })
  }
  preview(value: unknown) {
    const config = this.validate(value)
    const environment = environmentSection(config, this.environment()), policy = policySection(this.store.settings(), config)
    const workspaces = workspacesSection(this.store.settings())
    return { orchestrator: composePrompt(config, 'orchestrator', environment, policy, workspaces), worker: composePrompt(config, 'worker', environment),
      parts: { orchestrator: promptParts(config, 'orchestrator', environment, policy, workspaces), worker: promptParts(config, 'worker', environment) },
      skills: Object.fromEntries(this.skills(config)), scope: 'Team sections, skills, and overrides of built-in parts, which follow their built-in text until overridden. Workers additionally inherit the host prompt and repository AGENTS.md. Prompt text changes what the agents are told, not what dsh-superagent allows: tool permissions, the gate and account wrappers stay.' }
  }
  save(value: unknown, baseRevision: number, source: SettingsOrigin): PromptVersion {
    const config = this.validate(value)
    return this.store.atomic(() => {
      const previous = this.current()
      if (previous.revision !== baseRevision) throw new PromptConflict(`Prompt version changed to ${previous.revision}; compare the latest version before saving`)
      // Persist the built-in defaults as revision 0 before recording the first custom revision.
      if (previous.revision === 0 && !this.versions.get(0)) this.versions.keep(previous)
      // The built-in text each override was edited from, kept to show what an upgrade changed in it.
      for (const [part, { base }] of Object.entries(config.overrides ?? {})) {
        const text = builtInParts()[part as PartKey].text
        if (base === builtInBase(text) && this.store.get(KV.prompts.builtIn(base)) === undefined) this.store.set(KV.prompts.builtIn(base), text)
      }
      return this.versions.save(revision => ({ revision, previousRevision: previous.revision, savedAt: new Date().toISOString(), source, config }))
    })
  }
  history(offset = 0, limit = 20) {
    const current = this.current()
    const revisions = Array.from({ length: Math.min(limit, Math.max(0, current.revision + 1 - offset)) }, (_, i) => {
      const version = current.revision - offset - i === 0 && current.revision === 0 ? current : this.version(current.revision - offset - i)
      const { config, ...summary } = version
      const previous = version.previousRevision === null ? undefined : this.versions.get(version.previousRevision)?.config
      // Pre-team-section revisions are not comparable field-by-field.
      const legacy = version.legacy || (version.previousRevision !== null && this.versions.get(version.previousRevision)?.legacy)
      if (legacy) return { ...summary, changed: ['legacy'] }
      const entries = (value: PromptConfig) => ({ communication: value.communication, scope: value.scope, delivery: value.delivery,
        ...Object.fromEntries(Object.entries(value.skills).map(([name, text]) => ['skill/' + name, text])),
        // An override changes with its text or with the built-in text it was edited from.
        ...Object.fromEntries(Object.entries(value.overrides ?? {}).map(([part, override]) => [part, JSON.stringify(override)])) })
      const before = previous ? entries(previous) : {}
      const after = entries(config)
      const changed = previous ? [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(name => (before as Record<string, string>)[name] !== (after as Record<string, string>)[name]) : []
      return { ...summary, changed }
    })
    return { revisions, next_offset: offset + revisions.length <= current.revision ? offset + revisions.length : null }
  }
}
/** Save a new prompt revision and notify the main Session when the change originated outside its own tool call. */
export async function savePrompts(host: { store: Pick<Store, 'atomic'>; prompts: Pick<Prompts, 'save'>; sessions: Pick<Sessions, 'notify' | 'delivery'> },
  config: unknown, baseRevision: number, origin: SettingsOrigin) {
  const version = host.store.atomic(() => {
    const saved = host.prompts.save(config, baseRevision, origin)
    if (origin !== 'tool') host.sessions.notify(...promptsNotice(saved.revision))
    return saved
  })
  return { revision: version.revision, effect: 'next-request' as const, context_delivery: await host.sessions.delivery('prompts') }
}
