import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import type { AsyncEntry } from '@napi-rs/keyring'
import type { PlatformServices } from '../contracts/services.ts'
import { jsonFile } from '../preferences/files.ts'
import { Mutex } from '../util/async.ts'

/** One place that keeps secrets. Tests inject a fake one. */
export interface SecretBackend {
  get(service: string, account: string): Promise<string | undefined>
  set(service: string, account: string, secret: string): Promise<void>
  delete(service: string, account: string): Promise<void>
}

type Keyring = { AsyncEntry: Pick<typeof AsyncEntry, 'withTarget'> & (new (...args: ConstructorParameters<typeof AsyncEntry>) => AsyncEntry) }

/** Windows Credential Manager, macOS Keychain or the Secret Service (libsecret). */
export function keyringBackend(platform: NodeJS.Platform = process.platform, load: () => Keyring = () => createRequire(import.meta.url)('@napi-rs/keyring')): SecretBackend {
  const entry = (service: string, account: string) => {
    const { AsyncEntry } = load()
    // Credential Manager lists and identifies entries by the target alone.
    if (platform === 'win32') return AsyncEntry.withTarget(`${service} (${account})`, service, account)
    // The kernel keyring, the default fallback on Linux, forgets everything on restart.
    return new AsyncEntry(service, account, { linux: { store: 'secret-service' } })
  }
  return {
    get: async (service, account) => await entry(service, account).getPassword() ?? undefined,
    set: async (service, account, secret) => entry(service, account).setPassword(secret),
    delete: async (service, account) => { await entry(service, account).deletePassword() },
  }
}

/** Credential Manager accepts 2560 bytes of UTF-16 per entry. */
export const WINDOWS_LIMIT = 1280
const HEADER = 'uploadduck:parts:'

/**
 * Splits secrets longer than `limit` UTF-16 units. The entry itself then holds `uploadduck:parts:<id>:<count>:<length>`
 * and the parts are stored as `<account>#<id>:<n>`. A new secret gets a new id, so an interrupted write leaves the old
 * one intact. Empty secrets, which some stores reject, are a header without parts.
 */
export function splitting(backend: SecretBackend, limit: number): SecretBackend {
  const header = (value: string | undefined) => {
    const match = value === undefined ? null : /^uploadduck:parts:([\w-]+):(\d+):(\d+)$/.exec(value)
    return match ? { id: match[1]!, count: Number(match[2]), length: Number(match[3]) } : undefined
  }
  const part = (account: string, id: string, n: number) => `${account}#${id}:${n}`
  const discard = async (service: string, account: string, old: { id: string; count: number } | undefined) => {
    for (let n = 0; n < (old?.count ?? 0); n++) await backend.delete(service, part(account, old!.id, n))
  }
  return {
    async get(service, account) {
      let value = await backend.get(service, account)
      for (;;) {
        const head = header(value)
        if (!head) return value
        let secret = ''
        for (let n = 0; n < head.count; n++) secret += await backend.get(service, part(account, head.id, n)) ?? ''
        if (secret.length === head.length) return secret
        // The command line client or the application may have replaced it meanwhile.
        const next = await backend.get(service, account)
        if (next === value) return undefined
        value = next
      }
    },
    async set(service, account, secret) {
      const old = header(await backend.get(service, account))
      if (secret && secret.length <= limit && !secret.startsWith(HEADER)) await backend.set(service, account, secret)
      else {
        const id = randomUUID().slice(0, 8)
        const parts = split(secret, limit)
        for (const [n, text] of parts.entries()) await backend.set(service, part(account, id, n), text)
        await backend.set(service, account, `${HEADER}${id}:${parts.length}:${secret.length}`)
      }
      await discard(service, account, old)
    },
    async delete(service, account) {
      const old = header(await backend.get(service, account))
      await backend.delete(service, account)
      await discard(service, account, old)
    },
  }
}

/** Never separates a surrogate pair: the halves would not survive the conversion in the native module. */
function split(text: string, limit: number): string[] {
  const parts: string[] = []
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + limit, text.length)
    if (end < text.length && /[\ud800-\udbff]/.test(text[end - 1]!)) end--
    parts.push(text.slice(start, end))
    start = end
  }
  return parts
}

type FileEntry = { cipher: string } | { plain: string }

export interface FileBackendOptions {
  platform?: Pick<PlatformServices, 'encrypt' | 'decrypt'> | undefined
  /** The user allows secrets that are not encrypted. */
  plaintext: () => boolean
  /** Called before the first secret is written without encryption. */
  onPlaintext?: () => void
}

/**
 * For computers without a credential store. Secrets go to a file that only the user can read: encrypted by the platform,
 * or plain when that is allowed. Otherwise they are kept in memory until the application ends.
 */
export function fileBackend(path: string, { platform, plaintext, onPlaintext }: FileBackendOptions): SecretBackend {
  const file = jsonFile<Record<string, FileEntry>>(path, { private: true })
  const session = new Map<string, string>()
  let warned = false
  const key = (service: string, account: string) => `${service}\n${account}`
  const remove = async (id: string) => {
    session.delete(id)
    const entries = await file.read()
    if (!entries || !Object.hasOwn(entries, id)) return
    await file.update(current => { const { [id]: _, ...rest } = current; return rest as Record<string, FileEntry> })
  }
  return {
    async get(service, account) {
      const id = key(service, account)
      const kept = session.get(id)
      if (kept !== undefined) return kept
      const entries = await file.read()
      const entry = entries && Object.hasOwn(entries, id) ? entries[id]! : undefined
      if (!entry) return undefined
      return 'plain' in entry ? entry.plain : platform?.decrypt?.(entry.cipher)
    },
    async set(service, account, secret) {
      const id = key(service, account)
      const encrypted = platform?.encrypt !== undefined
      if (!encrypted && !plaintext()) {
        // An older one in the file would come back after a restart.
        await remove(id)
        session.set(id, secret)
        return
      }
      if (!encrypted && !warned) { warned = true; onPlaintext?.() }
      const entry: FileEntry = platform?.encrypt ? { cipher: await platform.encrypt(secret) } : { plain: secret }
      await file.update(current => ({ ...current, [id]: entry }) as Record<string, FileEntry>)
      session.delete(id)
    },
    delete: (service, account) => remove(key(service, account)),
  }
}

/** Runs one operation at a time, since some consist of several steps. */
export function serialized(backend: SecretBackend): SecretBackend {
  const mutex = new Mutex()
  return {
    get: (service, account) => mutex.run(() => backend.get(service, account)),
    set: (service, account, secret) => mutex.run(() => backend.set(service, account, secret)),
    delete: (service, account) => mutex.run(() => backend.delete(service, account)),
  }
}

/** Uses `second` for whatever `first` cannot do. `onError` learns about failures of `first`. */
export function withFallback(first: SecretBackend, second: SecretBackend, onError: (e: unknown) => void): SecretBackend {
  return {
    async get(service, account) {
      let value: string | undefined
      try { value = await first.get(service, account) } catch (e) { onError(e) }
      return value ?? second.get(service, account)
    },
    async set(service, account, secret) {
      try { await first.set(service, account, secret) } catch (e) {
        onError(e)
        await second.set(service, account, secret)
        // The old one would be found first.
        return first.delete(service, account).catch(() => undefined)
      }
      await second.delete(service, account)
    },
    async delete(service, account) {
      await second.delete(service, account)
      // Nothing can be saved in a store that is not available.
      try { await first.get(service, account) } catch (e) { return onError(e) }
      await first.delete(service, account)
    },
  }
}
