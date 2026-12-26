import type { ProtocolDescriptor } from '../../core/contracts/index.ts'
import { defineProtocol } from '../../core/session/descriptor.ts'

const common = {
  id: 'azure', name: 'Azure', category: 'storage', secure: true, defaultPort: 443, volumesAtRoot: true,
  hostnamePlaceholder: '<account>.blob.core.windows.net', defaultHostname: 'blob.core.windows.net',
} as const

export const descriptors: ProtocolDescriptor[] = [
  defineProtocol({
    ...common, description: 'Microsoft Azure Blob Storage', schemes: ['azure'], anonymousConfigurable: true,
    usernamePlaceholder: 'Storage Account Name', passwordPlaceholder: 'Access Key or Shared Access Signature Token',
  }),
  defineProtocol({
    ...common, vendor: 'sas', description: 'Microsoft Azure Blob Storage (Shared Access Signature Token)', schemes: ['azure'], icon: 'azure',
    usernameConfigurable: false, passwordPlaceholder: 'Shared Access Signature Token', bundled: false,
  }),
  defineProtocol({
    ...common, vendor: 'entra', description: 'Microsoft Azure Blob Storage (Microsoft Entra ID)', schemes: ['azure'], icon: 'azure',
    usernamePlaceholder: 'Storage Account Name', passwordConfigurable: false,
    oauth: {
      // The tenant, and the login server of sovereign clouds, are replaced by what the storage account announces.
      authorizationUrl: 'https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize',
      tokenUrl: 'https://login.microsoftonline.com/organizations/oauth2/v2.0/token',
      scopes: ['https://storage.azure.com/user_impersonation', 'offline_access'],
      // The Microsoft identity platform ignores the port of loopback redirects for `localhost` only.
      redirectUri: 'http://localhost:0/callback',
      pkce: true,
      authorizationParams: { prompt: 'select_account' },
    },
  }),
  defineProtocol({
    ...common, vendor: 'azurite', description: 'Azurite (Azure Storage Emulator)', schemes: ['azurite'], icon: 'azure', secure: false, defaultPort: 10000,
    defaultHostname: '127.0.0.1', hostnamePlaceholder: '127.0.0.1', usernamePlaceholder: 'devstoreaccount1', passwordPlaceholder: 'Access Key', bundled: false,
  }),
]
