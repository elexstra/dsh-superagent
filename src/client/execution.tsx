/** Execution status view (active Tickets and pause control) and Execution settings group (Executor capacity and workspace environment). */
import { useRef, useState } from 'react'
import { TICKET_FILTERS, type TicketFilter } from '../app/api.ts'
import { LIMITS } from '../limits.ts'
import { usePoll, type Settings, type SettingsView, type SourceView, type StateView } from './api.ts'
import { Button, DisclosureRow, Icon, InfoTip, Input, Pill } from './controls.tsx'
import { SaveBar } from './draft.tsx'
import { usePanel } from './provider.tsx'
import { TicketLine } from './rows.tsx'
import { ConfigHistory, Field, Fields, ModelField, numberOf, type RoleModel, SwitchRow, useBlockDraft, useModelCatalog, useSettings } from './settings-kit.tsx'
import { localized } from './text.ts'
import { ConfirmButton, Hint, LabelValue, LoadMore, LoadState, Section, StatusHead } from './widgets.tsx'

export function ExecutionStatus({ filter: current, state, reload }: {
  filter: TicketFilter; state: StateView; reload: () => Promise<void>
}) {
  const { t, call, navigate } = usePanel()
  const [limit, setLimit] = useState(20)
  const { data, error, reload: reloadTickets } = usePoll(() => call('GET tickets', { query: { state: current, limit } }), [current, limit])
  const { paused, load: { maxWorkers } } = state
  // Pausing uses its own block revision so toggling pause does not invalidate an open Execution settings draft.
  const pause = async () => { await call('POST executor/pause', { body: { paused: !paused } }); await reload() }
  const status = state.setup.problem ? { tone: 'warning', label: t('executorWaitingSetup') } : paused ? { tone: 'warning',
    label: t('processingPaused') }
    : { tone: 'ongoing', label: t('executorRunning') }
  const action = paused ? 'resumeProcessing' : 'pauseProcessing'
  return <>
    <StatusHead hint={t('executionStatusIntro')} settings="execution" />
    <div className="dt-row-meta dt-status-line">
      <span className="dt-status-text" data-state={status.tone}>{status.label}</span>
      {!state.setup.problem && <>
        <LabelValue label={t('executingLabel')}
          value={`${state.load.running} / ${maxWorkers}`} /><LabelValue label={t('queuedLabel')} value={state.load.queued} />
      </>}
      <ConfirmButton variant="outline" icon={paused ? 'play' : 'pause'} label={t(action)} title={t(action)} message={t(paused
        ? 'resumeProcessingConfirm' : 'pauseProcessingConfirm')}
        onConfirm={pause} />
    </div>
    <div className="dt-filters">
      {TICKET_FILTERS.map(value => <Pill key={value} active={current === value}
        onClick={() => { setLimit(20); navigate({ page: 'execution', query: value === 'open' ? {} : { filter: value } },
          true) }}>{t(`ticketFilter.${value}`)}</Pill>)}
    </div>
    {current === 'idle' && <Hint>{t('idleHint')}</Hint>}
    <LoadState error={error} loading={!data} />
    {data && (data.items.length ? <ul className="dt-list">{data.items.map(ticket => ticket.stage === 'person'
      ? <TicketLine key={ticket.id} ticket={ticket} question
        onChanged={reloadTickets} /> : <TicketLine key={ticket.id} ticket={ticket} />)}</ul> : <Hint>{t('none')}</Hint>)}
    {data?.next_offset != null && <LoadMore onMore={() => setLimit(limit + 20)} />}
  </>
}

