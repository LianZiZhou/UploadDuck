import type { ProtocolDescriptor } from '../../core/contracts/index.ts'
import { defineProtocol } from '../../core/session/descriptor.ts'

const common = {
  id: 'eue', category: 'drive', secure: true, defaultPort: 443, hostnameConfigurable: false, portConfigurable: false,
  // The providers reject the account password here since they introduced passwords per application.
  passwordPlaceholder: 'Application-specific password',
} as const

/** One storage platform behind four brands. The addresses are those of the providers' help pages for network drives. */
export const descriptors: ProtocolDescriptor[] = [
  defineProtocol({
    ...common, schemes: ['eue'], name: 'GMX', description: 'GMX Cloud', defaultHostname: 'webdav.mc.gmx.net',
    defaultNickname: 'GMX Cloud', usernamePlaceholder: 'GMX email address', help: 'https://hilfe.gmx.net/cloud/netzlaufwerk/',
  }),
  defineProtocol({
    ...common, schemes: ['eue'], vendor: 'gmx.com', name: 'GMX', description: 'GMX Cloud (International)', defaultHostname: 'storage-file-eu.gmx.com',
    defaultNickname: 'GMX Cloud', usernamePlaceholder: 'GMX email address', help: 'https://support.gmx.com/cloud/network-drive/',
  }),
  defineProtocol({
    ...common, schemes: ['eue'], vendor: 'web.de', name: 'WEB.DE', description: 'WEB.DE Online-Speicher', defaultHostname: 'webdav.smartdrive.web.de',
    defaultNickname: 'WEB.DE Online-Speicher', usernamePlaceholder: 'WEB.DE email address', help: 'https://hilfe.web.de/cloud/netzlaufwerk/',
  }),
  defineProtocol({
    ...common, schemes: ['eue'], vendor: 'mail.com', name: 'mail.com', description: 'mail.com Cloud', defaultHostname: 'storage-file-us.mail.com',
    defaultNickname: 'mail.com Cloud', usernamePlaceholder: 'mail.com email address', help: 'https://support.mail.com/cloud/network-drive/',
  }),
]
