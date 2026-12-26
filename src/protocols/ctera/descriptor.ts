import type { ProtocolDescriptor } from '../../core/contracts/index.ts'
import { defineProtocol } from '../../core/session/descriptor.ts'

export const descriptors: ProtocolDescriptor[] = [
  defineProtocol({
    id: 'ctera', name: 'CTERA', description: 'CTERA Portal', schemes: ['ctera'], category: 'server', secure: true, defaultPort: 443,
    context: '/ServicesPortal/webdav', certificateConfigurable: true, hostnamePlaceholder: 'portal.example.net',
  }),
]
