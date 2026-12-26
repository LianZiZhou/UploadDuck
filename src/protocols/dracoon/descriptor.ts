import type { ProtocolDescriptor } from '../../core/contracts/index.ts'
import { defineProtocol } from '../../core/session/descriptor.ts'

const common = {
  id: 'dracoon', name: 'DRACOON', schemes: ['dracoon'], category: 'drive', secure: true, defaultPort: 443,
  defaultHostname: 'dracoon.team', hostnamePlaceholder: 'example.dracoon.com', caseSensitive: false, volumesAtRoot: true,
  // Names must not start with a hyphen or exceed 150 characters, and the encrypted names in a vault do both.
  properties: { 'cryptomator.vault.create': 'false' },
} as const

export const descriptors: ProtocolDescriptor[] = [
  // The endpoints are on the customer's host. Applications are registered per server, so there is no built-in client id.
  defineProtocol({
    ...common, schemes: [...common.schemes], description: 'DRACOON (OAuth)', usernamePlaceholder: 'Email', passwordConfigurable: false,
    oauth: { authorizationUrl: '', tokenUrl: '', scopes: [], redirectUri: 'x-uploadduck-action:oauth', pkce: true },
  }),
  // OAuth password flow, for servers and accounts that allow it.
  defineProtocol({
    ...common, schemes: [...common.schemes], vendor: 'password', description: 'DRACOON (Email Address)', usernamePlaceholder: 'Email', bundled: false,
  }),
]