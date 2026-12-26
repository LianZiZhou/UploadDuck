/** Runs OpenStack Swift and Keystone themselves (`realserver.py`, `realkeystone.py`). */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { createInterface } from 'node:readline'
import type { Session } from '../../../src/core/contracts/index.ts'
import { protocol } from '../../../src/protocols/swift/index.ts'
import { descriptors } from '../../../src/protocols/swift/descriptor.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import type { TestContext, TestContextOptions } from '../../support/context.ts'

const script = process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'
const interpreter = (...folders: string[]) => folders.map(f => `${f}/${script}`).find(p => existsSync(p))
/** Interpreters that have the packages `swift` and `keystone`, whose dependencies are kept out of `.venv-test`. */
export const python = interpreter('.venv-swift', '.tmp/review-swift/venv')
export const keystonePython = interpreter('.venv-keystone', '.tmp/review-swift/venv-keystone')
if (!python) console.warn('Skipping tests against OpenStack Swift: .venv-swift is missing')
if (!keystonePython) console.warn('Skipping tests against OpenStack Keystone: .venv-keystone is missing')

/** Starts a server that prints its address, and ends with its standard input. */
async function start(program: string, name: string, environment: Record<string, string>): Promise<{ url: string; stop(): Promise<void> }> {
  const work = '.tmp/swift'
  mkdirSync(work, { recursive: true })
  const { SystemRoot, SystemDrive, windir, PATH, TEMP } = process.env
  const child = spawn(program, [`test/protocols/swift/${name}`], { env: { SystemRoot, SystemDrive, windir, PATH, TEMP, SWIFT_WORK: work, ...environment }, stdio: ['pipe', 'pipe', 'inherit'] })
  const url = await new Promise<string>((resolve, reject) => {
    createInterface(child.stdout).once('line', resolve)
    child.once('exit', code => reject(new Error(`${name} ended with ${code}`)))
  })
  return { url, async stop() { const ended = new Promise(r => child.once('exit', r)); child.stdin.end(); await ended } }
}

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
  const { url, stop } = await start(python!, 'realserver.py', { SWIFT_OPTIONS: JSON.stringify(options) })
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
    stop,
  }
}

/** Keystone with an empty service catalogue. `api` calls it as administrator. */
export async function startKeystone(): Promise<{ url: string; api(method: string, path: string, body?: object): Promise<any>; stop(): Promise<void> }> {
  const { url, stop } = await start(keystonePython!, 'realkeystone.py', {})
  const token = await keystoneToken(url, 'admin', 'admin', 'admin')
  return {
    url, stop,
    async api(method, path, body) {
      const response = await fetch(url + '/v3' + path, { method, headers: { 'x-auth-token': token, 'content-type': 'application/json' }, ...(body && { body: JSON.stringify(body) }) })
      const text = await response.text()
      if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text}`)
      return text ? Object.values(JSON.parse(text) as object)[0] : undefined
    },
  }
}
export async function keystoneToken(url: string, name: string, password: string, project: string): Promise<string> {
  const domain = { id: 'default' }, auth = { identity: { methods: ['password'], password: { user: { name, domain, password } } }, scope: { project: { name: project, domain } } }
  return (await fetch(url + '/v3/auth/tokens', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ auth }) })).headers.get('x-subject-token')!
}
