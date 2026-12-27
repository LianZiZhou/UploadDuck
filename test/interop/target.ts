import { join } from 'node:path'
import type { Credentials, Host, OAuthService, PathRef, ProtocolDescriptor, ProtocolModule, Session } from '../../src/core/contracts/index.ts'
import { BackendError } from '../../src/core/errors.ts'
import { createConnector } from '../../src/core/net/connector.ts'
import { builtinDescriptors, loadProtocol } from '../../src/protocols/index.ts'
import { createTestContext, testHost } from '../support/context.ts'
import type { TestContext, TestContextOptions } from '../support/context.ts'
import { DATA } from './process.ts'

/** A server to test, started by the test or elsewhere. */
export interface Target {
  protocol: string
  vendor?: string
  /** Changes to the descriptor, e.g. HTTP without TLS or a path prefix. */
  descriptor?: Partial<ProtocolDescriptor>
  host: Partial<Host> & Pick<Host, 'port'>
  credentials: Credentials
  /** Session path of an existing, writable and empty folder, or of a bucket, which is created when it is missing. */
  root: string
  options?: Record<string, string>
  oauth?: Partial<OAuthService>
  /** The folder on this computer that `root` shows. */
  disk?: string
  /** Waits until files that are complete would survive a crash. */
  settled?(): Promise<void>
  /** Ends the server like a crash. */
  kill?(): Promise<void>
  /** Starts it again with the same data. */
  start?(): Promise<void>
  close(): Promise<void>
}

export interface Opened {
  session: Session
  context: TestContext
  module: ProtocolModule
  descriptor: ProtocolDescriptor
  /** Certificates the user was asked about. */
  certificates: { hostname: string; chain: Uint8Array[]; reason: string }[]
}
export type OpenOptions = Pick<TestContextOptions, 'credentials' | 'answers' | 'trust' | 'confirm' | 'options' | 'hostKeys'> & { host?: Partial<Host> }

/** Keeps the keys, agents and configuration files of the user out of the tests. */
const ISOLATED = {
  'ssh.config.file': join(DATA, 'missing'), 'ssh.authentication.agent.enable': 'false', 's3.aws.directory': join(DATA, 'missing'), 'connection.timeout.seconds': '20',
}

export function descriptorOf(target: Target): ProtocolDescriptor {
  const found = builtinDescriptors.find(d => d.id === target.protocol && d.vendor === target.vendor)
  if (!found) throw new Error(`Unknown protocol ${target.protocol}${target.vendor ? ` of ${target.vendor}` : ''}`)
  return { ...found, ...target.descriptor }
}

/** A session that is not connected yet. */
export async function create(target: Target, o: OpenOptions = {}): Promise<Opened> {
  const module = await loadProtocol(target.protocol)
  const descriptor = descriptorOf(target)
  const certificates: Opened['certificates'] = []
  const trust = { verify: async (hostname: string, chain: Uint8Array[], reason: string) => { certificates.push({ hostname, chain, reason }); return o.trust ?? true } }
  const base = createTestContext({
    credentials: target.credentials, ...o, options: { ...ISOLATED, ...descriptor.properties, ...target.options, ...o.options },
    connector: createConnector({ trust, timeout: 20_000 }), ...(target.oauth && { oauth: target.oauth }),
  })
  const context: TestContext = { ...base, trust }
  const username = (o.credentials ?? target.credentials).username
  const host = testHost(descriptor, { ...(username !== undefined && { username }), ...target.host, ...o.host })
  return { session: module.createSession(host, descriptor, context), context, module, descriptor, certificates }
}
export async function open(target: Target, o: OpenOptions = {}): Promise<Opened> {
  const opened = await create(target, o)
  await opened.session.connect()
  return opened
}

/** Opens a session for `fn` and closes it afterwards. */
export async function using<T>(target: Target, fn: (session: Session, opened: Opened) => Promise<T>, o: OpenOptions = {}): Promise<T> {
  const opened = await open(target, o)
  try { return await fn(opened.session, opened) } finally { await opened.session.close() }
}

/** Creates the bucket of a target when it does not exist. */
export async function prepare(target: Target, session: Session): Promise<void> {
  if (!descriptorOf(target).volumesAtRoot) return
  const [, volume, ...folders] = target.root.split('/')
  let ref: PathRef = { path: `/${volume}`, type: 'volume' }
  const missing = (e: unknown) => { if ((e as BackendError).code !== 'not-found') throw e; return undefined }
  if (!await session.features.stat(ref).catch(missing)) await session.features.mkdir!(ref)
  for (const name of folders) {
    ref = { path: `${ref.path}/${name}`, type: 'directory' }
    if (!await session.features.stat(ref).catch(missing)) await session.features.mkdir!(ref)
  }
}
