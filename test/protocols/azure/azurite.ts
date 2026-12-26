import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import type { Credentials, Host, ProtocolDescriptor, Session } from '../../../src/core/contracts/index.ts'
import { descriptors } from '../../../src/protocols/azure/descriptor.ts'
import { protocol } from '../../../src/protocols/azure/index.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import type { TestContext, TestContextOptions } from '../../support/context.ts'

/** Microsoft's emulator, an independent implementation of the Blob service. Install: npm install --prefix .tools/azurite azurite */
const MAIN = path.resolve('.tools/azurite/node_modules/azurite/dist/src/blob/main.js')
export const azuriteInstalled = existsSync(MAIN)
if (!azuriteInstalled) console.warn('Azurite is not installed in .tools/azurite, skipping tests against it')

/** Well-known credentials of the emulator. */
export const ACCOUNT = 'devstoreaccount1'
export const KEY = 'Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw=='

export const vendor = (name?: string): ProtocolDescriptor => descriptors.find(d => d.vendor === name)!

export interface Azurite { port: number; https: boolean; stop(): Promise<void> }

let instances = 0
export async function startAzurite(o: { https?: boolean; versioning?: boolean } = {}): Promise<Azurite> {
  const location = path.resolve('.tmp/azure', `azurite-${process.pid}-${instances++}`)
  mkdirSync(location, { recursive: true })
  const fixtures = path.resolve('test/protocols/azure/fixtures')
  const child = spawn(process.execPath, [
    MAIN, '--blobHost', '127.0.0.1', '--blobPort', '0', '--inMemoryPersistence', '--silent', '--disableTelemetry',
    ...(o.https ? ['--oauth', 'basic', '--cert', path.join(fixtures, 'cert.pem'), '--key', path.join(fixtures, 'key.pem')] : []),
    ...(o.versioning ? ['--accountConfigAsJson', '{"isBlobVersioningEnabled":true}'] : []),
  ], { cwd: location, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, AZURITE_LOCATION: location } })
  const port = await new Promise<number>((resolve, reject) => {
    let output = ''
    const read = (data: Buffer) => { output += data; const m = /listens on \S*:(\d+)/.exec(output); if (m) resolve(Number(m[1])) }
    child.stdout.on('data', read)
    child.stderr.on('data', read)
    child.once('exit', code => reject(new Error(`Azurite exited with ${code}: ${output}`)))
  })
  return {
    port, https: o.https ?? false,
    async stop() {
      if (child.exitCode === null) { const exited = new Promise(r => child.once('exit', r)); child.kill(); await exited }
      rmSync(location, { recursive: true, force: true })
    },
  }
}

export interface Connection { session: Session; context: TestContext }
/** Connects with the account key unless `o` has other credentials. */
export async function connect(server: Azurite, o: TestContextOptions & { host?: Partial<Host>; descriptor?: ProtocolDescriptor } = {}): Promise<Connection> {
  const { host, descriptor = vendor('azurite'), ...options } = o
  const credentials: Credentials = o.credentials ?? { username: ACCOUNT, password: KEY }
  const context = createTestContext({ ...options, credentials })
  const actual = { ...descriptor, secure: server.https }
  const session = protocol.createSession(testHost(actual, { hostname: '127.0.0.1', port: server.port, username: ACCOUNT, ...host }), actual, context)
  await session.connect()
  return { session, context }
}
