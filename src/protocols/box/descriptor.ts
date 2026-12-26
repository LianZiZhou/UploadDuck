import type { ProtocolDescriptor } from '../../core/contracts/index.ts'
import { defineProtocol } from '../../core/session/descriptor.ts'

export const descriptors: ProtocolDescriptor[] = [defineProtocol({
  id: 'box', name: 'Box', description: 'Box', schemes: ['box'], category: 'drive', secure: true,
  defaultHostname: 'api.box.com', defaultPort: 443, defaultNickname: 'Box',
  hostnameConfigurable: false, portConfigurable: false, passwordConfigurable: false,
  usernamePlaceholder: 'Email', caseSensitive: false,
  oauth: {
    authorizationUrl: 'https://account.box.com/api/oauth2/authorize',
    tokenUrl: 'https://api.box.com/oauth2/token',
    // Without a scope Box grants everything the registered application is configured for.
    scopes: [],
    // Box ignores the port of loopback redirects; applications are registered with `http://127.0.0.1/callback`.
    // https://developer.box.com/guides/authentication/oauth2/oauth2-setup
    redirectUri: 'http://127.0.0.1:0/callback',
  },
})]
