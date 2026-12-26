import type { ProtocolModule } from '../../core/contracts/index.ts'
import { descriptors } from './descriptor.ts'
import { FtpSession } from './session.ts'

export const protocol: ProtocolModule = {
  descriptors,
  resumeUpload: true,
  createSession: (host, descriptor, context) => new FtpSession(host, descriptor, context),
}
