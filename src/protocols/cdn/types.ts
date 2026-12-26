import type { CdnDistribution, CdnFeature, CdnMethod, PathRef, UrlEntry } from '../../core/contracts/index.ts'

/** What links and invalidations need to know in addition; it does not leave this folder. */
export interface Distribution extends CdnDistribution {
  /** Folder of the bucket that the distribution shows as its root, percent-encoded. */
  originPath?: string
  /** The certificate does not cover the CNAMEs. */
  insecureNames?: boolean
}

export interface CdnProvider extends CdnFeature {
  /** Links of a file through distributions that were read before. Synchronous, never touches the network. */
  urls(file: PathRef): UrlEntry[]
  /** Cancels pending requests and prompts. */
  close(): void
}

export const METHOD_LABELS: Record<CdnMethod, string> = {
  download: 'Download (HTTP) CDN',
  streaming: 'Streaming (RTMP) CDN',
  custom: 'Custom Origin (HTTP/HTTPS) CDN',
  website: 'Website Configuration (HTTP)',
  'website-cdn': 'Website Configuration (HTTP) CDN',
}

/** Status of a volume without distribution. */
export const NO_DISTRIBUTION = 'None'
