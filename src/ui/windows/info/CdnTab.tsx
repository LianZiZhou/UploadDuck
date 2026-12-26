import { useState } from 'react'
import type { CdnDistribution, CdnMethod } from '../../../core/contracts/index.ts'
import { isRoot } from '../../../core/util/paths.ts'
import { t } from '../../../shared/i18n.ts'
import { Button, CheckBox, ComboBox, Field, GroupBox } from '../../kit/index.ts'
import { showError } from '../shared/errors.ts'
import { formatDuration, formatNumber } from '../shared/format.ts'
import { CommitBox, LABEL, Unsupported, UrlRow, type TabProps } from './controls.tsx'
import { CDN_METHODS } from './model.ts'

export function CdnTab({ browser, items: refs, data, info }: TabProps) {
  const { engine } = window.duck
  const cdn = data.cdn
  // Another delivery method than the one `info.read` returned, or the answer to the last change.
  const [loaded, setLoaded] = useState<{ source: CdnDistribution | undefined; distribution: CdnDistribution }>()
  const [loading, setLoading] = useState(false)
  const [purged, setPurged] = useState(false)
  const item = refs[0]
  if (!cdn || !item) return <Unsupported />
  const d = loaded?.source === cdn.distribution || (loaded && loaded.distribution.method !== cdn.distribution.method) ? loaded!.distribution : cdn.distribution
  const { supports } = cdn
  const website = d.method === 'website' || d.method === 'website-cdn'
  const show = (distribution: CdnDistribution) => setLoaded({ source: cdn.distribution, distribution })

  async function read(method: CdnMethod) {
    setLoading(true)
    setPurged(false)
    try { show(await engine.call('info.readCdn', browser.id, item!, method)) } catch (e) { void showError(e) } finally { setLoading(false) }
  }
  const save = (change: Partial<CdnDistribution>) => {
    const previous = d
    const next = { ...d, ...change }
    show(next)
    void info.run(async () => { show(await engine.call('info.setCdn', browser.id, item, next)) }).then(ok => { if (!ok) show(previous) })
  }
  const objects = refs.filter(r => r.type !== 'volume' && !isRoot(r))
  const purge = () => void info.run(() => engine.call('info.purgeCdn', browser.id, objects, d.method)).then(setPurged)

  return (
    <div className="ud-stack">
      <Field label={t('&Delivery Method:')} labelWidth={LABEL}>
        <ComboBox width="100%" value={d.method} disabled={loading} items={cdn.methods.map(m => ({ value: m, label: t(CDN_METHODS[m]) }))} onChange={m => void read(m as CdnMethod)} />
      </Field>
      <CheckBox label={d.method === 'website' ? t('&Enable website configuration') : t('&Enable {0} distribution', cdn.name)} disabled={loading || info.busy} checked={d.enabled} onChange={enabled => save({ enabled })} />
      <Field label={t('Status:')} labelWidth={LABEL}>
        <div className="ud-row">
          <span className="ud-text ud-grow">{loading ? t('Loading...') : t(d.status)}</span>
          <Button label={t('&Refresh')} disabled={loading} onClick={() => void read(d.method)} />
        </div>
      </Field>
      {d.origin && <Field label={t('Origin:')} labelWidth={LABEL}><span className="ud-text">{d.origin}</span></Field>}
      {d.url && <Field label={t('Where:')} labelWidth={LABEL}><UrlRow entry={{ url: d.url }} /></Field>}
      {d.ttl !== undefined && <Field label={t('Time to live:')} labelWidth={LABEL}><span>{formatDuration(d.ttl)}</span></Field>}
      {supports.cname && d.method !== 'website' && (
        <Field label={t('C&NAMEs:')} labelWidth={LABEL}>
          <CommitBox disabled={loading} value={d.cnames.join(' ')} epoch={info.epoch} placeholder={t('Separated by spaces')} onCommit={text => save({ cnames: [...new Set(text.split(/[\s,]+/).filter(Boolean))] })} />
        </Field>
      )}
      {(supports.index || website) && (
        <Field label={t('&Index File:')} labelWidth={LABEL}><CommitBox disabled={loading} value={d.indexDocument ?? ''} epoch={info.epoch} placeholder="index.html" onCommit={v => save({ indexDocument: v.trim() || undefined })} /></Field>
      )}
      {website && <Field label={t('Error &File:')} labelWidth={LABEL}><CommitBox disabled={loading} value={d.errorDocument ?? ''} epoch={info.epoch} placeholder="error.html" onCommit={v => save({ errorDocument: v.trim() || undefined })} /></Field>}
      {supports.logging && d.method !== 'website' && (
        <GroupBox label={t('Access logs')}>
          <div className="ud-stack">
            <CheckBox label={t('Write access &logs to selected bucket')} disabled={loading} checked={Boolean(d.logging?.enabled)} onChange={enabled => save({ logging: { ...d.logging, enabled } })} />
            <Field label={t('Log bucket:')} labelWidth={LABEL}>
              <ComboBox editable width="100%" disabled={loading || !d.logging?.enabled} value={d.logging?.target ?? ''} items={[...new Set([...(data.logging?.targets ?? []), ...(d.logging?.target ? [d.logging.target] : [])])].map(b => ({ value: b, label: b }))}
                onChange={target => show({ ...d, logging: { ...d.logging, enabled: true, target } })} onCommit={target => save({ logging: { ...d.logging, enabled: true, target } })} />
            </Field>
          </div>
        </GroupBox>
      )}
      {supports.analytics && d.analyticsUrl && <Field label={t('Analytics:')} labelWidth={LABEL}><UrlRow entry={{ url: d.analyticsUrl }} /></Field>}
      {supports.purge && d.method !== 'website' && (
        <Field label={t('Invalidation:')} labelWidth={LABEL}>
          <div className="ud-row">
            <span className="ud-grow">{purged ? t('Invalidation requested') : objects.length === 1 ? t('1 selected object') : t('{0} selected objects', formatNumber(objects.length))}</span>
            <Button label={t('In&validate')} disabled={!objects.length || !d.enabled || loading || info.busy} onClick={purge} />
          </div>
        </Field>
      )}
    </div>
  )
}
