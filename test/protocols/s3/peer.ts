import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import http from 'node:http'
import { fileURLToPath } from 'node:url'
import type { Credentials, Host, ProtocolDescriptor } from '../../../src/core/contracts/index.ts'
import { BackendError } from '../../../src/core/errors.ts'
import { createConnector } from '../../../src/core/net/connector.ts'
import { descriptors } from '../../../src/protocols/s3/descriptor.ts'
import { S3Session } from '../../../src/protocols/s3/session.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import type { TestContext, TestContextOptions } from '../../support/context.ts'

const python = ['Scripts/python.exe', 'bin/python'].map(p => fileURLToPath(new URL('../../../.venv-test/' + p, import.meta.url))).find(existsSync)
export const available = python !== undefined
if (!available) console.warn('Skipping S3 server tests: .venv-test with moto is missing')

export const KEYS: Credentials = { username: 'AKIAIOSFODNN7EXAMPLE', password: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' }
export const s3 = descriptors[0]!
/** A compatible store without TLS. */
export const plain: ProtocolDescriptor = { ...s3, vendor: 'test', secure: false, defaultHostname: '127.0.0.1', regions: [], roleConfigurable: false }

export interface Peer { port: number; stop(): Promise<void>; set(state: Record<string, unknown>): Promise<void>; log(): Promise<string[]> }

/** moto behind the gate in `server.py`. */
export async function startPeer(): Promise<Peer> {
  const child: ChildProcess = spawn(python!, [fileURLToPath(new URL('./server.py', import.meta.url))], {
    stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, PYTHONUNBUFFERED: '1', AWS_ACCESS_KEY_ID: 'x', AWS_SECRET_ACCESS_KEY: 'x' },
  })
  let errors = ''
  child.stderr!.on('data', d => { errors = (errors + String(d)).slice(-20_000) })
  const port = await new Promise<number>((resolve, reject) => {
    child.stdout!.on('data', d => { const m = /PORT (\d+)/.exec(String(d)); if (m) resolve(Number(m[1])) })
    child.once('exit', code => reject(new Error(`S3 test server ended with ${code}: ${errors}`)))
  })
  const gate = (body?: unknown) => new Promise<any>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/_gate', method: body ? 'POST' : 'GET', agent: false }, res => {
      let text = ''
      res.on('data', d => { text += d }).on('end', () => resolve(JSON.parse(text)))
    })
    req.on('error', reject)
    req.end(body ? JSON.stringify(body) : undefined)
  })
  return {
    port,
    async stop() { const done = new Promise(r => child.once('exit', r)); child.stdin!.end(); setTimeout(() => child.kill(), 3000).unref(); await done },
    async set(state) { await gate(state) },
    async log() { const { log } = await gate({ log: [] }) as { log: string[] }; return log },
  }
}

export interface ConnectOptions extends TestContextOptions { host?: Partial<Host>; descriptor?: ProtocolDescriptor; unresolved?: RegExp }

/** Every host name leads to the test server, without TLS, so that the addresses of Amazon can be used. */
export function createSession(port: number, o: ConnectOptions = {}): { session: S3Session; context: TestContext } {
  const descriptor = o.descriptor ?? s3
  const connector = createConnector({ trust: { verify: async () => false }, timeout: 10_000 })
  const context = createTestContext({
    credentials: KEYS, ...o,
    // Never the configuration of the user.
    options: { 's3.aws.directory': fileURLToPath(new URL('../../../.tmp/s3/no-aws-config', import.meta.url)), ...o.options },
    connector: {
      connect: async options => {
        if (o.unresolved?.test(options.host)) throw new BackendError('resolve-failed', `getaddrinfo ENOTFOUND ${options.host}`)
        const { tls: _tls, ...rest } = options
        return connector.connect({ ...rest, host: '127.0.0.1', port })
      },
      upgrade: connector.upgrade,
    },
  })
  const host = testHost(descriptor, { hostname: descriptor.defaultHostname!, port: descriptor.secure ? 443 : port, ...o.host })
  return { session: new S3Session(host, descriptor, context), context }
}

export async function connect(port: number, o: ConnectOptions = {}): Promise<S3Session> {
  const { session } = createSession(port, o)
  await session.connect()
  return session
}
