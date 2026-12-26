import type { CdnFeature, CdnMethod, PathRef, UrlEntry } from '../../core/contracts/index.ts'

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
