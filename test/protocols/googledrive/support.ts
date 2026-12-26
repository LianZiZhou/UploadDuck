import { afterEach, beforeEach, expect } from 'vitest'
import type { ListOptions, PathRef, RemoteItem, Session } from '../../../src/core/contracts/index.ts'
import { protocol } from '../../../src/protocols/googledrive/index.ts'
import { readAll } from '../../../src/core/util/streams.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import type { TestContext, TestContextOptions } from '../../support/context.ts'
import { DriveServer } from './server.ts'
import type { LoggedRequest } from './server.ts'

/** The mock speaks plain HTTP; `secure` of the descriptor selects the scheme. */
export const descriptor = { ...protocol.descriptors[0]!, secure: false }

export async function connect(server: DriveServer, options: TestContextOptions & { readOnly?: boolean; username?: string } = {}): Promise<{ s: Session; context: TestContext }> {
  const { readOnly, username, ...rest } = options
  const context = createTestContext(rest)
  const s = protocol.createSession(testHost(descriptor, { port: server.port, ...(readOnly && { readOnly }), ...(username && { username }) }), descriptor, context)
  await s.connect()
  return { s, context }
}

export interface Fixture { server: DriveServer; s: Session; context: TestContext; open(options?: Parameters<typeof connect>[1]): Promise<Session>; since(): LoggedRequest[] }
/** A server and a connected session per test. Every test fails when the client has violated a rule of the API. */
export function fixture(options: Parameters<typeof connect>[1] = {}): Fixture {
  const f = {} as Fixture
  let sessions: Session[] = []
  let seen = 0
  beforeEach(async () => {
    f.server = await new DriveServer().start()
    sessions = []
    f.open = async (o = options) => { const { s, context } = await connect(f.server, o); sessions.push(s); f.context = context; return s }
    f.s = await f.open()
    seen = f.server.requests.length
    /** Requests since the last call. */
    f.since = () => { const list = f.server.requests.slice(seen); seen = f.server.requests.length; return list }
  })
  afterEach(async () => {
    for (const s of sessions) await s.close()
    await f.server.stop()
    expect(f.server.violations).toEqual([])
  })
  return f
}

export async function list(s: Session, path: string | PathRef, options: ListOptions = {}): Promise<RemoteItem[]> {
  const items: RemoteItem[] = []
  for await (const chunk of s.features.list(typeof path === 'string' ? { path, type: 'directory' } : path, options)) items.push(...chunk)
  return items
}
export async function find(s: Session, path: string): Promise<RemoteItem[]> { return (await list(s, path.slice(0, path.lastIndexOf('/')) || '/')).filter(i => i.path === path) }
export const names = (items: RemoteItem[]): string[] => items.map(i => i.name).sort()
export async function text(s: Session, ref: PathRef, range = {}): Promise<string> { return (await readAll(await s.features.read(ref, range))).toString() }
