import { randomUUID } from 'node:crypto'
import type { CdnDistribution, CdnMethod, LoggingConfig, SessionContext } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import type { XmlNode } from '../../core/net/xml.ts'
import { child, childrenOf, textOf } from '../../core/net/xml.ts'
import { sleep } from '../../core/util/async.ts'
import { awsCodeOf, providerCall } from '../s3/auth/client.ts'
import { endpointOf } from '../s3/auth/endpoints.ts'
import type { AwsCredentialsProvider } from '../s3/types.ts'
import { element, items, list, replace, serialize, setText } from './tree.ts'
import { NO_DISTRIBUTION } from './types.ts'
import type { Distribution } from './types.ts'

const API = '/2020-05-31'
const NAMESPACE = 'http://cloudfront.amazonaws.com/doc/2020-05-31/'
/** AWS managed cache policy `CachingOptimized`. */
const CACHE_POLICY = '658327ea-f89d-4fab-a63d-7e88639e58f6'
/** Quotas per second; a wildcard counts for all files it covers. */
const PATHS_PER_SECOND = 150
/** As many are free every month, all further ones are charged. */
const PATHS_LIMIT = 1000

/** Where a distribution fetches its files. */
export interface Origin {
  method: CdnMethod
  domain: string
  /** Shown to the user, defaults to `domain`. */
  url?: string
  /** Recognises the same origin written differently. */
  matches(domain: string): boolean
  /** Any web server; absent for the REST endpoint of a bucket. */
  server?: { secure: boolean; port: number; path: string }
  /** Bucket for access logs when none is chosen. */
  logBucket?: string
}

interface Versioned { etag: string; distribution: XmlNode }
type Settings = Pick<CdnDistribution, 'enabled' | 'indexDocument' | 'cnames' | 'logging'>

export class CloudFront {
  readonly #context: SessionContext
  readonly #credentials: AwsCredentialsProvider
  readonly #region: string | undefined

  /** `region` only selects the AWS partition, the service is global. */
  constructor(context: SessionContext, credentials: AwsCredentialsProvider, region?: string) {
    this.#context = context
    this.#credentials = credentials
    this.#region = region
  }

