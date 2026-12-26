import type { ProtocolDescriptor } from '../../core/contracts/index.ts'
import { defineProtocol } from '../../core/session/descriptor.ts'

export const descriptors: ProtocolDescriptor[] = [
  defineProtocol({
    id: 'freenet', name: 'freenet', description: 'freenet Cloud', schemes: ['freenet'], category: 'drive', secure: true,
    defaultHostname: 'webmail.freenet.de', defaultPort: 443, context: '/webdav', defaultNickname: 'freenet Cloud',
    hostnameConfigurable: false, portConfigurable: false, usernamePlaceholder: 'freenetMail address',
    help: 'https://kundenservice.freenet.de/faq/cloud/nutzung-der-freenet-cloud-ueber-webdav/',
  }),
]
