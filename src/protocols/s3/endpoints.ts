import { isIP } from 'node:net'
import type { Host, ProtocolDescriptor } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { isServerName } from '../../core/net/connector.ts'
import { encodePath, encodeRfc3986 } from '../../core/util/paths.ts'
import { partition } from './choices.ts'

/** What the host name of a bookmark says about the service behind it. */
export interface S3Endpoint {
  hostname: string
  port: number
  secure: boolean
  /** Path prefix of all requests, without trailing slash; usually empty. */
  context: string
  /** Amazon Web Services, not a compatible store. */
  aws: boolean
  /** Suffix of the AWS partition: `amazonaws.com`, `amazonaws.com.cn` in China or `amazonaws.eu` in the European Sovereign Cloud. */
  dnsSuffix: string
  /** A public AWS endpoint, for which host names of other regions can be derived. False for access points and VPC endpoints. */
  derivable: boolean
  region?: string
  /** Bucket named in the host name. */
  bucket?: string | undefined
  fips: boolean
  /** Service name in signatures. */
  service: string
  /** ARN of the access point that takes the place of `bucket`. */
  arn?: string
}

const REGION = '[a-z]{2,4}(?:-[a-z]+)+-\\d+'
const SUFFIX = '(amazonaws\\.(?:com(?:\\.cn)?|eu))'
const PUBLIC = new RegExp(`^(?:(.+)\\.)?s3(-fips)?(?:-accelerate|-external-1)?(?:\\.dualstack)?(?:[.-](${REGION}))?\\.${SUFFIX}$`)
const ACCESS_POINT = new RegExp(`^([^.]+)(?:\\.(op-[^.]+))?\\.s3-(accesspoint|object-lambda|outposts)(-fips)?(?:\\.dualstack)?\\.(${REGION})\\.${SUFFIX}$`)
const VPC = new RegExp(`^(?:(.+)\\.)?(bucket|accesspoint)\\.vpce-[^.]+\\.s3\\.(${REGION})\\.vpce\\.${SUFFIX}$`)

/** Access points are named `<name>-<account>` in host names. */
function arnOf(point: string, region: string, outpost?: string): string | undefined {
  const m = /^(.+)-(\d{12})$/.exec(point)
  return m ? `arn:${partition(region)}:${outpost ? 's3-outposts' : 's3'}:${region}:${m[2]}:${outpost ? `outpost/${outpost}` : `accesspoint/${m[1]}`}` : undefined
}

export function parseEndpoint(host: Host, descriptor: ProtocolDescriptor): S3Endpoint {
  const hostname = (host.hostname || descriptor.defaultHostname || 's3.amazonaws.com').toLowerCase().replace(/\.$/, '')
  const context = descriptor.context ? '/' + descriptor.context.split('/').filter(Boolean).join('/') : ''
  const base = { hostname, port: host.port || descriptor.defaultPort, secure: descriptor.secure, context: context === '/' ? '' : context, service: 's3' }
  // Anything else could end the host name in a URL, so that the keys for Amazon go to another server.
  const plain = /^[a-z0-9._-]+$/.test(hostname) ? hostname : ''
  let m = PUBLIC.exec(plain)
  if (m) return { ...base, aws: true, derivable: true, fips: !!m[2], dnsSuffix: m[4]!, ...(m[1] && { bucket: m[1] }), ...(m[3] && { region: m[3] }) }
  m = ACCESS_POINT.exec(plain)
  if (m) {
    const arn = m[3] === 'object-lambda' ? undefined : arnOf(m[1]!, m[5]!, m[2])
    return { ...base, aws: true, derivable: false, fips: !!m[4], dnsSuffix: m[6]!, bucket: m[1]!, region: m[5]!, service: m[3] === 'accesspoint' ? 's3' : `s3-${m[3]}`, ...(arn && { arn }) }
  }
  m = VPC.exec(plain)
  if (m) {
    const arn = m[2] === 'accesspoint' && m[1] ? arnOf(m[1], m[3]!) : undefined
    return { ...base, aws: true, derivable: false, fips: false, dnsSuffix: m[4]!, region: m[3]!, ...(m[1] && { bucket: m[1] }), ...(arn && { arn }) }
  }
  return { ...base, aws: false, derivable: false, fips: false, dnsSuffix: 'amazonaws.com', ...(regionOf(hostname) && { region: regionOf(hostname)! }) }
}

/** Region that compatible providers put into the host name, e.g. `s3.eu-central-003.example.com`, `fra1.example.com` or `auto`. */
function regionOf(hostname: string): string | undefined {
  if (hostname.endsWith('.r2.cloudflarestorage.com')) return 'auto'
  return /^(?:.+\.)?s3[.-]([a-z]{2,}-[a-z0-9-]*\d)\./.exec(hostname)?.[1]
}

/** Longest of the known regions of a provider that is part of the host name. */
export function regionInHost(hostname: string, regions: string[] = []): string | undefined {
  return regions.filter(r => `.${hostname}.`.replace(/-/g, '.').includes(`.${r.toLowerCase().replace(/-/g, '.')}.`)).sort((a, b) => b.length - a.length)[0]
}

/** Region that signs requests without a bucket when nothing else is known. */
export function homeRegion(endpoint: S3Endpoint): string { return { 'amazonaws.com.cn': 'cn-north-1', 'amazonaws.eu': 'eusc-de-east-1' }[endpoint.dnsSuffix] ?? 'us-east-1' }

