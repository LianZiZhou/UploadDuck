import type { CdnDistribution, CdnMethod, Host, OpOptions, PathRef, ProtocolDescriptor, SessionContext, UrlEntry } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { basename, encodePath, isDescendant, isFolder, keyOf, volumeOf } from '../../core/util/paths.ts'
import type { S3Access } from '../s3/types.ts'
import { CloudFront, invalidationPath } from './cloudfront.ts'
import type { Origin } from './cloudfront.ts'
import type { KeyCdn } from './keycdn.ts'
import { cloudFrontAccount, keyCdnAccount } from './login.ts'
import { METHOD_LABELS } from './types.ts'
import type { CdnProvider, Distribution } from './types.ts'
import { readWebsite, websiteDomain, writeWebsite } from './website.ts'

export type { CdnProvider } from './types.ts'

/** Remembers what was read, so that links can be offered without asking the service again. */
class Known {
  readonly #name: string
  readonly #volumes = new Map<string, Map<CdnMethod, Distribution>>()
  constructor(name: string) { this.#name = name }

  keep(volume: string, d: Distribution): CdnDistribution {
    const methods = this.#volumes.get(volume) ?? new Map<CdnMethod, Distribution>()
    this.#volumes.set(volume, methods.set(d.method, d))
    const { originPath: _path, insecureNames: _names, ...distribution } = d
    return distribution
  }
  get(volume: string, method: CdnMethod): Distribution | undefined { return this.#volumes.get(volume)?.get(method) }
  /** The state that the user has changed, unless it is one of another distribution. */
  shown(volume: string, { method, id }: CdnDistribution): Distribution | undefined { const d = this.get(volume, method); return d?.id === id ? d : undefined }
  /** `path` is encoded and starts with a slash. */
  urls(volume: string, path: string): UrlEntry[] {
    return [...this.#volumes.get(volume)?.values() ?? []].filter(d => d.enabled).flatMap(d => {
      const label = d.method === 'website' ? METHOD_LABELS.website : `${this.#name} ${METHOD_LABELS[d.method]}`
      const shown = d.originPath ? below(path, encodePath(decode(d.originPath))) : path
      if (shown === undefined) return []
      return [
        ...(d.url ? [{ kind: 'cdn' as const, url: d.url + shown, label: `${label} URL` }] : []),
        ...d.cnames.map(c => ({ kind: 'cdn' as const, url: `${d.insecureNames ? 'http' : 'https'}://${c}${shown}`, label: `${label} URL (${c})` })),
      ]
    })
  }
}

/** `path` relative to `folder`, starting with a slash. */
function below(path: string, folder: string): string | undefined { return path === folder ? '/' : isDescendant(path, folder) ? path.slice(folder.length) : undefined }
function decode(path: string): string { try { return decodeURIComponent(path) } catch { return path } }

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
    const matches = (d: string) => d.startsWith(`${name}.s3`) && /^\.s3(?:[.-](?!website-)(?:dualstack\.)?[a-z]+-[a-z0-9-]+)?\.amazonaws\.(?:com(?:\.cn)?|eu)$/.test(d.slice(name.length))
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
      return known.keep(bucket, method === 'website' ? await writeWebsite(s3, context, bucket, distribution, signal)
        : await cloudFront.write(await originOf(bucket, method, signal), distribution, known.shown(bucket, distribution), signal))
    },
    async purge(volume, method, files, options) {
      const bucket = bucketOf(volume)
      const signal = until(options)
      if (method === 'website') throw new BackendError('unsupported', 'The website endpoint has no cache that could be cleared.')
      const targets = files.map(f => ({ path: '/' + keyOf(f.path), folder: isFolder(f) }))
      // The website endpoint answers requests for every folder with its index document.
      const index = method === 'website-cdn' ? (await readWebsite(s3, bucket, signal)).indexDocument : undefined
      await purgeFiles(cloudFront, known, bucket, await originOf(bucket, method, signal), targets, signal, index)
    },
    urls: file => known.urls(volumeOf(file.path) ?? '', '/' + encodePath(keyOf(file.path))),
    close,
  }
}