const firstSentence = (text: string): string => /^[^。；;.]*(?:[。；;]|\.(?=\s|$))?/.exec(text)?.[0] ?? text
function EnvironmentVariables({ groups, sources,
  onPick }: { groups: SettingsView['environment']['variables']; sources: SourceView[]; onPick: (key: string) => void }) {
  const { t } = usePanel()
  const [open, setOpen] = useState(false)
  const owner = (id: string) => id === 'executor' ? t('term.executor') : localized(t, sources.find(source => source.id === id)?.title ?? id)
  const count = groups.reduce((sum, group) => sum + group.variables.length, 0)
  return <DisclosureRow icon={<Icon name="hash" />} title={<>{t('environmentVariables')} <span className="dt-count">{count}</span></>}
    open={open} onToggle={() => setOpen(!open)}>
    <div className="dt-disclosure-body">
      <Hint>{t('environmentPick')}</Hint>
      <table className="dt-table">
        <thead><tr><th>{t('environmentKey')}</th><th>{t('environmentDescription')}</th><th>{t('environmentOwner')}</th></tr></thead>
        <tbody>{groups.flatMap(group => group.variables.map(variable => <tr key={variable.key}>
          <td><button type="button" className="dt-textlink dt-mono" onClick={() => onPick(variable.key)}>{variable.key}</button></td>
          <td title={localized(t, variable.description)}>{firstSentence(localized(t, variable.description))}</td>
          <td>{owner(group.owner)}{!group.enabled && <span className="dt-hint"> · {t('sourceOff')}</span>}</td>
        </tr>))}</tbody>
      </table>
    </div>
  </DisclosureRow>
}
/** One entry of the executor fallback chain. */
type ChainEntry = Settings['executor']['modelFallbacks'][number]
/**
 * The ordered executor fallback chain, one model per row: a row is added, removed and moved up or down, and each row
 * carries the provider / model / effort inputs with the catalog's delisted mark. A row left entirely empty is dropped
 * on save (see `ExecutionSettings`), so adding one and changing your mind leaves nothing behind.
 */