/** Names that work as a DNS label sequence, as required by virtual-host style requests. */
export function isDnsName(bucket: string): boolean {
  return bucket.length >= 3 && bucket.length <= 63 && /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(bucket) && !/\.\.|\.-|-\./.test(bucket) && !isIP(bucket)
}

export interface Addressing { region: string; pathStyle: boolean; dualstack: boolean; accelerate: boolean }
/** `bucketInHost`: the bucket is named by the host name and not by the path. */
export interface Location { url: URL; bucketInHost: boolean }

function origin(e: S3Endpoint, hostname: string): string {
  const standard = e.secure ? 443 : 80
  if (!isServerName(hostname)) throw new BackendError('invalid-argument', 'The host name of the server is not valid')
  return `${e.secure ? 'https' : 'http'}://${isIP(hostname) === 6 ? `[${hostname}]` : hostname}${e.port === standard ? '' : ':' + e.port}`
}

/** AWS host name for requests to buckets in `region`. */
function regionalHost(e: S3Endpoint, region: string, dualstack: boolean): string {
  // Regions are learned from answers and must not lead to other hosts.
  if (!/^[a-z0-9-]+$/.test(region)) throw new BackendError('interoperability', 'Invalid region name')
  return `s3${e.fips ? '-fips' : ''}${dualstack ? '.dualstack' : ''}.${region}.${e.dnsSuffix}`
}

/** URL of the service, a bucket or an object. */
export function locate(e: S3Endpoint, bucket: string | undefined, key: string | undefined, a: Addressing): Location {
  const path = key ? '/' + encodePath(key) : ''
  if (bucket === undefined) {
    const hostname = !e.derivable ? e.hostname : e.region ? regionalHost(e, e.region, false) : `s3${e.fips ? '-fips' : ''}.${e.dnsSuffix}`
    return { url: build(origin(e, hostname), e.context + '/'), bucketInHost: false }
  }
  if (!e.derivable && bucket === e.bucket) return { url: build(origin(e, e.hostname), e.context + (path || '/')), bucketInHost: true }
  // A wildcard certificate covers one label only, so names with dots cannot be part of a TLS host name.
  const virtual = !a.pathStyle && isDnsName(bucket) && !(e.secure && bucket.includes('.')) && !isIP(e.hostname) && e.hostname.includes('.')
  if (virtual && a.accelerate && e.derivable) {
    return { url: build(origin(e, `${bucket}.s3-accelerate${a.dualstack ? '.dualstack' : ''}.${e.dnsSuffix}`), path || '/'), bucketInHost: true }
  }
  // A bucket whose name the server has told need not be part of the host name.
  const named = e.bucket !== undefined && e.hostname.startsWith(e.bucket + '.')
  const hostname = e.derivable ? regionalHost(e, a.region, a.dualstack) : named ? e.hostname.slice(e.bucket!.length + 1) : e.hostname
  if (virtual) return { url: build(origin(e, `${bucket}.${hostname}`), e.context + (path || '/')), bucketInHost: true }
  return { url: build(origin(e, hostname), `${e.context}/${encodeRfc3986(bucket)}${path}`), bucketInHost: false }
}

/** URLs collapse `.` and `..` segments, so that such keys address another object. */
export function isAddressable(key: string): boolean { return !key.split('/').some(s => s === '.' || s === '..') }

function build(base: string, path: string): URL {
  const url = new URL(base + path)
  if (url.pathname !== path) throw new BackendError('invalid-filename', 'Names with “.” or “..” as path segment cannot be addressed with HTTP')
  return url
}

/** Region in the host name of an `Endpoint` or `Location` answer. */
export function regionFromHost(hostname: string): string | undefined { return PUBLIC.exec(hostname.toLowerCase())?.[3] }

/** Whether a redirect stays with the service of the connection, which may see signed requests. */
export function isSameService(e: S3Endpoint, hostname: string): boolean {
  // Everybody can get other host names below amazonaws.com, for example for a virtual machine.
  if (e.aws) return e.derivable && PUBLIC.exec(hostname)?.[4] === e.dnsSuffix
  if (hostname === e.hostname || isIP(e.hostname)) return hostname === e.hostname
  const labels = e.hostname.split('.')
  // `example.com` belongs to one provider, `co.uk` does not.
  const domain = labels.slice(/^[a-z]{2,3}\.[a-z]{2}$/.test(labels.slice(-2).join('.')) ? -3 : -2).join('.')
  return hostname.endsWith('.' + (domain.includes('.') ? domain : e.hostname))
}

/**
 * The same resource at the host that a redirect names. Its path and query are not taken over: without the query, a request that
 * changes the ACL of a file would replace the file.
 */
export function relocate(e: S3Endpoint, target: URL, bucket: string | undefined, key: string | undefined): Location {
  const { hostname } = target, secure = target.protocol === 'https:'
  const inHost = bucket !== undefined && hostname.startsWith(bucket + '.')
  const there: S3Endpoint = { ...e, derivable: false, hostname, secure, port: Number(target.port) || (secure ? 443 : 80), bucket: inHost ? bucket : undefined }
  return locate(there, bucket, key, { region: '', pathStyle: true, dualstack: false, accelerate: false })
}
