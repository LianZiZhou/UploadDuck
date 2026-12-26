import { createHash, randomBytes } from 'node:crypto'
import net from 'node:net'
import { Readable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import type { Session } from '../../../src/core/contracts/index.ts'
import { file, folder, listAll } from '../../support/conformance.ts'
import { Wire } from '../../../src/protocols/irods/wire.ts'
import { encode } from './mock/codec.ts'
import type { MockIrods } from './mock/server.ts'
import { Status } from './mock/store.ts'
import { ALICE, cleanup, connect, HOME, PARALLEL, put, reconnect, sessionFor, start, text, tls } from './support.ts'

/** The mock follows the published source of the server here; `rsDataObjClose.cpp` and `initServer.cpp` decide what becomes of a file. */
const sha256 = (data: string | Buffer) => ({ algorithm: 'sha256' as const, hash: createHash('sha256').update(data).digest('hex') })
const replicas = (server: MockIrods, path: string) => server.store.objects.get(path)!.replicas
const good = (server: MockIrods, path: string) => replicas(server, path).filter(r => r.status === 1)
const settled = (server: MockIrods) => vi.waitFor(() => expect(server.descriptors).toEqual([]))
/** Yields `data` and fails. */
const failing = (data: Buffer) => Readable.from((async function* () { yield data; throw Object.assign(new Error('read error'), { code: 'EIO' }) })(), { objectMode: false })
/** A second replica with other contents, which is intact. */
function replicate(server: MockIrods, path: string, content: Buffer): void {
  const { replicas: all } = server.store.objects.get(path)!
  all.push({ ...all[0]!, number: 1, resource: 'replResc', content, size: content.length, stored: content.length })
}

describe('iRODS interrupted uploads', () => {
  it.each(['4.3.2', '5.0.1', '4.2.8'])('never pass for complete files on version %s', async version => {
    const { server, session } = await connect({ server: { version } })
    await expect(session.features.write!(file(`${HOME}/new`), failing(randomBytes(3000)), { size: 9000 })).rejects.toMatchObject({ code: 'local-io' })
    await settled(server)
    const next = await reconnect(server)
    await put(next, `${HOME}/old`, 'previous contents')
    await expect(next.features.write!(file(`${HOME}/old`), failing(randomBytes(3000)), { size: 9000, exists: true })).rejects.toMatchObject({ code: 'local-io' })
    await settled(server)
    const last = await reconnect(server)
    await expect(last.features.write!(file(`${HOME}/unknown`), failing(randomBytes(3000)), {})).rejects.toMatchObject({ code: 'local-io' })
    await settled(server)
    const viewer = await reconnect(server)
    for (const name of ['new', 'old', 'unknown']) {
      if (version !== '4.2.8') expect(good(server, `${HOME}/${name}`), name).toEqual([])
      expect((await viewer.features.stat(file(`${HOME}/${name}`))).attributes.size ?? 0, name).not.toBe(9000)
      if (version === '4.2.8') expect(replicas(server, `${HOME}/${name}`)[0]!.size, name).toBe(0)
    }
  })
  it('leave the other replicas intact', async () => {
    const { server, session } = await connect()
    await put(session, `${HOME}/x`, 'old')
    replicate(server, `${HOME}/x`, Buffer.from('old'))
    await expect(session.features.write!(file(`${HOME}/x`), failing(randomBytes(3000)), { size: 9000, exists: true })).rejects.toMatchObject({ code: 'local-io' })
    await settled(server)
    expect(replicas(server, `${HOME}/x`).map(r => r.status)).toEqual([0, 1])
    const viewer = await reconnect(server)
    expect((await viewer.features.stat(file(`${HOME}/x`))).attributes.size).toBe(3)
    expect(await text(viewer, `${HOME}/x`)).toBe('old')
  })
  it('are incomplete after a cancellation as well', async () => {
    const { server, session } = await connect({ context: { credentials: ALICE, options: { 'Parallel Transfer Buffer Size': '1000' } } })
    await put(session, `${HOME}/x`, 'old')
    const cancel = new AbortController()
    let writes = 0
    server.before = api => { if (api === 'DATA_OBJ_WRITE' && ++writes === 3) cancel.abort() }
    await expect(put(session, `${HOME}/x`, randomBytes(100_000), { exists: true, signal: cancel.signal })).rejects.toMatchObject({ code: 'canceled' })
    await settled(server)
    expect(good(server, `${HOME}/x`)).toEqual([])
  })
  it.each([['new', false], ['existing', true]])('a parallel upload that lacks one block of a %s file is not complete, and continues without a gap', async (_, exists) => {
    const { server, session } = await connect({ context: { credentials: ALICE, options: PARALLEL } })
    const path = `${HOME}/large`, data = randomBytes(9000)
    if (exists) await put(session, path, 'old')
    // The connection that carries the second block breaks after all others have been stored.
    let writes = 0, lost = false
    server.before = async (api, input) => {
      if (api !== 'DATA_OBJ_WRITE' || lost) return
      const n = ++writes
      if (n !== 2) return
      const peer = [...server.peers].find(p => p.descriptors.get(input.l1descInx)?.shared && p.descriptors.get(input.l1descInx)?.position === 1000)
      await vi.waitFor(() => expect(replicas(server, path)[0]!.stored).toBe(9000))
      lost = true
      peer!.destroy()
      throw new Status(-1)
    }
    await expect(put(session, path, data, { exists })).rejects.toMatchObject({ code: 'connection-lost' })
    server.before = undefined
    await settled(server)
    expect(good(server, path)).toEqual([])
    // This is how the transfer engine goes on: it takes the size for the beginning of the file.
    const next = await reconnect(server, PARALLEL)
    const { size = 0 } = (await next.features.stat(file(path))).attributes
    expect(size).toBe(1000)
    const { attributes } = await next.features.write!(file(path), Readable.from([data.subarray(size)], { objectMode: false }), { size: data.length - size, append: true, offset: size, exists: true })
    expect(attributes.size).toBe(9000)
    expect(server.file(path)!.equals(data)).toBe(true)
    expect(good(server, path)).toHaveLength(1)
  })
  it('stops all connections as soon as one of them has failed', async () => {
    const { server, session } = await connect({ context: { credentials: ALICE, options: PARALLEL } })
    let writes = 0
    server.before = api => { if (api === 'DATA_OBJ_WRITE' && ++writes === 2) throw new Status(-511028) }
    await expect(put(session, `${HOME}/x`, randomBytes(200_000))).rejects.toMatchObject({ code: 'quota-exceeded' })
    await settled(server)
    expect(writes).toBeLessThan(20)
  })
  it('says nothing about the contents of incomplete files of others', async () => {
    const { server, session } = await connect()
    await put(session, `${HOME}/x`, 'x'.repeat(5000))
    // For example an interrupted `iput` with several threads, which leaves gaps anywhere.
    replicas(server, `${HOME}/x`)[0]!.status = 0
    expect((await session.features.stat(file(`${HOME}/x`))).attributes).toMatchObject({ custom: { 'irods.status': 'stale' } })
    expect((await session.features.stat(file(`${HOME}/x`))).attributes.size).toBeUndefined()
    expect((await listAll(session, folder(HOME)))[0]!.attributes.size).toBeUndefined()
    expect(await text(session, `${HOME}/x`)).toHaveLength(5000)
    await put(session, `${HOME}/x`, 'new', { exists: true })
    expect((await session.features.stat(file(`${HOME}/x`))).attributes.size).toBe(3)
  })
  it('waits until the server has noticed the interruption before it starts again', async () => {
    const { server, session } = await connect()
    await expect(session.features.write!(file(`${HOME}/x`), failing(randomBytes(3000)), { size: 9000 })).rejects.toMatchObject({ code: 'local-io' })
    await settled(server)
    replicas(server, `${HOME}/x`)[0]!.status = 2
    setTimeout(() => { replicas(server, `${HOME}/x`)[0]!.status = 0 }, 300)
    await put(await reconnect(server), `${HOME}/x`, 'again', { exists: true })
    expect(server.file(`${HOME}/x`)!.toString()).toBe('again')
  })
})

describe('iRODS verification of uploads', () => {
  it.each([['shorter', 8000], ['longer', 9500]])('rejects a source that is %s than announced', async (_, length) => {
    const { server, session } = await connect()
    await expect(put(session, `${HOME}/x`, randomBytes(length), { size: 9000 })).rejects.toMatchObject({ name: 'BackendError', code: 'local-io' })
    await settled(server)
    expect(good(server, `${HOME}/x`)).toEqual([])
  })
  it('leaves no intact replica with the old contents when the new ones are empty', async () => {
    const { server, session } = await connect()
    await put(session, `${HOME}/x`, 'old')
    replicate(server, `${HOME}/x`, Buffer.from('old'))
    expect((await put(session, `${HOME}/x`, '', { exists: true })).attributes.size).toBe(0)
    expect(good(server, `${HOME}/x`).map(r => r.size)).toEqual([0])
    expect(await text(session, `${HOME}/x`)).toBe('')
  })
  it('notices that the server has stored less, although the previous version has the same size', async () => {
    const { server, session } = await connect({ host: { region: 'tempZone:otherResc' } })
    await put(session, `${HOME}/x`, 'first')
    // The new contents become a new replica, whose size the server checks.
    replicas(server, `${HOME}/x`)[0]!.resource = 'demoResc'
    server.before = api => { if (api === 'DATA_OBJ_CLOSE') replicas(server, `${HOME}/x`)[1]!.stored = 2 }
    await expect(put(session, `${HOME}/x`, 'other')).rejects.toMatchObject({ code: 'checksum-mismatch' })
    expect(server.file(`${HOME}/x`)!.toString()).toBe('first')
  })
  it.each([['4.3.2', 'parallel', PARALLEL], ['4.3.2', 'single', {}], ['4.2.8', 'single', {}]])('compares the checksum on version %s after a %s upload, also when a file with a checksum is replaced', async (version, _, options) => {
    const { server, session } = await connect({ server: { version }, context: { credentials: ALICE, options } })
    const data = randomBytes(5000)
    await put(session, `${HOME}/x`, data, { checksum: sha256(data) })
    await expect(put(session, `${HOME}/x`, randomBytes(5000), { checksum: sha256(data), exists: true })).rejects.toMatchObject({ code: 'checksum-mismatch' })
    if (version !== '4.2.8') expect((await session.features.stat(file(`${HOME}/x`))).attributes.size).toBeUndefined()
    expect(session.connected).toBe(true)
    expect((await put(session, `${HOME}/x`, data, { checksum: sha256(data), exists: true })).attributes).toMatchObject({ size: 5000, checksum: sha256(data) })
    expect(server.file(`${HOME}/x`)!.equals(data)).toBe(true)
  })
  it('uploads over one connection when the server does not share the replica', async () => {
    const { server, session } = await connect({ context: { credentials: ALICE, options: PARALLEL } })
    server.before = api => { if (api === 'GET_FILE_DESCRIPTOR_INFO') throw new Status(-13000) }
    const data = randomBytes(9000)
    await put(session, `${HOME}/x`, data)
    expect(server.file(`${HOME}/x`)!.equals(data)).toBe(true)
    expect(server.logins).toHaveLength(1)
  })
  it('refuses more data than requested', async () => {
    const { session } = await connect({ server: { tamper: (api, reply) => api === 'DATA_OBJ_READ' ? { code: 9, stream: Buffer.alloc(9) } : reply } })
    await put(session, `${HOME}/x`, 'contents')
    await expect(text(session, `${HOME}/x`, { length: 5 })).rejects.toMatchObject({ code: 'interoperability' })
  })
  it('refuses a block that is shorter than reported', async () => {
    const { session } = await connect({ server: { tamper: (api, reply) => api === 'DATA_OBJ_READ' && reply.stream!.length ? { ...reply, stream: reply.stream!.subarray(1) } : reply } })
    await put(session, `${HOME}/x`, 'contents')
    await expect(text(session, `${HOME}/x`)).rejects.toMatchObject({ code: 'interoperability' })
  })
})

describe('iRODS replacing and moving', () => {
  const setup = async (paths: string[]): Promise<{ server: MockIrods; session: Session }> => {
    const { server, session } = await connect()
    for (const d of ['a', 'b']) await session.features.mkdir!(folder(`${HOME}/${d}`))
    for (const p of paths) await put(session, `${HOME}/${p}`, p)
    return { server, session }
  }
  const contents = (server: MockIrods) => Object.fromEntries([...server.store.objects.keys()].map(p => [p.replace('/tempZone/', ''), server.file(p)!.toString()]))
  it('is not disturbed by an item in the old folder that has the new name', async () => {
    const { server, session } = await setup(['a/x', 'a/y'])
    await session.features.move!.run(file(`${HOME}/a/x`), file(`${HOME}/b/y`))
    expect(contents(server)).toEqual({ 'home/alice/a/y': 'a/y', 'home/alice/b/y': 'a/x' })
  })
  it('replaces only the target in that case', async () => {
    const { server, session } = await setup(['a/x', 'a/y', 'b/y'])
    await expect(session.features.move!.run(file(`${HOME}/a/x`), file(`${HOME}/b/y`))).rejects.toMatchObject({ code: 'conflict' })
    await session.features.move!.run(file(`${HOME}/a/x`), file(`${HOME}/b/y`), { overwrite: true })
    const { 'home/alice/a/y': y, 'home/alice/b/y': moved, ...trash } = contents(server)
    expect([y, moved]).toEqual(['a/y', 'a/x'])
    expect(Object.entries(trash)).toEqual([[expect.stringMatching(/^trash\/home\/alice\/b\/y/), 'b/y']])
  })
  it.each(['yes', 'no'])('keeps the target when the replacement fails (deleting permanently: %s)', async permanently => {
    const { server, session } = await connect({ context: { credentials: ALICE, options: { 'Delete Objects Permanently': permanently } } })
    for (const p of ['x', 'y']) await put(session, `${HOME}/${p}`, p)
    server.before = (api, input) => { if (api === 'DATA_OBJ_RENAME' && input.DataObjInp_PI[0].objPath === `${HOME}/x` && !server.store.objects.has(`${HOME}/y`)) throw new Status(-818000) }
    await expect(session.features.move!.run(file(`${HOME}/x`), file(`${HOME}/y`), { overwrite: true })).rejects.toMatchObject({ code: 'access-denied' })
    expect(contents(server)).toEqual({ 'home/alice/x': 'x', 'home/alice/y': 'y' })
  })
  it('replaces the copy of a file where it is', async () => {
    const { server, session } = await connect({ host: { region: 'tempZone:otherResc' } })
    for (const p of ['x', 'y']) await put(session, `${HOME}/${p}`, p)
    replicas(server, `${HOME}/y`)[0]!.resource = 'demoResc'
    await session.features.copy!.run(file(`${HOME}/x`), file(`${HOME}/y`), { overwrite: true })
    expect(replicas(server, `${HOME}/y`).map(r => r.resource)).toEqual(['demoResc'])
    await session.features.copy!.run(file(`${HOME}/x`), file(`${HOME}/z`), { overwrite: true })
    expect(replicas(server, `${HOME}/z`).map(r => r.resource)).toEqual(['otherResc'])
    expect(server.file(`${HOME}/y`)!.toString()).toBe('x')
  })
  it('does not follow links and mount points when it deletes', async () => {
    const { server, session } = await setup(['a/x'])
    const alice = server.store.users.find(u => u.name === 'alice')!
    Object.assign(server.store.addCollection(`${HOME}/link`, alice), { type: 'linkPoint', target: `${HOME}/a` })
    const mount = Object.assign(server.store.addCollection(`${HOME}/mount`, alice), { type: 'mountPoint', target: '/srv/data' })
    const items = await listAll(session, folder(HOME))
    expect(items.find(i => i.name === 'link')).toMatchObject({ type: 'symlink', linkTarget: `${HOME}/a`, linkTargetType: 'directory' })
    expect(items.find(i => i.name === 'mount')).toMatchObject({ type: 'directory', attributes: { custom: { 'irods.type': 'mountPoint' } } })
    const { run, trash } = session.features.delete!
    for (const remove of [run, trash!]) for (const item of [items.find(i => i.name === 'link')!, folder(`${HOME}/link`), folder(`${HOME}/mount`)]) {
      await expect(remove([item])).rejects.toMatchObject({ code: 'unsupported', path: item.path })
    }
    await expect(session.features.move!.run(folder(`${HOME}/b`), folder(`${HOME}/mount`), { overwrite: true })).rejects.toMatchObject({ code: 'conflict' })
    expect(contents(server)).toEqual({ 'home/alice/a/x': 'a/x' })
    expect(mount.target).toBe('/srv/data')
  })
  it('creates no file when the folder to be dated is gone', async () => {
    const { server, session } = await connect()
    await session.features.timestamps!.set(folder(`${HOME}/gone`), { modified: 0 }).catch(() => undefined)
    expect(server.store.objects.size).toBe(0)
  })
  it('rejects names with a NUL, behind which the server sees nothing', async () => {
    const { session, server } = await connect()
    const path = `${HOME}/dir\0/x`, { features } = session
    for (const attempt of [() => features.mkdir!(folder(path)), () => features.delete!.run([folder(path)]), () => put(session, path, 'x'), () => features.stat(file(path)), () => features.metadata!.set(folder(path), {}), () => features.timestamps!.set(folder(path), { modified: 0 })]) {
      await expect(attempt()).rejects.toMatchObject({ code: 'invalid-filename' })
    }
    expect(server.calls.filter(c => c !== 'AUTHENTICATION')).toEqual([])
  })
})

describe('iRODS broken connections', () => {
  it.each(['RM_COLL', 'DATA_OBJ_RENAME', 'DATA_OBJ_COPY', 'DATA_OBJ_CHKSUM'])('end %s at once, although it may take any time', async api => {
    const { server, session } = await connect()
    await session.features.mkdir!(folder(`${HOME}/dir`))
    await put(session, `${HOME}/x`, 'x')
    server.before = name => { if (name === api) for (const p of server.peers) p.destroy() }
    const { features } = session, target = file(`${HOME}/y`)
    const run = { RM_COLL: () => features.delete!.run([folder(`${HOME}/dir`)]), DATA_OBJ_RENAME: () => features.move!.run(file(`${HOME}/x`), target), DATA_OBJ_COPY: () => features.copy!.run(file(`${HOME}/x`), target), DATA_OBJ_CHKSUM: () => features.checksum!(file(`${HOME}/x`)) }[api]!
    await expect(run()).rejects.toMatchObject({ code: 'connection-lost' })
    expect(session.connected).toBe(false)
  })
})

describe('iRODS unencrypted connections', () => {
  it('need the consent of the user, once for all connections', async () => {
    const server = await start()
    const refused = sessionFor(server, { context: { credentials: ALICE, confirm: false } })
    await expect(refused.session.connect()).rejects.toMatchObject({ code: 'login-canceled' })
    expect(refused.context.confirms).toHaveLength(1)
    expect(server.calls).toEqual([])
    const accepted = sessionFor(server)
    await accepted.session.connect()
    expect(accepted.context.confirms).toEqual([expect.stringContaining('not encrypted')])
    expect(accepted.session.encrypted).toBe(false)
    const further = sessionFor(server)
    await further.session.connect()
    expect(further.context.confirms).toEqual([])
  })
  it('are not worth a question for guests, with TLS, or when the warning is switched off', async () => {
    const plain = await start(), secure = await start({ tls, policy: 'CS_NEG_REQUIRE' })
    for (const [server, context, encrypted] of [[plain, { credentials: { anonymous: true } }, false], [plain, { options: { 'connection.unsecure.warning': 'false' } }, false], [secure, {}, true]] as const) {
      const { session, context: { confirms } } = sessionFor(server, { context: { credentials: ALICE, ...context } })
      await session.connect()
      expect(confirms).toEqual([])
      expect(session.encrypted).toBe(encrypted)
    }
  })
})

describe('iRODS hostile input', () => {
  /** A server that answers the first request with `reply` and then sends as much as the client takes. */
  const flood = async (reply: string, stream: number): Promise<{ port: number; sent: () => number }> => {
    let sent = 0
    const message = (type: string, body: string, bsLen = 0) => {
      const header = encode('MsgHeader_PI', { type, msgLen: Buffer.byteLength(body), errorLen: 0, bsLen, intInfo: 0 })
      const length = Buffer.alloc(4)
      length.writeInt32BE(header.length)
      return Buffer.concat([length, Buffer.from(header + body)])
    }
    const server = net.createServer(socket => {
      socket.on('error', () => undefined)
      let requests = 0
      socket.on('data', () => {
        if (requests++ === 0) return void socket.write(message('RODS_VERSION', encode('Version_PI', { relVersion: 'rods4.3.2', apiVersion: 'd' })))
        if (requests > 2) return
        socket.write(message('RODS_API_REPLY', reply, stream))
        const zeros = Buffer.alloc(64 * 1024)
        const more = () => { while (!socket.destroyed && sent < 256 * 1024 * 1024) { sent += zeros.length; if (!socket.write(zeros)) return } }
        socket.on('drain', more)
        more()
      })
    }).listen(0, '127.0.0.1')
    cleanup.push(async () => { server.close() })
    await vi.waitFor(() => expect(server.listening).toBe(true))
    return { port: (server.address() as net.AddressInfo).port, sent: () => sent }
  }
  it('does not buffer raw data that nobody has asked for', async () => {
    const { port, sent } = await flood('', 200 * 1024 * 1024)
    // Without a zone the first request comes before the login.
    await expect(sessionFor({ port }, { host: { region: '' } }).session.connect()).rejects.toMatchObject({ code: 'interoperability' })
    expect(sent()).toBeLessThan(32 * 1024 * 1024)
  })
  it('leaves unexpected data in the socket', async () => {
    const { port, sent } = await flood(encode('MiscSvrInfo_PI', { serverType: 1, serverBootTime: 0, relVersion: 'rods4.3.2', apiVersion: 'd', rodsZone: 'tempZone' }), 0)
    const socket = net.connect(port, '127.0.0.1')
    const wire = new Wire(socket, 2000)
    cleanup.push(async () => wire.destroy())
    await wire.write(Buffer.from('x'))
    expect((await wire.read(4)).readInt32BE()).toBeGreaterThan(0)
    await wire.write(Buffer.from('x'))
    await new Promise(resolve => setTimeout(resolve, 500))
    expect(wire.alive).toBe(true)
    // What the buffers of both systems hold.
    expect(sent()).toBeLessThan(32 * 1024 * 1024)
    expect(await wire.read(1_000_000)).toHaveLength(1_000_000)
  })
  it('keeps control characters out of the transcript and of error messages', async () => {
    const { server, session, context } = await connect()
    server.before = api => { if (api === 'COLL_CREATE') throw new Status(-818000, `no\r\naccess ${'x'.repeat(5000)}`) }
    const error = await session.features.mkdir!(folder(`${HOME}/a\r\nRODS_VERSION 1`)).catch(e => e as Error) as Error
    expect(error.message).toContain('no access')
    expect(error.message.length).toBeLessThan(1000)
    expect(context.lines.filter(l => /[\x00-\x1f]/.test(l.line))).toEqual([])
  })
  it('ignores collections that do not belong to the listed one', async () => {
    const { session } = await connect({ server: { tamper: (api, reply) => {
      const names = api === 'GEN_QUERY' && reply.body?.SqlResult_PI.find((c: { attriInx: number }) => c.attriInx === 501)
      return names && names.value.includes(`${HOME}/evil`) ? { ...reply, body: { ...reply.body, SqlResult_PI: reply.body!.SqlResult_PI.map((c: { attriInx: number; value: string[] }) => c === names ? { ...c, value: c.value.map(() => '/tempZone/home') } : c) } } : reply
    } } })
    await session.features.mkdir!(folder(`${HOME}/evil`)).catch(() => undefined)
    expect(await listAll(session, folder(HOME))).toEqual([])
  })
})
