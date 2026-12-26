import type { ProtocolDescriptor } from '../../core/contracts/index.ts'
import { defineProtocol } from '../../core/session/descriptor.ts'

export const descriptors: ProtocolDescriptor[] = [
  defineProtocol({
    id: 'b2', name: 'B2', description: 'Backblaze B2 Cloud Storage', schemes: ['b2'], category: 'storage', secure: true,
    defaultHostname: 'api.backblazeb2.com', defaultPort: 443, hostnameConfigurable: false, portConfigurable: false,
    usernamePlaceholder: 'Application Key ID', passwordPlaceholder: 'Application Key', volumesAtRoot: true,
  }),
]
