import type { PathRef, RemoteItem } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { basename, dirname, joinPath, makeItem } from '../../core/util/paths.ts'
import type { FtpConnection, Transfer } from './connection.ts'
import { MAX_LINE } from './control.ts'
import { DataConnectionError } from './data.ts'
import { listParser } from './listing/index.ts'
import { parseFacts } from './listing/mlsx.ts'
import { createZone } from './listing/time.ts'
import type { LineParser, ListEntry } from './listing/types.ts'
import type { DecodedLine } from './names.ts'
import { isUnsupported, replyBody } from './reply.ts'
import { createWatchdog } from './watchdog.ts'

const CHUNK = 500
/** Every link costs a round trip. */
const MAX_RESOLVED_LINKS = 200
/** Some servers report an empty folder as a failure. */
const EMPTY = /no (files|members|data ?sets) found/i

type Method = 'MLSD' | 'STAT -a' | 'STAT' | 'LIST -a' | 'LIST'
/** vsftpd, which has no MLSD, only shows hidden files with `-a`. */
const METHODS: [Method, string?][] = [['MLSD', 'ftp.command.mlsd'], ['STAT -a', 'ftp.command.stat'], ['STAT', 'ftp.command.stat'], ['LIST -a', 'ftp.command.lista'], ['LIST']]

/** Lists a folder with the first command that yields a usable result and passes the items on as they arrive. */
export async function listDirectory(c: FtpConnection, directory: PathRef, emit: (items: RemoteItem[]) => void): Promise<void> {
  // Tells missing folders from other failures, and spares the listing commands odd characters in the path.
  await c.expect('CWD', c.path({ path: directory.path, type: 'directory' }), { path: directory.path, unavailable: 'not-found' })
  const { options, log } = c.context
  let failure: BackendError | undefined
  for (const [method, option] of METHODS) {
    if ((option && !options.getBoolean(option, true)) || c.unusable.has(method)) continue
    // Without FEAT it is worth a try.
    if (method === 'MLSD' && c.capabilities.known && !c.capabilities.has('MLST') && !c.capabilities.has('MLSD')) continue
    // Only STAT works without a data connection.
    const status = method === 'STAT' || method === 'STAT -a'
    // Servers expand patterns, so that other folders would be listed.
    if (status && /[*?[\]{}]/.test(directory.path)) continue
    if (!status && failure instanceof DataConnectionError) continue
    const collector = new Collector(c, directory, emit)
    try {
      if (status ? await listByStatus(c, method, directory, collector) : await listByTransfer(c, method, directory, collector)) {
        // The next listing need not try the option again.
        if (method !== 'STAT -a') c.unusable.add('STAT -a')
        return await collector.finish()
      }
      if (method === 'LIST') failure = new BackendError('interoperability', 'The format of the directory listing is not supported', { path: directory.path })
    } catch (e) {
      const error = toBackendError(e)
      if (error.code === 'canceled' || collector.started || !c.control.alive) throw error
      if (error.code === 'unsupported') c.unusable.add(method)
      failure = error
    }
    log.debug('Listing not usable', { method, ...(failure && { error: failure.message }) })
  }
  throw failure ?? new BackendError('unsupported', 'The server supports none of the enabled listing commands', { path: directory.path })
}

/** Turns parsed lines into items. */
class Collector {
  readonly #c: FtpConnection
  readonly #directory: PathRef
  readonly #emit: (items: RemoteItem[]) => void
  #items: RemoteItem[] = []
  readonly #links: RemoteItem[] = []
  /** Items were passed on, so that no other method may be tried. */
  started = false

  constructor(c: FtpConnection, directory: PathRef, emit: (items: RemoteItem[]) => void) {
    this.#c = c
    this.#directory = directory
    this.#emit = emit
  }

