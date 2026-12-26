import type { ProtocolDescriptor } from '../../core/contracts/index.ts'
import { defineProtocol } from '../../core/session/descriptor.ts'

/** Public native client. The port is chosen for each login, which RFC 8252 requires servers to accept for loopback addresses. */
const client = {
  authorizationUrl: '', tokenUrl: '', scopes: ['openid', 'offline_access', 'email', 'profile'], redirectUri: 'http://127.0.0.1:0/', pkce: true,
} as const

const openid = {
  id: 'owncloud', schemes: ['owncloud'], category: 'server', secure: true, defaultPort: 443,
  usernameConfigurable: false, passwordConfigurable: false, certificateConfigurable: true, bundled: false, icon: 'owncloud',
} as const

export const descriptors: ProtocolDescriptor[] = [
  defineProtocol({
    id: 'nextcloud', name: 'Nextcloud', description: 'Nextcloud', schemes: ['nextcloud'], category: 'server', secure: true, defaultPort: 443,
    certificateConfigurable: true, passwordPlaceholder: 'App password', hostnamePlaceholder: 'cloud.example.net',
  }),
  defineProtocol({
    id: 'owncloud', name: 'ownCloud', description: 'ownCloud', schemes: ['owncloud'], category: 'server', secure: true, defaultPort: 443,
    certificateConfigurable: true, passwordPlaceholder: 'App password', hostnamePlaceholder: 'cloud.example.net',
  }),
  // Empty endpoint URLs are filled in from the server's OpenID Connect discovery document. The client has to be
  // registered by the administrator of the server; the OAuth service takes its identifier from the preferences, a
  // connection profile or the user.
  defineProtocol({
    ...openid, schemes: [...openid.schemes], vendor: 'ocis', name: 'ownCloud', description: 'ownCloud Infinite Scale (OpenID Connect)', hostnamePlaceholder: 'ocis.example.net',
    oauth: { ...client, scopes: [...client.scopes] },
  }),
  defineProtocol({
    ...openid, schemes: [...openid.schemes], vendor: 'opencloud', name: 'OpenCloud', description: 'OpenCloud (OpenID Connect)', icon: 'opencloud', hostnamePlaceholder: 'opencloud.example.net',
    oauth: { ...client, scopes: [...client.scopes] },
  }),
]