function ModelChainField({ id, value, onChange }: { id: string; value: ChainEntry[]; onChange: (next: ChainEntry[]) => void }) {
  const { t } = usePanel()
  // 一份模型目录给所有行：每行各读一次会把同一个 GET models 发上好几遍。
  const { catalog, error } = useModelCatalog()
  const set = (index: number, next: RoleModel) => onChange(value.flatMap((item, at) =>
    at !== index ? [item] : next ? [next] : []))
  const move = (index: number, by: number) => {
    const at = index + by
    if (at < 0 || at >= value.length) return
    const next = [...value]
    ;[next[index], next[at]] = [next[at]!, next[index]!]
    onChange(next)
  }
  return <div className="dt-field dt-chain-field">
    <div className="dt-subhead">
      <span className="dt-field-head">{t('executorFallbacks')}<InfoTip text={t('executorFallbacksHint')} />
        <span className="dt-count">{value.length || ''}</span></span>
      <span className="dt-subhead-actions">
        <Button variant="ghost" size="sm" icon={<Icon name="plus" />} disabled={value.length >= LIMITS.modelFallbacks}
          onClick={() => onChange([...value, { provider: '', model: '' }])}>{t('addRow')}</Button>
      </span>
    </div>
    {error && <p className="dt-error">{t('modelCatalogError', { error })}</p>}
    {value.length === 0 ? <Hint>{t('executorFallbacksEmpty')}</Hint> : <ol className="dt-chain">
      {value.map((entry, index) => <li key={index} className="dt-chain-item">
        <div className="dt-chain-head">
          <span className="dt-chain-index">{index + 1}</span>
          <span className="dt-chain-actions">
            <Button variant="ghost" size="sm" icon={<Icon name="chevron-up" />} aria-label={t('moveUp')} title={t('moveUp')}
              disabled={index === 0} onClick={() => move(index, -1)} />
            <Button variant="ghost" size="sm" icon={<Icon name="chevron-down" />} aria-label={t('moveDown')} title={t('moveDown')}
              disabled={index === value.length - 1} onClick={() => move(index, 1)} />
            <Button variant="ghost" size="sm" icon={<Icon name="trash" />}
              aria-label={t('removeRow', { name: [entry.provider, entry.model].filter(Boolean).join('/') || t('executorFallbacks') })}
              onClick={() => onChange(value.filter((_, at) => at !== index))} />
          </span>
        </div>
        <ModelField id={`${id}-${index}`} value={entry} markMissing catalog={catalog} readsCatalog={false} onChange={next => set(index, next)} />
      </li>)}
    </ol>}
  </div>
}
export function ExecutionSettings() {
  const { t } = usePanel()
  const { blocks, environment, sources } = useSettings().settings
  // Keep raw user text (such as separators between blocked commands) in the draft and parse only on save.
  const executor = blocks.executor.value
  const saved = { ...executor, maxWorkers: String(executor.maxWorkers), blockedCommands: executor.blockedCommands.join(' ') }
  const draft = useBlockDraft('executor', saved, blocks.executor.revision, value => ({ ...value, maxWorkers: numberOf(value.maxWorkers),
    blockedCommands: value.blockedCommands.split(/[\s,]+/).filter(Boolean),
    // 空行只是编辑器里的占位：保存时去掉；半填的行原样交给服务端逐条校验并点名。
    modelFallbacks: value.modelFallbacks.filter(entry => entry.provider.trim() || entry.model.trim()) }))
  const value = draft.value
  const edit = (next: Partial<typeof value>) => draft.edit({ ...value, ...next })
  const prepare = useRef<HTMLTextAreaElement>(null)
  const insert = (key: string) => {
    const field = prepare.current
    const at = field?.selectionStart ?? value.prepare.length, to = field?.selectionEnd ?? at
    edit({ prepare: `${value.prepare.slice(0, at)}"$${key}"${value.prepare.slice(to)}` })
    requestAnimationFrame(() => { field?.focus(); const caret = at + key.length + 3; field?.setSelectionRange(caret, caret) })
  }
  return <div className="dt-form">
    <form className="dt-form" onSubmit={event => { void draft.submit(event) }}>
      <Fields disabled={draft.busy}>
        <div className="dt-form dt-block">
          <h2 className="dt-block-title">{t('term.executor')}<InfoTip text={t('executorIntro')} /></h2>
          <Section title={t('executorModel')} hint={t('executorModelHint')}><ModelField id="dt-worker-model" value={value.model} markMissing
            onChange={model => edit({ model })} /></Section>
          <ModelChainField id="dt-worker-fallbacks" value={value.modelFallbacks} onChange={modelFallbacks => edit({ modelFallbacks })} />
          <Field label={t('maxWorkers')} hint={t('maxWorkersHint')}>
            <Input type="number" min={LIMITS.maxWorkers.min} max={LIMITS.maxWorkers.max} required value={value.maxWorkers}
              onChange={event => edit({ maxWorkers: event.target.value })} />
          </Field>
          <SwitchRow label={t('swarm')} hint={t('swarmHint')} checked={value.swarm} onChange={swarm => edit({ swarm })} />
        </div>
        <div className="dt-form dt-block">
          <h2 className="dt-block-title">{t('term.environment')}<InfoTip text={t('environmentIntro')} /></h2>
          <Field label={t('executionDirectory')} hint={t('executionDirectoryHint')} note={value.directory ? undefined
            : t('executionDirectoryDefault', { root: environment.root })}>
            <Input className="dt-mono" value={value.directory} placeholder={t('executionDirectoryEmpty')} spellCheck={false}
              pattern={'/.*|[A-Za-z]:[\\\\/].*'}
              onChange={event => edit({ directory: event.target.value })} />
          </Field>
          <Field label={t('prepareCommand')} hint={t('prepareCommandHint')}>
            <textarea ref={prepare} className="dt-textarea dt-mono" rows={3} maxLength={LIMITS.prepareCommand} spellCheck={false}
              placeholder={t('prepareCommandEmpty')} value={value.prepare}
              onChange={event => edit({ prepare: event.target.value })} />
          </Field>
          <EnvironmentVariables groups={environment.variables} sources={sources} onPick={insert} />
          <Field label={t('blockedCommands')} hint={t('blockedCommandsHint')}>
            <Input className="dt-mono" value={value.blockedCommands} placeholder={t('blockedCommandsNone')} spellCheck={false}
              onChange={event => edit({ blockedCommands: event.target.value })} />
          </Field>
        </div>
      </Fields>
      <SaveBar {...draft} onDiscard={draft.discard} />
    </form>
    <ConfigHistory blocks={['executor', 'pause']} />
  </div>
}
