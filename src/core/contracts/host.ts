/** Bookmark / connection model. Plain data; persisted as `.duck` property lists. */

/**
 * How transfers use connections:
 * `browser` = reuse the browser connection, `single` = one extra connection, `multiple` = several.
 */
export type TransferConnectionMode = 'browser' | 'single' | 'multiple'
export type FtpConnectMode = 'default' | 'active' | 'passive'

export interface Host {
  uuid: string
  /** Protocol identifier, see `ProtocolDescriptor.id`. */
  protocol: string
  /** Connection profile vendor, see `ProtocolDescriptor.vendor`. Undefined for the bare protocol. */
  vendor?: string
  nickname?: string
  hostname: string
  port: number
  username?: string
  anonymous?: boolean
  /** Initial directory; undefined opens the server's home. */
  defaultPath?: string
  /** SFTP private key file. */
  identityFile?: string
  /** Client certificate: PKCS#12 file path or OS store alias. */
  clientCertificate?: string
  /** Base URL used for web URLs. */
  webUrl?: string
  downloadFolder?: string
  transferMode?: TransferConnectionMode
  ftpConnectMode?: FtpConnectMode
  /** Character set of file names, e.g. `UTF-8`, `ISO-8859-1`. */
  encoding?: string
  /** IANA time zone of the server (FTP). */
  timezone?: string
  region?: string
  kerberosRealm?: string
  /** IAM role ARN for STS AssumeRole. */
  role?: string
  labels?: string[]
  comment?: string
  /** Last directory of a saved workspace session. */
  workdir?: string
  /** Epoch ms. */
  lastAccessed?: number
  readOnly?: boolean
  /** Hidden option overrides (`Custom` dict in `.duck` files). */
  custom?: Record<string, string>
}

/** Secrets for one login attempt. Never persisted in bookmarks and never logged. */
export interface Credentials {
  username?: string
  password?: string
  anonymous?: boolean
  /** Private key path, plus passphrase when the key is encrypted. */
  identityFile?: string
  identityPassphrase?: string
  /** Client certificate path or alias, plus passphrase. */
  clientCertificate?: string
  clientCertificatePassphrase?: string
  /** Temporary session token (AWS STS). */
  sessionToken?: string
  oauth?: OAuthTokens
  /** Save to the credential store after successful login. */
  save?: boolean
}

export interface OAuthTokens {
  accessToken: string
  refreshToken?: string
  idToken?: string
  /** Epoch ms. */
  expiresAt?: number
}

export interface OAuthConfig {
  /**
   * Only set by a connection profile or by the user: preferences `<id>-<vendor>.oauth.clientid` / `.clientsecret`, then
   * `<id>.oauth.clientid` / `.clientsecret`. Descriptors of the application never contain one.
   */
  clientId?: string
  clientSecret?: string
  authorizationUrl: string
  tokenUrl: string
  /** Token endpoints of other regions. The one whose host the redirect names in its `hostname` parameter is used instead of `tokenUrl` (pCloud). */
  regionalTokenUrls?: string[]
  scopes: string[]
  /** `http://127.0.0.1:0/callback` (port 0 = pick a free port) or a custom scheme such as `x-uploadduck-action:oauth`. */
  redirectUri: string
  pkce?: boolean
  /** Extra query parameters of the authorization request. */
  authorizationParams?: Record<string, string>
}

/**
 * Describes a protocol, or a protocol specialised by a connection profile (`.cyberduckprofile`).
 * The connection dialog is rendered entirely from this data.
 */
export interface ProtocolDescriptor {
  /** Identifier used in bookmarks and profiles: `ftp`, `ftps`, `sftp`, `dav`, `davs`, `s3`, ... */
  id: string
  /** Provider identifier of a profile; undefined for the built-in default. */
  vendor?: string
  /** Display name in the protocol drop-down, e.g. `SFTP (SSH File Transfer Protocol)`. */
  description: string
  /** Short name, e.g. `SFTP`. */
  name: string
  /** URL schemes that select this protocol. The first one is used to render URLs. */
  schemes: string[]
  category: 'server' | 'storage' | 'drive' | 'local'
  /** True when the transport is encrypted. */
  secure: boolean
  defaultHostname?: string
  defaultPort: number
  defaultPath?: string
  defaultNickname?: string
  /** Path prefix for all requests (WebDAV/S3/Swift context). */
  context?: string
  region?: string
  regions?: string[]
  /** Source text of the field label when the user types `region` freely, e.g. `Zone`. */
  regionLabel?: string
  /** Signature version or auth kind override, e.g. `AWS2`. */
  authorization?: string
  hostnameConfigurable: boolean
  portConfigurable: boolean
  pathConfigurable: boolean
  usernameConfigurable: boolean
  passwordConfigurable: boolean
  anonymousConfigurable: boolean
  /** Private key chooser. */
  identityConfigurable: boolean
  /** Client certificate chooser. */
  certificateConfigurable: boolean
  encodingConfigurable: boolean
  timezoneConfigurable: boolean
  ftpModeConfigurable: boolean
  kerberosConfigurable: boolean
  roleConfigurable: boolean
  /** Web URL field is meaningful (FTP, SFTP, WebDAV). */
  webUrlConfigurable: boolean
  hostnamePlaceholder?: string
  usernamePlaceholder?: string
  passwordPlaceholder?: string
  /** Present for protocols that log in with OAuth 2.0 / OpenID Connect. */
  oauth?: OAuthConfig
  /** File names are compared case-sensitively. */
  caseSensitive: boolean
  /** Listing at `/` yields volumes (buckets/containers). */
  volumesAtRoot: boolean
  /** Icon name from the icon set (`protocol/<icon>`), defaults to `id`. */
  icon?: string
  /** Hidden option defaults for this protocol or profile (`Properties` dict). */
  properties?: Record<string, string>
  /** Help topic URL. */
  help?: string
  /** Shown by default (true) or only after being enabled in Preferences > Profiles. */
  bundled?: boolean
}
