import type { Duplex } from 'node:stream'
import type { Credentials, Host, OAuthConfig, OAuthTokens, ProtocolDescriptor } from './host.ts'

/** Environment handed to every session. The desktop app, CLI and tests provide their own implementation. */
export interface SessionContext {
  login: LoginCallback
  hostKeys: HostKeyCallback
  trust: CertificateCallback
  transcript: TranscriptListener
  /** Resolved options: bookmark `custom` > profile `properties` > user preferences > defaults. */
  options: OptionReader
  /** Opens TCP connections through the configured proxy. */
  connector: Connector
  oauth: OAuthService
  log: Logger
  /** `UploadDuck/<version> (<os>)` */
  userAgent: string
}

export interface LoginPrompt {
  title: string
  reason: string
  /** Which fields to show. */
  fields: {
    /** With `choices` a drop-down is shown and the chosen id is returned as user name (AWS profile, account, role). */
    username?: { label: string; value?: string; choices?: { id: string; label: string }[] }
    password?: { label: string; secret?: boolean }
    identity?: boolean
    certificate?: boolean
    anonymous?: boolean
    save?: boolean
  }
}

export interface LoginCallback {
  /** Stored or bookmark credentials without any prompt. */
  stored(host: Host, descriptor: ProtocolDescriptor): Promise<Credentials>
  /** Asks the user. Rejects with `login-canceled` when dismissed. */
  prompt(host: Host, descriptor: ProtocolDescriptor, prompt: LoginPrompt): Promise<Credentials>
  /** Persist credentials after a successful login (respects `credentials.save`). */
  succeeded(host: Host, descriptor: ProtocolDescriptor, credentials: Credentials): Promise<void>
  /** Stop offering stored credentials that were rejected; they are deleted once others work. */
  rejected?(host: Host, descriptor: ProtocolDescriptor): Promise<void>
  /** Generic yes/no question, e.g. an insecure plain FTP login. Resolves false when declined. */
  confirm(title: string, message: string, options?: {
    ok?: string; cancel?: string; suppressKey?: string
    /**
     * For answers that can do harm: Cancel is the default, only a person can agree, and a suppressed question counts only in
     * the preferences of the user, not in a bookmark or profile, which may come from somebody else.
     */
    cautious?: boolean
  }): Promise<boolean>
}

export interface HostKeyCallback {
  /** Decides on an SSH host key and stores accepted keys (OpenSSH `known_hosts`). */
  verify(host: { hostname: string; port: number }, key: { type: string; blob: Uint8Array }): Promise<boolean>
  /** Key types known for the host, to order the host key algorithms like OpenSSH does. */
  knownTypes?(host: { hostname: string; port: number }): Promise<string[]>
}

export interface CertificateCallback {
  /** Called for server certificates that failed validation. `chain` holds DER certificates, leaf first. */
  verify(hostname: string, chain: Uint8Array[], reason: string, port?: number): Promise<boolean>
}

export type TranscriptKind = 'request' | 'response' | 'info'
/** Shown in the log drawer. Implementations must redact secrets before calling. */
export type TranscriptListener = (kind: TranscriptKind, line: string) => void

export interface OptionReader {
  get(key: string): string | undefined
  getString(key: string, fallback: string): string
  getNumber(key: string, fallback: number): number
  getBoolean(key: string, fallback: boolean): boolean
  /** Whitespace or comma separated. */
  getList(key: string, fallback: string[]): string[]
}

export interface ConnectOptions {
  host: string
  port: number
  signal?: AbortSignal
  /** Milliseconds; defaults to the `connection.timeout.seconds` option. */
  timeout?: number
  /** Wrap in TLS after connecting. */
  tls?: TlsOptions
}
export interface TlsOptions {
  /** For `upgrade`: port of the server, which tells its certificate from those of other services on the host. */
  port?: number
  servername?: string
  alpn?: string[]
  /** PKCS#12 client certificate. */
  pfx?: Uint8Array
  passphrase?: string
  minVersion?: 'TLSv1' | 'TLSv1.1' | 'TLSv1.2' | 'TLSv1.3'
  /** Reuse the TLS session of another socket (FTPS data channel). */
  session?: Uint8Array
}
export interface Connector {
  /** Resolves with a connected (and TLS-verified, when requested) socket. */
  connect(options: ConnectOptions): Promise<Duplex & { setNoDelay?(v: boolean): unknown; setKeepAlive?(v: boolean, ms?: number): unknown }>
  /** Upgrade an existing stream (AUTH TLS). Runs the same certificate verification. */
  upgrade(socket: Duplex, host: string, options: TlsOptions): Promise<Duplex & { getSession?(): Uint8Array | undefined }>
}

export interface OAuthService {
  /**
   * Returns a valid access token: cached, refreshed, or obtained with the authorization code flow in the browser.
   * Concurrent calls for the same host share one flow.
   */
  authorize(host: Host, descriptor: ProtocolDescriptor, config: OAuthConfig, options?: { signal?: AbortSignal; force?: boolean }): Promise<OAuthTokens>
  /** Refresh after the server rejected the access token. Falls back to a new authorization. */
  refresh(host: Host, descriptor: ProtocolDescriptor, config: OAuthConfig, tokens: OAuthTokens, signal?: AbortSignal): Promise<OAuthTokens>
  /**
   * Browser half of a flow with a non-standard token endpoint: opens `url(redirectUri)` and resolves with the query
   * parameters of the redirect. Port 0 in `redirectUri` picks a free loopback port. The caller checks `state`.
   */
  redirect?(redirectUri: string, url: (redirectUri: string) => string, signal?: AbortSignal): Promise<Record<string, string>>
  /** Opens a page in the default browser (device authorization). */
  open?(url: string): Promise<void>
}

export interface Logger {
  debug(message: string, data?: Record<string, unknown>): void
  info(message: string, data?: Record<string, unknown>): void
  warn(message: string, data?: Record<string, unknown>): void
  error(message: string, data?: Record<string, unknown>): void
}
