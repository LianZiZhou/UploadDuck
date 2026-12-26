import { randomUUID } from 'node:crypto'
import type { CdnDistribution, CdnMethod, LoggingConfig, SessionContext } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import type { XmlNode } from '../../core/net/xml.ts'
import { child, childrenOf, textOf } from '../../core/net/xml.ts'
import { providerCall } from '../s3/auth/client.ts'
import { endpointOf } from '../s3/auth/endpoints.ts'
import type { AwsCredentialsProvider } from '../s3/types.ts'
import { element, items, list, replace, serialize, setText } from './tree.ts'
import { NO_DISTRIBUTION } from './types.ts'

const API = '/2020-05-31'
const NAMESPACE = 'http://cloudfront.amazonaws.com/doc/2020-05-31/'
/** AWS managed cache policy `CachingOptimized`. */
const CACHE_POLICY = '658327ea-f89d-4fab-a63d-7e88639e58f6'
/** Paths in progress per distribution. */
const INVALIDATION_LIMIT = 3000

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

  async read(origin: Origin, signal?: AbortSignal): Promise<CdnDistribution> {
    const found = await this.#find(origin, signal)
    return found ? describe(origin, (await this.#get(found, signal)).distribution) : { method: origin.method, enabled: false, status: NO_DISTRIBUTION, origin: origin.url ?? origin.domain, cnames: [] }
  }

  /** Creates the distribution when it is enabled for the first time, otherwise updates it. */
  async write(origin: Origin, wanted: CdnDistribution, signal?: AbortSignal): Promise<CdnDistribution> {
    for (let attempt = 0; ; attempt++) {
      const id = await this.#find(origin, signal)
      if (!id && !wanted.enabled) return this.read(origin, signal)
      try {
        if (!id) {
          const config = newConfig(origin)
          apply(config, wanted, origin)
          return describe(origin, await this.#send('POST', '/distribution', config, undefined, signal))
        }
        const { etag, distribution } = await this.#get(id, signal)
        const config = child(distribution, 'DistributionConfig')
        if (!config) throw new BackendError('interoperability', 'CloudFront returned no distribution configuration')
        const before = serialize(config, NAMESPACE)
        apply(config, wanted, origin)
        if (serialize(config, NAMESPACE) === before) return describe(origin, distribution)
        return describe(origin, await this.#send('PUT', `/distribution/${id}/config`, config, etag, signal))
      } catch (e) {
        // Somebody else changed the distribution between reading and writing.
        const outdated = e instanceof BackendError && (e.status === 412 || /If-Match/i.test(e.message))
        if (!outdated || attempt >= 2) throw e
      }
    }
  }

  async invalidate(origin: Origin, paths: string[], signal?: AbortSignal): Promise<void> {
    const id = await this.#find(origin, signal)
    if (!id) throw new BackendError('not-found', 'There is no CloudFront distribution to invalidate files of.')
    for (let i = 0; i < paths.length; i += INVALIDATION_LIMIT) {
      const batch = element('InvalidationBatch', list('Paths', paths.slice(i, i + INVALIDATION_LIMIT).map(p => element('Path', p))), element('CallerReference', randomUUID()))
      await this.#call({ method: 'POST', path: `/distribution/${id}/invalidation`, body: batch }, signal)
    }
  }

  /** Id of the distribution for an origin, preferring enabled ones. */
  async #find(origin: Origin, signal?: AbortSignal): Promise<string | undefined> {
    let marker: string | undefined
    let found: string | undefined
    do {
      const { root } = await this.#call({ method: 'GET', path: '/distribution', query: { MaxItems: '100', Marker: marker } }, signal)
      for (const summary of childrenOf(child(root, 'Items'), 'DistributionSummary')) {
        if (!items(summary, 'Origins', 'Origin').some(o => isOrigin(o, origin))) continue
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

function isOrigin(node: XmlNode, origin: Origin): boolean {
  const domain = textOf(node, 'DomainName')?.toLowerCase()
  if (!domain || !origin.matches(domain)) return false
  if (!origin.server) return true
  return child(node, 'CustomOriginConfig') !== undefined && (textOf(node, 'OriginPath') ?? '') === origin.server.path
}

function statusOf(distribution: XmlNode): string {
  const status = textOf(distribution, 'Status') === 'InProgress' ? 'In Progress' : textOf(distribution, 'Status') ?? 'Unknown'
  const invalidations = Number(textOf(distribution, 'InProgressInvalidationBatches') ?? 0)
  return invalidations > 0 ? `${status}, ${invalidations} invalidations in progress` : status
}

function describe(origin: Origin, distribution: XmlNode): CdnDistribution {
  const config = child(distribution, 'DistributionConfig')
  const id = textOf(distribution, 'Id')
  const domain = textOf(distribution, 'DomainName')
  const index = textOf(config, 'DefaultRootObject')
  const log = child(config, 'Logging')
  const logging: LoggingConfig = { enabled: textOf(log, 'Enabled') === 'true' }
  const target = textOf(log, 'Bucket')?.replace(/\.s3[.-][a-z0-9.-]*$/, '')
  const prefix = textOf(log, 'Prefix')
  if (target) logging.target = target
  if (prefix) logging.prefix = prefix
  return {
    ...(id && { id }), method: origin.method, enabled: textOf(config, 'Enabled') === 'true', status: statusOf(distribution),
    origin: origin.url ?? origin.domain, ...(domain && { url: `https://${domain}` }),
    cnames: items(config, 'Aliases', 'CNAME').map(n => n.text), ...(index && { indexDocument: index }), logging,
  }
}

function apply(config: XmlNode, wanted: CdnDistribution, origin: Origin): void {
  setText(config, 'Enabled', String(wanted.enabled))
  setText(config, 'DefaultRootObject', (wanted.indexDocument ?? '').replace(/^\/+/, ''))
  const cnames = [...new Set(wanted.cnames.map(c => c.trim().toLowerCase()).filter(Boolean))]
  if (cnames.join() !== items(config, 'Aliases', 'CNAME').map(n => n.text).join()) replace(config, list('Aliases', cnames.map(c => element('CNAME', c))))
  const { logging } = wanted
  if (!logging) return
  const current = child(config, 'Logging')
  if (!logging.enabled && textOf(current, 'Enabled') !== 'true') return
  const target = logging.target || origin.logBucket
  if (logging.enabled && !target) throw new BackendError('invalid-argument', 'Choose the bucket that receives the access logs.')
  replace(config, element('Logging',
    element('Enabled', String(logging.enabled)), element('IncludeCookies', textOf(current, 'IncludeCookies') || 'false'),
    element('Bucket', logging.enabled ? `${target}.s3.amazonaws.com` : ''), element('Prefix', logging.enabled ? logging.prefix ?? 'logs/' : '')))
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

/** Escapes what RFC 1738 calls unsafe; CloudFront compares all other characters literally. */
export function invalidationPath(path: string): string {
  return encodeURI(path.toWellFormed()).replace(/[?#~]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
}
