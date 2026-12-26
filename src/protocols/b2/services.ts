import type { LoginCallback, OptionReader } from '../../core/contracts/index.ts'
import type { Buckets } from './buckets.ts'
import type { B2Client } from './client.ts'
import type { Files } from './files.ts'
import type { Uploader } from './uploader.ts'

/** What the operations of one session share. */
export interface B2Services { client: B2Client; buckets: Buckets; files: Files; uploader: Uploader; options: OptionReader; confirm: LoginCallback['confirm'] }

/** Parallel requests of one operation. */
export const PARALLEL = 5
/** Milliseconds; B2 is silent while it copies or joins large files. */
export const SLOW_TIMEOUT = 600_000
/** Files from this size on have to be uploaded and copied in parts. */
export const MAX_SINGLE_SIZE = 5_000_000_000
