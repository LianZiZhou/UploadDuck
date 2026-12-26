import { randomUUID } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import type { ArchiveFeature, ArchiveFormat, Checksum, ChecksumAlgorithm, PathRef } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { Mutex } from '../../core/util/async.ts'
import { basename, dirname } from '../../core/util/paths.ts'
import { openChannel } from './transport.ts'
import type { Transport } from './transport.ts'

export interface ShellInfo {
  /** Home directory as the shell sees it; undefined when it is not a POSIX shell. */
  home?: string
  /** Locale with UTF-8, when the server has one. */
  locale?: string
  tools: Set<string>
}
interface ExecOptions { input?: Buffer; signal?: AbortSignal; onOutput(chunk: Buffer, stderr: boolean): void }

const TOOLS = ['tar', 'gzip', 'bzip2', 'zip', 'unzip', 'cp', 'md5sum', 'sha1sum', 'sha256sum', 'sha384sum', 'sha512sum', 'shasum', 'md5', 'sha1', 'sha256', 'sha384', 'sha512', 'openssl']
const PROBE_TIMEOUT = 5000
/** The answer is much shorter, unless something else is running there. */
const MAX_PROBE = 64 * 1024
/** Servers limit the number of open channels, usually to 10. */
const MAX_SCRIPTS = 4

/**
 * Finds out whether commands can be executed. Servers for SFTP only refuse them, print a message or start the SFTP
 * server instead, so only the expected output counts.
 */
export async function probeShell(transport: Transport, signal?: AbortSignal): Promise<ShellInfo | undefined> {
  const marker = randomUUID()
  // The login shell may be any program. It only has to start `sh`, which reads the script from its input.
  const script = `{ echo posix; cd && pwd -P; echo "$(locale -a 2>/dev/null | grep -iE '^(C|en_US)\\.utf-?8$' | head -n 1)"; for t in ${TOOLS.join(' ')}; do command -v $t >/dev/null 2>&1 && echo +$t; done; exit 0; } </dev/null\n`
  const enough = new AbortController()
  const limits = [AbortSignal.timeout(PROBE_TIMEOUT), enough.signal, ...signal ? [signal] : []]
  let output = ''
  try {
    await exec(transport, `echo ${marker}; sh`, { input: Buffer.from(script), signal: AbortSignal.any(limits), onOutput: (chunk, stderr) => { if (!stderr) output += chunk.toString('latin1'); if (output.length > MAX_PROBE) enough.abort() } })
  } catch (e) {
    if (signal?.aborted || transport.failure) throw e
  }
  const lines = output.split(/\r?\n/)
  // The command interpreter of Windows prints the complete line.
  const start = lines.findIndex(l => l.startsWith(marker))
  if (start < 0) return undefined
  const [posix, home, locale, ...tools] = lines.slice(start + 1)
  if (posix !== 'posix' || !home?.startsWith('/')) return { tools: new Set() }
  return { home: Buffer.from(home, 'latin1').toString(), ...(locale && { locale }), tools: new Set(tools.filter(t => t.startsWith('+')).map(t => t.slice(1))) }
}

/** Runs a command until it ends. Resolves with the exit status, or the name of the signal that ended it. */
async function exec(transport: Transport, command: string | Buffer, options: ExecOptions): Promise<number | string | undefined> {
  const { input, signal, onOutput } = options
  const channel = await openChannel(transport, (client, callback) => client.exec(command as string, callback), signal) // passes bytes on unchanged
  return new Promise((resolve, reject) => {
    let status: number | string | undefined
    const onAbort = () => {
      // Older servers ignore signals, closing the channel then ends the command at its next output.
      channel.signal('TERM')
      channel.close()
      reject(new BackendError('canceled'))
    }
    channel.on('data', (chunk: Buffer) => onOutput(chunk, false))
    channel.stderr.on('data', (chunk: Buffer) => onOutput(chunk, true))
    channel.on('error', () => {})
    channel.on('exit', (code: number | null, name?: string) => { status = code ?? name })
    channel.on('close', () => {
      signal?.removeEventListener('abort', onAbort)
      if (status === undefined && transport.failure) reject(transport.failure)
      else resolve(status)
    })
    if (signal?.aborted) return onAbort()
    signal?.addEventListener('abort', onAbort, { once: true })
    channel.end(input)
  })
}

