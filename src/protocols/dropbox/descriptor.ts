import type { ProtocolDescriptor } from '../../core/contracts/index.ts'
import { defineProtocol } from '../../core/session/descriptor.ts'

export const descriptors: ProtocolDescriptor[] = [
  defineProtocol({
    id: 'dropbox', name: 'Dropbox', description: 'Dropbox', schemes: ['dropbox'], category: 'drive', secure: true,
    defaultHostname: 'api.dropboxapi.com', defaultPort: 443, defaultNickname: 'Dropbox',
    hostnameConfigurable: false, portConfigurable: false, usernameConfigurable: false, passwordConfigurable: false,
    caseSensitive: false,
    oauth: {
      authorizationUrl: 'https://www.dropbox.com/oauth2/authorize',
      tokenUrl: 'https://api.dropboxapi.com/oauth2/token',
      scopes: [
        'account_info.read', 'files.metadata.read', 'files.content.read', 'files.content.write',
        'sharing.read', 'sharing.write', 'file_requests.read', 'file_requests.write',
      ],
      // Dropbox compares the redirect URI literally, including the port, with the ones registered for the app.
      redirectUri: 'http://localhost:38927/callback',
      pkce: true,
      // Issues a refresh token next to the short-lived access token.
      authorizationParams: { token_access_type: 'offline' },
    },
    help: 'https://docs.cyberduck.io/protocols/dropbox/',
  }),
]
