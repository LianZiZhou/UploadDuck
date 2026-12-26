import type { Readable } from 'node:stream'
import type { MkdirOptions, PathRef, ReadOptions, RemoteItem, WriteOptions, WriteResult } from '../../core/contracts/index.ts'
import { BackendError, isCanceled } from '../../core/errors.ts'
import { basename, dirname, isFolder, isRoot, makeItem } from '../../core/util/paths.ts'
import { emptyStream } from '../../core/util/streams.ts'
import { compareChecksum } from './checksum.ts'
import { RestartError } from './connection.ts'
import type { FtpConnection, Transfer } from './connection.ts'
import { findInParent, listDirectory } from './list.ts'
import { parseFacts } from './listing/mlsx.ts'
import { formatTimestamp, parseTimestamp } from './listing/time.ts'
import { isPositive, isUnsupported, replyBody, replyError } from './reply.ts'
import type { Argument } from './names.ts'
import type { Reply } from './reply.ts'
import { downloadStream, upload } from './streams.ts'

export async function stat(c: FtpConnection, ref: PathRef): Promise<RemoteItem> {
  const { path } = ref
  if (isRoot(path)) return makeItem('/', 'directory')
  if (c.capabilities.has('MLST') && c.context.options.getBoolean('ftp.command.mlsd', true)) {
    const reply = await c.command('MLST', c.path(ref))
    if (isPositive(reply)) {
      const entry = replyBody(reply).map(l => parseFacts(l.trimStart())).find(e => e !== undefined)
      if (entry) return makeItem(path, entry.type, entry.attributes, entry.linkTarget === undefined ? {} : { linkTarget: entry.linkTarget })
    } else if (reply.code === 550) {
      throw replyError(reply, { path, unavailable: 'not-found' })
    }
  }
  let failure: BackendError | undefined
  try {
    const item = await findInParent(c, path)
    if (item) return item
  } catch (e) {
    if (!(e instanceof BackendError) || e.code !== 'access-denied') throw e
    failure = e
  }
  // The parent may be unreadable, and hidden files may be missing in its listing.
  const item = failure || path.includes('/.') ? await probe(c, path) : undefined
  if (item) return item
  throw failure ?? new BackendError('not-found', undefined, { path })
}

/** Attributes without any listing. */
async function probe(c: FtpConnection, path: string): Promise<RemoteItem | undefined> {
  await c.type('I')
  const file = c.path({ path, type: 'file' })
  const size = parseSize(await c.command('SIZE', file))
  if (size !== undefined) {
    const time = await c.command('MDTM', file)
    const modified = isPositive(time) ? parseTimestamp(time.text) : undefined
    return makeItem(path, 'file', { size, ...(modified !== undefined && { modified }) })
  }
  return isPositive(await c.command('CWD', c.path({ path, type: 'directory' }))) ? makeItem(path, 'directory') : undefined
}

function parseSize(reply: Reply): number | undefined {
  const digits = isPositive(reply) ? /^\d+/.exec(reply.text)?.[0] : undefined
  return digits === undefined ? undefined : Number(digits)
}

async function exists(c: FtpConnection, ref: PathRef): Promise<boolean> {
  try {
    await stat(c, ref)
    return true
  } catch (e) {
    if (e instanceof BackendError && e.code === 'not-found') return false
    throw e
  }
}

/** Dropping more than this costs more than a new start of the download, which the caller can decide on. */
const MAX_SKIPPED = 1024 * 1024

/** Opens a download that keeps the connection until the stream has ended or was destroyed. */
export async function read(c: FtpConnection, file: PathRef, o: ReadOptions, release: () => void): Promise<Readable> {
  const { offset = 0, length = Infinity, signal } = o
  if (length <= 0) { release(); return emptyStream() }
  await c.type('I')
  const start = (from: number) => c.transfer('RETR', c.path(file), { path: file.path, unavailable: 'not-found', offset: from })
  let skip = 0
  let transfer: Transfer
  try {
    transfer = await start(offset)
  } catch (e) {
    if (!(e instanceof RestartError) || offset > MAX_SKIPPED) throw e
    skip = offset
    transfer = await start(0)
  }
  if (signal?.aborted) throw await transfer.fail(new BackendError('canceled'))
  return downloadStream(transfer, { skip, length, timeout: c.timeout, signal, release })
}

