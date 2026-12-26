import type { ProtocolDescriptor } from '../../core/contracts/index.ts'
import { defineProtocol } from '../../core/session/descriptor.ts'

export const descriptors: ProtocolDescriptor[] = [defineProtocol({
  id: 'filescom', name: 'Files.com', description: 'Files.com', schemes: ['files.com'], category: 'storage', secure: true,
  defaultPort: 443, hostnamePlaceholder: '<subdomain>.files.com',
  // Files.com names API keys like this for all its protocols.
  usernamePlaceholder: 'Username, or @api-<name> for an API key', passwordPlaceholder: 'Password or API key',
  caseSensitive: false,
})]
