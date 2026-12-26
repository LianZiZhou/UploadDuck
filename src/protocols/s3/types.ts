import type { HttpResponse, HeaderMap, BodyInput } from '../../core/net/http.ts'
import type { XmlNode } from '../../core/net/xml.ts'
import type { Credentials, Host, LoginPrompt, ProtocolDescriptor, SessionContext } from '../../core/contracts/index.ts'

export interface AwsCredentials {
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
  /** Epoch ms. */
  expiresAt?: number
}

export interface AwsCredentialsProvider {
  /** Called before every request: returns cached credentials while they are valid and renews them otherwise. */
  get(signal?: AbortSignal): Promise<AwsCredentials>
  /** The server rejected `used` as expired; the next `get` must renew them. */
  invalidate?(used?: AwsCredentials): void
  /** Default region of the source, e.g. of a profile in `~/.aws/config`. */
  readonly region?: string
}

/** Input of `awsLogin` in `./auth/index.ts`. */
export interface CredentialsInputs { host: Host; descriptor: ProtocolDescriptor; context: SessionContext }

/** How a connection obtains its credentials; created by `awsLogin`. */
export interface AwsLogin {
  /** False when there is no user name and password to ask for (web identity, Identity Center, instance metadata). */
  interactive: boolean
  prompt: Omit<LoginPrompt, 'reason'>
  /** The stored credentials suffice, no prompt is needed. */
  complete(credentials: Credentials): boolean
  /** Undefined for anonymous access. */
  provider(credentials: Credentials): AwsCredentialsProvider | undefined
}

export interface S3Request {
  /** Default `GET`. */
  method?: string
  /** Omit for service level requests (ListBuckets). */
  bucket?: string
  /** Object key, not encoded. */
  key?: string
  /** Values are encoded; use an empty string for sub-resources such as `{ acl: '' }`. */
  query?: Record<string, string | number | boolean | undefined>
  headers?: HeaderMap
  /** A `Readable` can be sent only once, a function is called again for every repetition. */
  body?: BodyInput
  /** `body` is a function that can be called only once, because it drains a stream. */
  once?: boolean
  /** Size of a stream body. */
  contentLength?: number
  /** Hex SHA-256 of a stream body when known. */
  payloadHash?: string
  /** Sends a checksum of a stream body after its data (`aws-chunked`). `value` is called once everything was read. */
  trailer?: { name: string; valueLength: number; value: () => string }
  expectContinue?: boolean
  signal?: AbortSignal
  /** Inactivity timeout in ms. */
  timeout?: number
  /** Statuses returned instead of thrown. */
  allow?: number[]
  /** Overrides region discovery. */
  region?: string
  /** Use the transfer acceleration endpoint when the bucket has it enabled. */
  accelerate?: boolean
  /** Automatic repetitions after retriable failures; default is the preference `connection.retry`. */
  retries?: number
}

/** Signed access to the S3 API for features outside of the session, e.g. CloudFront distributions. */
export interface S3Access {
  /** Undefined for anonymous connections. */
  readonly credentials: AwsCredentialsProvider | undefined
  /** Region used for requests that do not address a bucket. */
  readonly region: string
  /** True when connected to Amazon Web Services and not to a compatible store. */
  readonly aws: boolean
  /** DNS suffix of the AWS partition: `amazonaws.com`, `amazonaws.com.cn` or `amazonaws.eu`. */
  readonly dnsSuffix: string
  /** Rejects with `S3Error`. The caller must consume or discard the body. */
  request(request: S3Request): Promise<HttpResponse>
  /** Returns the root element of the response. */
  xml(request: S3Request): Promise<XmlNode>
  /** For requests whose response body does not matter. */
  send(request: S3Request): Promise<HttpResponse>
  bucketRegion(bucket: string, signal?: AbortSignal): Promise<string>
  listBuckets(signal?: AbortSignal): Promise<{ name: string; region?: string; created?: number }[]>
}