export async function write(c: FtpConnection, file: PathRef, source: Readable, o: WriteOptions): Promise<WriteResult> {
  const { path } = file
  await c.type('I')
  const offset = o.append ? o.offset ?? 0 : 0
  const transfer = offset > 0 ? await resume(c, file, offset, o.size) : await c.transfer('STOR', c.path(file), { path })
  const bytes = await upload(transfer, source, c.timeout)
  if (o.size !== undefined && bytes !== o.size) throw new BackendError('interoperability', `Expected ${o.size} bytes but the source had ${bytes}`, { path })
  if (offset > 0) {
    // Some servers do not append, but have just replaced the file by its last part.
    const stored = await storedSize(c, file)
    if (stored !== undefined && stored !== offset + bytes) {
      c.memory.appendBroken = true
      throw startAgain(path)
    }
  }
  // The contents are safe; attributes that cannot be set are no reason to fail.
  if (o.modified !== undefined && canSetTimestamp(c)) await attempt(c, path, setTimestamp(c, file, o.modified))
  if (o.mode !== undefined && canChmod(c)) await attempt(c, path, chmod(c, file, o.mode))
  if (o.checksum) await compareChecksum(c, file, o.checksum)
  return { ref: { path, type: 'file' }, attributes: { size: offset + bytes, ...(o.modified !== undefined && { modified: o.modified }) } }
}

/** For attributes that come second to a file or folder, which must not be reported as a failure because of them. */
async function attempt(c: FtpConnection, path: string, action: Promise<void>): Promise<void> {
  try { await action } catch (e) {
    if (isCanceled(e) || !c.control.alive) throw e
    c.context.log.debug('Attributes not set', { path, error: String(e) })
  }
}

/** The transfer engine begins with the first byte again when it sees this status. */
const startAgain = (path: string) => new BackendError('conflict', 'The file on the server has changed, so that the upload cannot be continued', { path, status: 'resume:0' })

/** Number of bytes on the server, 0 when there is no such file and undefined when it does not tell. */
async function storedSize(c: FtpConnection, file: PathRef): Promise<number | undefined> {
  const size = parseSize(await c.command('SIZE', c.path(file)))
  if (size !== undefined) return size
  try { return (await stat(c, file)).attributes.size } catch (e) {
    if (e instanceof BackendError && e.code === 'not-found') return 0
    throw e
  }
}

/** Continues at `offset`. RFC 3659 leaves open what happens unless that is the end of the file, or when the rest of the old content is longer. */
async function resume(c: FtpConnection, file: PathRef, offset: number, size: number | undefined): Promise<Transfer> {
  const { path } = file
  if (c.memory.appendBroken) throw new BackendError('unsupported', 'The server cannot continue uploads', { path })
  const stored = await storedSize(c, file)
  if (stored !== undefined && (stored < offset || (size !== undefined && stored > offset + size))) throw startAgain(path)
  await c.type('I')
  try {
    // APPE always writes to the end, which has to be the wanted position.
    return stored === undefined || stored === offset ? await c.transfer('APPE', c.path(file), { path }) : await c.transfer('STOR', c.path(file), { path, offset })
  } catch (e) {
    // `451 name: Append/Restart not permitted, try again` is the default of ProFTPD (AllowStoreRestart).
    if (e instanceof BackendError && /append|restart|resume/i.test(e.message.replaceAll(path, ''))) throw new BackendError('unsupported', e.message, { path, cause: e, ...(e.status !== undefined && { status: e.status }) })
    throw e
  }
}

export async function mkdir(c: FtpConnection, directory: PathRef, o: MkdirOptions): Promise<RemoteItem> {
  const { path } = directory
  const reply = await c.command('MKD', c.path({ path, type: 'directory' }))
  if (reply.code >= 400) {
    const error = replyError(reply, { path })
    if (error.code === 'conflict' || !await exists(c, { path, type: 'directory' }).catch(() => false)) throw error
    throw new BackendError('conflict', reply.text, { path, status: reply.code })
  }
  if (o.mode !== undefined && canChmod(c)) await attempt(c, path, chmod(c, { path, type: 'directory' }, o.mode))
  return confirmed(c, { path, type: 'directory' })
}

