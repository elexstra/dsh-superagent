/** Follow-up settings group: the tag set every review-listed follow-up is filed under (2026-12-12 主人定稿第 1、2 条). */
import { InfoTip } from './controls.tsx'
import { SaveBar } from './draft.tsx'
import { usePanel } from './provider.tsx'
import { ConfigHistory, Field, Fields, useBlockDraft, useSettings } from './settings-kit.tsx'

/**
 * The tag set as one textarea, a tag per line: adding or dropping a tag is editing the text, so no list editor is needed and
 * the raw text survives a rejected save. The block itself validates the set (`FollowupConfigSchema`): single words, no
 * duplicates after the one lower-case ASCII spelling, at least one tag.
 */
export function FollowupSettings() {
  const { t } = usePanel()
  const block = useSettings().settings.blocks.followup
  const saved = { tags: block.value.tags.join('\n') }
  const draft = useBlockDraft('followup', saved, block.revision,
    value => ({ tags: value.tags.split('\n').map(tag => tag.trim()).filter(Boolean) }))
  const value = draft.value
  const edit = (next: Partial<typeof value>) => draft.edit({ ...value, ...next })
  return <div className="dt-form">
    <form className="dt-form" onSubmit={event => { void draft.submit(event) }}>
      <Fields disabled={draft.busy}>
        <div className="dt-form dt-block">
          <h2 className="dt-block-title">{t('followupSettings')}<InfoTip text={t('followupTagsHint')} /></h2>
          <Field label={t('followupTags')} hint={t('followupTagsHint')} note={t('followupTagsNote')}>
            <textarea className="dt-textarea dt-mono" rows={8} spellCheck={false} value={value.tags}
              onChange={event => edit({ tags: event.target.value })} />
          </Field>
          {!value.tags.trim() && <p className="dt-hint">{t('followupTagsEmpty')}</p>}
        </div>
      </Fields>
      <SaveBar {...draft} onDiscard={draft.discard} />
    </form>
    <ConfigHistory blocks={['followup']} />
  </div>
}
