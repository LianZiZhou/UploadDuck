import type { ProtocolModule } from '../../core/contracts/index.ts'
import { descriptors } from './descriptor.ts'
import { FilesSession } from './session.ts'

export const protocol: ProtocolModule = {
  descriptors,
  // An interrupted upload leaves nothing behind that could be continued.
  resumeUpload: false,
  createSession: (host, descriptor, context) => new FilesSession(host, descriptor, context),
}
