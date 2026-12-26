import type { ProtocolModule } from '../../core/contracts/index.ts'
import { descriptors } from './descriptor.ts'
import { OneDriveSession } from './session.ts'

export const protocol: ProtocolModule = {
  descriptors,
  // Files cannot be appended to. Interrupted uploads continue through `multipart`.
  resumeUpload: false,
  createSession: (host, descriptor, context) => new OneDriveSession(host, descriptor, context),
}
