import type { ProtocolDescriptor } from '../../core/contracts/index.ts'
import { defineProtocol } from '../../core/session/descriptor.ts'

export const descriptors: ProtocolDescriptor[] = [defineProtocol({
  id: 'googledrive', name: 'Google Drive', description: 'Google Drive', schemes: ['googledrive'], category: 'drive', secure: true,
  defaultHostname: 'www.googleapis.com', defaultPort: 443, defaultNickname: 'Google Drive',
  hostnameConfigurable: false, portConfigurable: false, usernameConfigurable: false, passwordConfigurable: false,
  usernamePlaceholder: 'Google Account Email',
  // Google requires every application to register its own client id; it comes from a connection profile.
  oauth: {
    authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    scopes: ['https://www.googleapis.com/auth/drive'],
    redirectUri: 'http://127.0.0.1:0/callback',
    pkce: true,
    authorizationParams: { access_type: 'offline' },
  },
})]
