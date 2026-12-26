import type { ProtocolDescriptor } from '../../core/contracts/index.ts'
import { defineProtocol } from '../../core/session/descriptor.ts'

export const descriptors: ProtocolDescriptor[] = [defineProtocol({
  id: 'sftp', name: 'SFTP', description: 'SFTP (SSH File Transfer Protocol)', schemes: ['sftp', 'ssh'], category: 'server', secure: true, defaultPort: 22,
  identityConfigurable: true, encodingConfigurable: true, webUrlConfigurable: true, help: 'https://docs.cyberduck.io/protocols/sftp/',
})]
