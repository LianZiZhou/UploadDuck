/** Runs OpenStack Swift itself (`realserver.py`). */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { createInterface } from 'node:readline'
import type { Session } from '../../../src/core/contracts/index.ts'
import { protocol } from '../../../src/protocols/swift/index.ts'
import { descriptors } from '../../../src/protocols/swift/descriptor.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import type { TestContext, TestContextOptions } from '../../support/context.ts'

const script = process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'
/** An interpreter that has the `swift` package. */
export const python = [process.env.UPLOADDUCK_SWIFT_PYTHON, `.venv-swift/${script}`, `.tmp/review-swift/venv/${script}`].find(p => p !== undefined && existsSync(p))

export interface Logged { method: string; path: string; query: string; status?: number }
export interface RealSwift {
  url: string
  open(options?: TestContextOptions & { username?: string; password?: string }): Promise<{ session: Session; context: TestContext }>
  /** One request as another client would send it. `path` starts below the account and is encoded. */
  raw(method: string, path: string, headers?: Record<string, string>, body?: string | Buffer): Promise<{ status: number; headers: Headers; body: Buffer }>
  /** Forgets all tokens. */
  expire(): Promise<void>
  /** Requests since the last call. */
  log(): Promise<Logged[]>
  stop(): Promise<void>
}

/** `options`: sections of the server configuration, e.g. `{ constraints: { container_listing_limit: 5 }, slo: {} }`. */
export async function startSwift(options: Record<string, unknown> = {}): Promise<RealSwift> {
  const work = '.tmp/swift'
  mkdirSync(work, { recursive: true })
  const child = spawn(python!, ['test/protocols/swift/realserver.py'], { env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, SWIFT_WORK: work, SWIFT_OPTIONS: JSON.stringify(options) }, stdio: ['pipe', 'pipe', 'inherit'] })
  const url = await new Promise<string>((resolve, reject) => {
    createInterface(child.stdout).once('line', resolve)
    child.once('exit', code => reject(new Error(`Swift ended with ${code}`)))
  })
  const address = new URL(url)
  const token = async () => (await fetch(url + '/auth/v1.0', { headers: { 'x-auth-user': 'admin:admin', 'x-auth-key': 'admin' } })).headers.get('x-auth-token')!
  return {
    url,
    async open({ username = 'test:tester', password = 'testing', ...rest } = {}) {
      const descriptor = { ...descriptors[0]!, secure: false, context: '/auth/v1.0' }
      const context = createTestContext({ credentials: { username, password }, ...rest })
      const session = protocol.createSession(testHost(descriptor, { hostname: address.hostname, port: Number(address.port) }), descriptor, context)
      await session.connect()
      return { session, context }
    },
    async raw(method, path, headers = {}, body) {
      const response = await fetch(`${url}/v1/AUTH_test${path}`, { method, headers: { 'x-auth-token': await token(), ...headers }, ...(body !== undefined && { body: typeof body === 'string' ? body : new Uint8Array(body) }) })
      return { status: response.status, headers: response.headers, body: Buffer.from(await response.arrayBuffer()) }
    },
    async expire() { await fetch(url + '/_expire') },
    async log() { return await (await fetch(url + '/_log')).json() as Logged[] },
    async stop() { const ended = new Promise(r => child.once('exit', r)); child.stdin.end(); await ended },
  }
}
