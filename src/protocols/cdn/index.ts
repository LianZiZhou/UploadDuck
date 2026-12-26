import type { CdnDistribution, CdnMethod, Host, OpOptions, PathRef, ProtocolDescriptor, SessionContext, UrlEntry } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { encodePath, isDescendant, isFolder, keyOf, volumeOf } from '../../core/util/paths.ts'
import type { S3Access } from '../s3/types.ts'
import { CloudFront, invalidationPath } from './cloudfront.ts'
import type { Origin } from './cloudfront.ts'
import type { KeyCdn } from './keycdn.ts'
import { cloudFrontAccount, keyCdnAccount } from './login.ts'
import { METHOD_LABELS } from './types.ts'
import type { CdnProvider } from './types.ts'
import { readWebsite, websiteDomain, writeWebsite } from './website.ts'

export type { CdnProvider } from './types.ts'

/** Remembers what was read, so that links can be offered without asking the service again. */
class Known {
  readonly #name: string
  readonly #volumes = new Map<string, Map<CdnMethod, CdnDistribution>>()
  constructor(name: string) { this.#name = name }

  keep(volume: string, d: CdnDistribution): CdnDistribution {
    const methods = this.#volumes.get(volume) ?? new Map<CdnMethod, CdnDistribution>()
    this.#volumes.set(volume, methods.set(d.method, d))
    return d
  }
  index(volume: string, method: CdnMethod): string | undefined { return this.#volumes.get(volume)?.get(method)?.indexDocument }
  /** `path` is encoded and starts with a slash. */
  urls(volume: string, path: string): UrlEntry[] {
    return [...this.#volumes.get(volume)?.values() ?? []].filter(d => d.enabled && d.url).flatMap(d => {
      const label = d.method === 'website' ? METHOD_LABELS.website : `${this.#name} ${METHOD_LABELS[d.method]}`
      return [
        { kind: 'cdn' as const, url: d.url + path, label: `${label} URL` },
        ...d.cnames.map(c => ({ kind: 'cdn' as const, url: `https://${c}${path}`, label: `${label} URL (${c})` })),
      ]
    })
  }
}

const STREAMING = 'Amazon CloudFront discontinued streaming (RTMP) distributions on December 31, 2020.'

/** Ends requests and prompts when the connection is closed. */
function lifetime() {
  const closed = new AbortController()
  return { signal: (options?: OpOptions) => options?.signal ? AbortSignal.any([options.signal, closed.signal]) : closed.signal, close: () => closed.abort() }
}

/** Distributions of S3 buckets: CloudFront with the bucket or its website endpoint as origin, and the website endpoint itself. */
export function createCloudFrontCdn({ host, context, s3 }: { host: Host; context: SessionContext; s3: S3Access }): CdnProvider {
  const { credentials } = s3
  if (!credentials) throw new BackendError('unsupported', 'CloudFront is not available for anonymous connections.')
  const cloudFront = new CloudFront(context, credentials, host.region || s3.region)
  const known = new Known('CloudFront')
  const { signal: until, close } = lifetime()
  const bucketOf = (volume: PathRef): string => {
    const bucket = volumeOf(volume.path)
    if (!bucket) throw new BackendError('invalid-argument', 'Choose a bucket.')
    return bucket
  }
  const originOf = async (bucket: string, method: CdnMethod, signal: AbortSignal): Promise<Origin> => {
    const region = await s3.bucketRegion(bucket, signal)
    const name = bucket.toLowerCase()
    if (method === 'website-cdn') {
      const domain = websiteDomain(bucket, region, s3.dnsSuffix)
      return { method, domain, matches: d => d === domain.toLowerCase(), server: { secure: false, port: 80, path: '' }, logBucket: bucket }
    }
    if (method !== 'download') throw new BackendError('unsupported', method === 'streaming' ? STREAMING : 'Not available for buckets.')
    // Older distributions name the bucket as `<bucket>.s3.amazonaws.com` or `<bucket>.s3-<region>.amazonaws.com`.
    const matches = (d: string) => d.startsWith(`${name}.s3`) && /^\.s3(?:[.-](?:dualstack\.)?[a-z]+-[a-z0-9-]+)?\.amazonaws\.com(?:\.cn)?$/.test(d.slice(name.length))
    return { method, domain: `${bucket}.s3.${region}.${s3.dnsSuffix}`, matches, logBucket: bucket }
  }
  return {
    name: 'Amazon CloudFront',
    supports: { index: true, cname: true, logging: true, analytics: false },
    methods: () => ['download', 'website', 'website-cdn'],
    async read(volume, method, options) {
      const bucket = bucketOf(volume)
      const signal = until(options)
      return known.keep(bucket, method === 'website' ? await readWebsite(s3, bucket, signal) : await cloudFront.read(await originOf(bucket, method, signal), signal))
    },
    async write(volume, distribution, options) {
      const bucket = bucketOf(volume)
      const signal = until(options)
      const { method } = distribution
      return known.keep(bucket, method === 'website' ? await writeWebsite(s3, bucket, distribution, signal)
        : await cloudFront.write(await originOf(bucket, method, signal), distribution, signal))
    },
    async purge(volume, method, files, options) {
      const bucket = bucketOf(volume)
      const signal = until(options)
      if (method === 'website') throw new BackendError('unsupported', 'The website endpoint has no cache that could be purged.')
      const paths = purgePaths(files.map(f => ({ path: '/' + keyOf(f.path), folder: isFolder(f) })), known.index(bucket, method))
      await cloudFront.invalidate(await originOf(bucket, method, signal), paths, signal)
    },
    urls: file => known.urls(volumeOf(file.path) ?? '', '/' + encodePath(keyOf(file.path))),
    close,
  }
}

/** Invalidation paths; the default root object is cached under `/` too. */
function purgePaths(files: { path: string; folder: boolean }[], index: string | undefined): string[] {
  const paths = new Set<string>()
  for (const { path, folder } of files) {
    if (folder) paths.add(invalidationPath(path === '/' ? '/' : path + '/') + '*')
    else {
      paths.add(invalidationPath(path))
      if (index !== undefined && path === '/' + index) paths.add('/')
    }
  }
  return paths.has('/*') ? ['/*'] : [...paths]
}

/**
 * Distribution with the web server of an FTP, SFTP or WebDAV bookmark as origin. The origin is the Web URL of the
 * bookmark, its path (`defaultPath`) is the document root. The option `cdn.provider` selects CloudFront or KeyCDN.
 */
export function createCustomOriginCdn({ host, context }: { host: Host; descriptor: ProtocolDescriptor; context: SessionContext }): CdnProvider {
  const web = webServer(host)
  const keyCdn = context.options.getString('cdn.provider', 'cloudfront') === 'keycdn'
  const known = new Known(keyCdn ? 'KeyCDN' : 'CloudFront')
  const { signal: until, close } = lifetime()
  const origin: Origin = {
    method: 'custom', domain: web.hostname, url: web.origin + web.path, matches: d => d === web.hostname.toLowerCase(),
    server: { secure: web.secure, port: web.port, path: web.path },
  }
  const root = host.defaultPath && host.defaultPath !== '/' ? host.defaultPath.replace(/\/+$/, '') : '/'
  /** Path below the document root. */
  const relative = (path: string): string => path === root ? '/' : root !== '/' && isDescendant(path, root) ? path.slice(root.length) : path

  type Account = { kind: 'cloudfront'; cdn: CloudFront } | { kind: 'keycdn'; cdn: KeyCdn }
  let account: Promise<Account> | undefined
  const connect = (signal: AbortSignal): Promise<Account> => {
    if (!account) {
      account = keyCdn
        ? keyCdnAccount(host, context, cdn => cdn.read(web.origin, 'custom', signal)).then(cdn => ({ kind: 'keycdn' as const, cdn }))
        : cloudFrontAccount(host, context, cdn => cdn.read(origin, signal)).then(cdn => ({ kind: 'cloudfront' as const, cdn }))
      account.catch(() => { account = undefined })
    }
    return account
  }
  const check = (method: CdnMethod) => { if (method !== 'custom') throw new BackendError('unsupported', method === 'streaming' ? STREAMING : 'Only custom origin distributions are available for this server.') }
  return {
    name: keyCdn ? 'KeyCDN' : 'Amazon CloudFront',
    supports: { index: !keyCdn, cname: true, logging: !keyCdn, analytics: false },
    methods: () => ['custom'],
    async read(_volume, method, options) {
      check(method)
      const signal = until(options)
      const a = await connect(signal)
      return known.keep('', a.kind === 'keycdn' ? await a.cdn.read(web.origin, method, signal) : await a.cdn.read(origin, signal))
    },
    async write(_volume, distribution, options) {
      check(distribution.method)
      const signal = until(options)
      const a = await connect(signal)
      return known.keep('', a.kind === 'keycdn' ? await a.cdn.write(web.origin, distribution, signal) : await a.cdn.write(origin, distribution, signal))
    },
    async purge(_volume, method, files, options) {
      check(method)
      const signal = until(options)
      const a = await connect(signal)
      const targets = files.map(f => ({ path: relative(f.path), folder: isFolder(f) }))
      if (a.kind === 'cloudfront') return a.cdn.invalidate(origin, purgePaths(targets, known.index('', method)), signal)
      return a.cdn.purge(web.origin, targets.some(t => t.folder) ? undefined : targets.map(t => web.path + encodePath(t.path)), signal)
    },
    urls(file) {
      const path = encodePath(relative(file.path))
      // KeyCDN zones have no origin path, so the path of the Web URL stays part of the link.
      return known.urls('', (keyCdn ? web.path : '') + path)
    },
    close() {
      close()
      void account?.then(a => { if (a.kind === 'keycdn') a.cdn.close() }, () => undefined)
    },
  }
}

function webServer(host: Host): { secure: boolean; hostname: string; port: number; origin: string; path: string } {
  let url: URL
  try { url = new URL(host.webUrl || `http://${host.hostname}`) } catch { url = new URL(`http://${host.hostname}`) }
  const secure = url.protocol === 'https:'
  return { secure, hostname: url.hostname, port: Number(url.port) || (secure ? 443 : 80), origin: url.origin, path: url.pathname.replace(/\/+$/, '') }
}
