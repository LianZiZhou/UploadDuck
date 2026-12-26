import type { ProtocolModule } from '../../core/contracts/index.ts'
import { descriptors } from './descriptor.ts'
import { B2Session } from './session.ts'

export const protocol: ProtocolModule = {
  descriptors,
  // Files are immutable; interrupted uploads continue through `multipart` only.
  resumeUpload: false,
  createSession: (host, descriptor, context) => new B2Session(host, descriptor, context),
}
