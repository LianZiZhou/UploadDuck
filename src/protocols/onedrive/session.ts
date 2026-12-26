import type { Host, OAuthConfig, OAuthTokens, ProtocolDescriptor, SessionContext, SessionFeatures } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { BaseSession } from '../../core/session/base.ts'
import { multipart, read, setTimestamps, write } from './content.ts'
import type { Env } from './content.ts'
import { isDenied, isNotFound } from './errors.ts'
import { lock, quota, search, share, versioning } from './extras.ts'
import { copy, deletion, list, mkdir, move, stat } from './files.ts'
import { GraphClient } from './graph.ts'
import { GROUPS_HINT, GROUPS_SCOPE, Tree } from './tree.ts'
import type { TreeKind } from './tree.ts'
import type { Drive } from './types.ts'

/** Tokens are renewed this long before they expire. */
const EXPIRY_MARGIN = 60_000
/** Answers of the provider to a login that asks for a permission it does not grant. */
const NOT_GRANTED = new Set<unknown>(['access_denied', 'consent_required', 'invalid_scope'])

/** When a repeated login has not brought the permission, by host. Not every connection of a pool should ask for it again. */
const declined = new Map<string, number>()
const ASK_AGAIN = 5 * 60_000

export class OneDriveSession extends BaseSession {
  readonly #graph: GraphClient
  readonly #tree: Tree
  readonly #oauth: OAuthConfig
  readonly #groups: boolean
  readonly #closing = new AbortController()
  #tokens: OAuthTokens | undefined
  #refreshing: Promise<void> | undefined
  #features: SessionFeatures

  constructor(host: Host, descriptor: ProtocolDescriptor, context: SessionContext) {
    super(host, descriptor, context)
    this.#graph = new GraphClient(context, this.#baseUrl(), {
      get: async () => {
        const expiresAt = this.#tokens?.expiresAt
        if (expiresAt !== undefined && expiresAt - Date.now() < EXPIRY_MARGIN) await this.#refresh()
        return this.#tokens?.accessToken ?? ''
      },
      refresh: () => this.#refresh(),
    })
    this.#groups = descriptor.id === 'sharepoint' && context.options.getBoolean('sharepoint.groups.enable', false)
    this.#tree = new Tree(this.#graph, descriptor.id as TreeKind, host.hostname, this.#groups)
    const { oauth } = descriptor
    if (!oauth) throw new BackendError('invalid-argument', `${descriptor.description} has no OAuth configuration`)
    this.#oauth = { ...oauth, scopes: [...oauth.scopes, ...(this.#groups ? [GROUPS_SCOPE] : [])], authorizationParams: { ...oauth.authorizationParams, ...(host.username && { login_hint: host.username }) } }
    this.#features = this.#build(true)
  }

  override get concurrent(): boolean { return true }
  get features(): SessionFeatures { return this.#features }

  protected async open(signal?: AbortSignal): Promise<void> {
    const abort = signal ? { signal } : {}
    await this.#login(abort)
    let personal = false
    if (this.descriptor.id === 'onedrive') {
      const drive = await this.#graph.json<Drive>({ url: '/me/drive', query: { $select: 'id,name,driveType,webUrl,createdDateTime,lastModifiedDateTime' }, ...abort })
        .catch(e => { throw isNotFound(e) ? new BackendError('access-denied', 'This account does not have a OneDrive', { cause: e }) : e })
      this.#tree.drive = drive
      personal = drive.driveType === 'personal'
    } else if (this.descriptor.id === 'sharepoint') {
      // A login from before the groups were enabled does not include the permission.
      if (this.#groups && !await this.#canReadGroups(signal) && Date.now() - (declined.get(this.host.uuid) ?? 0) > ASK_AGAIN) {
        await this.#login({ ...abort, force: true })
        if (!await this.#canReadGroups(signal)) declined.set(this.host.uuid, Date.now())
      }
      // Not everybody may open the root site.
      await this.#graph.json({ url: '/sites/root', query: { $select: 'id' }, ...abort }).catch(e => { if (!isDenied(e)) throw e })
    } else {
      await this.#tree.site('/', signal).catch(e => { if (!isDenied(e)) throw e })
    }
    this.#features = this.#build(personal)
    const user = await this.#graph.json<{ mail?: string | null; userPrincipalName?: string }>({ url: '/me', query: { $select: 'mail,userPrincipalName' }, ...abort })
    const username = user.userPrincipalName || user.mail
    await this.context.login.succeeded(this.host, this.descriptor, { ...(username && { username }), oauth: this.#tokens })
  }

  protected async shutdown(): Promise<void> {
    this.#closing.abort()
    this.#graph.close()
  }

  async ping(signal?: AbortSignal): Promise<void> {
    await this.#graph.json({ url: '/me', query: { $select: 'id' }, ...(signal && { signal }) })
  }

  #canReadGroups(signal?: AbortSignal): Promise<boolean> {
    return this.#tree.groups(signal).then(() => true, e => { if (!isDenied(e)) throw e; return false })
  }

  async #login(options: { signal?: AbortSignal; force?: boolean }): Promise<void> {
    try {
      this.#tokens = await this.context.oauth.authorize(this.host, this.descriptor, this.#oauth, options)
    } catch (e) {
      if (!this.#groups || !(e instanceof BackendError) || !NOT_GRANTED.has(e.status)) throw e
      throw new BackendError(e.code, `${e.message}\n${GROUPS_HINT}`, { status: e.status!, cause: e })
    }
  }

  /** The host of a single site is not the host of the API. */
  #baseUrl(): string {
    const { descriptor, host } = this
    const context = descriptor.context ?? '/v1.0'
    if (descriptor.id === 'sharepoint-site') return this.context.options.getString('sharepoint.graph.url', 'https://graph.microsoft.com') + context
    return `${descriptor.secure ? 'https' : 'http'}://${host.hostname}:${host.port}${context}`
  }

  /** Requests that fail together share one refresh. */
  #refresh(): Promise<void> {
    this.#refreshing ??= this.context.oauth.refresh(this.host, this.descriptor, this.#oauth, this.#tokens!, this.#closing.signal)
      .then(tokens => { this.#tokens = tokens })
      .finally(() => { this.#refreshing = undefined })
    return this.#refreshing
  }

  #build(personal: boolean): SessionFeatures {
    const env: Env = { graph: this.#graph, tree: this.#tree, options: this.context.options, personal }
    return {
      home: async () => ({ path: '/', type: 'directory' }),
      list: (directory, options) => list(env, directory, options?.signal),
      stat: (path, options) => stat(env, path, options?.signal),
      read: (file, options) => read(env, file, options),
      write: (file, source, options) => write(env, file, source, options),
      mkdir: (directory, options) => mkdir(env, directory, options?.signal),
      move: move(env),
      copy: copy(env),
      delete: deletion(env),
      multipart: multipart(env),
      timestamps: { set: async (item, times, options) => { await setTimestamps(env, item, times, options?.signal) } },
      checksum: async (file, algorithm = 'quickxor', options) => {
        const { checksum } = (await stat(env, file, options?.signal)).attributes
        return checksum?.algorithm === algorithm ? checksum : undefined
      },
      versioning: versioning(env),
      search: (directory, query, options) => search(env, directory, query, options?.signal),
      quota: options => quota(env, options),
      share: share(env),
      // Checking out files needs a document library.
      ...(!personal && { lock: lock(env) }),
      urls: async file => file.attributes.link ? [{ kind: 'web', url: file.attributes.link, label: 'Web URL' }] : [],
    }
  }
}