interface Target { path: string; folder: boolean }

/** Invalidates files in the distribution that was shown, or that is found now. */
async function purgeFiles(cloudFront: CloudFront, known: Known, volume: string, origin: Origin, files: Target[], signal: AbortSignal, folderIndex?: string): Promise<void> {
  let d = known.get(volume, origin.method)
  if (!d?.id) known.keep(volume, d = await cloudFront.read(origin, signal))
  if (!d.id) throw new BackendError('not-found', 'There is no CloudFront distribution to invalidate files of.')
  const paths = purgePaths(files, d.indexDocument, folderIndex, decode(d.originPath ?? ''))
  if (!paths.length) throw new BackendError('not-found', `The CloudFront distribution only shows the files below ${d.originPath}.`)
  await cloudFront.invalidate(d.id, paths, signal)
}

/** Invalidation paths for a distribution that shows the folder `root`; the default root object is cached under `/` too. */
function purgePaths(files: Target[], index: string | undefined, folderIndex: string | undefined, root: string): string[] {
  const paths = new Set<string>()
  for (const { path, folder } of files) {
    const shown = root ? below(path, root) : path
    if (folder && (shown === '/' || isDescendant(root, path))) paths.add('/*')
    else if (shown === undefined) continue
    else if (folder) paths.add(invalidationPath(shown + '/*'))
    else {
      paths.add(invalidationPath(shown))
      if (index !== undefined && shown === '/' + index) paths.add('/')
      if (folderIndex !== undefined && basename(shown) === folderIndex) paths.add(invalidationPath(shown.slice(0, -folderIndex.length)))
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
  let account: { login: Promise<Account>; signal: AbortSignal } | undefined
  const connect = async (signal: AbortSignal): Promise<Account> => {
    const current = account ??= {
      signal, login: (keyCdn
        ? keyCdnAccount(host, context, cdn => cdn.read(web.origin, 'custom', signal)).then(cdn => ({ kind: 'keycdn' as const, cdn }))
        : cloudFrontAccount(host, context, cdn => cdn.read(origin, signal)).then(cdn => ({ kind: 'cloudfront' as const, cdn }))
      ).catch((e: unknown) => { account = undefined; throw e }),
    }
    try { return await current.login } catch (e) {
      // The caller that began this login was canceled, not this one.
      if (signal.aborted || !current.signal.aborted) throw e
      return connect(signal)
    }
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
      return known.keep('', a.kind === 'keycdn' ? await a.cdn.write(web.origin, distribution, signal) : await a.cdn.write(origin, distribution, known.shown('', distribution), signal))
    },
    async purge(_volume, method, files, options) {
      check(method)
      const signal = until(options)
      const a = await connect(signal)
      const targets = files.map(f => ({ path: relative(f.path), folder: isFolder(f) }))
      if (a.kind === 'cloudfront') return purgeFiles(a.cdn, known, '', origin, targets, signal)
      return a.cdn.purge(web.origin, targets.some(t => t.folder) ? undefined : targets.map(t => web.path + encodePath(t.path)), signal)
    },
    urls(file) {
      const path = encodePath(relative(file.path))
      // KeyCDN zones have no origin path, so the path of the Web URL stays part of the link.
      return known.urls('', (keyCdn ? web.path : '') + path)
    },
    close() {
      close()
      void account?.login.then(a => { if (a.kind === 'keycdn') a.cdn.close() }, () => undefined)
    },
  }
}

function webServer(host: Host): { secure: boolean; hostname: string; port: number; origin: string; path: string } {
  let url: URL
  try { url = new URL(host.webUrl || `http://${host.hostname}`) } catch { url = new URL(`http://${host.hostname}`) }
  const secure = url.protocol === 'https:'
  return { secure, hostname: url.hostname, port: Number(url.port) || (secure ? 443 : 80), origin: url.origin, path: url.pathname.replace(/\/+$/, '') }
}
