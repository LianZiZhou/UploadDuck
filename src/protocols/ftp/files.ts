import type { Readable } from 'node:stream'
import type { MkdirOptions, PathRef, ReadOptions, RemoteItem, WriteOptions, WriteResult } from '../../core/contracts/index.ts'
import { BackendError, isCanceled } from '../../core/errors.ts'
import { dirname, isFolder, isRoot, makeItem } from '../../core/util/paths.ts'
import { emptyStream } from '../../core/util/streams.ts'
import { compareChecksum } from './checksum.ts'
import { RestartError } from './connection.ts'
import type { FtpConnection, Transfer } from './connection.ts'
import { findInParent } from './list.ts'
import { parseFacts } from './listing/mlsx.ts'
import { formatTimestamp, parseTimestamp } from './listing/time.ts'
import { isPositive, isUnsupported, replyBody, replyError } from './reply.ts'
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
  const size = await c.command('SIZE', file)
  if (isPositive(size)) {
    const time = await c.command('MDTM', file)
    const modified = isPositive(time) ? parseTimestamp(time.text) : undefined
    return makeItem(path, 'file', { size: Number(size.text), ...(modified !== undefined && { modified }) })
  }
  return isPositive(await c.command('CWD', c.path({ path, type: 'directory' }))) ? makeItem(path, 'directory') : undefined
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
    if (!(e instanceof RestartError)) throw e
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
  const target = c.path(file)
  let transfer: Transfer
  if (offset > 0 && await canAppend(c, file, offset)) transfer = await c.transfer('APPE', target, { path })
  else transfer = await c.transfer('STOR', target, { path, offset })
  const bytes = await upload(transfer, source, c.timeout)
  if (o.size !== undefined && bytes !== o.size) throw new BackendError('interoperability', `Expected ${o.size} bytes but the source had ${bytes}`, { path })
  // The contents are safe; attributes that cannot be set are no reason to fail.
  const attempt = (action: Promise<void>) => action.catch(e => {
    if (isCanceled(e) || !c.control.alive) throw e
    c.context.log.debug('Attributes not set', { path, error: String(e) })
  })
  if (o.modified !== undefined && canSetTimestamp(c)) await attempt(setTimestamp(c, file, o.modified))
  if (o.mode !== undefined && canChmod(c)) await attempt(chmod(c, file, o.mode))
  if (o.checksum) await compareChecksum(c, file, o.checksum)
  return { ref: { path, type: 'file' }, attributes: { size: offset + bytes, ...(o.modified !== undefined && { modified: o.modified }) } }
}

/** APPE always writes to the end, which has to be the wanted position. Otherwise the upload restarts there with REST. */
async function canAppend(c: FtpConnection, file: PathRef, offset: number): Promise<boolean> {
  const size = await c.command('SIZE', c.path(file))
  return !isPositive(size) || Number(size.text) === offset
}

export async function mkdir(c: FtpConnection, directory: PathRef, o: MkdirOptions): Promise<RemoteItem> {
  const { path } = directory
  const reply = await c.command('MKD', c.path({ path, type: 'directory' }))
  if (reply.code >= 400) {
    const error = replyError(reply, { path })
    if (error.code === 'conflict' || !await exists(c, { path, type: 'directory' }).catch(() => false)) throw error
    throw new BackendError('conflict', reply.text, { path, status: reply.code })
  }
  if (o.mode !== undefined && canChmod(c)) await chmod(c, { path, type: 'directory' }, o.mode)
  return stat(c, { path, type: 'directory' })
}

export async function move(c: FtpConnection, source: PathRef, target: PathRef, overwrite: boolean): Promise<RemoteItem> {
  const to: PathRef = { path: target.path, type: source.type }
  // UNIX servers replace the target silently. A change of case may address the same file.
  if (!overwrite && source.path.toLowerCase() !== to.path.toLowerCase() && await exists(c, to)) {
    throw new BackendError('conflict', `${to.path} already exists`, { path: to.path })
  }
  await c.expect('RNFR', c.path(source), { path: source.path, unavailable: 'not-found' })
  let reply = await c.command('RNTO', c.path(to), { always: true })
  if (reply.code >= 400 && overwrite && !isFolder(target) && source.path !== to.path) reply = await replace(c, source, to) ?? reply
  if (reply.code >= 400) throw replyError(reply, { path: to.path })
  return stat(c, to)
}

/** Windows servers do not replace files. The old file is kept until the new one is in place. Undefined when there is nothing to replace. */
async function replace(c: FtpConnection, source: PathRef, target: PathRef): Promise<Reply | undefined> {
  const backup: PathRef = { path: `${target.path}.${Date.now().toString(36)}~`, type: target.type }
  const rename = async (from: PathRef, to: PathRef) => {
    const reply = await c.command('RNFR', c.path(from), { always: true })
    return reply.code >= 400 ? reply : c.command('RNTO', c.path(to), { always: true })
  }
  if (!isPositive(await rename(target, backup))) return undefined
  const reply = await rename(source, target)
  const cleanup = isPositive(reply) ? await c.command('DELE', c.path(backup), { always: true }) : await rename(backup, target)
  if (cleanup.code >= 400) c.context.log.warn('A file was left behind', { path: backup.path, reply: cleanup.text })
  return reply
}

export async function remove(c: FtpConnection, items: PathRef[], onDeleted?: (item: PathRef) => void): Promise<void> {
  for (const item of items) {
    const { path } = item
    if (!isFolder(item)) {
      await c.expect('DELE', c.path(item), { path, unavailable: 'not-found' })
    } else if (c.capabilities.hasSite('RMDIR')) {
      // Large trees take their time.
      await c.expect('SITE RMDIR', c.path(item), { path, timeout: 0 })
    } else {
      let reply = await c.command('RMD', c.path(item))
      // The working directory may be inside of the folder.
      if (reply.code >= 400 && !isUnsupported(reply)) {
        await c.command('CWD', c.path({ path: dirname(path), type: 'directory' }))
        reply = await c.command('RMD', c.path(item))
      }
      if (reply.code >= 400) throw replyError(reply, { path })
    }
    onDeleted?.(item)
  }
}

/** `SITE CHMOD` is not announced by most servers. Windows has no such permissions. */
export function canChmod(c: FtpConnection): boolean {
  const { capabilities } = c
  return capabilities.hasSite('CHMOD') || (!capabilities.siteKnown && c.dialect === 'unix' && !/Windows|WIN32|MVS|VMS|OS\/400/i.test(c.system) && !c.unusable.has('CHMOD'))
}

export async function chmod(c: FtpConnection, item: PathRef, mode: number): Promise<void> {
  const reply = await c.command(`SITE CHMOD ${mode.toString(8).padStart(3, '0')}`, c.path(item))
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
    const reply = await c.command('SITE UTIME', c.path(item, ` ${time} ${time} ${time} UTC`))
    if (reply.code >= 400) await c.expect(`SITE UTIME ${time}`, c.path(item), { path, unavailable: 'not-found' })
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
