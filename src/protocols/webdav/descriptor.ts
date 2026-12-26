import type { ProtocolDescriptor } from '../../core/contracts/index.ts'
import { defineProtocol } from '../../core/session/descriptor.ts'

const common = {
  category: 'server', anonymousConfigurable: true, webUrlConfigurable: true, icon: 'dav', help: 'https://docs.cyberduck.io/protocols/webdav/',
} as const

export const descriptors: ProtocolDescriptor[] = [
  defineProtocol({ ...common, id: 'dav', name: 'WebDAV (HTTP)', description: 'WebDAV (HTTP)', schemes: ['dav', 'http'], secure: false, defaultPort: 80 }),
  defineProtocol({ ...common, id: 'davs', name: 'WebDAV (HTTPS)', description: 'WebDAV (HTTP/SSL)', schemes: ['davs', 'https'], secure: true, defaultPort: 443, certificateConfigurable: true }),
]
