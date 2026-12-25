import type { ProtocolDescriptor } from '../contracts/host.ts'

type Required = 'id' | 'name' | 'description' | 'schemes' | 'category' | 'secure' | 'defaultPort'
/** Fills in the common defaults: host, port, path, user name and password can be edited, everything else is off. */
export function defineProtocol(d: Pick<ProtocolDescriptor, Required> & Partial<ProtocolDescriptor>): ProtocolDescriptor {
  return {
    hostnameConfigurable: true, portConfigurable: true, pathConfigurable: true, usernameConfigurable: true, passwordConfigurable: true,
    anonymousConfigurable: false, identityConfigurable: false, certificateConfigurable: false, encodingConfigurable: false,
    timezoneConfigurable: false, ftpModeConfigurable: false, kerberosConfigurable: false, roleConfigurable: false, webUrlConfigurable: false,
    caseSensitive: true, volumesAtRoot: false, bundled: true, ...d,
  }
}
