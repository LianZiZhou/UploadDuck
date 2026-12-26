import { createHash } from 'node:crypto'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Logger, SessionContext } from '../core/contracts/index.ts'
import { BackendError, toBackendError } from '../core/errors.ts'
import { HttpClient } from '../core/net/http.ts'
import type { HttpResponse } from '../core/net/http.ts'
import { isLoopback } from '../core/proxy/rules.ts'

const TIMEOUT_MS = 5000
const MAX_BYTES = 100 * 1024
const MAX_REDIRECTS = 3
const MAX_LINKS = 3
const DAY = 86_400_000
/** Sites change their icon now and then. */
const REFRESH_MS = 30 * DAY

/** Formats that cannot contain scripts, by their first bytes. */
const FORMATS: [type: string, start: Buffer][] = [
  ['image/png', Buffer.from('89504e470d0a1a0a', 'hex')], ['image/gif', Buffer.from('GIF87a')], ['image/gif', Buffer.from('GIF89a')],
  ['image/jpeg', Buffer.from('ffd8ff', 'hex')], ['image/x-icon', Buffer.from('00000100', 'hex')],
]
const typeOf = (data: Buffer) => FORMATS.find(([, start]) => data.subarray(0, start.length).equals(start))?.[0]

/** Addresses of the icons that a page names. */
export function iconLinks(html: string, page: URL): URL[] {
  const links: URL[] = []
  for (const [tag] of html.matchAll(/<link\s[^>]{1,2000}>/gi)) {
    const attribute = (name: string) => { const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag); return m?.[1] ?? m?.[2] ?? m?.[3] }
    if (!attribute('rel')?.toLowerCase().split(/\s+/).includes('icon')) continue
    const url = URL.parse((attribute('href') ?? '').replaceAll('&amp;', '&'), page.href)
    if (url && /^https?:$/.test(url.protocol) && !/svg/i.test(attribute('type') ?? '') && !/\.svg$/i.test(url.pathname)) links.push(url)
  }
  return links.slice(0, MAX_LINKS)
}

/** Without anything secret. Undefined for addresses that are none. */
function siteOf(webUrl: string): URL | undefined {
  const url = URL.parse(/^[a-z][a-z\d+.-]*:\/\//i.test(webUrl.trim()) ? webUrl.trim() : `http://${webUrl.trim()}`)
  if (!url || !/^https?:$/.test(url.protocol)) return undefined
  url.username = url.password = url.hash = ''
  return url
}

export interface FaviconOptions {
  /** Folder of the cache. */
  directory: string
  /** Connections that never ask anything: a problem means that there is no icon. */
  context: Pick<SessionContext, 'connector' | 'options' | 'userAgent'>
  log: Logger
}
/** Icons of web sites as data URLs. Results are kept, and so are failures for a day. */
export function createFavicons({ directory, context, log }: FaviconOptions): (webUrl: string) => Promise<string | undefined> {
  const running = new Map<string, Promise<Buffer | undefined>>()

  async function get(client: HttpClient, start: URL): Promise<HttpResponse> {
    let url = start
    for (let hops = 0; ; hops++) {
      // Sites in the internet have no business with servers on this computer.
      if (isLoopback(url.hostname) && !isLoopback(start.hostname)) throw new BackendError('access-denied', 'The site leads to this computer')
      const response = await client.request({ url, redirect: 'manual', allow: true, retries: 0, noAuth: true, timeout: TIMEOUT_MS, signal: AbortSignal.timeout(TIMEOUT_MS) })
      const { location } = response.headers
      if (response.ok) return response
      response.body.destroy()
      const next = response.status >= 300 && response.status < 400 && location ? URL.parse(location, url.href) : undefined
      if (!next || hops >= MAX_REDIRECTS || !/^https?:$/.test(next.protocol) || (url.protocol === 'https:' && next.protocol === 'http:')) throw new BackendError('not-found', `${response.status} for ${url.origin}${url.pathname}`)
      next.username = next.password = ''
      url = next
    }
  }
  /** The beginning of an answer. Undefined when it is longer and has to be complete. */
  async function read(response: HttpResponse, complete: boolean): Promise<Buffer | undefined> {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of response.body as AsyncIterable<Buffer>) {
      chunks.push(chunk)
      if ((size += chunk.length) > MAX_BYTES) { if (complete) return undefined; break }
    }
    return Buffer.concat(chunks).subarray(0, MAX_BYTES)
  }

  async function download(site: URL): Promise<Buffer | undefined> {
    const client = new HttpClient({ context: { ...context, log, transcript: () => undefined } as unknown as SessionContext })
    const attempt = async (url: URL): Promise<Buffer | undefined> => {
      try {
        const data = await read(await get(client, url), true)
        return data && typeOf(data) ? data : undefined
      } catch (e) { log.debug('No icon at this address', { url: url.origin + url.pathname, reason: toBackendError(e).message }); return undefined }
    }
    try {
      const page = await get(client, site).then(async r => ({ url: r.url, html: (await read(r, false))!.toString('latin1') }), (e: unknown) => { log.debug('Cannot read a web site', { url: site.origin, reason: toBackendError(e).message }); return undefined })
      for (const url of [...page ? iconLinks(page.html, page.url) : [], new URL('/favicon.ico', page?.url ?? site)]) {
        const data = await attempt(url)
        if (data) return data
      }
      return undefined
    } finally { client.close() }
  }

  async function load(site: URL): Promise<Buffer | undefined> {
    const file = join(directory, createHash('sha256').update(site.href).digest('hex'))
    const known = await stat(file).catch(() => undefined)
    // An empty file stands for a site without an icon.
    const fresh = known !== undefined && Date.now() - known.mtimeMs < (known.size ? REFRESH_MS : DAY)
    const old = known?.size ? await readFile(file).catch(() => undefined) : undefined
    if (fresh) return old
    const data = await download(site) ?? old
    await mkdir(directory, { recursive: true }).then(() => writeFile(file, data ?? '')).catch((e: unknown) => log.warn('Cannot save the icon of a web site', { reason: toBackendError(e).message }))
    return data
  }

  return async webUrl => {
    const site = siteOf(webUrl)
    if (!site) return undefined
    let loading = running.get(site.href)
    if (!loading) running.set(site.href, loading = load(site).finally(() => running.delete(site.href)))
    const data = await loading, type = data && typeOf(data)
    return data && type ? `data:${type};base64,${data.toString('base64')}` : undefined
  }
}
