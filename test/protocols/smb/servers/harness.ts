import { createHash } from 'node:crypto'
import { expect } from 'vitest'
import type { Credentials, PathRef, Session } from '../../../../src/core/contracts/index.ts'
import { readAll } from '../../../../src/core/util/streams.ts'
import { protocol } from '../../../../src/protocols/smb/index.ts'
import { createTestContext, testHost } from '../../../support/context.ts'
import type { TestContextOptions } from '../../../support/context.ts'
import type { Smb3Config, Smb3Server } from './smb3.ts'

export const MiB = 1024 * 1024
export const DEFAULTS: Smb3Config = {
  dialects: [0x202, 0x210, 0x300, 0x302, 0x311], ciphers: [2, 1, 4, 3], signing: [2, 1, 0], require_signing: false, encrypt_session: false, guest: false, anonymous: false, guest_fallback: false,
  kerberos_only: false, credits: 512, max_size: 8 * MiB, announced_size: null, split_replies: false, strict_chains: false, list_shares: true, share_padding: 0, copy_limits: [16, MiB, 16 * MiB], copychunk: true, delay: 0.2,
  tamper: null, oplocks: false, stalled: false, fail_write: null, lose_write: null, reject_logins: false, validates: true, expire_after: null, strict_expiry: false, slow_write: null, slow_seconds: 0.5, shuffle: 0, permissions: true, namespaces: {},
}
/** Contents without zeros of which every kilobyte is different; the server can check them. */
export const pattern = (length: number): Buffer => Buffer.concat(Array.from({ length: Math.ceil(length / 1024) }, (_, i) => Buffer.from(String(i).padStart(10, '0').padEnd(1024, '#'))), length)
export const sha256 = (data: Buffer): string => createHash('sha256').update(data).digest('hex')
export const credentials: Credentials = { username: 'tester', password: 'secret' }
export const [descriptor] = protocol.descriptors

export interface Client { session: Session; context: ReturnType<typeof createTestContext> }
/** Runs tests against one server, which is started later. */
export function client(server: () => Smb3Server) {
  const open = async (options: TestContextOptions = {}, defaultPath = '/data', port = server().port): Promise<Client> => {
    const context = createTestContext({ credentials, ...options })
    const session = protocol.createSession(testHost(descriptor!, { port, defaultPath }), descriptor!, context)
    await session.connect()
    return { session, context }
  }
  /** Connects, runs `fn` and checks that the client followed the protocol and left no file open. */
  const using = async (config: Smb3Config, fn: (c: Client) => Promise<void>, options: TestContextOptions = {}, defaultPath = '/data'): Promise<void> => {
    await server().set({ ...DEFAULTS, ...config })
    const c = await open(options, defaultPath)
    const failure = await fn(c).then(() => undefined, (e: unknown) => ({ e }))
    const { violations, opens } = await server().report()
    await c.session.close()
    expect(violations).toEqual([])
    if (failure) throw failure.e
    expect(opens).toBe(0)
  }
  return { open, using }
}
export const text = async (session: Session, ref: PathRef): Promise<string> => (await readAll(await session.features.read(ref))).toString()
