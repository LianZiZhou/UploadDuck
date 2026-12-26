import { hostname } from 'node:os'
import type { ProtocolDescriptor } from '../../core/contracts/index.ts'
import { defineProtocol } from '../../core/session/descriptor.ts'

export const descriptors: ProtocolDescriptor[] = [
  defineProtocol({
    id: 'file', name: hostname() || 'Computer', description: 'Local Disk', schemes: ['file'], category: 'local', secure: true,
    defaultHostname: 'localhost', defaultPort: 0,
    hostnameConfigurable: false, portConfigurable: false, usernameConfigurable: false, passwordConfigurable: false,
    caseSensitive: process.platform !== 'win32' && process.platform !== 'darwin', volumesAtRoot: process.platform === 'win32',
  }),
]
