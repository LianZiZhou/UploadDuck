import type { ProtocolDescriptor } from '../../core/contracts/index.ts'
import { defineProtocol } from '../../core/session/descriptor.ts'

const secure = defineProtocol({
  id: 'spectra', name: 'Spectra S3 (HTTPS)', description: 'Spectra BlackPearl Deep Storage Gateway (HTTPS)', schemes: ['spectra', 'spectras'],
  category: 'storage', secure: true, defaultPort: 443, authorization: 'AWS2', volumesAtRoot: true, bundled: false,
  usernamePlaceholder: 'S3 Access ID', passwordPlaceholder: 'S3 Secret Key', help: 'https://docs.cyberduck.io/protocols/spectra/',
})

/** `spectra://` prefers HTTPS; `spectra-http://` selects the variant without encryption. */
export const descriptors: ProtocolDescriptor[] = [
  secure,
  { ...secure, vendor: 'spectra-http', name: 'Spectra S3 (HTTP)', description: 'Spectra BlackPearl Deep Storage Gateway (HTTP)', schemes: ['spectra'], secure: false, defaultPort: 80 },
]