/** The server has confirmed the change. It may still not show the item, for instance in a folder that only takes uploads. */
async function confirmed(c: FtpConnection, ref: PathRef): Promise<RemoteItem> {
  try { return await stat(c, ref) } catch (e) {
    if (e instanceof BackendError && (e.code === 'not-found' || e.code === 'access-denied')) return makeItem(ref.path, ref.type)
    throw e
  }
}

/** UNIX servers replace the target silently. When only the case changes, the listing tells whether there are two files. */
async function occupied(c: FtpConnection, source: PathRef, target: PathRef): Promise<boolean> {
  if (source.path === target.path) return false
  if (source.path.toLowerCase() === target.path.toLowerCase()) return await findInParent(c, target.path) !== undefined
  return exists(c, target)
}

export async function move(c: FtpConnection, source: PathRef, target: PathRef, overwrite: boolean): Promise<RemoteItem> {
  const to: PathRef = { path: target.path, type: source.type }
  if (!overwrite && await occupied(c, source, to)) {
    throw new BackendError('conflict', `${to.path} already exists`, { path: to.path })
  }
  await c.expect('RNFR', c.path(source), { path: source.path, unavailable: 'not-found' })
  let reply = await c.command('RNTO', c.path(to), { always: true })
  if (reply.code >= 400 && overwrite && !isFolder(target) && source.path !== to.path) reply = await replace(c, source, to) ?? reply
  if (reply.code >= 400) throw replyError(reply, { path: to.path })
  return confirmed(c, to)
}

/** Windows servers do not replace files. The old file is kept until the new one is in place. Undefined when there is nothing to replace. */
async function replace(c: FtpConnection, source: PathRef, target: PathRef): Promise<Reply | undefined> {
  const backup: PathRef = { path: `${target.path}.${Date.now().toString(36)}~`, type: target.type }
  const rename = async (from: PathRef, to: PathRef) => {
    const reply = await c.command('RNFR', c.path(from), { always: true })
    return reply.code >= 400 ? reply : c.command('RNTO', c.path(to), { always: true })
  }
  // The reason for the refusal may be another one than an existing file.
  const existing = await stat(c, target).catch(e => { if (isCanceled(e) || !c.control.alive) throw e; return undefined })
  if (!existing || isFolder(existing) || !isPositive(await rename(target, backup))) return undefined
  const reply = await rename(source, target)
  if (isPositive(reply)) {
    const cleanup = await c.command('DELE', c.path(backup), { always: true })
    if (cleanup.code >= 400) c.context.log.warn('A file was left behind', { path: backup.path, reply: cleanup.text })
  } else if (!isPositive(await rename(backup, target))) {
    const { code, message } = replyError(reply, { path: target.path })
    throw new BackendError(code, `${message}\nThe previous file is now called ${basename(backup.path)}.`, { path: target.path, status: reply.code })
  }
  return reply
}

export async function remove(c: FtpConnection, items: PathRef[], onDeleted?: (item: PathRef) => void): Promise<void> {
  for (const item of items) {
    if (!isFolder(item)) await removeFile(c, item)
    else if (c.capabilities.hasSite('RMDIR')) await removeTree(c, item)
    else await removeFolder(c, item)
    onDeleted?.(item)
  }
}

async function removeFile(c: FtpConnection, item: PathRef): Promise<void> {
  const { path, type } = item
  const reply = await c.command('DELE', c.path(item))
  if (reply.code < 400) return
  // On Windows links to folders are folders themselves; their targets stay.
  if (type === 'symlink' && isWindows(c) && isPositive(await c.command('RMD', c.path(item)))) return
  throw replyError(reply, { path, unavailable: 'not-found' })
}

async function removeFolder(c: FtpConnection, item: PathRef): Promise<void> {
  const { path } = item
  let reply = await c.command('RMD', c.path(item))
  // The working directory may be inside of the folder.
  if (reply.code >= 400 && !isUnsupported(reply)) {
    await c.command('CWD', c.path({ path: dirname(path), type: 'directory' }))
    reply = await c.command('RMD', c.path(item))
  }
  if (reply.code >= 400) throw replyError(reply, { path })
}

