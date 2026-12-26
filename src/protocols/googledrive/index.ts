import type { ProtocolModule } from '../../core/contracts/index.ts'
import { descriptors } from './descriptor.ts'
import { GoogleDriveSession } from './session.ts'

export const protocol: ProtocolModule = {
  descriptors,
  // Existing files cannot be appended to; interrupted uploads continue as `multipart` sessions.
  resumeUpload: false,
  createSession: (host, descriptor, context) => new GoogleDriveSession(host, descriptor, context),
}