/** Commands on servers with a shell. */
export class Shell {
  readonly info: ShellInfo
  /** The shell and the SFTP server see the same files. */
  readonly sharesFiles: boolean
  readonly #transport: Transport
  readonly #encode: (path: string) => Buffer
  /** Errors are recognised by their English text. A locale with UTF-8 keeps `unzip` from replacing characters in names. */
  readonly #environment: string
  readonly #lanes = Array.from({ length: MAX_SCRIPTS }, () => new Mutex())
  #next = 0

  constructor(transport: Transport, info: ShellInfo, sharesFiles: boolean, encode: (path: string) => Buffer) {
    this.#transport = transport
    this.info = info
    this.#encode = encode
    this.sharesFiles = sharesFiles
    this.#environment = info.locale && encode('ü').length === 2 ? `LC_ALL=${info.locale}; export LC_ALL` : 'LC_MESSAGES=C; export LC_MESSAGES'
  }

  has(tool: string): boolean { return this.sharesFiles && this.info.tools.has(tool) }

  /** Quoted for `sh`. Scripts are byte strings, as file names need not be valid in any encoding. */
  quote(path: string): string { return quote(this.#encode(path).toString('latin1')) }

  /** Runs a script and resolves with its output; a failure is reported with the error messages of the script. */
  run(script: string, options: { signal?: AbortSignal; path?: string } = {}): Promise<string> {
    return this.#lanes[this.#next++ % MAX_SCRIPTS]!.run(async () => {
      const { signal, path } = options
      let output = ''
      let errors = ''
      // `sh` has to read the whole block before it starts, so that commands cannot consume the rest of the script.
      const input = Buffer.from(`{ ${this.#environment}; ${script}\nexit $?; } </dev/null\n`, 'latin1')
      const status = await exec(this.#transport, 'sh', { input, ...(signal && { signal }), onOutput: (chunk, stderr) => {
        if (stderr) errors = (errors + chunk.toString()).slice(0, 2000)
        else output = (output + chunk.toString()).slice(-2000)
      } })
      if (status !== 0) throw commandError(errors.trim() || `The command failed with status ${status ?? 'unknown'}`, status, path)
      return output
    })
  }

  /** A command entered by the user, interpreted by the login shell. */
  async command(command: string, onOutput: (line: string) => void, options: { signal?: AbortSignal; cwd?: PathRef } = {}): Promise<void> {
    const { signal, cwd } = options
    const streams = [new LineSplitter(onOutput), new LineSplitter(onOutput)] as const
    const line = cwd && this.sharesFiles ? Buffer.concat([Buffer.from(`cd ${this.quote(cwd.path)} && `, 'latin1'), Buffer.from(command)]) : command
    const status = await exec(this.#transport, line, { ...(signal && { signal }), onOutput: (chunk, stderr) => streams[stderr ? 1 : 0].write(chunk) })
    for (const s of streams) s.end()
    if (status !== 0 && status !== undefined) onOutput(typeof status === 'number' ? `Exit status ${status}` : `Ended by signal ${status}`)
  }

  // ---- checksums
  /** Strongest first. */
  get checksums(): ChecksumAlgorithm[] { return (Object.keys(DIGESTS) as (keyof typeof DIGESTS)[]).filter(a => this.#digest(a)) }
  async checksum(file: PathRef, algorithm = this.checksums[0], signal?: AbortSignal): Promise<Checksum | undefined> {
    const command = algorithm && this.#digest(algorithm)
    if (!command) return undefined
    const output = await this.run(`${command} < ${this.quote(file.path)}`, { path: file.path, ...(signal && { signal }) })
    const hash = new RegExp(`\\b[0-9a-f]{${DIGESTS[algorithm as keyof typeof DIGESTS]}}\\b`, 'i').exec(output)?.[0]
    if (!hash) throw new BackendError('interoperability', 'The checksum command returned an unknown format', { path: file.path })
    return { algorithm, hash: hash.toLowerCase() }
  }
  #digest(algorithm: ChecksumAlgorithm): string | undefined {
    if (!(algorithm in DIGESTS)) return undefined
    if (this.has(`${algorithm}sum`)) return `${algorithm}sum`
    if (this.has('shasum') && algorithm !== 'md5') return `shasum -a ${algorithm.slice(3)}`
    if (this.has(algorithm)) return `${algorithm} -q`
    return this.has('openssl') ? `openssl dgst -${algorithm}` : undefined
  }

  // ---- archives
  archive(): ArchiveFeature | undefined {
    const tar = this.has('tar')
    const formats: ArchiveFormat[] = [
      ...tar ? ['tar'] as const : [], ...tar && this.has('gzip') ? ['tar.gz'] as const : [], ...tar && this.has('bzip2') ? ['tar.bz2'] as const : [], ...this.has('zip') ? ['zip'] as const : [],
    ]
    const canExpand = (archive: PathRef) => { const format = formatOf(archive.path); return format === 'zip' ? this.has('unzip') : format !== undefined && formats.includes(format) }
    if (!formats.length && !this.has('unzip')) return undefined
    return {
      formats, canExpand,
      create: async (items, target, format, options = {}) => {
        if (!formats.includes(format)) throw new BackendError('unsupported', `The server has no program to create ${format} archives`)
        if (!items.length) throw new BackendError('invalid-argument', 'No files to archive')
        const base = commonParent(items.map(i => i.path))
        const skip = base === '/' ? 1 : base.length + 1
        // Names that start with a dash would be taken for options, and `tar` of BSD and macOS reads `@name` as an archive.
        const names = items.map(i => i.path.slice(skip) || '.').map(n => this.quote(/^[-@]/.test(n) ? './' + n : n)).join(' ')
        const [file, part] = [target.path, `${target.path}.${randomUUID().slice(0, 8)}.tmp`].map(p => this.quote(p))
        // An incomplete archive must not look like a complete one, nor cost the previous one.
        const command = `${format === 'zip' ? 'zip -qry' : `tar -c${COMPRESSION[format]}f`} ${part} ${names}`
        await this.run(`cd ${this.quote(base)} && ${command} && mv -f ${part} ${file} || { rm -f ${part}; exit 1; }`, { ...options, path: target.path })
      },
      expand: async (archive, options = {}) => {
        const format = formatOf(archive.path)
        if (!format || !canExpand(archive)) throw new BackendError('unsupported', 'The server has no program to expand this archive', { path: archive.path })
        const name = basename(archive.path)
        // `unzip` expands wildcards in the name of the archive itself, but not in that of its folder. Brackets make them literal.
        const command = format === 'zip' ? `unzip -oq ${this.quote('./' + name.replace(/[[*?]/g, '[$&]'))}` : `tar -x${COMPRESSION[format]}f ${this.quote(archive.path)}`
        await this.run(`cd ${this.quote(dirname(archive.path))} && ${command}`, { ...options, path: archive.path })
      },
    }
  }
}

/** Length of the hexadecimal form. */
const DIGESTS = { sha256: 64, sha512: 128, sha384: 96, sha1: 40, md5: 32 } as const
const COMPRESSION = { tar: '', 'tar.gz': 'z', 'tar.bz2': 'j' } as const

/** Backslashes stay outside of the quotes as well, because fish gives them a meaning there. */
export const quote = (text: string): string => `'${text.replace(/['\\]/g, `'\\$&'`)}'`

function formatOf(path: string): ArchiveFormat | undefined {
  const extension = /\.(tar|tar\.gz|tgz|tar\.bz2|tbz2?|zip)$/i.exec(path)?.[1]?.toLowerCase()
  return extension === 'tgz' ? 'tar.gz' : extension?.startsWith('tbz') ? 'tar.bz2' : extension as ArchiveFormat | undefined
}

function commonParent(paths: string[]): string {
  let base = dirname(paths[0]!)
  while (!paths.every(p => base === '/' || p.startsWith(base + '/'))) base = dirname(base)
  return base
}

function commandError(message: string, status: unknown, path: string | undefined): BackendError {
  const code = /no such file|cannot find|not found/i.test(message) ? 'not-found' : /permission denied|not permitted/i.test(message) ? 'access-denied' : /no space|quota/i.test(message) ? 'quota-exceeded' : 'interoperability'
  return new BackendError(code, message, { status: String(status), ...(path !== undefined && { path }) })
}

class LineSplitter {
  readonly #decoder = new StringDecoder('utf8')
  readonly #onLine: (line: string) => void
  #rest = ''
  constructor(onLine: (line: string) => void) { this.#onLine = onLine }
  write(chunk: Buffer): void {
    const lines = (this.#rest + this.#decoder.write(chunk)).split(/\r?\n/)
    this.#rest = lines.pop()!
    lines.forEach(this.#onLine)
  }
  end(): void {
    const rest = this.#rest + this.#decoder.end()
    if (rest) this.#onLine(rest)
  }
}
