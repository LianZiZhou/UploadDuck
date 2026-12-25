import type { ProtocolDescriptor, ProtocolModule } from '../core/contracts/index.ts'
import { BackendError } from '../core/errors.ts'
import { descriptors as ftp } from './ftp/descriptor.ts'
import { descriptors as sftp } from './sftp/descriptor.ts'
import { descriptors as webdav } from './webdav/descriptor.ts'
import { descriptors as nextcloud } from './nextcloud/descriptor.ts'
import { descriptors as s3 } from './s3/descriptor.ts'
import { descriptors as googlestorage } from './googlestorage/descriptor.ts'
import { descriptors as googledrive } from './googledrive/descriptor.ts'
import { descriptors as swift } from './swift/descriptor.ts'
import { descriptors as azure } from './azure/descriptor.ts'
import { descriptors as b2 } from './b2/descriptor.ts'
import { descriptors as dropbox } from './dropbox/descriptor.ts'
import { descriptors as onedrive } from './onedrive/descriptor.ts'
import { descriptors as box } from './box/descriptor.ts'
import { descriptors as filescom } from './filescom/descriptor.ts'
import { descriptors as dracoon } from './dracoon/descriptor.ts'
import { descriptors as irods } from './irods/descriptor.ts'
import { descriptors as spectra } from './spectra/descriptor.ts'
import { descriptors as smb } from './smb/descriptor.ts'
import { descriptors as local } from './local/descriptor.ts'
import { descriptors as pcloud } from './pcloud/descriptor.ts'
import { descriptors as storegate } from './storegate/descriptor.ts'
import { descriptors as deepbox } from './deepbox/descriptor.ts'
import { descriptors as eue } from './eue/descriptor.ts'
import { descriptors as freenet } from './freenet/descriptor.ts'
import { descriptors as ctera } from './ctera/descriptor.ts'

interface Entry { descriptors: ProtocolDescriptor[]; load(): Promise<{ protocol: ProtocolModule }> }

/** Descriptors are cheap and always loaded; implementations are imported on first use. */
const entries: Entry[] = [
  { descriptors: ftp, load: () => import('./ftp/index.ts') },
  { descriptors: sftp, load: () => import('./sftp/index.ts') },
  { descriptors: webdav, load: () => import('./webdav/index.ts') },
  { descriptors: nextcloud, load: () => import('./nextcloud/index.ts') },
  { descriptors: s3, load: () => import('./s3/index.ts') },
  { descriptors: googlestorage, load: () => import('./googlestorage/index.ts') },
  { descriptors: googledrive, load: () => import('./googledrive/index.ts') },
  { descriptors: swift, load: () => import('./swift/index.ts') },
  { descriptors: azure, load: () => import('./azure/index.ts') },
  { descriptors: b2, load: () => import('./b2/index.ts') },
  { descriptors: dropbox, load: () => import('./dropbox/index.ts') },
  { descriptors: onedrive, load: () => import('./onedrive/index.ts') },
  { descriptors: box, load: () => import('./box/index.ts') },
  { descriptors: filescom, load: () => import('./filescom/index.ts') },
  { descriptors: dracoon, load: () => import('./dracoon/index.ts') },
  { descriptors: irods, load: () => import('./irods/index.ts') },
  { descriptors: spectra, load: () => import('./spectra/index.ts') },
  { descriptors: smb, load: () => import('./smb/index.ts') },
  { descriptors: local, load: () => import('./local/index.ts') },
  { descriptors: pcloud, load: () => import('./pcloud/index.ts') },
  { descriptors: storegate, load: () => import('./storegate/index.ts') },
  { descriptors: deepbox, load: () => import('./deepbox/index.ts') },
  { descriptors: eue, load: () => import('./eue/index.ts') },
  { descriptors: freenet, load: () => import('./freenet/index.ts') },
  { descriptors: ctera, load: () => import('./ctera/index.ts') },
]

export const builtinDescriptors: ProtocolDescriptor[] = entries.flatMap(e => e.descriptors)

export async function loadProtocol(id: string): Promise<ProtocolModule> {
  const entry = entries.find(e => e.descriptors.some(d => d.id === id))
  if (!entry) throw new BackendError('unsupported', `Unknown protocol ${id}`)
  return (await entry.load()).protocol
}
