import type { ProtocolDescriptor } from '../../core/contracts/index.ts'
import { defineProtocol } from '../../core/session/descriptor.ts'

export const descriptors: ProtocolDescriptor[] = [defineProtocol({
  id: 'storegate', name: 'Storegate', description: 'Storegate', schemes: ['storegate'], category: 'drive', secure: true,
  defaultHostname: 'ws1.storegate.com', defaultPort: 443, defaultNickname: 'Storegate',
  hostnameConfigurable: false, portConfigurable: false, usernameConfigurable: false, passwordConfigurable: false,
  caseSensitive: false, volumesAtRoot: true,
  // Storegate registers every application; client id and secret come from the preferences or a connection profile.
  oauth: {
    authorizationUrl: 'https://ws1.storegate.com/identity/core/connect/authorize',
    tokenUrl: 'https://ws1.storegate.com/identity/core/connect/token',
    scopes: ['openid', 'api4', 'api4.settings', 'offline_access'],
    redirectUri: 'http://localhost:38927/callback',
    pkce: true,
  },
})]