  add(entry: ListEntry, line: DecodedLine): void {
    const name = entry.name.slice(entry.name.lastIndexOf('/') + 1)
    if (!name || name === '.' || name === '..') return
    const path = joinPath(this.#directory.path, name)
    this.#c.codec.remember(path, name, line)
    const item = makeItem(path, entry.type, entry.attributes, entry.linkTarget === undefined ? {} : { linkTarget: entry.linkTarget })
    if (entry.type === 'symlink') this.#links.push(item)
    else this.#items.push(item)
    if (this.#items.length >= CHUNK) this.#flush(this.#items)
  }

  #flush(items: RemoteItem[]): void {
    this.#items = []
    if (!items.length) return
    this.started = true
    this.#emit(items)
  }

  /** Links follow at the end because their targets have to be looked up. */
  async finish(): Promise<void> {
    this.#flush(this.#items)
    for (const link of this.#links.slice(0, MAX_RESOLVED_LINKS)) {
      const reply = await this.#c.command('CWD', this.#c.path({ path: link.path, type: 'directory' }))
      link.linkTargetType = reply.code < 400 ? 'directory' : 'file'
    }
    this.#flush(this.#links)
  }
}

function lineParser(c: FtpConnection, directory: PathRef): LineParser {
  return listParser(c.system, { zone: createZone(c.host.timezone), now: Date.now(), folder: basename(directory.path) })
}

/** Returns false when the output is not understood or suspiciously empty. */
async function listByTransfer(c: FtpConnection, method: Exclude<Method, 'STAT' | 'STAT -a'>, directory: PathRef, collector: Collector): Promise<boolean> {
  const parse: LineParser = method === 'MLSD'
    ? line => { const entry = parseFacts(line); return entry?.self ? null : entry }
    : lineParser(c, directory)
  // Mainframes convert listings from their own character set.
  await c.type(/VMS|MVS|z\/OS|OS\/400/i.test(c.system) ? 'A' : 'I')
  let found = 0
  let understood = 0
  let unknown = 0
  try {
    const transfer = await c.transfer(method)
    try {
      for await (const bytes of readLines(transfer, c.timeout)) {
        const line = c.codec.decode(bytes)
        if (!line.text.trim()) continue
        const entry = parse(line.text)
        if (entry) { collector.add(entry, line); found++ }
        if (entry === undefined) unknown++
        else understood++
      }
    } catch (e) {
      throw await transfer.fail(e)
    }
    await transfer.finish()
  } catch (e) {
    if (!understood && e instanceof BackendError && EMPTY.test(e.message)) return true
    throw e
  }
  if (unknown) c.context.log.debug('Unknown lines in directory listing', { path: directory.path, unknown })
  // Servers that take `-a` for a file name report nothing, others at least the folder itself.
  return method === 'LIST -a' ? found > 0 : understood > 0 || unknown === 0
}

/** STAT sends the listing over the control connection. Many servers only support it halfway, so the result has to be convincing. */
async function listByStatus(c: FtpConnection, method: 'STAT' | 'STAT -a', directory: PathRef, collector: Collector): Promise<boolean> {
  const reply = await c.command(method, c.path({ path: directory.path, type: 'directory' }))
  if (isUnsupported(reply)) c.unusable.add(method)
  // Without the original bytes undecodable names would be lost.
  if (reply.code < 211 || reply.code > 213 || reply.guessed) return false
  const parse = lineParser(c, directory)
  const entries = replyBody(reply).map(line => parse(line.replace(/^ (?=\S)/, ''))).filter(e => e !== undefined)
  // The entry of the folder itself proves that the option was understood.
  if (method === 'STAT -a' && !entries.some(e => e?.name === '.')) return false
  const [only] = entries
  // Some servers describe the folder, or a link to it, instead of its contents.
  if (!only && entries.length < 2) return only === null
  if (entries.length === 1 && only && (only.name === directory.path || only.name === basename(directory.path))) return false
  for (const entry of entries) if (entry) collector.add(entry, { text: entry.name })
  return true
}

export async function* readLines(transfer: Transfer, timeout: number): AsyncGenerator<Buffer> {
  const { socket } = transfer
  const watchdog = createWatchdog(timeout, e => socket.destroy(e))
  let partial = Buffer.alloc(0)
  try {
    watchdog.start()
    for await (const chunk of socket as AsyncIterable<Buffer>) {
      watchdog.start()
      let start = 0
      for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, start)) {
        const line = Buffer.concat([partial, chunk.subarray(start, end)])
        partial = Buffer.alloc(0)
        start = end + 1
        yield line.at(-1) === 13 ? line.subarray(0, -1) : line
      }
      partial = Buffer.concat([partial, chunk.subarray(start)])
      if (partial.length > MAX_LINE) throw new BackendError('interoperability', 'A line of the server is too long')
    }
    if (partial.length) yield partial
  } finally {
    watchdog.stop()
  }
}

/** Finds one item in the listing of its parent. */
export async function findInParent(c: FtpConnection, path: string): Promise<RemoteItem | undefined> {
  let found: RemoteItem | undefined
  await listDirectory(c, { path: dirname(path), type: 'directory' }, items => { found ??= items.find(i => i.path === path) })
  return found
}
