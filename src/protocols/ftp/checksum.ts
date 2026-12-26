import type { Checksum, ChecksumAlgorithm, PathRef } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import type { FtpConnection } from './connection.ts'
import { isPositive, replyError } from './reply.ts'

interface Method { algorithm: ChecksumAlgorithm; digits: number; hash: string; commands: string[] }
/** Best first. `hash` is the name in the HASH extension, `commands` are its proprietary predecessors. */
const METHODS: Method[] = [
  { algorithm: 'sha256', digits: 64, hash: 'SHA-256', commands: ['XSHA256'] },
  { algorithm: 'sha512', digits: 128, hash: 'SHA-512', commands: ['XSHA512'] },
  { algorithm: 'sha1', digits: 40, hash: 'SHA-1', commands: ['XSHA1', 'XSHA'] },
  { algorithm: 'md5', digits: 32, hash: 'MD5', commands: ['XMD5', 'MD5'] },
  { algorithm: 'crc32', digits: 8, hash: 'CRC32', commands: ['XCRC'] },
]

function hashOffered(c: FtpConnection, method: Method): boolean {
  return c.capabilities.parameters('HASH').toUpperCase().split(/[;\s]+/).some(name => name.replace('*', '') === method.hash)
}

function find(c: FtpConnection, algorithm?: ChecksumAlgorithm): Method | undefined {
  return METHODS.find(m => (!algorithm || m.algorithm === algorithm) && (hashOffered(c, m) || m.commands.some(x => c.capabilities.has(x))))
}

export function canChecksum(c: FtpConnection): boolean { return find(c) !== undefined }

/** Lets the server calculate a checksum, which takes as long as reading the file. */
export async function checksum(c: FtpConnection, file: PathRef, algorithm?: ChecksumAlgorithm): Promise<Checksum | undefined> {
  const method = find(c, algorithm)
  if (!method) return undefined
  const { path } = file
  await c.type('I')
  const argument = c.path(file)
  let reply
  if (hashOffered(c, method)) {
    await c.expect(`OPTS HASH ${method.hash}`)
    reply = await c.command('HASH', argument, { timeout: 0 })
  } else {
    const command = method.commands.find(x => c.capabilities.has(x))!
    // The proprietary commands accept a range after the name, so that names with blanks have to be quoted.
    const quoted = { text: `"${argument.text}"`, bytes: Buffer.concat([Buffer.from('"'), argument.bytes, Buffer.from('"')]) }
    reply = await c.command(command, /\s/.test(path) ? quoted : argument, { timeout: 0 })
    if (reply.code >= 400 && /\s/.test(path)) reply = await c.command(command, argument, { timeout: 0 })
  }
  if (!isPositive(reply)) throw replyError(reply, { path, unavailable: 'not-found' })
  // `SHA-256 0-49 <hash> <name>`; the name may look like a hash as well.
  const text = (/^\S+\s+\d+-\d+\s+(\S+)/.exec(reply.text)?.[1] ?? reply.text).replaceAll(argument.text, ' ')
  const exact = text.match(new RegExp(`\\b[0-9a-f]{${method.digits}}\\b`, 'gi'))?.at(-1)
  // Leading zeros of a CRC may be missing.
  const hash = exact ?? (method.algorithm === 'crc32' ? /\b[0-9a-f]{1,8}$/i.exec(text.trim())?.[0] : undefined)
  if (!hash) throw new BackendError('interoperability', `Unexpected checksum reply: ${reply.text}`, { path })
  return { algorithm: method.algorithm, hash: hash.toLowerCase().padStart(method.digits, '0') }
}

/** Verifies an upload, provided that the server can calculate this kind of checksum. */
export async function compareChecksum(c: FtpConnection, file: PathRef, expected: Checksum): Promise<void> {
  const actual = await checksum(c, file, expected.algorithm).catch(e => {
    if (!(e instanceof BackendError) || e.code === 'canceled' || !c.control.alive) throw e
    return undefined
  })
  if (actual && actual.hash !== expected.hash.toLowerCase()) {
    throw new BackendError('checksum-mismatch', `Mismatch between ${expected.algorithm.toUpperCase()} hash ${expected.hash} of the uploaded data and ${actual.hash} returned by the server`, { path: file.path })
  }
}
