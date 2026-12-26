import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import * as fs from 'node:fs/promises'
import http from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import https from 'node:https'
import type { AddressInfo } from 'node:net'
import { basename, dirname, join, resolve } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { childrenOf, child, escapeXml, parseXml } from '../../../src/core/net/xml.ts'
import { startWsgidav } from './wsgidav.ts'

/**
 * Nextcloud, ownCloud Server and Infinite Scale as documented by their vendors, in front of a real WebDAV server.
 * Files are served by wsgidav; this proxy adds login, OCS, uploads, TUS, versions, trash and the vendor properties, and
 * refuses requests that break the documented rules.
 */
export type Kind = 'nextcloud' | 'owncloud' | 'ocis'
export interface CloudOptions {
  kind: Kind
  /** Folder of the installation, e.g. `/cloud`. */
  base?: string
  /** Changes the announced capabilities. */
  capabilities?: (capabilities: any) => void
  /** Only `/remote.php/webdav` exists. */
  legacyOnly?: boolean
  /** Only bearer tokens are accepted. */
  openid?: boolean
  tls?: { key: string; cert: string }
  /** Links are created readable and have to be restricted afterwards, like before Nextcloud 15. */
  ignoresLinkPermissions?: boolean
}
export interface Logged { method: string; path: string; headers: http.IncomingHttpHeaders; status?: number }
export type Fault = { status: number; body?: string; headers?: Record<string, string> } | { dropAfter: number } | { late: true }

export const LOGIN = 'alice@example.net'
/** Registered with the identity provider of the server; made up. */
export const CLIENT = 'client-of-this-test'
export const PASSWORD = 'app-pass-w\u00f6rd'
/** Accounts from LDAP may have spaces; the id differs from the login name. */
export const USER = 'alice smith'
export const PERSONAL = 'storage-users-1$1a2b-personal'
export const PROJECT = 'storage-users-1$9c8d-project'
export const SHARED = 'a0ca6a90-a365-4782-871e-d44447bbc668$a0ca6a90-a365-4782-871e-d44447bbc668'

const MIB = 1024 * 1024
const INSTANCE = 'ocx1y2z3a4b5'
const HASHES: Record<string, string> = { MD5: 'md5', SHA1: 'sha1', SHA256: 'sha256' }

interface Meta { id: string; checksum?: string; created?: number; lockedBy?: string }
interface Version { id: string; file: string; mtime: number }
interface Upload { destination: string; total?: string; parts: Map<number, { file: string; size: number }>; modified: number }
interface Tus { space: Mount; target: string; length: number; offset: number; file: string; metadata: Record<string, string> }
interface Trashed { key: string; mount: Mount; original: string; file: string; time: number; id: string }
/** `url` is the decoded URL path that shows the folder `dir`. */
interface Mount { url: string; dir: string; space?: string }

