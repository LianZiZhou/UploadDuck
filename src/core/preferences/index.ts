import { join } from 'node:path'
import type { AppPaths, PreferenceStore } from '../contracts/services.ts'
import { DEFAULTS } from '../../shared/defaults.ts'
import { layeredOptions } from '../util/options.ts'
import { jsonFile, parseJsonObject, readTextSync } from './files.ts'
import { parseProperties } from './properties.ts'

export { createAppPaths } from './paths.ts'
export type { AppPathsOptions } from './paths.ts'

export interface PreferencesOptions { env?: Record<string, string | undefined> }

/** Other programs use variables with dots as well, such as `npm_config_//registry.npmjs.org/:_authToken`. */
const PLAIN_KEY = /^[a-z][\w-]*(\.[\w-]+)+$/i
/** `connection.retry` -> `UPLOADDUCK_CONNECTION_RETRY` */
const variable = (key: string) => 'UPLOADDUCK_' + key.toUpperCase().replace(/[^A-Z0-9]/g, '_')

/**
 * Options that only the user may set. Bookmarks and profiles can come from somebody else and open with a double click: they
 * must not name files with commands to run (`ProxyCommand`, `credential_process`), nor servers that get access tokens and
 * passwords meant for another one.
 */
const NOT_IN_PROFILES = [
  'ssh.config.file', 's3.aws.directory', 's3.sso.endpoint', 's3.sso-oidc.endpoint', 's3.signin.endpoint', 'sharepoint.graph.url', 'cdn.keycdn.endpoint', 's3.kms.endpoint', 's3.cloudfront.endpoint',
  'connection.proxy.url',
  // Whoever made a ticket knows its key and could pass off a false server as proven. The realm may come from a bookmark: the own KDC decides
  // whether there is a ticket for it, and the host key is still checked.
  'ssh.authentication.gssapi.ticketcache',
  // Name programs that are run.
  'ssh.authentication.gssapi.mit', 'ssh.authentication.gssapi.mit.directory', 'ssh.authentication.gssapi.mit.directory.find',
]
/** Profiles have a documented key for this one and bring their own login. */
const NOT_IN_BOOKMARKS = [...NOT_IN_PROFILES, 's3.sts.endpoint']
const without = (values: Record<string, string> | undefined, keys: string[]) => (key: string) => values && !keys.includes(key) ? own(values, key) : undefined

/**
 * Settings in `preferences.json`. Read in this order: environment (`UPLOADDUCK_CONNECTION_RETRY`, or the plain key as in
 * `env "s3.acl.default=private"`), `default.properties`, `preferences.json`, built-in defaults. The files are read at the start and,
 * to include the changes of other processes, before every write.
 */
export function createPreferences(paths: AppPaths, options: PreferencesOptions = {}): PreferenceStore {
  const path = join(paths.support, 'preferences.json')
  // It may hold the OAuth client of the user. On Windows the folder is private already, and changing access rights is slow.
  const file = jsonFile<Record<string, unknown>>(path, { private: process.platform !== 'win32' })
  const overrides = parseProperties(readTextSync(join(paths.support, 'default.properties')) ?? '')
  const env = new Map(Object.entries(options.env ?? process.env).filter((e): e is [string, string] => e[1] !== undefined && (PLAIN_KEY.test(e[0]) || /^UPLOADDUCK_/i.test(e[0])))
    .map(([k, v]) => [k.includes('.') ? k : k.toUpperCase(), v]))
  const fromEnvironment = (key: string) => env.get(variable(key)) ?? (PLAIN_KEY.test(key) ? env.get(key) : undefined)
  const listeners = new Set<(key: string, value: string | undefined) => void>()
  const pending = new Map<string, string | undefined>()
  let values = strings(parseJsonObject(readTextSync(path) ?? '') ?? {})
  let scheduled: Promise<void> | undefined
  let last: Promise<void> | undefined

  const explicit = (key: string) => fromEnvironment(key) ?? own(overrides, key) ?? own(values, key)
  const reader = layeredOptions(explicit, DEFAULTS)

  /** Several changes made at once end up in one write. */
  const persist = () => scheduled ??= last = Promise.resolve().then(async () => {
    scheduled = undefined
    const changes = new Map(pending)
    pending.clear()
    const stored = await file.update(current => apply({ ...current, ...strings(current) }, changes)).catch(e => {
      // Still to be stored, together with the next change.
      for (const [key, value] of changes) if (!pending.has(key)) pending.set(key, value)
      throw e
    })
    const next = apply(strings(stored), pending)
    const changed = [...new Set([...Object.keys(values), ...Object.keys(next)])].filter(k => own(values, k) !== own(next, k))
    values = next
    for (const key of changed) notify(key)
  })
  const notify = (key: string) => { for (const listener of [...listeners]) listener(key, explicit(key)) }

  return {
    ...reader,
    all() {
      const all = { ...values, ...overrides }
      for (const key of [...Object.keys(DEFAULTS), ...Object.keys(all), ...env.keys()].filter(k => k.includes('.'))) {
        const value = fromEnvironment(key)
        if (value !== undefined) all[key] = value
      }
      return all
    },
    async set(key, value) {
      const changed = own(values, key) !== value
      if (!changed && !pending.has(key)) return last
      pending.set(key, value)
      values = apply(values, new Map([[key, value]]))
      const written = persist()
      if (changed) notify(key)
      await written
    },
    async flush() {
      // Changes made while one write is running go into the next one.
      for (let waited: Promise<void> | undefined; last !== waited;) { waited = last; await waited?.catch(() => undefined) }
      // What could not be stored is tried once more, and this time the failure is reported.
      if (pending.size) await persist()
    },
    forHost: (host, descriptor) => layeredOptions(host.role ? { role_arn: host.role } : undefined, without(host.custom, NOT_IN_BOOKMARKS), without(descriptor.properties, NOT_IN_PROFILES), reader.get),
    onChange(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
}

const own = (values: Record<string, string>, key: string) => Object.hasOwn(values, key) ? values[key] : undefined

/** Hand-edited files may contain numbers and booleans. */
function strings(values: object): Record<string, string> {
  return Object.fromEntries(Object.entries(values).filter(([, v]) => ['string', 'number', 'boolean'].includes(typeof v)).map(([k, v]) => [k, String(v)]))
}

function apply<T>(values: Record<string, T>, changes: Map<string, string | undefined>): Record<string, T | string> {
  const next: Record<string, T | string> = { ...values }
  for (const [key, value] of changes) if (value === undefined) delete next[key]; else next[key] = value
  return next
}
