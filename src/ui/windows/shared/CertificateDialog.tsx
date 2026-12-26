import { useState } from 'react'
import type { CertificateInfo, PromptAnswers, PromptRequest } from '../../../shared/api.ts'
import { t } from '../../../shared/i18n.ts'
import { Button, CheckBox, GroupBox, ListView } from '../../kit/index.ts'
import { colonHex, shortName, validity } from './certificates.ts'
import { showError } from './errors.ts'
import { formatDateLong } from './format.ts'
import { PromptFrame } from './PromptFrame.tsx'

interface Row { certificate: CertificateInfo; level: number }

/** Certification path from the root down to the server, and the properties of the selected certificate. */
export function CertificateViewer({ chain }: { chain: CertificateInfo[] }) {
  const rows: Row[] = [...chain].reverse().map((certificate, level) => ({ certificate, level }))
  const [selected, setSelected] = useState(chain[0]?.sha256)
  const current = chain.find(c => c.sha256 === selected) ?? chain[0]
  if (!current) return null
  const { valid, text } = validity(current)
  return (
    <div className="ud-stack">
      <ListView<Row> headerHidden rows={rows} rowKey={r => r.certificate.sha256} style={{ height: 24 + 18 * Math.max(2, rows.length) }}
        columns={[{ id: 'name', label: t('Certificate'), width: 380, render: r => shortName(r.certificate.subject) }]}
        icon={r => ({ name: 'certificate', ...(!validity(r.certificate).valid && { badge: 'error' }) })}
        tree={{ level: r => r.level, expandable: r => r.level < rows.length - 1, expanded: () => true, onToggle: () => {} }}
        selection={new Set([current.sha256])} onSelectionChange={keys => { const [key] = keys; if (key) setSelected(key) }} />
      <GroupBox label={shortName(current.subject)}>
        <dl className="ud-properties">
          <dt>{t('Subject:')}</dt><dd>{current.subject.replaceAll('\n', ', ')}</dd>
          <dt>{t('Issuer:')}</dt><dd>{current.issuer.replaceAll('\n', ', ')}</dd>
          {current.altNames.length > 0 && <><dt>{t('Host names:')}</dt><dd>{current.altNames.join(', ')}</dd></>}
          <dt>{t('Valid from:')}</dt><dd>{formatDateLong(current.validFrom)}</dd>
          <dt>{t('Valid to:')}</dt><dd>{formatDateLong(current.validTo)}</dd>
          <dt>{t('Serial number:')}</dt><dd className="ud-mono">{colonHex(current.serialNumber)}</dd>
          <dt>{t('SHA-256:')}</dt><dd className="ud-mono">{colonHex(current.sha256)}</dd>
          <dt>{t('SHA-1:')}</dt><dd className="ud-mono">{colonHex(current.sha1)}</dd>
        </dl>
        <div className="ud-row" style={{ marginTop: 8 }}>
          <div className="ud-grow" style={valid ? undefined : { fontWeight: 'bold' }}>{text}</div>
          <Button label={t('Co&py')} title={t('Copy the certificate in PEM format')} onClick={() => { window.duck.shell.call('clipboard.writeText', current.pem).catch(showError) }} />
        </div>
      </GroupBox>
    </div>
  )
}

export function CertificatePrompt({ request, onClose }: { request: Extract<PromptRequest, { kind: 'certificate' }>; onClose: (answer: PromptAnswers['certificate']) => void }) {
  const [always, setAlways] = useState(false)
  const [details, setDetails] = useState(false)
  const reject = () => onClose({ accept: false, always: false })
  return (
    <PromptFrame width={520} caption={t('Certificate Error - {0}', request.hostname)} icon="warning" heading={t('The identity of {0} cannot be verified.', request.hostname)} message={t(request.reason)} onClose={reject}
      aside={<Button label={details ? t('Hide Certificate') : t('&Show Certificate')} disabled={!request.chain.length} onClick={() => setDetails(!details)} />}
      buttons={[{ label: t('Continue'), onClick: () => onClose({ accept: true, always }) }, { label: t('Disconnect'), default: true, onClick: reject }]}>
      {request.changed && <div className="ud-text" role="alert"><b>{t('A different certificate was accepted for this server before. It may have been renewed, or someone is intercepting the connection. Ask the operator of the server if you are not sure.')}</b></div>}
      <div className="ud-text">{t('You might be connecting to a server that pretends to be {0}, which could put your confidential information at risk. Do you want to connect to the server anyway?', request.hostname)}</div>
      <CheckBox label={t('&Always trust this certificate when connecting to {0}', request.hostname)} checked={always} onChange={setAlways} />
      {details && <CertificateViewer chain={request.chain} />}
    </PromptFrame>
  )
}
