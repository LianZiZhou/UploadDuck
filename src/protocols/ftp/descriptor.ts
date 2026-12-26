import type { ProtocolDescriptor } from '../../core/contracts/index.ts'
import { defineProtocol } from '../../core/session/descriptor.ts'

const common = {
  category: 'server', defaultPort: 21, anonymousConfigurable: true, encodingConfigurable: true,
  timezoneConfigurable: true, ftpModeConfigurable: true, webUrlConfigurable: true,
} as const

export const descriptors: ProtocolDescriptor[] = [
  defineProtocol({ ...common, id: 'ftp', name: 'FTP', description: 'FTP (File Transfer Protocol)', schemes: ['ftp'], secure: false }),
  defineProtocol({ ...common, id: 'ftps', name: 'FTP-SSL', description: 'FTP-SSL (Explicit AUTH TLS)', schemes: ['ftps'], secure: true, certificateConfigurable: true }),
]
