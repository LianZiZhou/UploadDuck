import type { OptionReader } from '../../../core/contracts/context.ts'
import { BackendError } from '../../../core/errors.ts'
import { isLoopback } from '../../../core/proxy/rules.ts'

export type AwsService = 'sts' | 'kms' | 'sso' | 'sso-oidc' | 'signin' | 'cloudfront'

interface Partition { match: RegExp; suffix: string; signin: string; /** Region that signs requests of global services. */ global: string }
const COMMERCIAL: Partition = { match: /./, suffix: 'amazonaws.com', signin: 'aws.amazon.com', global: 'us-east-1' }
const PARTITIONS: Partition[] = [
  { match: /^cn-/, suffix: 'amazonaws.com.cn', signin: 'amazonaws.cn', global: 'cn-northwest-1' },
  { match: /^us-gov-/, suffix: 'amazonaws.com', signin: 'amazonaws-us-gov.com', global: 'us-gov-west-1' },
  { match: /^eusc-/, suffix: 'amazonaws.eu', signin: 'amazonaws-eusc.eu', global: 'eusc-de-east-1' },
  COMMERCIAL,
]

export interface Endpoint { url: string; /** Region to sign for. */ region: string }

export function unencrypted(server: string): BackendError {
  return new BackendError('invalid-argument', `The connection to ${server} is not encrypted. Passwords and files can be read by others on the network.`)
}

/** Checks the address of a service from the preferences or a connection profile: tokens and keys are sent there or come back. */
export function serviceAddress(address: string): string {
  const text = address.trim().replace(/\/+$/, '')
  const url = URL.parse(text)
  if (!url || !/^https?:$/.test(url.protocol)) throw new BackendError('invalid-argument', 'Enter an address that starts with https://.')
  if (url.protocol === 'http:' && !isLoopback(url.hostname)) throw unencrypted(url.host)
  return text
}

/** Public endpoint of a service. The option `s3.<service>.endpoint` (also set by connection profiles) overrides it. */
export function endpointOf(service: AwsService, region: string | undefined, options: OptionReader): Endpoint {
  const partition = PARTITIONS.find(p => p.match.test(region ?? '')) ?? COMMERCIAL
  const option = options.getString(`s3.${service}.endpoint`, '').trim()
  const custom = option && serviceAddress(option)
  // CloudFront is a global service, whatever region the bucket is in.
  const global = service === 'cloudfront' ? partition.global.startsWith('us-gov') ? 'us-east-1' : partition.global : undefined
  if (custom) return { url: custom, region: regionOfHost(custom) ?? global ?? (/^https?:\/\/[a-z]+\.amazonaws\.com$/.test(custom) ? 'us-east-1' : region || partition.global) }
  region ||= undefined
  // It becomes part of the host name and may come from a bookmark of somebody else.
  if (region && !/^[a-z0-9-]+$/.test(region)) throw new BackendError('invalid-argument', `${region} is not the name of an AWS region.`)
  switch (service) {
    case 'cloudfront':
      if (partition === COMMERCIAL || partition.global.startsWith('us-gov')) return { url: 'https://cloudfront.amazonaws.com', region: 'us-east-1' }
      return { url: `https://cloudfront.${partition.global.startsWith('cn') ? partition.global + '.' : ''}${partition.suffix}`, region: partition.global }
    case 'sts': return region ? { url: `https://sts.${region}.${partition.suffix}`, region } : { url: 'https://sts.amazonaws.com', region: 'us-east-1' }
    case 'signin': return { url: `https://${region ?? 'us-east-1'}.signin.${partition.signin}`, region: region ?? 'us-east-1' }
    default: {
      const prefix = service === 'sso' ? 'portal.sso' : service === 'sso-oidc' ? 'oidc' : service
      return { url: `https://${prefix}.${region ?? partition.global}.${partition.suffix}`, region: region ?? partition.global }
    }
  }
}

/** Region in `<service>.<region>.amazonaws.com`. */
export function regionOfHost(url: string): string | undefined {
  return /\.([a-z]{2,4}(?:-[a-z]+)+-\d+)\.(?:amazonaws|api\.aws|api\.amazonwebservices)/.exec(url)?.[1]
}
