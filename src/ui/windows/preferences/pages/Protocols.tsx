import { useState } from 'react'
import { t } from '../../../../shared/i18n.ts'
import { CheckBox } from '../../../kit/index.ts'
import { showError } from '../../shared/errors.ts'
import { cannedAcls, encodings, gcsLocations, gcsStorageClasses, s3Encryption, s3Regions, s3StorageClasses, urlExpiry } from '../choices.ts'
import { Amount, Check, Choice, Group, Hint, Text, useLoaded } from '../controls.tsx'

const MB = 1_048_576

/** Registration as handler of `ftp:` or `sftp:` links with the operating system. */
function ProtocolHandler({ scheme }: { scheme: string }) {
  const loaded = useLoaded(() => window.duck.shell.call('handler.isDefault', scheme), showError)
  const [changed, setChanged] = useState<boolean>()
  const set = async (on: boolean) => {
    await window.duck.shell.call('handler.setDefault', scheme, on)
    // Windows may leave the decision to the user, so ask again instead of assuming success.
    setChanged(await window.duck.shell.call('handler.isDefault', scheme))
  }
  return (
    <Group label={t('Default Protocol Handler')}>
      <CheckBox label={t('Open {0} links with UploadDuck', `${scheme}://`)} checked={changed ?? loaded ?? false} disabled={loaded === undefined} onChange={on => { set(on).catch(showError) }} />
      <Hint>{t('Applies when you click a link in another application, for example in a web browser.')}</Hint>
    </Group>
  )
}

export function FtpPage() {
  return (
    <>
      <Group label={t('Text Encoding')}>
        <Choice k="ftp.encoding.default" label={t('File names:')} items={encodings()} width={160} />
        <Hint>{t('Has to match the encoding used by the server. It can be changed for each bookmark.')}</Hint>
      </Group>
      <Group label={t('Login')}>
        <Text k="ftp.anonymous.email" label={t('Anonymous password:')} width={220} />
        <Text k="ftp.command.send" label={t('Commands after login:')} placeholder={t('None')} />
        <Hint>{t('Separate commands with semicolons.')}</Hint>
      </Group>
      <ProtocolHandler scheme="ftp" />
    </>
  )
}

export function SftpPage() {
  return (
    <>
      <ProtocolHandler scheme="sftp" />
      <Group label={t('Host Keys')}>
        <Text k="ssh.knownhosts" label={t('File:')} width={260} />
        <Check k="ssh.knownhosts.hostname.hash" label={t('Store host names in &hashed form')} />
        <Hint>{t('Keys of servers you trust are added to this file, which is shared with OpenSSH.')}</Hint>
      </Group>
      <Group label={t('OpenSSH Configuration')}>
        <Hint>{t('Host aliases, user names, private keys and jump hosts are read from ~/.ssh/config. Private keys can also be selected in the bookmark.')}</Hint>
      </Group>
    </>
  )
}

function Multipart({ prefix }: { prefix: 's3' | 'googlestorage' }) {
  return (
    <Group label={t('Multipart Uploads')}>
      <Amount k={`${prefix}.upload.multipart.threshold`} label={t('Files larger than:')} min={5} max={5120} scale={MB} unit="MB" />
      <Amount k={`${prefix}.upload.multipart.size`} label={t('Part size:')} min={5} max={5120} scale={MB} unit="MB" />
    </Group>
  )
}

export function S3Page() {
  return (
    <>
      <Group label={t('New Buckets')}>
        <Choice k="s3.default.region" label={t('Default bucket region:')} items={s3Regions()} />
      </Group>
      <Group label={t('Uploads')}>
        <Choice k="s3.default.storageclass" label={t('Default storage class:')} items={s3StorageClasses()} />
        <Choice k="s3.default.encryption" label={t('Encryption:')} items={s3Encryption()} />
        <Choice k="s3.default.acl" label={t('Default ACL:')} items={cannedAcls()} />
        <Hint>{t('Choose the ACL None for buckets with disabled ACLs (Bucket owner enforced); uploads fail otherwise.')}</Hint>
      </Group>
      <Multipart prefix="s3" />
      <Group label={t('Pre-Signed URLs')}>
        <Choice k="s3.url.expire.seconds" label={t('Expire after:')} items={urlExpiry()} width={160} />
      </Group>
    </>
  )
}

export function GoogleStoragePage() {
  return (
    <>
      <Group label={t('New Buckets')}>
        <Choice k="googlestorage.location" label={t('Default bucket location:')} items={gcsLocations()} />
      </Group>
      <Group label={t('Uploads')}>
        <Choice k="googlestorage.storageclass" label={t('Default storage class:')} items={gcsStorageClasses()} />
        <Choice k="googlestorage.acl.default" label={t('Default ACL:')} items={cannedAcls()} />
        <Hint>{t('Choose the ACL None for buckets with uniform bucket-level access, where ACLs are disabled.')}</Hint>
      </Group>
      <Multipart prefix="googlestorage" />
      <Group label={t('Signed URLs')}>
        <Choice k="googlestorage.url.expire.seconds" label={t('Expire after:')} items={urlExpiry()} width={160} />
      </Group>
    </>
  )
}
