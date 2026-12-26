import type { ProtocolDescriptor } from '../../core/contracts/index.ts'
import { defineProtocol } from '../../core/session/descriptor.ts'

export const descriptors: ProtocolDescriptor[] = [
  defineProtocol({
    id: 'smb', name: 'SMB', description: 'SMB (Server Message Block)', schemes: ['smb', 'cifs'], category: 'server', defaultPort: 445,
    // Encryption depends on the server; `Session.encrypted` reports what was negotiated.
    secure: false,
    anonymousConfigurable: true, caseSensitive: false, volumesAtRoot: true, help: 'https://docs.cyberduck.io/protocols/smb/',
  }),
]
