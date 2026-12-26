import type { ProtocolModule } from '../../core/contracts/index.ts'
import { descriptors } from './descriptor.ts'
import { FreenetSession } from './session.ts'

export const protocol: ProtocolModule = {
  descriptors,
  resumeUpload: false,
  createSession: (host, descriptor, context) => new FreenetSession(host, descriptor, context),
}
