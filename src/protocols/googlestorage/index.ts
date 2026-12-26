import type { ProtocolModule } from '../../core/contracts/index.ts'
import { descriptors } from './descriptor.ts'
import { GoogleStorageSession } from './session.ts'

export const protocol: ProtocolModule = {
  descriptors,
  // An object only becomes visible when it is complete, so there is never a part that could be appended to.
  resumeUpload: false,
  createSession: (host, descriptor, context) => new GoogleStorageSession(host, descriptor, context),
}
