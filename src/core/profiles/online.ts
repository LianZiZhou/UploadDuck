import { gunzip } from 'node:zlib'
import { promisify } from 'node:util'
import { BackendError, httpStatusToCode, toBackendError } from '../errors.ts'

export interface DownloadLimits { /** Bytes to download. */ archive: number; /** Bytes after decompression. */ total: number; files: number; file: number }
const MB = 1024 * 1024
const LIMITS: DownloadLimits = { archive: 48 * MB, total: 192 * MB, files: 5000, file: 4 * MB }
const TIMEOUT_MS = 60_000

/**
 * Downloads a `.tar.gz` archive and returns the content of the connection profiles in it. The archive is not trusted:
 * only https is used, sizes are limited, and names serve to recognise profiles but are not returned.
 */
export async function downloadProfiles(url: string, fetcher: typeof fetch, limits: DownloadLimits = LIMITS): Promise<Uint8Array[]> {
  const archive = await download(url, fetcher, limits.archive)
  let files: TarFile[]
  try { files = untar(await promisify(gunzip)(archive, { maxOutputLength: limits.total }), limits.files) } catch (e) { throw damaged(e) }
  const profiles = files.filter(f => f.name.toLowerCase().endsWith('.cyberduckprofile'))
  if (profiles.some(f => f.data.length > limits.file)) throw damaged()
  return profiles.map(f => f.data)
}

const damaged = (cause?: unknown) => new BackendError('interoperability', 'The list of connection profiles is damaged or too large', { cause })

async function download(address: string, fetcher: typeof fetch, limit: number): Promise<Buffer> {
  const signal = AbortSignal.timeout(TIMEOUT_MS)
  let url = address
  try {
    for (let hop = 0; hop < 5; hop++) {
      if (!/^https:\/\//i.test(url)) throw new BackendError('invalid-argument', 'The list of connection profiles must have an https address')
      const response = await fetcher(url, { signal, redirect: 'manual', credentials: 'omit' })
      const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null
      if (location) { await response.body?.cancel(); url = new URL(location, url).href; continue }
      if (!response.ok || !response.body) {
        await response.body?.cancel()
        throw new BackendError(httpStatusToCode(response.status), `The list of connection profiles is not available (${response.status})`, { status: response.status })
      }
      const chunks: Uint8Array[] = []
      let size = 0
      // Leaving the loop early cancels the download.
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        if ((size += chunk.length) > limit) throw damaged()
        chunks.push(chunk)
      }
      return Buffer.concat(chunks)
    }
  } catch (e) {
    if (signal.aborted) throw new BackendError('connection-timeout', undefined, { cause: e })
    // fetch hides the network error behind `fetch failed`.
    throw toBackendError(e instanceof BackendError ? e : (e as { cause?: unknown }).cause ?? e, { fallback: 'connection-lost' })
  }
  throw new BackendError('interoperability', 'Too many redirects')
}

interface TarFile { name: string; data: Buffer }

/** Regular files of a tar archive, with long names in the pax and GNU formats. */
export function untar(archive: Buffer, maxFiles = Infinity): TarFile[] {
  const files: TarFile[] = []
  let longName: string | undefined
  for (let offset = 0; offset + 512 <= archive.length;) {
    const header = archive.subarray(offset, offset + 512)
    const field = (start: number, length: number) => header.toString('utf8', start, start + length).replace(/\0[\s\S]*$/, '')
    if (!header.some(b => b !== 0)) break
    const size = parseInt(field(124, 12).trim() || '0', 8)
    if (!(size >= 0) || offset + 512 + size > archive.length) throw new BackendError('interoperability', 'Truncated archive')
    const data = archive.subarray(offset + 512, offset + 512 + size)
    const type = field(156, 1)
    if (type === 'x') longName = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(data.toString('utf8'))?.[1] ?? longName
    else if (type === 'L') longName = data.toString('utf8').replace(/\0+$/, '')
    else if (type !== 'g') {
      const prefix = field(257, 5) === 'ustar' ? field(345, 155) : ''
      if (type === '' || type === '0') {
        if (files.length === maxFiles) throw new BackendError('interoperability', 'Too many files in the archive')
        files.push({ name: longName ?? (prefix ? `${prefix}/` : '') + field(0, 100), data })
      }
      longName = undefined
    }
    offset += 512 + Math.ceil(size / 512) * 512
  }
  return files
}
