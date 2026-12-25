import type { ProtocolModule } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { descriptors } from './descriptor.ts'

// STUB: replaced by the protocol implementation.
export const protocol: ProtocolModule = {
  descriptors,
  resumeUpload: false,
  createSession() { throw new BackendError('unsupported') },
}
