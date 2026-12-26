import type { ProtocolDescriptor } from '../../core/contracts/index.ts'
import { defineProtocol } from '../../core/session/descriptor.ts'

/** API servers of the United States and of Europe. */
export const REGIONS = ['api.pcloud.com', 'eapi.pcloud.com']

export const descriptors: ProtocolDescriptor[] = [
  defineProtocol({
    id: 'pcloud', name: 'pCloud', description: 'pCloud', schemes: ['pcloud'], category: 'drive', secure: true,
    defaultHostname: REGIONS[0]!, defaultPort: 443, defaultNickname: 'pCloud',
    // The region is found while logging in. Without a user name the login takes place in the browser.
    hostnameConfigurable: false, portConfigurable: false, usernamePlaceholder: 'E-mail address, or empty for OAuth',
    oauth: {
      authorizationUrl: 'https://my.pcloud.com/oauth2/authorize',
      tokenUrl: `https://${REGIONS[0]}/oauth2_token`,
      regionalTokenUrls: REGIONS.map(host => `https://${host}/oauth2_token`),
      // The documentation does not say that the port may differ from the one registered for the app, so it is fixed.
      scopes: [], redirectUri: 'http://127.0.0.1:38927/callback', pkce: false,
    },
  }),
]
