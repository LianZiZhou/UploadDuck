import type { ProtocolDescriptor } from '../../core/contracts/index.ts'
import { defineProtocol } from '../../core/session/descriptor.ts'

export const descriptors: ProtocolDescriptor[] = [defineProtocol({
  id: 'googlestorage', name: 'Google Cloud Storage', description: 'Google Cloud Storage', schemes: ['gs', 'googlestorage'], category: 'storage', secure: true,
  defaultHostname: 'storage.googleapis.com', defaultPort: 443, defaultNickname: 'Google Cloud Storage',
  hostnameConfigurable: false, portConfigurable: false, passwordConfigurable: false, volumesAtRoot: true,
  // JSON key file of a service account, the alternative to the login in the browser.
  identityConfigurable: true,
  usernamePlaceholder: 'Project ID',
  // Google requires every application to register its own client id; it comes from a connection profile.
  oauth: {
    authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    scopes: ['https://www.googleapis.com/auth/devstorage.full_control'],
    redirectUri: 'http://127.0.0.1:0/callback',
    pkce: true,
    authorizationParams: { access_type: 'offline' },
  },
})]
