import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import type { Host, Logger, OptionReader, ProtocolDescriptor } from '../contracts/index.ts'
import { encodePath } from '../util/paths.ts'

/** Address of a remote file without the user name. */
export function originUrl(host: Host, descriptor: ProtocolDescriptor, path: string): string {
  const name = host.hostname.includes(':') ? `[${host.hostname}]` : host.hostname
  return `${descriptor.schemes[0]}://${name}${host.port === descriptor.defaultPort ? '' : ':' + host.port}${encodePath(path)}`
}

/** Contents of the `Zone.Identifier` stream: zone 3 is the internet. */
export function zoneIdentifier(url: string | undefined): string {
  return `[ZoneTransfer]\r\nZoneId=3\r\n${url === undefined ? '' : `HostUrl=${url}\r\n`}`
}

/** Binary property list with an array of strings, the format of `kMDItemWhereFroms`. */
export function whereFroms(urls: string[]): Buffer {
  const head = (type: number, n: number) => n < 15 ? Buffer.from([type | n]) : n < 256 ? Buffer.from([type | 15, 0x10, n]) : Buffer.from([type | 15, 0x11, n >> 8, n & 255])
  const objects = [
    Buffer.concat([head(0xa0, urls.length), Buffer.from(urls.map((_, i) => i + 1))]),
    // eslint-disable-next-line no-control-regex
    ...urls.map(u => /^[\x00-\x7f]*$/.test(u) ? Buffer.concat([head(0x50, u.length), Buffer.from(u, 'latin1')]) : Buffer.concat([head(0x60, u.length), Buffer.from(u, 'utf16le').swap16()])),
  ]
  const table = Buffer.alloc(objects.length * 4)
  let offset = 8
  objects.forEach((o, i) => { table.writeUInt32BE(offset, i * 4); offset += o.length })
  const trailer = Buffer.alloc(32)
  trailer[6] = 4; trailer[7] = 1
  trailer.writeBigUInt64BE(BigInt(objects.length), 8)
  trailer.writeBigUInt64BE(BigInt(offset), 24)
  return Buffer.concat([Buffer.from('bplist00'), ...objects, table, trailer])
}

const xattr = (args: string[]) => new Promise<void>((resolve, reject) => execFile('/usr/bin/xattr', args, e => e ? reject(e) : resolve()))

/** Tells the operating system that files come from the internet. Failures are only logged: not every volume supports it. */
export class DownloadMarks {
  readonly #quarantine: boolean
  readonly #origin: boolean
  readonly #log: Logger
  readonly #url: (path: string) => string
  #files: string[] = []

  constructor(options: OptionReader, url: (path: string) => string, log: Logger) {
    this.#quarantine = options.getBoolean('queue.download.quarantine', true)
    this.#origin = options.getBoolean('queue.download.wherefrom', true)
    this.#url = url
    this.#log = log
  }

  /** `file` holds the data and gets the name `target` afterwards. `root` files were selected by the user. */
  async apply(file: string, target: string, remote: string, root: boolean): Promise<void> {
    try {
      if (process.platform === 'win32' && this.#quarantine) await writeFile(file + ':Zone.Identifier', zoneIdentifier(this.#origin ? this.#url(remote) : undefined))
      if (process.platform !== 'darwin') return
      // One process per file would dominate the transfer of many small files.
      if (this.#origin && root) await xattr(['-wx', 'com.apple.metadata:kMDItemWhereFroms', whereFroms([this.#url(remote)]).toString('hex'), file])
      if (this.#quarantine) { this.#files.push(target); if (this.#files.length >= 100) await this.flush() }
    } catch (e) { this.#log.debug('Cannot mark the file as downloaded', { path: target, error: String(e) }) }
  }

  async flush(): Promise<void> {
    const files = this.#files
    if (!files.length) return
    this.#files = []
    const value = `0081;${Math.floor(Date.now() / 1000).toString(16)};UploadDuck;${randomUUID().toUpperCase()}`
    await xattr(['-w', 'com.apple.quarantine', value, ...files]).catch(e => this.#log.debug('Cannot set the quarantine attribute', { error: String(e) }))
  }
}