  async read(origin: Origin, signal?: AbortSignal): Promise<Distribution> {
    const found = await this.#find(origin, signal)
    return found ? describe(origin, (await this.#get(found, signal)).distribution) : { method: origin.method, enabled: false, status: NO_DISTRIBUTION, origin: origin.url ?? origin.domain, cnames: [] }
  }

  /**
   * Creates the distribution when it is enabled for the first time, otherwise updates the one that `read` returned. Only the
   * differences to `shown` are applied, because others may have changed the distribution since then.
   */
  async write(origin: Origin, wanted: CdnDistribution, shown: Settings | undefined, signal?: AbortSignal): Promise<Distribution> {
    for (let attempt = 0; ; attempt++) {
      const id = wanted.id ?? await this.#find(origin, signal)
      if (!id && !wanted.enabled) return this.read(origin, signal)
      try {
        if (!id) {
          const config = newConfig(origin)
          apply(config, wanted, settingsOf(config), origin)
          return describe(origin, await this.#send('POST', '/distribution', config, undefined, signal))
        }
        const { etag, distribution } = await this.#get(id, signal)
        const config = child(distribution, 'DistributionConfig')
        if (!config) throw new BackendError('interoperability', 'CloudFront returned no distribution configuration')
        const before = serialize(config, NAMESPACE)
        apply(config, wanted, shown ?? settingsOf(config), origin)
        if (serialize(config, NAMESPACE) === before) return describe(origin, distribution)
        return describe(origin, await this.#send('PUT', `/distribution/${id}/config`, config, etag, signal))
      } catch (e) {
        if (!id && awsCodeOf(e) === 'DistributionAlreadyExists') {
          // The caller reference is known: our first attempt was executed, but its answer got lost.
          const created = await this.read(origin, signal)
          if (created.id) return created
        }
        // Somebody else changed the distribution between reading and writing.
        const outdated = e instanceof BackendError && (e.status === 412 || /If-Match/i.test(e.message))
        if (!outdated || attempt >= 2) throw e
      }
    }
  }

  async invalidate(id: string, paths: string[], signal?: AbortSignal): Promise<void> {
    if (paths.length > PATHS_LIMIT) {
      throw new BackendError('invalid-argument', `Amazon charges for every invalidation path beyond ${PATHS_LIMIT.toLocaleString('en')} per month, and ${paths.length.toLocaleString('en')} are selected. Invalidate their folder or the bucket instead, which counts as one path.`)
    }
    const files = paths.filter(p => !p.endsWith('*'))
    const batches = Array.from({ length: Math.ceil(files.length / PATHS_PER_SECOND) }, (_, i) => files.slice(i * PATHS_PER_SECOND, (i + 1) * PATHS_PER_SECOND))
    batches.push(...paths.filter(p => p.endsWith('*')).map(p => [p]))
    for (const [i, batch] of batches.entries()) {
      if (i) await sleep(1000, signal)
      const body = element('InvalidationBatch', list('Paths', batch.map(p => element('Path', p))), element('CallerReference', randomUUID()))
      await this.#call({ method: 'POST', path: `/distribution/${id}/invalidation`, body }, signal)
    }
  }

  /** Id of the distribution whose files come from an origin, preferring enabled ones. */
  async #find(origin: Origin, signal?: AbortSignal): Promise<string | undefined> {
    let marker: string | undefined
    let found: string | undefined
    do {
      const { root } = await this.#call({ method: 'GET', path: '/distribution', query: { MaxItems: '100', Marker: marker } }, signal)
      for (const summary of childrenOf(child(root, 'Items'), 'DistributionSummary')) {
        if (!mainOrigins(summary).some(o => isOrigin(o, origin))) continue
        const id = textOf(summary, 'Id')
        if (textOf(summary, 'Enabled') === 'true') return id
        found ??= id
      }
      marker = textOf(root, 'IsTruncated') === 'true' ? textOf(root, 'NextMarker') : undefined
    } while (marker)
    return found
  }

  async #get(id: string, signal?: AbortSignal): Promise<Versioned> {
    const { etag, root } = await this.#call({ method: 'GET', path: `/distribution/${id}` }, signal)
    return { etag, distribution: root }
  }

  async #send(method: string, path: string, body: XmlNode, etag: string | undefined, signal?: AbortSignal): Promise<XmlNode> {
    return (await this.#call({ method, path, body, ...(etag && { etag }) }, signal)).root
  }

  #call(r: { method: string; path: string; query?: Record<string, string | undefined>; body?: XmlNode; etag?: string }, signal?: AbortSignal): Promise<{ etag: string; root: XmlNode }> {
    const { url, region } = endpointOf('cloudfront', this.#region, this.#context.options)
    return providerCall(this.#context, this.#credentials, { service: 'cloudfront', region }, {
      method: r.method, url: url + API + r.path, ...(r.query && { query: r.query }), ...(signal && { signal }),
      ...(r.body && { body: serialize(r.body, NAMESPACE) }), headers: { 'if-match': r.etag, ...(r.body && { 'content-type': 'application/xml' }) },
    }, async response => ({ etag: response.header('etag') ?? '', root: await response.xml() }))
  }
}

/**
 * Origins of the default cache behavior. Others only serve some paths of a distribution that belongs to another site, which
 * must not be changed or switched off.
 */
function mainOrigins(config: XmlNode | undefined): XmlNode[] {
  const target = textOf(config, 'DefaultCacheBehavior', 'TargetOriginId')
  const group = items(config, 'OriginGroups', 'OriginGroup').find(g => textOf(g, 'Id') === target)
  const ids = group ? items(group, 'Members', 'OriginGroupMember').map(m => textOf(m, 'OriginId')) : [target]
  return items(config, 'Origins', 'Origin').filter(o => ids.includes(textOf(o, 'Id')))
}

function isOrigin(node: XmlNode, origin: Origin): boolean {
  const domain = textOf(node, 'DomainName')?.toLowerCase()
  if (!domain || !origin.matches(domain)) return false
  if (!origin.server) return true
  return child(node, 'CustomOriginConfig') !== undefined && (textOf(node, 'OriginPath') ?? '') === origin.server.path
}

function statusOf(distribution: XmlNode): string {
  if (textOf(distribution, 'Status') === 'InProgress') return 'In Progress'
  const invalidations = Number(textOf(distribution, 'InProgressInvalidationBatches') ?? 0)
  return invalidations > 0 ? `Deployed, invalidations in progress: ${invalidations}` : 'Deployed'
}

function loggingOf(config: XmlNode | undefined): LoggingConfig {
  const log = child(config, 'Logging')
  // The name of the bucket itself may contain `.s3-`.
  const target = textOf(log, 'Bucket')?.replace(/^(.+)\.s3[.-].*$/, '$1')
  const prefix = textOf(log, 'Prefix')
  return { enabled: textOf(log, 'Enabled') === 'true', ...(target && { target }), ...(prefix && { prefix }) }
}

function settingsOf(config: XmlNode | undefined): Settings {
  const index = textOf(config, 'DefaultRootObject')
  return { enabled: textOf(config, 'Enabled') === 'true', cnames: items(config, 'Aliases', 'CNAME').map(n => n.text), ...(index && { indexDocument: index }), logging: loggingOf(config) }
}

function describe(origin: Origin, distribution: XmlNode): Distribution {
  const config = child(distribution, 'DistributionConfig')
  const id = textOf(distribution, 'Id')
  const domain = textOf(distribution, 'DomainName')
  // The path of a web server is part of the origin that was looked for.
  const originPath = origin.server ? undefined : textOf(mainOrigins(config).find(o => isOrigin(o, origin)), 'OriginPath')
  return {
    ...(id && { id }), method: origin.method, status: statusOf(distribution), origin: origin.url ?? origin.domain,
    ...(domain && { url: `https://${domain}` }), ...settingsOf(config), ...(originPath && { originPath }),
  }
}

/** Changes what differs between `shown` and `wanted`. */
function apply(config: XmlNode, wanted: Settings, shown: Settings, origin: Origin): void {
  if (wanted.enabled !== shown.enabled) setText(config, 'Enabled', String(wanted.enabled))
  if ((wanted.indexDocument ?? '') !== (shown.indexDocument ?? '')) setText(config, 'DefaultRootObject', (wanted.indexDocument ?? '').replace(/^\/+/, ''))
  const names = (list: string[]) => new Set(list.map(c => c.trim().toLowerCase()).filter(Boolean))
  const [before, after, present] = [names(shown.cnames), names(wanted.cnames), names(settingsOf(config).cnames)]
  const cnames = [...present].filter(c => !before.has(c) || after.has(c)).concat([...after].filter(c => !before.has(c) && !present.has(c)))
  if (cnames.join() !== [...present].join()) replace(config, list('Aliases', cnames.map(c => element('CNAME', c))))
  const { logging } = wanted
  if (!logging || (['enabled', 'target', 'prefix'] as const).every(k => logging[k] === shown.logging?.[k])) return
  const known = loggingOf(config)
  const target = logging.target || known.target || origin.logBucket
  if (logging.enabled && !target) throw new BackendError('invalid-argument', 'Choose the bucket that receives the access logs.')
  // AWS does not document how a log bucket is named in China and the European Sovereign Cloud.
  if (logging.enabled && target !== known.target && /\.amazonaws\.(com\.cn|eu)$/.test(origin.domain)) throw new BackendError('unsupported', 'The service is not available', { title: 'Access logs', path: '/' + target })
  const node = child(config, 'Logging') ?? element('Logging', element('Enabled'), element('IncludeCookies', 'false'))
  setText(node, 'Enabled', String(logging.enabled))
  if (!logging.enabled || target !== known.target) setText(node, 'Bucket', logging.enabled ? `${target}.s3.amazonaws.com` : '')
  setText(node, 'Prefix', logging.enabled ? logging.prefix ?? (known.enabled ? known.prefix ?? '' : 'logs/') : '')
  replace(config, node)
}

function newConfig(origin: Origin): XmlNode {
  const { server } = origin
  const id = `UploadDuck-${origin.domain}`
  return element('DistributionConfig',
    element('CallerReference', randomUUID()),
    list('Aliases', []),
    element('DefaultRootObject'),
    list('Origins', [element('Origin',
      element('Id', id), element('DomainName', origin.domain), element('OriginPath', server?.path ?? ''),
      server ? element('CustomOriginConfig',
        element('HTTPPort', String(server.secure ? 80 : server.port)), element('HTTPSPort', String(server.secure ? server.port : 443)),
        element('OriginProtocolPolicy', server.secure ? 'https-only' : 'http-only'),
        list('OriginSslProtocols', ['TLSv1', 'TLSv1.1', 'TLSv1.2'].map(p => element('SslProtocol', p))))
        : element('S3OriginConfig', element('OriginAccessIdentity')))]),
    element('DefaultCacheBehavior',
      element('TargetOriginId', id), element('ViewerProtocolPolicy', 'allow-all'), element('Compress', 'true'), element('CachePolicyId', CACHE_POLICY)),
    element('Comment', 'Created by UploadDuck'),
    element('Logging', element('Enabled', 'false'), element('IncludeCookies', 'false'), element('Bucket'), element('Prefix')),
    element('PriceClass', 'PriceClass_All'),
    element('Enabled', 'true'),
    element('HttpVersion', 'http2and3'),
    element('IsIPV6Enabled', 'true'))
}

/**
 * Escapes what RFC 1738 calls unsafe; CloudFront compares all other characters literally. It does not support `~` at all, so
 * everything with the same beginning is invalidated instead.
 */
export function invalidationPath(path: string): string {
  return encodeURI(path.toWellFormed()).replace(/~[^]*$/, '*').replace(/[?#]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
}
