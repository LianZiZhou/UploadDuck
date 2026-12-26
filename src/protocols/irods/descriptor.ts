import type { ProtocolDescriptor } from '../../core/contracts/index.ts'
import { defineProtocol } from '../../core/session/descriptor.ts'

export const descriptors: ProtocolDescriptor[] = [defineProtocol({
  id: 'irods',
  name: 'iRODS',
  description: 'iRODS (Integrated Rule-Oriented Data System)',
  schemes: ['irods'],
  category: 'server',
  // TLS is negotiated per connection and depends on the profile and the server.
  secure: false,
  defaultPort: 1247,
  authorization: 'native',
  anonymousConfigurable: true,
  regionLabel: 'Zone',
  usernamePlaceholder: 'user or user#zone',
  help: 'https://docs.cyberduck.io/protocols/irods/',
})]
