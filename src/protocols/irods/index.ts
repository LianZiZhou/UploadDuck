import type { ProtocolModule } from '../../core/contracts/index.ts'
import { descriptors } from './descriptor.ts'
import { IrodsSession } from './session.ts'

export const protocol: ProtocolModule = {
  descriptors,
  resumeUpload: true,
  createSession: (host, descriptor, context) => new IrodsSession(host, descriptor, context),
}
