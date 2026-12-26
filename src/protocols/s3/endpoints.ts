import { isIP } from 'node:net'
import type { Host, ProtocolDescriptor } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { encodePath, encodeRfc3986 } from '../../core/util/paths.ts'

/** What the host name of a bookmark says about the service behind it. */
export interface S3Endpoint {
  hostname: string
  port: number
  secure: boolean
  /** Path prefix of all requests, without trailing slash; usually empty. */
  context: string
  /** Amazon Web Services, not a compatible store. */
  aws: boolean
  /** `amazonaws.com`, or `amazonaws.com.cn` in China. */
  dnsSuffix: string
  /** A public AWS endpoint, for which host names of other regions can be derived. False for access points and VPC endpoints. */
  derivable: boolean
  region?: string
  /** Bucket named in the host name. */
  bucket?: string | undefined
  fips: boolean
}

const REGION = '[a-z]{2,4}(?:-[a-z]+)+-\\d+'
const PUBLIC = new RegExp(`^(?:(.+)\\.)?s3(-fips)?(?:-accelerate|-external-1)?(?:\\.dualstack)?(?:[.-](${REGION}))?\\.(amazonaws\\.com(?:\\.cn)?)$`)
const ACCESS_POINT = new RegExp(`^([^.]+)\\.s3-(?:accesspoint|object-lambda|outposts)(-fips)?(?:\\.dualstack)?\\.(${REGION})\\.(amazonaws\\.com(?:\\.cn)?)$`)
const VPC = new RegExp(`^(?:(.+)\\.)?(?:bucket|accesspoint)\\.vpce-[^.]+\\.s3\\.(${REGION})\\.vpce\\.(amazonaws\\.com(?:\\.cn)?)$`)

export function parseEndpoint(host: Host, descriptor: ProtocolDescriptor): S3Endpoint {
  const hostname = (host.hostname || descriptor.defaultHostname || 's3.amazonaws.com').toLowerCase().replace(/\.$/, '')
  const context = descriptor.context ? '/' + descriptor.context.split('/').filter(Boolean).join('/') : ''
  const base = { hostname, port: host.port || descriptor.defaultPort, secure: descriptor.secure, context: context === '/' ? '' : context }
  let m = PUBLIC.exec(hostname)
  if (m) return { ...base, aws: true, derivable: true, fips: !!m[2], dnsSuffix: m[4]!, ...(m[1] && { bucket: m[1] }), ...(m[3] && { region: m[3] }) }
  m = ACCESS_POINT.exec(hostname)
  if (m) return { ...base, aws: true, derivable: false, fips: !!m[2], dnsSuffix: m[4]!, bucket: m[1]!, region: m[3]! }
  m = VPC.exec(hostname)
  if (m) return { ...base, aws: true, derivable: false, fips: false, dnsSuffix: m[3]!, region: m[2]!, ...(m[1] && { bucket: m[1] }) }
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
export function homeRegion(endpoint: S3Endpoint): string { return endpoint.dnsSuffix.endsWith('.cn') ? 'cn-north-1' : 'us-east-1' }

/** Names that work as a DNS label sequence, as required by virtual-host style requests. */
export function isDnsName(bucket: string): boolean {
  return bucket.length >= 3 && bucket.length <= 63 && /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(bucket) && !/\.\.|\.-|-\./.test(bucket) && !isIP(bucket)
}

export interface Addressing { region: string; pathStyle: boolean; dualstack: boolean; accelerate: boolean }
/** `bucketInHost`: the bucket is named by the host name and not by the path. */
export interface Location { url: URL; bucketInHost: boolean }

function origin(e: S3Endpoint, hostname: string): string {
  const standard = e.secure ? 443 : 80
  return `${e.secure ? 'https' : 'http'}://${isIP(hostname) === 6 ? `[${hostname}]` : hostname}${e.port === standard ? '' : ':' + e.port}`
}

/** AWS host name for requests to buckets in `region`. */
function regionalHost(e: S3Endpoint, region: string, dualstack: boolean): string {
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
  const hostname = e.derivable ? regionalHost(e, a.region, a.dualstack) : e.bucket ? e.hostname.slice(e.bucket.length + 1) : e.hostname
  if (virtual) return { url: build(origin(e, `${bucket}.${hostname}`), e.context + (path || '/')), bucketInHost: true }
  return { url: build(origin(e, hostname), `${e.context}/${encodeRfc3986(bucket)}${path}`), bucketInHost: false }
}

function build(base: string, path: string): URL {
  const url = new URL(base + path)
  // URLs collapse `.` and `..` segments, which would silently address another object.
  if (url.pathname !== path) throw new BackendError('invalid-filename', 'Names with “.” or “..” as path segment cannot be addressed with HTTP')
  return url
}

/** Region in the host name of an `Endpoint` or `Location` answer. */
export function regionFromHost(hostname: string): string | undefined { return PUBLIC.exec(hostname.toLowerCase())?.[3] }
