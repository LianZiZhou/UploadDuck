import type { Logger, LoginCallback, OptionReader } from '../contracts/context.ts'
import type { Credentials, Host, ProtocolDescriptor } from '../contracts/host.ts'
import type { CredentialStore, PreferenceStore } from '../contracts/services.ts'
import { BackendError } from '../errors.ts'
import type { Prompts } from './prompts.ts'
import { createSingleFlight } from './single-flight.ts'
import { accountKey } from './tokens.ts'
import type { TokenCache } from './tokens.ts'

export interface LoginCallbackOptions {
  credentials: CredentialStore
  prompts: Prompts
  /** `connection.login.keychain` decides whether the credential store is used at all; suppressed questions are saved here. */
  preferences: OptionReader & Pick<PreferenceStore, 'set'>
  tokens?: TokenCache
  log: Logger
  /** Tried before the stored credentials of this host. */
  initial?: { host: Host; credentials: Credentials }
}

/** Keeps what the user entered in memory, so one callback should serve all sessions of a connection. */
export function createLoginCallback(o: LoginCallbackOptions): LoginCallback {
  const { credentials: store, prompts, preferences, log } = o
  const memory = new Map<string, Credentials>()
  /** Accounts whose last credentials came from the credential store, with the host they are stored for. */
  const fromStore = new Map<string, Host>()
  /** Saved credentials that the server has refused in this run. */
  const refused = new Map<string, Host>()
  const flight = createSingleFlight()
  const keychain = () => preferences.getBoolean('connection.login.keychain', true)
  if (o.initial) memory.set(accountKey(o.initial.host), o.initial.credentials)

  return {
    async stored(host, descriptor) {
      const key = accountKey(host)
      const entered = memory.get(key)
      const known: Credentials = {
        ...(host.username !== undefined && { username: host.username }),
        ...(host.identityFile !== undefined && { identityFile: host.identityFile }),
        ...(host.clientCertificate !== undefined && { clientCertificate: host.clientCertificate }),
        ...(host.anonymous && { anonymous: true, username: host.username || 'anonymous' }),
        ...defined(entered),
      }
      if (known.anonymous || (entered && hasSecret(entered)) || refused.has(key) || !keychain()) return known
      const account = known.username === undefined ? host : { ...host, username: known.username }
      const saved = await store.load(account, descriptor).catch((e: unknown) => { log.warn('Cannot read saved credentials', { error: e }); return {} })
      if (hasSecret(saved)) fromStore.set(key, account)
      return { ...defined(saved), ...known }
    },

    async prompt(host, descriptor, prompt) {
      const { fields } = prompt
      const suggestion = fields.username?.value ?? (fields.username?.choices ? undefined : host.username ?? (preferences.get('connection.login.name') || undefined))
      // Nothing worth saving is asked for without a secret, e.g. when choosing an account or role.
      const save = fields.save === true && keychain() && (fields.password !== undefined || fields.identity === true || fields.certificate === true)
      const shown = { ...prompt, fields: { ...fields, save, ...(fields.username && suggestion !== undefined && { username: { ...fields.username, value: suggestion } }) } }
      // Sessions that connect at the same time and ask the same question share the answer.
      const answer = await flight(accountKey(host) + JSON.stringify([prompt.title, fields]), undefined, () => prompts.ask({ kind: 'login', host, descriptor, prompt: shown }))
      if (!answer) throw new BackendError('login-canceled')
      fromStore.delete(accountKey(host))
      return { ...(host.username !== undefined && { username: host.username }), ...defined(answer), save: save && answer.save === true }
    },

    async succeeded(host, descriptor, credentials) {
      const { save, ...kept } = credentials
      const account = credentials.username === undefined || credentials.anonymous ? host : { ...host, username: credentials.username }
      if (hasSecret(kept) || kept.anonymous) {
        // The bookmark may take over the user name; later sessions then ask with either form.
        memory.set(accountKey(host), kept)
        memory.set(accountKey(account), kept)
      }
      // Only now it is certain that the saved password was wrong and not that the account was locked or the server had a problem.
      const outdated = refused.get(accountKey(host))
      refused.delete(accountKey(host))
      if (outdated && outdated.username === account.username) await store.delete(withoutFiles(outdated), descriptor).catch((e: unknown) => log.warn('Cannot delete rejected credentials', { error: e }))
      if (credentials.oauth && account.username !== host.username) await o.tokens?.save(account, descriptor, credentials.oauth)
      if (save && hasSecret(kept) && keychain()) await store.save(account, descriptor, credentials).catch((e: unknown) => log.warn('Cannot save credentials', { error: e }))
    },

    async rejected(host) {
      const key = accountKey(host)
      memory.delete(key)
      const account = fromStore.get(key)
      if (!account) return
      fromStore.delete(key)
      refused.set(key, account)
    },

    /** `suppressKey` names a preference that tells whether to ask; it becomes `false` when the user agrees for the future. */
    async confirm(title, message, options = {}) {
      const { ok = 'Continue', cancel = 'Cancel', suppressKey, cautious } = options
      if (suppressKey && !preferences.getBoolean(suppressKey, true)) return true
      const answer = await prompts.ask({ kind: 'confirm', title, message, ok, cancel, ...(suppressKey && { suppressKey }), ...(cautious && { cautious }) })
      if (answer.ok && answer.suppress && suppressKey) await preferences.set(suppressKey, 'false').catch((e: unknown) => log.warn('Cannot save preference', { key: suppressKey, error: e }))
      return answer.ok
    },
  }
}

/** Other bookmarks may use the same private key or certificate, and its saved passphrase is not to blame. */
function withoutFiles({ identityFile: _, clientCertificate: __, ...host }: Host): Host { return host }
function hasSecret(c: Credentials): boolean {
  return Boolean(c.password || c.identityPassphrase || c.clientCertificatePassphrase || c.sessionToken || c.oauth)
}
function defined(c: Credentials = {}): Credentials {
  return Object.fromEntries(Object.entries(c).filter(([, v]) => v !== undefined && v !== '')) as Credentials
}
