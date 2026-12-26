import type { ProtocolModule } from '../../core/contracts/index.ts'
import { descriptors } from './descriptor.ts'
import { NextcloudSession } from './session.ts'

export const protocol: ProtocolModule = {
  descriptors,
  // Neither product continues a file with PUT; interrupted uploads continue with their parts.
  resumeUpload: false,
  createSession: (host, descriptor, context) => new NextcloudSession(host, descriptor, context),
}