/** Folder with its contents, for servers that announced the command for it. */
async function removeTree(c: FtpConnection, item: PathRef): Promise<void> {
  const { path } = item
  // Large trees take their time.
  if (!AMBIGUOUS.test(path)) return void await c.expect('SITE RMDIR', c.path(item), { path, timeout: 0 })
  const children: RemoteItem[] = []
  await listDirectory(c, item, items => { children.push(...items) })
  for (const child of children) await (isFolder(child) ? removeTree(c, child) : removeFile(c, child))
  await removeFolder(c, item)
}

/**
 * ProFTPD splits SITE commands into words like a shell and joins them with single blanks, so that `a  b` would address
 * another file, `a b`.
 */
const AMBIGUOUS = /\s\s|\s$|\s"/

/** Path in a SITE command. */
export function sitePath(c: FtpConnection, item: PathRef, suffix?: string): Argument {
  if (AMBIGUOUS.test(item.path)) throw new BackendError('invalid-filename', `The server may confuse ${basename(item.path)} with another file because of the blanks in its path`, { path: item.path })
  return c.path(item, suffix)
}

function isWindows(c: FtpConnection): boolean { return c.dialect === 'dos' || /Windows|WIN32/i.test(c.system) }

/** `SITE CHMOD` is not announced by most servers. Windows has no such permissions. */
export function canChmod(c: FtpConnection): boolean {
  const { capabilities } = c
  return capabilities.hasSite('CHMOD') || (!capabilities.siteKnown && c.dialect === 'unix' && !isWindows(c) && !/MVS|VMS|OS\/400/i.test(c.system) && !c.unusable.has('CHMOD'))
}

export async function chmod(c: FtpConnection, item: PathRef, mode: number): Promise<void> {
  const reply = await c.command(`SITE CHMOD ${mode.toString(8).padStart(3, '0')}`, sitePath(c, item))
  if (isUnsupported(reply)) { c.unusable.add('CHMOD'); c.capabilities.removeSite('CHMOD') }
  if (reply.code >= 400) throw replyError(reply, { path: item.path, unavailable: 'not-found' })
}

export function canSetTimestamp(c: FtpConnection): boolean {
  return c.capabilities.has('MFMT') || c.capabilities.hasSite('UTIME') || (c.capabilities.has('MDTM') && !c.unusable.has('MDTM'))
}

export async function setTimestamp(c: FtpConnection, item: PathRef, modified: number): Promise<void> {
  const { path } = item
  const time = formatTimestamp(modified)
  if (c.capabilities.has('MFMT')) {
    await c.expect(`MFMT ${time}`, c.path(item), { path, unavailable: 'not-found' })
  } else if (c.capabilities.hasSite('UTIME')) {
    // Access, modification and creation time; older servers only know the short form.
    const reply = await c.command('SITE UTIME', sitePath(c, item, ` ${time} ${time} ${time} UTC`))
    if (reply.code >= 400) await c.expect(`SITE UTIME ${time}`, sitePath(c, item), { path, unavailable: 'not-found' })
  } else {
    // Not part of RFC 3659, but understood by vsftpd, Serv-U and others. Without support this asks for the date of a file with an odd name.
    const reply = await c.command(`MDTM ${time}`, c.path(item))
    if (isPositive(reply)) return
    c.unusable.add('MDTM')
    throw new BackendError('unsupported', reply.text, { path, status: reply.code })
  }
}

export async function symlink(c: FtpConnection, link: PathRef, target: string): Promise<RemoteItem> {
  // The command takes two arguments without any quoting.
  if (/\s/.test(link.path + target)) throw new BackendError('invalid-filename', 'The server cannot create symbolic links with blanks in their paths', { path: link.path })
  await c.expect('SITE SYMLINK', c.text(`${target} ${link.path}`), { path: link.path })
  const item = await findInParent(c, link.path)
  return item ?? makeItem(link.path, 'symlink', {}, { linkTarget: target })
}
