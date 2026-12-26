import type { ProtocolDescriptor } from '../../core/contracts/index.ts'
import { defineProtocol } from '../../core/session/descriptor.ts'

export const descriptors: ProtocolDescriptor[] = [defineProtocol({
  id: 'deepbox', name: 'DeepBox', description: 'DeepBox', schemes: ['deepbox'], category: 'drive', secure: true,
  defaultHostname: 'api.deepbox.swiss', defaultPort: 443, defaultNickname: 'DeepBox',
  hostnameConfigurable: false, portConfigurable: false, usernameConfigurable: false, passwordConfigurable: false,
  volumesAtRoot: true,
  // DeepCloud issues client ids on request; they come from the preferences or a connection profile.
  oauth: {
    authorizationUrl: 'https://deepcloud.swiss/auth/realms/sso/protocol/openid-connect/auth',
    tokenUrl: 'https://deepcloud.swiss/auth/realms/sso/protocol/openid-connect/token',
    scopes: ['openid'],
    redirectUri: 'http://localhost:0/callback',
    pkce: true,
  },
  help: 'https://apidocs.deepcloud.swiss/deepbox/intro/',
})]
