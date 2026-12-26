import type { ProtocolDescriptor } from '../../core/contracts/index.ts'
import { defineProtocol } from '../../core/session/descriptor.ts'

/** Without `context` the identity service is discovered: Keystone v3, Keystone v2.0, then version 1 authentication. */
const swift = defineProtocol({
  id: 'swift', name: 'Swift', description: 'Swift (OpenStack Object Storage)', schemes: ['swift'], category: 'storage',
  secure: true, defaultPort: 443, volumesAtRoot: true, regionLabel: 'Region',
  usernamePlaceholder: 'Project:Domain:Username', passwordPlaceholder: 'Password',
})

function rackspace(vendor: string, country: string, hostname: string, regions: string[]): ProtocolDescriptor {
  return {
    ...swift, vendor, name: 'Cloud Files', description: `Rackspace Cloud Files (${country})`, schemes: [vendor],
    defaultHostname: hostname, defaultNickname: `Rackspace Cloud Files (${country})`, context: '/v2.0/tokens',
    hostnameConfigurable: false, portConfigurable: false, regions,
    usernamePlaceholder: 'Username', passwordPlaceholder: 'API Access Key', icon: 'rackspace',
  }
}

export const descriptors: ProtocolDescriptor[] = [
  swift,
  rackspace('rackspace', 'US', 'identity.api.rackspacecloud.com', ['DFW', 'ORD', 'IAD', 'HKG', 'SYD']),
  rackspace('rackspaceuk', 'UK', 'lon.identity.api.rackspacecloud.com', ['LON']),
]
