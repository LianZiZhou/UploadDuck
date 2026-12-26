import { createHash } from 'node:crypto'
import type { CdnDistribution, SessionContext } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import type { XmlNode } from '../../core/net/xml.ts'
import { child, parseXml, textOf } from '../../core/net/xml.ts'
import type { S3Access } from '../s3/types.ts'
import { element, remove, replace, serialize } from './tree.ts'
import { NO_DISTRIBUTION } from './types.ts'

/** Regions opened before 2014 separate the region with a dash. */
const DASH_REGIONS = new Set(['us-east-1', 'us-west-1', 'us-west-2', 'ap-southeast-1', 'ap-southeast-2', 'ap-northeast-1', 'eu-west-1', 'sa-east-1', 'us-gov-west-1'])

export function websiteDomain(bucket: string, region: string, suffix: string): string {
  return `${bucket}.s3-website${DASH_REGIONS.has(region) ? '-' : '.'}${region}.${suffix}`
}

async function configuration(s3: S3Access, bucket: string, signal?: AbortSignal): Promise<XmlNode | undefined> {
  const response = await s3.request({ bucket, query: { website: '' }, allow: [404], ...(signal && { signal }) })
  const body = await response.buffer()
  if (response.ok) return parseXml(body)
  const error = body.length ? parseXml(body) : undefined
  if (textOf(error, 'Code') === 'NoSuchWebsiteConfiguration') return undefined
  throw new BackendError('not-found', textOf(error, 'Message') ?? `Bucket ${bucket} does not exist`, { path: '/' + bucket, status: 404 })
}

/** Static website hosting of a bucket. */
export async function readWebsite(s3: S3Access, bucket: string, signal?: AbortSignal): Promise<CdnDistribution> {
  const [config, region] = await Promise.all([configuration(s3, bucket, signal), s3.bucketRegion(bucket, signal)])
  const index = textOf(config, 'IndexDocument', 'Suffix')
  const error = textOf(config, 'ErrorDocument', 'Key')
  const domain = websiteDomain(bucket, region, s3.dnsSuffix)
  return {
    method: 'website', enabled: config !== undefined, status: config ? 'Deployed' : NO_DISTRIBUTION, origin: `${bucket}.s3.${region}.${s3.dnsSuffix}`, cnames: [],
    ...(config && { url: `http://${domain}` }), ...(index && { indexDocument: index }), ...(error && { errorDocument: error }),
  }
}

export async function writeWebsite(s3: S3Access, context: SessionContext, bucket: string, wanted: CdnDistribution, signal?: AbortSignal): Promise<CdnDistribution> {
  const current = await configuration(s3, bucket, signal)
  const common = { bucket, query: { website: '' }, ...(signal && { signal }) }
  if (!wanted.enabled) {
    // A bucket has no website that is switched off: its configuration is deleted.
    if (['RoutingRules', 'RedirectAllRequestsTo'].some(name => child(current, name))
      && !await context.login.confirm('Disable website', `The website configuration of ${bucket} contains redirection rules, which are deleted with it. Disable it anyway?`, { ok: 'Disable' })) throw new BackendError('canceled')
    if (current) await s3.send({ ...common, method: 'DELETE' })
    return readWebsite(s3, bucket, signal)
  }
  const redirect = child(current, 'RedirectAllRequestsTo') !== undefined
  // A bucket that redirects everything has no index document; leave it alone until one is entered.
  if (!(redirect && !wanted.indexDocument)) {
    const config = current ?? element('WebsiteConfiguration')
    remove(config, 'RedirectAllRequestsTo')
    replace(config, element('IndexDocument', element('Suffix', wanted.indexDocument || 'index.html')))
    if (wanted.errorDocument) replace(config, element('ErrorDocument', element('Key', wanted.errorDocument)))
    else remove(config, 'ErrorDocument')
    const body = serialize(config, 'http://s3.amazonaws.com/doc/2006-03-01/')
    await s3.send({ ...common, method: 'PUT', body, headers: { 'content-type': 'application/xml', 'content-md5': createHash('md5').update(body).digest('base64') } })
  }
  return readWebsite(s3, bucket, signal)
}
