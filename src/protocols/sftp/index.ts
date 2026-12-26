import type { ProtocolModule } from '../../core/contracts/index.ts'
import { descriptors } from './descriptor.ts'
import { SftpSession } from './session.ts'

export const protocol: ProtocolModule = {
  descriptors,
  resumeUpload: true,
  createSession: (host, descriptor, context) => new SftpSession(host, descriptor, context),
}