export async function startCloud(o: CloudOptions) {
  const base = o.base ?? ''
  const work = resolve('.tmp/nextcloud', randomUUID())
  const files = join(work, 'files')
  for (const d of ['files', 'project', 'shares', 'versions', 'uploads', 'trash']) await fs.mkdir(join(work, d), { recursive: true })
  const nextcloud = o.kind === 'nextcloud'
  const mounts: Mount[] = [
    ...(o.legacyOnly ? [] : [{ url: `${base}/remote.php/dav/files/${USER}`, dir: files }]),
    { url: `${base}/remote.php/webdav`, dir: files },
    ...(o.kind === 'ocis' ? [
      { url: `/dav/spaces/${PERSONAL}`, dir: files, space: PERSONAL }, { url: `/dav/spaces/${PROJECT}`, dir: join(work, 'project'), space: PROJECT },
      { url: `/dav/spaces/${SHARED}`, dir: join(work, 'shares'), space: SHARED },
    ] : []),
  ]
  // wsgidav cannot lock below mounts whose name needs encoding, so it gets plain names, one per folder.
  const dirs = [...new Set(mounts.map(m => m.dir))]
  const inner = (m: Mount) => `/m${dirs.indexOf(m.dir)}`
  const dav = await startWsgidav(Object.fromEntries(dirs.map((dir, i) => [`/m${i}`, dir])))

  const log: Logged[] = []
  const metas = new Map<string, Meta>()
  const versions = new Map<string, Version[]>()
  const uploads = new Map<string, Upload>()
  const tus = new Map<string, Tus>()
  const trash = new Map<string, Trashed>()
  const shares = new Map<string, any>()
  let nextId = 7
  let faults: { match: (r: Logged) => boolean; fault: Fault }[] = []
  const state = { tokens: new Set(['valid-token']), termination: false, expires: 24 * 3600_000 }

  const capabilities: any = {
    core: { 'webdav-root': 'remote.php/webdav' },
    dav: o.kind === 'ocis' ? { chunking: '' } : { chunking: '1.0', ...(!nextcloud && { reports: ['search-files'], trashbin: '1.0' }) },
    files: {
      bigfilechunking: true, versioning: true, undelete: true,
      ...(nextcloud && { version_deletion: true, version_labeling: true, locking: '1.0', 'api-feature-lock-type': true, chunked_upload: { max_size: 100 * MIB, max_parallel_count: 5 } }),
      ...(o.kind === 'owncloud' && { privateLinks: true }),
      ...(o.kind === 'ocis' && { tus_support: { version: '1.0.0', resumable: '1.0.0', extension: 'creation,creation-with-upload,checksum,expiration', max_chunk_size: 0, http_method_override: '' } }),
    },
    files_sharing: { api_enabled: true, public: { enabled: true, upload: true, password: { enforced: false } }, ...(o.kind === 'ocis' && { search_min_length: 3 }) },
    ...(o.kind === 'owncloud' && { checksums: { supportedTypes: ['SHA1'], preferredUploadType: 'SHA1' } }),
    ...(o.kind === 'ocis' && { checksums: { supportedTypes: ['sha1', 'md5', 'adler32'], preferredUploadType: 'sha1' }, spaces: { version: '1.0.0', enabled: true, projects: true, share_jail: true } }),
  }
  o.capabilities?.(capabilities)

  // ---- storage helpers
  const mountOf = (path: string) => mounts.find(m => path === m.url || path.startsWith(m.url + '/'))
  const local = (m: Mount, path: string) => join(m.dir, ...path.slice(m.url.length).split('/').filter(Boolean))
  const metaOf = (file: string): Meta => {
    let m = metas.get(file)
    if (!m) metas.set(file, m = { id: String(nextId++) })
    return m
  }
  const relocate = (from: string, to: string) => {
    for (const [file, meta] of [...metas]) if (file === from || file.startsWith(from + '\\') || file.startsWith(from + '/')) { metas.delete(file); metas.set(to + file.slice(from.length), meta) }
  }
  const idOf = (file: string) => {
    const { id } = metaOf(file)
    const space = mounts.find(m => m.space && (file === m.dir || file.startsWith(m.dir + '\\') || file.startsWith(m.dir + '/')))?.space
    return space ? `${space}!${id}` : id
  }
  const fileById = (id: string) => [...metas].find(([file]) => idOf(file) === id)?.[0]
  const statOf = (file: string) => fs.stat(file).catch(() => undefined)
  const seconds = (ms: number) => Math.floor(ms / 1000)
  const sizeOf = async (file: string): Promise<number> => {
    const s = await fs.stat(file)
    if (!s.isDirectory()) return s.size
    let sum = 0
    for (const name of await fs.readdir(file)) sum += await sizeOf(join(file, name))
    return sum
  }
  /** Keeps the current content as a version before it is replaced. */
  const keepVersion = async (file: string) => {
    const s = await statOf(file)
    if (!s?.isFile()) return
    const id = idOf(file)
    const copy = join(work, 'versions', randomUUID())
    await fs.copyFile(file, copy)
    versions.set(id, [...versions.get(id) ?? [], { id: String(seconds(s.mtimeMs)), file: copy, mtime: seconds(s.mtimeMs) }])
  }
  const fileHeaders = async (file: string): Promise<Record<string, string>> => {
    const s = await fs.stat(file)
    const etag = `"${createHash('md5').update(`${file}${s.mtimeMs}${s.size}`).digest('hex')}"`
    return { 'oc-fileid': o.kind === 'ocis' ? idOf(file) : metaOf(file).id.padStart(8, '0') + INSTANCE, 'oc-etag': etag, etag }
  }

  // ---- responses
  const send = (res: ServerResponse, status: number, body: string | Buffer = '', headers: Record<string, string | undefined> = {}) => {
    res.writeHead(status, { 'content-length': Buffer.byteLength(body), ...Object.fromEntries(Object.entries(headers).filter(([, v]) => v !== undefined)) } as http.OutgoingHttpHeaders)
    res.end(body)
  }
  const sabre = (res: ServerResponse, status: number, exception: string, message: string) => send(res, status,
    `<?xml version="1.0" encoding="utf-8"?>\n<d:error xmlns:d="DAV:" xmlns:s="http://sabredav.org/ns">\n  <s:exception>${exception}</s:exception>\n  <s:message>${escapeXml(message)}</s:message>\n</d:error>`,
    { 'content-type': 'application/xml; charset=utf-8' })
  const json = (res: ServerResponse, value: unknown, status = 200) => send(res, status, JSON.stringify(value), { 'content-type': 'application/json; charset=utf-8' })
  const ocs = (res: ServerResponse, statuscode: number, message: string, data: unknown = []) =>
    json(res, { ocs: { meta: { status: statuscode === 200 ? 'ok' : 'failure', statuscode, message }, data } }, statuscode === 997 ? 401 : statuscode >= 600 ? 500 : statuscode)
  const body = async (req: IncomingMessage) => { const parts: Buffer[] = []; for await (const c of req) parts.push(c as Buffer); return Buffer.concat(parts) }
  /** Multistatus with only the requested properties, the others as 404. */
  const multistatus = (res: ServerResponse, request: Buffer, items: { href: string; props: Record<string, string | undefined> }[]) => {
    const wanted = request.length ? child(parseXml(request), 'prop')!.children : [{ ns: 'DAV:', name: 'resourcetype' }]
    const prefix = (ns: string) => ns === 'DAV:' ? 'd' : ns === 'http://owncloud.org/ns' ? 'oc' : 'nc'
    const xml = items.map(({ href, props }) => {
      const names = wanted.map(w => `${prefix(w.ns)}:${w.name}`)
      const found = names.filter(n => props[n] !== undefined), missing = names.filter(n => props[n] === undefined)
      return `<d:response><d:href>${escapeXml(href)}</d:href><d:propstat><d:prop>${found.map(n => `<${n}>${props[n]}</${n}>`).join('')}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>` +
        (missing.length ? `<d:propstat><d:prop>${missing.map(n => `<${n}/>`).join('')}</d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat>` : '') + '</d:response>'
    }).join('')
    send(res, 207, `<?xml version="1.0"?>\n<d:multistatus xmlns:d="DAV:" xmlns:s="http://sabredav.org/ns" xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns">${xml}</d:multistatus>`, { 'content-type': 'application/xml; charset=utf-8' })
  }
  const httpDate = (secs: number) => new Date(secs * 1000).toUTCString()
  const encode = (path: string) => path.split('/').map(s => encodeURIComponent(s)).join('/')
  const collection = '<d:collection/>'
  const destinationOf = (req: IncomingMessage): string | undefined => {
    const d = req.headers.destination as string | undefined
    if (!d) return undefined
    const url = new URL(d)
    if (url.host !== req.headers.host) return undefined
    return decodeURIComponent(url.pathname).replace(/\/$/, '')
  }

  // ---- files, served by wsgidav
  const forward = (req: IncomingMessage, headers: http.IncomingHttpHeaders, content: Buffer | NodeJS.ReadableStream | undefined) => new Promise<IncomingMessage>((done, fail) => {
    const { authorization: _, ...rest } = headers
    const pathname = new URL(req.url!, origin()).pathname
    const mount = mountOf(decodeURIComponent(pathname).replace(/\/$/, ''))!
    const path = inner(mount) + pathname.split('/').slice(mount.url.split('/').length).map(p => '/' + p).join('')
    const upstream = http.request({ host: '127.0.0.1', port: dav.port, method: req.method, path, headers: rest, agent: false }, done)
    upstream.once('error', fail)
    if (content && !Buffer.isBuffer(content)) pipeline(content as NodeJS.ReadableStream, upstream).catch(fail)
    else upstream.end(content)
  })
  const vendorProps = async (file: string): Promise<Record<string, string | undefined>> => {
    const s = await fs.stat(file)
    const meta = metaOf(file)
    const folder = s.isDirectory()
    const readonly = basename(file).startsWith('readonly')
    return {
      'oc:fileid': idOf(file), 'oc:size': String(await sizeOf(file)),
      'oc:permissions': (nextcloud ? 'RG' : 'R') + (readonly ? '' : folder ? 'DNVCK' : 'DNVW'),
      'oc:checksums': meta.checksum && `<oc:checksum>${meta.checksum}</oc:checksum>`,
      'oc:privatelink': nextcloud ? undefined : `${origin()}/f/${encodeURIComponent(idOf(file))}`,
      'nc:creation_time': nextcloud ? String(meta.created ?? 0) : undefined,
    }
  }
  const listFiles = async (req: IncomingMessage, res: ServerResponse, base: Mount) => {
    const request = await body(req)
    const prop = request.length ? child(parseXml(request), 'prop') : undefined
    // Custom properties are only returned to requests that name them.
    const wanted = prop?.children ?? ['resourcetype', 'getlastmodified', 'getcontentlength', 'getetag'].map(name => ({ ns: 'DAV:', name }))
    const vendor = wanted.filter(p => /(owncloud|nextcloud)\.org\/ns$/.test(p.ns))
    const others = wanted.filter(p => !vendor.includes(p))
    const forwarded = Buffer.from(`<?xml version="1.0"?><propfind xmlns="DAV:"><prop>${others.map((p, i) => `<x${i}:${p.name} xmlns:x${i}="${p.ns}"/>`).join('')}</prop></propfind>`)
    const answer = await forward(req, { ...req.headers, 'content-length': String(forwarded.length) }, forwarded)
    const text = (await body(answer)).toString().replaceAll(`href>${inner(base)}`, `href>${encode(base.url)}`)
    if (answer.statusCode !== 207) return send(res, answer.statusCode!, text, { 'content-type': answer.headers['content-type'] })
    const parts = text.split(/(?=<\/[\w-]+:response>)/)
    const hrefs = childrenOf(parseXml(text), 'response').map(r => decodeURIComponent(child(r, 'href')!.text).replace(/\/$/, ''))
    let out = ''
    for (const [i, part] of parts.entries()) {
      const mount = i < hrefs.length ? mountOf(hrefs[i]!) : undefined
      const props = mount && vendor.length ? await vendorProps(local(mount, hrefs[i]!)) : undefined
      const created = mount ? new Date((metaOf(local(mount, hrefs[i]!)).created ?? 0) * 1000).toISOString() : ''
      const d = /<\/([\w-]+):response>/.exec(parts[i + 1] ?? '')?.[1]
      const name = (p: { ns: string; name: string }) => `${p.ns.includes('owncloud') ? 'oc' : 'nc'}:${p.name}`
      const block = (status: string, content: string) => content && `<${d}:propstat><${d}:prop xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns">${content}</${d}:prop><${d}:status>HTTP/1.1 ${status}</${d}:status></${d}:propstat>`
      out += (nextcloud ? part.replace(/(<[\w-]+:creationdate>)[^<]*/, `$1${created}`) : part) + (props && d ? block('200 OK', vendor.filter(p => props[name(p)] !== undefined).map(p => `<${name(p)}>${props[name(p)]}</${name(p)}>`).join(''))
        + block('404 Not Found', vendor.filter(p => props[name(p)] === undefined).map(p => `<${name(p)}/>`).join('')) : '')
    }
    send(res, 207, out, { 'content-type': 'application/xml; charset=utf-8' })
  }
  const putFile = async (req: IncomingMessage, res: ServerResponse, file: string) => {
    // PHP behind FastCGI would store an empty file, Infinite Scale answers like this.
    if (req.headers['content-length'] === undefined) return sabre(res, nextcloud ? 411 : 400, 'Sabre\\DAV\\Exception\\BadRequest', 'Content-Length is missing')
    if (metas.get(file)?.lockedBy && metas.get(file)!.lockedBy !== USER) return sabre(res, 423, 'Sabre\\DAV\\Exception\\Locked', `"${basename(file)}" is locked by another user`)
    const [, algorithm, expected] = /^(\w+):([0-9a-f]+)$/.exec(String(req.headers['oc-checksum'] ?? '')) ?? []
    if (req.headers['oc-checksum'] && !algorithm) return sabre(res, 400, 'Sabre\\DAV\\Exception\\BadRequest', 'Malformed checksum')
    if (algorithm && capabilities.checksums && !capabilities.checksums.supportedTypes.some((t: string) => t.toUpperCase() === algorithm)) return sabre(res, 400, 'Sabre\\DAV\\Exception\\BadRequest', 'Unsupported checksum')
    await keepVersion(file)
    const sum = createHash(HASHES[algorithm ?? ''] ?? 'sha1')
    const tee = new Transform({ transform(c, _e, cb) { sum.update(c); cb(null, c) } })
    const { 'oc-checksum': _, expect: __, ...headers } = req.headers
    const answer = await forward(req, headers, req.pipe(tee))
    const text = await body(answer)
    if (answer.statusCode! >= 300) return send(res, answer.statusCode!, text)
    const actual = sum.digest('hex')
    if (algorithm && !nextcloud && actual !== expected) {
      await fs.rm(file)
      return sabre(res, 400, 'Sabre\\DAV\\Exception\\BadRequest', 'The computed checksum does not match the one received from the client.')
    }
    const meta = metaOf(file)
    if (algorithm) meta.checksum = `${algorithm}:${expected}`
    else delete meta.checksum
    if (nextcloud && req.headers['x-oc-ctime']) meta.created = Number(req.headers['x-oc-ctime'])
    const hash = String(req.headers['x-hash'] ?? '')
    send(res, answer.statusCode!, '', { ...await fileHeaders(file), ...(req.headers['x-oc-mtime'] && { 'x-oc-mtime': 'accepted' }), ...(nextcloud && hash && hash.toUpperCase() === algorithm && { [`x-hash-${hash}`]: actual }) })
  }
  const serveFiles = async (req: IncomingMessage, res: ServerResponse, path: string, mount: Mount) => {
    const file = local(mount, path)
    const { method } = req
    if (method === 'PROPFIND') return listFiles(req, res, mount)
    // wsgidav does not answer this for nested mounts; the values are those of SabreDAV and of Infinite Scale.
    if (method === 'OPTIONS') return send(res, o.kind === 'ocis' ? 204 : 200, '', { dav: o.kind === 'ocis' ? '1, 2' : '1, 2, 3, extended-mkcol', allow: 'OPTIONS, GET, HEAD, POST, DELETE, PROPFIND, PUT, PROPPATCH, COPY, MOVE, REPORT, LOCK, UNLOCK' })
    if (method === 'PUT') return putFile(req, res, file)
    if (method === 'POST' && o.kind === 'ocis') return createTus(req, res, mount, file)
    if (nextcloud && (method === 'LOCK' || method === 'UNLOCK')) return userLock(req, res, file)
    if (method === 'DELETE') {
      if (!await statOf(file)) return sabre(res, 404, 'Sabre\\DAV\\Exception\\NotFound', `File with name ${path} could not be located`)
      if (basename(file).startsWith('readonly')) return sabre(res, 403, 'Sabre\\DAV\\Exception\\Forbidden', 'Not allowed to delete')
      const key = o.kind === 'ocis' ? randomUUID() : nextcloud ? `${basename(file)}.d${seconds(Date.now())}` : String(nextId++)
      const id = idOf(file)
      const stored = join(work, 'trash', randomUUID())
      await fs.rename(file, stored)
      relocate(file, stored)
      trash.set(key, { key, mount, original: path.slice(mount.url.length + 1), file: stored, time: seconds(Date.now()), id })
      return send(res, 204)
    }
    if (method === 'PROPPATCH' && !(await statOf(file))) return sabre(res, 404, 'Sabre\\DAV\\Exception\\NotFound', 'File not found')
    const content = await body(req)
    if (method === 'PROPPATCH') {
      const set = child(child(parseXml(content), 'set'), 'prop')?.children ?? []
      const time = set.find(p => p.ns === 'DAV:' && p.name === 'lastmodified')
      if (time && o.kind !== 'ocis') {
        if (!/^\d+$/.test(time.text)) return sabre(res, 500, 'InvalidArgumentException', 'X-OC-MTime header must be an integer (unix timestamp).')
        await fs.utimes(file, Number(time.text), Number(time.text))
        const created = set.find(p => p.name === 'creation_time')
        if (created) metaOf(file).created = Number(created.text)
        const props = `<d:lastmodified/>${created ? '<nc:creation_time xmlns:nc="http://nextcloud.org/ns"/>' : ''}`
        return send(res, 207, `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>${req.url}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`, { 'content-type': 'application/xml; charset=utf-8' })
      }
    }
    const destination = method === 'MOVE' || method === 'COPY' ? destinationOf(req) : undefined
    const targetMount = destination === undefined ? undefined : mountOf(destination)
    if ((method === 'MOVE' || method === 'COPY') && !targetMount) return sabre(res, 403, 'Sabre\\DAV\\Exception\\Forbidden', 'Destination is outside of the served collections')
    const answer = await forward(req, { ...req.headers, ...(targetMount && { destination: `http://127.0.0.1:${dav.port}${inner(targetMount)}${encode(destination!.slice(targetMount.url.length))}`, host: `127.0.0.1:${dav.port}` }) }, content)
    if (method === 'MOVE' && answer.statusCode! < 300) relocate(file, local(targetMount!, destination!))
    res.writeHead(answer.statusCode!, answer.headers)
    await pipeline(answer, res)
  }

  // ---- files_lock
  const userLock = async (req: IncomingMessage, res: ServerResponse, file: string) => {
    if (!capabilities.files.locking) return sabre(res, 501, 'Sabre\\DAV\\Exception\\NotImplemented', 'Locking is not available')
    if (req.headers['x-user-lock'] !== '1') return sabre(res, 400, 'Sabre\\DAV\\Exception\\BadRequest', 'Only user locks are supported here')
    if (!await statOf(file)) return sabre(res, 404, 'Sabre\\DAV\\Exception\\NotFound', 'File not found')
    const meta = metaOf(file)
    const answer = (status: number) => send(res, status, `<?xml version="1.0"?><d:prop xmlns:d="DAV:" xmlns:nc="http://nextcloud.org/ns"><nc:lock>${meta.lockedBy ? 1 : ''}</nc:lock><nc:lock-owner-type>0</nc:lock-owner-type><nc:lock-owner>${meta.lockedBy ?? ''}</nc:lock-owner><nc:lock-owner-displayname>${meta.lockedBy ?? ''}</nc:lock-owner-displayname><nc:lock-token>${meta.lockedBy ? 'files_lock/' + meta.id : ''}</nc:lock-token></d:prop>`, { 'content-type': 'application/xml; charset=utf-8' })
    if (req.method === 'LOCK') {
      if (meta.lockedBy && meta.lockedBy !== USER) return answer(423)
      meta.lockedBy = USER
      return answer(200)
    }
    if (!meta.lockedBy) return answer(412)
    if (meta.lockedBy !== USER) return answer(423)
    delete meta.lockedBy
    answer(200)
  }

  // ---- chunked upload
  const serveUploads = async (req: IncomingMessage, res: ServerResponse, rest: string[]) => {
    const [id, name] = rest
    const bad = (message: string) => sabre(res, 400, 'Sabre\\DAV\\Exception\\BadRequest', message)
    const prefix = `${base}/remote.php/dav/uploads/${USER}/`
    if (req.method === 'PROPFIND') {
      const request = await body(req)
      if (!['0', '1'].includes(String(req.headers.depth))) return bad('Depth')
      if (!id) return multistatus(res, request, [{ href: encode(prefix), props: { 'd:resourcetype': collection } }, ...[...uploads].map(([k, u]) => ({ href: encode(prefix + k + '/'), props: { 'd:resourcetype': collection, 'd:getlastmodified': httpDate(seconds(u.modified)) } }))])
      const upload = uploads.get(id)
      if (!upload) return sabre(res, 404, 'Sabre\\DAV\\Exception\\NotFound', `File not found: ${id}`)
      if (req.headers.depth === '0') return multistatus(res, request, [{ href: encode(`${prefix}${id}/`), props: { 'd:resourcetype': collection } }])
      const total = [...upload.parts.values()].reduce((n, p) => n + p.size, 0)
      return multistatus(res, request, [
        { href: encode(`${prefix}${id}/`), props: { 'd:resourcetype': collection } }, { href: encode(`${prefix}${id}/.file`), props: { 'd:resourcetype': '', 'd:getcontentlength': String(total) } },
        ...[...upload.parts].map(([n, p]) => ({ href: encode(`${prefix}${id}/${String(n).padStart(5, '0')}`), props: { 'd:resourcetype': '', 'd:getcontentlength': String(p.size) } })),
      ])
    }
    const destination = destinationOf(req)
    if (req.method === 'MKCOL') {
      if (!id || name) return bad('Upload folders cannot be nested')
      if (uploads.has(id)) return sabre(res, 405, 'Sabre\\DAV\\Exception\\MethodNotAllowed', 'The resource you tried to create already exists')
      if (!destination || !mountOf(destination)) return bad('Destination header is missing')
      uploads.set(id, { destination, parts: new Map(), modified: Date.now() })
      return send(res, 201)
    }
    const upload = uploads.get(id ?? '')
    if (!upload) return sabre(res, 404, 'Sabre\\DAV\\Exception\\NotFound', `File not found: ${id}`)
    if (req.method === 'DELETE' && !name) { uploads.delete(id!); return send(res, 204) }
    if (destination !== upload.destination) return bad('Destination differs from the one the upload was created with')
    if (req.method === 'PUT') {
      if (!/^\d+$/.test(name ?? '') || Number(name) < 1 || Number(name) > 10_000) return bad('Invalid chunk name, must be numeric between 1 and 10000')
      if (req.headers['content-length'] === undefined) return sabre(res, 411, 'Sabre\\DAV\\Exception\\BadRequest', 'Content-Length is missing')
      const max = capabilities.files.chunked_upload?.max_size
      if (max && Number(req.headers['content-length']) > max) return sabre(res, 413, 'OCA\\DAV\\Connector\\Sabre\\Exception\\EntityTooLarge', 'The chunk is too large')
      const total = req.headers['oc-total-length'] as string | undefined
      if (total !== undefined && !/^\d+$/.test(total)) return bad('OC-Total-Length')
      if (Number(total) > 2 ** 40) return sabre(res, 507, 'Sabre\\DAV\\Exception\\InsufficientStorage', 'Insufficient space')
      const file = join(work, 'uploads', randomUUID())
      await pipeline(req, createWriteStream(file))
      upload.parts.set(Number(name), { file, size: (await fs.stat(file)).size })
      upload.modified = Date.now()
      const hash = String(req.headers['x-hash'] ?? '')
      return send(res, 201, '', { ...(nextcloud && hash && { [`x-hash-${hash}`]: createHash(hash).update(await fs.readFile(file)).digest('hex') }) })
    }
    if (req.method !== 'MOVE' || name !== '.file') return sabre(res, 405, 'Sabre\\DAV\\Exception\\MethodNotAllowed', 'Intermediate uploads must be finalized using MOVE')
    const parts = [...upload.parts].sort(([a], [b]) => a - b).map(([, p]) => p)
    if (parts.slice(0, -1).some(p => p.size < 5 * MIB || p.size > 5 * 1024 * MIB)) return bad('Your proposed upload is smaller than the minimum allowed size')
    const size = parts.reduce((n, p) => n + p.size, 0)
    const total = req.headers['oc-total-length']
    if (total !== undefined && total !== String(size)) return bad(`Chunks on server do not sum up to ${total} but to ${size} bytes`)
    const file = local(mountOf(destination)!, destination)
    if (!await statOf(dirname(file))) return sabre(res, 409, 'Sabre\\DAV\\Exception\\Conflict', 'The destination node is not found')
    const existed = await statOf(file) !== undefined
    await keepVersion(file)
    const joined = join(work, 'uploads', randomUUID())
    await fs.writeFile(joined, '')
    for (const p of parts) await pipeline(createReadStream(p.file), createWriteStream(joined, { flags: 'a' }))
    await fs.rename(joined, file)
    if (req.headers['x-oc-mtime']) await fs.utimes(file, Number(req.headers['x-oc-mtime']), Number(req.headers['x-oc-mtime']))
    if (req.headers['oc-checksum']) metaOf(file).checksum = String(req.headers['oc-checksum'])
    if (req.headers['x-oc-ctime']) metaOf(file).created = Number(req.headers['x-oc-ctime'])
    uploads.delete(id!)
    send(res, existed ? 204 : 201, '', await fileHeaders(file))
  }

  // ---- TUS 1.0
  const TUS = { 'tus-resumable': '1.0.0', 'tus-extension': 'creation,creation-with-upload,checksum,expiration' }
  const createTus = async (req: IncomingMessage, res: ServerResponse, mount: Mount, folder: string) => {
    const metadata = Object.fromEntries(String(req.headers['upload-metadata'] ?? '').split(',').filter(Boolean).map(kv => { const [k, v] = kv.trim().split(' '); return [k!, Buffer.from(v ?? '', 'base64').toString()] }))
    const length = req.headers['upload-length'] as string | undefined
    if (req.headers['tus-resumable'] !== '1.0.0' || !/^\d+$/.test(length ?? '') || !metadata.filename || /[\\/]/.test(metadata.filename)) return send(res, 412, '', TUS)
    if (!(await statOf(folder))?.isDirectory()) return send(res, 412, '', TUS)
    if (metadata.checksum && !/^(sha1|md5|adler32) [0-9a-f]+$/.test(metadata.checksum)) return send(res, 400, 'unsupported checksum algorithm', TUS)
    if (metadata.mtime && !/^\d+(\.\d+)?$/.test(metadata.mtime)) return send(res, 400, '', TUS)
    const token = randomUUID()
    const file = join(work, 'uploads', token)
    await fs.writeFile(file, '')
    tus.set(token, { space: mount, target: join(folder, metadata.filename), length: Number(length), offset: 0, file, metadata })
    send(res, 201, '', { ...TUS, location: `${origin()}/data/${token}`, 'upload-expires': new Date(Date.now() + state.expires).toUTCString() })
  }
  const serveTus = async (req: IncomingMessage, res: ServerResponse, token: string) => {
    const upload = tus.get(token)
    const method = req.headers['x-http-method-override'] ?? req.method
    if (req.headers['tus-resumable'] !== '1.0.0') return send(res, 412, '', { 'tus-version': '1.0.0' })
    if (!upload) return send(res, 404, '', TUS)
    const headers = () => ({ ...TUS, 'upload-offset': String(upload.offset), 'upload-expires': new Date(Date.now() + state.expires).toUTCString() })
    if (method === 'HEAD') return send(res, 200, '', { ...headers(), 'upload-length': String(upload.length), 'cache-control': 'no-store' })
    if (method === 'DELETE') { if (!state.termination) return send(res, 405, '', TUS); tus.delete(token); return send(res, 204, '', TUS) }
    if (method !== 'PATCH') return send(res, 405, '', TUS)
    if (req.headers['content-type'] !== 'application/offset+octet-stream') return send(res, 415, '', TUS)
    if (req.headers['upload-offset'] !== String(upload.offset)) return send(res, 409, '', TUS)
    const [algorithm, expected] = String(req.headers['upload-checksum'] ?? '').split(' ')
    const sum = createHash(algorithm || 'sha1')
    const start = upload.offset
    const out = await fs.open(upload.file, 'a')
    try {
      // What arrived before a connection broke stays usable.
      for await (const chunk of req) { sum.update(chunk as Buffer); await out.write(chunk as Buffer); upload.offset += (chunk as Buffer).length }
    } catch { return } finally { await out.close() }
    if (algorithm && sum.digest('base64') !== expected) { await fs.truncate(upload.file, start); upload.offset = start; return send(res, 460, '', TUS) }
    if (upload.offset < upload.length) return send(res, 204, '', headers())
    tus.delete(token)
    const [type, hash] = (upload.metadata.checksum ?? '').split(' ')
    if (type && createHash(type).update(await fs.readFile(upload.file)).digest('hex') !== hash) return send(res, 460, '', TUS)
    await keepVersion(upload.target)
    await fs.rename(upload.file, upload.target)
    const { mtime } = upload.metadata
    if (mtime) await fs.utimes(upload.target, Number(mtime), Number(mtime))
    if (type) metaOf(upload.target).checksum = `${type.toUpperCase()}:${hash}`
    send(res, 204, '', { ...headers(), ...await fileHeaders(upload.target) })
  }

  // ---- versions
  const listVersions = async (req: IncomingMessage, res: ServerResponse, id: string, href: string) => {
    const request = await body(req)
    const file = fileById(id)
    if (!file || !await statOf(file)) return sabre(res, 404, 'Sabre\\DAV\\Exception\\NotFound', 'Not found')
    if (req.headers.depth !== '1') return sabre(res, 400, 'Sabre\\DAV\\Exception\\BadRequest', 'Depth')
    const s = await fs.stat(file)
    const all = [...(nextcloud ? [{ id: String(seconds(s.mtimeMs)), file, mtime: seconds(s.mtimeMs) }] : []), ...versions.get(id) ?? []]
    const entries = await Promise.all(all.map(async v => ({ href: encode(`${href}/${v.id}`), props: { 'd:resourcetype': '', 'd:getlastmodified': httpDate(v.mtime), 'd:getcontentlength': String((await fs.stat(v.file)).size) } })))
    multistatus(res, request, [{ href: encode(href + '/'), props: { 'd:resourcetype': collection } }, ...entries])
  }
  const serveVersion = async (req: IncomingMessage, res: ServerResponse, id: string, key: string) => {
    const version = versions.get(id)?.find(v => v.id === key)
    const file = fileById(id)
    if (!version || !file) return sabre(res, 404, 'Sabre\\DAV\\Exception\\NotFound', 'Not found')
    const drop = () => versions.set(id, versions.get(id)!.filter(v => v !== version))
    const destination = destinationOf(req)
    const restores = nextcloud ? req.method === 'MOVE' && destination?.startsWith(`${base}/remote.php/dav/versions/${USER}/restore/`) : req.method === 'COPY' && destination !== undefined && mountOf(destination) && local(mountOf(destination)!, destination) === file
    if (restores) {
      drop()
      await keepVersion(file)
      await fs.copyFile(version.file, file)
      return send(res, 204)
    }
    if (req.method === 'DELETE' && nextcloud && capabilities.files.version_deletion) { drop(); return send(res, 204) }
    if (req.method !== 'GET') return sabre(res, 403, 'Sabre\\DAV\\Exception\\Forbidden', 'Permission denied')
    res.writeHead(200, { 'content-length': (await fs.stat(version.file)).size })
    await pipeline(createReadStream(version.file), res)
  }

  // ---- trash
  const serveTrash = async (req: IncomingMessage, res: ServerResponse, root: string, key: string | undefined, inside: (t: Trashed) => boolean) => {
    if (req.method === 'PROPFIND' && !key) {
      const request = await body(req)
      const ns = nextcloud ? 'nc' : 'oc'
      const entries = await Promise.all([...trash.values()].filter(inside).map(async t => {
        const s = await fs.stat(t.file)
        return {
          href: encode(`${root}/${t.key}`) + (s.isDirectory() ? '/' : ''),
          props: {
            'd:resourcetype': s.isDirectory() ? collection : '', ...(!s.isDirectory() && { 'd:getcontentlength': String(s.size) }), 'oc:size': String(await sizeOf(t.file)),
            [`${ns}:trashbin-original-location`]: escapeXml(t.original), ...(o.kind !== 'ocis' && { 'oc:fileid': t.id, 'd:getlastmodified': httpDate(t.time) }),
          },
        }
      }))
      return multistatus(res, request, [{ href: encode(root + '/'), props: { 'd:resourcetype': collection } }, ...entries])
    }
    const entry = trash.get(key ?? '')
    if (!entry || !inside(entry)) return sabre(res, 404, 'Sabre\\DAV\\Exception\\NotFound', 'Not found')
    if (req.method === 'PROPFIND') return multistatus(res, await body(req), [{ href: encode(`${root}/${key}`), props: { 'd:resourcetype': '' } }])
    if (req.method === 'DELETE') { trash.delete(entry.key); return send(res, 204) }
    if (req.method === 'GET' && o.kind !== 'ocis') {
      res.writeHead(200, { 'content-length': (await fs.stat(entry.file)).size })
      return pipeline(createReadStream(entry.file), res)
    }
    const destination = destinationOf(req)
    if (req.method !== 'MOVE' || !destination) return sabre(res, 501, 'Sabre\\DAV\\Exception\\NotImplemented', 'Not implemented')
    if (nextcloud && !destination.startsWith(`${base}/remote.php/dav/trashbin/${USER}/restore/`)) return sabre(res, 403, 'Sabre\\DAV\\Exception\\Forbidden', 'Only the restore folder is allowed')
    const target = nextcloud ? join(entry.mount.dir, entry.original) : local(mountOf(destination)!, destination)
    if (nextcloud && await statOf(target)) {
      const free = target.replace(/(\.[^.\\/]*)?$/, ' (restored)$1')
      await fs.rename(entry.file, free)
      trash.delete(entry.key)
      return send(res, 201)
    }
    if (await statOf(target)) return sabre(res, 412, 'Sabre\\DAV\\Exception\\PreconditionFailed', 'The destination node already exists, and the overwrite header is set to false')
    await fs.rename(entry.file, target)
    relocate(entry.file, target)
    trash.delete(entry.key)
    send(res, 201)
  }

  // ---- OCS
  const serveOcs = async (req: IncomingMessage, res: ServerResponse, url: URL, path: string) => {
    if (req.headers['ocs-apirequest'] !== 'true') return ocs(res, 997, 'CSRF check failed')
    if (url.searchParams.get('format') !== 'json') return send(res, 200, '<?xml version="1.0"?><ocs/>', { 'content-type': 'text/xml' })
    if (path === 'cloud/user') return ocs(res, 200, 'OK', { id: USER, enabled: true, 'display-name': 'Alice Smith', email: LOGIN })
    if (path === 'cloud/capabilities') return ocs(res, 200, 'OK', { version: { major: 31, string: '31.0.2' }, capabilities })
    if (path === 'apps/files_sharing/api/v1/sharees') {
      if (o.kind === 'ocis' && !url.searchParams.get('search')) return ocs(res, 400, 'search must not be empty')
      if (!['file', 'folder'].includes(url.searchParams.get('itemType') ?? '')) return ocs(res, 400, 'Missing itemType')
      const term = (url.searchParams.get('search') ?? '').toLowerCase()
      const known = {
        users: [{ label: 'Bob Brown', shareWithDisplayNameUnique: 'bob@example.net', value: { shareType: 0, shareWith: 'bob' } }],
        groups: [{ label: 'Staff', value: { shareType: 1, shareWith: 'staff' } }], emails: [{ label: 'carol@example.org', value: { shareType: 4, shareWith: 'carol@example.org' } }],
      }
      // Complete names and addresses are listed apart from those that only contain the term.
      const pick = (exact: boolean) => Object.fromEntries(Object.entries(known).map(([kind, list]) => [kind, list.filter(e => {
        const texts = [e.label, e.value.shareWith, 'shareWithDisplayNameUnique' in e ? String(e.shareWithDisplayNameUnique) : ''].map(t => t.toLowerCase())
        return texts.includes(term) === exact && texts.some(t => t.includes(term))
      })]))
      return ocs(res, 200, 'OK', { exact: { ...pick(term !== ''), ...(term === '' && { users: [], groups: [], emails: [] }) }, lookupEnabled: false, ...(term === '' ? known : pick(false)) })
    }
    const id = /^apps\/files_sharing\/api\/v1\/shares(?:\/(\d+))?$/.exec(path)
    if (!id) return ocs(res, 998, 'Invalid query, please check the syntax.')
    const form = new URLSearchParams((await body(req)).toString())
    if (req.method === 'POST' && !id[1]) {
      const type = Number(form.get('shareType') ?? -1)
      const mount = o.kind === 'ocis' ? undefined : mounts[0]!
      const file = mount ? form.has('path') ? local(mount, mount.url + form.get('path')) : undefined : fileById(form.get('space') ?? '')
      if (!file || !await statOf(file)) return ocs(res, 404, 'Wrong path, file/folder does not exist')
      const folder = (await fs.stat(file)).isDirectory()
      const password = form.get('password') ?? ''
      if (capabilities.files_sharing.public.password.enforced && type === 3 && !password) return ocs(res, 403, 'Passwords are enforced for link and mail shares')
      if (password && password.length < 8) return ocs(res, 400, 'Password needs to be at least 8 characters long')
      if (type !== 3 && !form.get('shareWith')) return ocs(res, 404, 'Please specify a valid account to share with')
      if (form.has('expireDate') && !/^\d{4}-\d\d-\d\d$/.test(form.get('expireDate')!)) return ocs(res, 404, 'Invalid date. Format must be YYYY-MM-DD')
      const requested = Number(form.get('permissions'))
      if (type === 3 && !folder && (requested & 4)) return ocs(res, 400, 'Public upload is only possible for publicly shared folders')
      const number = String(shares.size + 1)
      const token = type === 3 || type === 4 ? 'tok' + number : null
      const share = {
        id: number, share_type: type, share_with: form.get('shareWith'), permissions: type === 3 && o.ignoresLinkPermissions ? 1 : requested, password: password || null, path: form.get('path'), token,
        expiration: form.has('expireDate') ? `${form.get('expireDate')} 23:59:59` : null, ...(type === 3 && { url: `${origin()}${base}/index.php/s/${token}` }), send_mail: form.get('sendMail'),
      }
      shares.set(number, share)
      return ocs(res, 200, 'OK', share)
    }
    const share = shares.get(id[1] ?? '')
    if (!share) return ocs(res, 404, 'Wrong share ID, share does not exist')
    if (req.method === 'PUT') { if (!capabilities.files_sharing.public.upload) return ocs(res, 403, 'Public upload disabled by the administrator'); share.permissions = Number(form.get('permissions')); return ocs(res, 200, 'OK', share) }
    if (req.method === 'DELETE') { shares.delete(share.id); return ocs(res, 200, 'OK') }
    return ocs(res, 200, 'OK', [share])
  }

  const drives = () => ({
    value: [
      { id: PERSONAL, name: 'Alice Smith', driveType: 'personal', quota: { used: 100, remaining: 900, total: 1000 }, root: { webDavUrl: `https://public.example.net/dav/spaces/${PERSONAL}` } },
      { id: PROJECT, name: 'Marketing', driveType: 'project', root: { webDavUrl: `https://public.example.net/dav/spaces/${PROJECT}` } },
      { id: 'storage-users-1$zzzz', name: 'Marketing', driveType: 'project', root: { webDavUrl: 'https://public.example.net/dav/spaces/storage-users-1$zzzz' } },
      { id: SHARED, name: 'Shares', driveType: 'virtual', root: { webDavUrl: `https://public.example.net/dav/spaces/${SHARED}` } },
    ],
  })

  // ---- identity provider: public native client, any loopback port, PKCE required
  const codes = new Map<string, { challenge: string; redirect: string }>()
  const authorizeClient = (res: ServerResponse, q: URLSearchParams) => {
    const redirect = q.get('redirect_uri') ?? ''
    if (q.get('client_id') !== CLIENT || !/^http:\/\/127\.0\.0\.1:\d+\/$/.test(redirect)) return send(res, 400, 'unknown client or redirect URI')
    const answer = new URL(redirect)
    answer.searchParams.set('state', q.get('state') ?? '')
    if (q.get('response_type') !== 'code' || q.get('code_challenge_method') !== 'S256' || q.get('prompt') !== 'consent' || !q.get('scope')?.split(' ').includes('openid')) answer.searchParams.set('error', 'invalid_request')
    else { const code = randomUUID(); codes.set(code, { challenge: q.get('code_challenge')!, redirect }); answer.searchParams.set('code', code) }
    send(res, 302, '', { location: answer.href })
  }
  const issueToken = (res: ServerResponse, q: URLSearchParams) => {
    const code = codes.get(q.get('code') ?? '')
    codes.delete(q.get('code') ?? '')
    if (q.get('client_id') !== CLIENT) return json(res, { error: 'invalid_client' }, 401)
    const proven = q.get('grant_type') === 'authorization_code' && code?.redirect === q.get('redirect_uri') && createHash('sha256').update(q.get('code_verifier') ?? '').digest('base64url') === code?.challenge
    if (!proven && !(q.get('grant_type') === 'refresh_token' && q.get('refresh_token') === 'refresh-me')) return json(res, { error: 'invalid_grant' }, 400)
    const token = `access-${randomUUID()}`
    state.tokens.add(token)
    json(res, { access_token: token, token_type: 'Bearer', expires_in: 3600, refresh_token: 'refresh-me' })
  }

  const authorized = (req: IncomingMessage): boolean => {
    const [scheme, value = ''] = (req.headers.authorization ?? '').split(' ')
    if (scheme === 'Bearer') return state.tokens.has(value)
    const [user, ...password] = Buffer.from(value, 'base64').toString('utf8').split(':')
    return scheme === 'Basic' && !o.openid && (user === LOGIN || user === USER) && password.join(':') === PASSWORD
  }

  const route = async (req: IncomingMessage, res: ServerResponse, entry: Logged) => {
    const url = new URL(req.url!, origin())
    const path = decodeURIComponent(url.pathname).replace(/(?<=.)\/$/, '')
    if (path === `${base}/status.php`) return json(res, { installed: true, maintenance: false, version: '31.0.2.1', versionstring: '31.0.2', productname: { nextcloud: 'Nextcloud', owncloud: 'ownCloud', ocis: 'Infinite Scale' }[o.kind] })
    if (path === '/.well-known/webfinger' && o.openid) return json(res, { subject: url.searchParams.get('resource'), links: [{ rel: 'http://openid.net/specs/connect/1.0/issuer', href: `${origin()}/idp/` }] })
    if (path === '/idp/.well-known/openid-configuration' && o.openid) return json(res, { issuer: `${origin()}/idp`, authorization_endpoint: `${origin()}/idp/authorize`, token_endpoint: `${origin()}/idp/token`, scopes_supported: ['openid', 'profile', 'offline_access'] })
    if (path === '/idp/authorize' && o.openid) return authorizeClient(res, url.searchParams)
    if (path === '/idp/token' && o.openid) return issueToken(res, new URLSearchParams((await body(req)).toString()))
    if (path.startsWith('/data/')) return serveTus(req, res, path.slice(6))
    if (!path.startsWith(`${base}/remote.php`) && !path.startsWith(`${base}/ocs/`) && !path.startsWith('/graph/') && !path.startsWith('/dav/')) return send(res, 404, '<html>Not found</html>', { 'content-type': 'text/html' })
    if (!authorized(req)) {
      req.resume()
      return send(res, 401, '<?xml version="1.0"?><d:error xmlns:d="DAV:" xmlns:s="http://sabredav.org/ns"><s:exception>Sabre\\DAV\\Exception\\NotAuthenticated</s:exception><s:message>Cannot authenticate over ajax calls</s:message></d:error>',
        { 'www-authenticate': o.openid ? 'Bearer realm="cloud"' : 'Basic realm="Nextcloud", charset="UTF-8"' })
    }
    const api = `${base}/ocs/v2.php/`
    if (path.startsWith(api)) return serveOcs(req, res, url, path.slice(api.length))
    if (path === '/graph/v1.0/me/drives' && o.kind === 'ocis') return json(res, drives())
    const mount = mountOf(path)
    if (mount) return serveFiles(req, res, path, mount)
    const d = `${base}/remote.php/dav/`
    const rest = path.startsWith(d) ? path.slice(d.length).split('/') : []
    if (rest[0] === 'uploads' && rest[1] === USER && o.kind !== 'ocis') return serveUploads(req, res, rest.slice(2))
    if (nextcloud && rest[0] === 'versions' && rest[1] === USER && rest[2] === 'versions') {
      return rest.length === 4 && req.method === 'PROPFIND' ? listVersions(req, res, rest[3]!, `${d}versions/${USER}/versions/${rest[3]}`) : serveVersion(req, res, rest[3]!, rest[4]!)
    }
    if (!nextcloud && rest[0] === 'meta' && rest[2] === 'v') return rest.length === 3 && req.method === 'PROPFIND' ? listVersions(req, res, rest[1]!, `${d}meta/${rest[1]}/v`) : serveVersion(req, res, rest[1]!, rest[3]!)
    if (nextcloud && rest[0] === 'trashbin' && rest[1] === USER && rest[2] === 'trash') return serveTrash(req, res, `${d}trashbin/${USER}/trash`, rest[3], () => true)
    if (o.kind === 'owncloud' && rest[0] === 'trash-bin' && rest[1] === USER) return serveTrash(req, res, `${d}trash-bin/${USER}`, rest[2], () => true)
    const space = /^\/dav\/spaces\/trash-bin\/([^/]+)(?:\/([^/]+))?$/.exec(path)
    if (space && o.kind === 'ocis') return serveTrash(req, res, `/dav/spaces/trash-bin/${space[1]}`, space[2], t => t.mount.space === space[1])
    entry.status = 404
    req.resume()
    sabre(res, 404, 'Sabre\\DAV\\Exception\\NotFound', `File not found: ${path}`)
  }

  const handler = (req: IncomingMessage, res: ServerResponse) => {
    const entry: Logged = { method: req.method!, path: decodeURIComponent(req.url!.split('?')[0]!), headers: req.headers }
    log.push(entry)
    res.once('finish', () => { entry.status = res.statusCode })
    const i = faults.findIndex(f => f.match(entry))
    const fault = i < 0 ? undefined : faults.splice(i, 1)[0]!.fault
    const fail = (e: unknown) => { if (!res.headersSent && !res.destroyed) send(res, 500, String((e as Error)?.stack ?? e)); else res.destroy() }
    if (fault && 'status' in fault) { req.resume(); return send(res, fault.status, fault.body, fault.headers) }
    if (fault && 'dropAfter' in fault) {
      // The connection breaks after some bytes, without any answer.
      let seen = 0
      const cut = new Transform({
        transform(c: Buffer, _e, cb) {
          const rest = fault.dropAfter - seen
          seen += c.length
          if (seen < fault.dropAfter) return cb(null, c)
          this.push(c.subarray(0, rest))
          setTimeout(() => { req.socket.destroy(); this.destroy(new Error('connection lost')) }, 50)
        },
      })
      const partial = Object.assign(req.pipe(cut), { headers: req.headers, method: req.method, url: req.url, socket: req.socket })
      return void route(partial as unknown as IncomingMessage, res, entry).catch(fail)
    }
    // The work is done, but the answer comes from a proxy that lost patience.
    if (fault) { const end = res.end.bind(res); res.writeHead = ((..._: unknown[]) => res) as never; res.end = (() => { delete (res as any).writeHead; res.statusCode = 504; return end() }) as never }
    route(req, res, entry).catch(fail)
  }
  const server = o.tls ? https.createServer(o.tls, handler) : http.createServer(handler)
  server.on('checkContinue', (req, res) => { res.writeContinue(); handler(req, res) })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const { port } = server.address() as AddressInfo
  function origin() { return `${o.tls ? 'https' : 'http'}://127.0.0.1:${port}` }

  return {
    port, files, log, shares, trash, uploads, tus, versions, state, capabilities, metaOf, project: join(work, 'project'), shared: join(work, 'shares'),
    origin: origin(),
    /** Requests since the last call. */
    take(): Logged[] { return log.splice(0) },
    /** Applies a fault to the next matching request. */
    fault(match: (r: Logged) => boolean, fault: Fault) { faults.push({ match, fault }) },
    clearFaults() { faults = [] },
    async close() {
      server.closeAllConnections()
      await new Promise(r => server.close(r))
      await dav.stop()
      await fs.rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    },
  }
}
export type Cloud = Awaited<ReturnType<typeof startCloud>>
