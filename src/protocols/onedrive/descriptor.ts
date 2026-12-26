import type { OAuthConfig, ProtocolDescriptor } from '../../core/contracts/index.ts'
import { defineProtocol } from '../../core/session/descriptor.ts'

const oauth = (...scopes: string[]): OAuthConfig => ({
  authorizationUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
  tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
  scopes: [...scopes, 'User.Read', 'offline_access'],
  // The Microsoft identity platform ignores the port of loopback redirects for `localhost` only.
  redirectUri: 'http://localhost:0/callback',
  pkce: true,
  // Without it the browser silently reuses the account of the previous bookmark.
  authorizationParams: { prompt: 'select_account' },
})

const common = {
  category: 'drive', secure: true, defaultPort: 443, context: '/v1.0',
  hostnameConfigurable: false, portConfigurable: false, passwordConfigurable: false,
  usernamePlaceholder: 'Email', caseSensitive: false, volumesAtRoot: true,
} as const

export const descriptors: ProtocolDescriptor[] = [
  defineProtocol({
    ...common, id: 'onedrive', name: 'OneDrive', description: 'Microsoft OneDrive', schemes: ['onedrive'],
    defaultHostname: 'graph.microsoft.com', defaultNickname: 'Microsoft OneDrive', oauth: oauth('Files.ReadWrite.All'),
  }),
  defineProtocol({
    ...common, id: 'sharepoint', name: 'SharePoint', description: 'Microsoft SharePoint', schemes: ['sharepoint'],
    defaultHostname: 'graph.microsoft.com', defaultNickname: 'Microsoft SharePoint',
    oauth: oauth('Files.ReadWrite.All', 'Sites.ReadWrite.All'),
  }),
  // Sites that the search does not return: the bookmark names the SharePoint host and the path of the site.
  defineProtocol({
    ...common, id: 'sharepoint-site', name: 'SharePoint Site', description: 'Microsoft SharePoint Site', schemes: ['sharepoint-site'],
    hostnameConfigurable: true, hostnamePlaceholder: 'contoso.sharepoint.com', icon: 'sharepoint', bundled: false,
    oauth: oauth('Files.ReadWrite.All', 'Sites.ReadWrite.All'),
  }),
]
