import type { ProtocolModule } from '../../core/contracts/index.ts'
import { descriptors } from './descriptor.ts'
import { SwiftSession } from './session.ts'

export const protocol: ProtocolModule = {
  descriptors,
  resumeUpload: false,
  createSession: (host, descriptor, context) => new SwiftSession(host, descriptor, context),
}
