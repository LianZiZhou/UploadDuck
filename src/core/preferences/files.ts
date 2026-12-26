import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, open, readFile, realpath, rename, rm, stat } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { BackendError, toBackendError } from '../errors.ts'
import { Mutex, sleep } from '../util/async.ts'

export interface WriteFileOptions { /** Only the current user may read the file. */ private?: boolean }

const WINDOWS = process.platform === 'win32'
const codeOf = (e: unknown) => (e as NodeJS.ErrnoException).code ?? ''
/** Windows refuses access while a virus scanner, the indexer or another process has the file open. */
const isBusy = (e: unknown) => WINDOWS && ['EPERM', 'EACCES', 'EBUSY'].includes(codeOf(e))

export async function patiently<T>(attempts: number, fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try { return await fn() } catch (e) { if (attempt === attempts || !isBusy(e)) throw e }
    await sleep(10 * attempt)
  }
}

/** Full path of a program of Windows. A bare name would start a file of that name in the current folder. */
export const system32 = (name: string) => join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', name)

/** Replaces a file completely or not at all. Creates missing folders and follows a link at `path`. */
export async function writeFileAtomic(path: string, data: string | Uint8Array, options: WriteFileOptions = {}): Promise<void> {
  try {
    const target = await realpath(path).catch(() => path)
    await mkdir(dirname(target), { recursive: true, mode: 0o700 })
    const existing = await stat(target).catch(() => undefined)
    // Renaming would ignore the write protection on Unix, and fail without an explanation on Windows.
    if (existing && !(existing.mode & 0o222)) throw new BackendError('local-access-denied', `${basename(target)} is write-protected`, { path })
    const temporary = `${target}.${randomUUID().slice(0, 8)}.tmp`
    try {
      const file = await open(temporary, 'wx', options.private ? 0o600 : 0o666)
      try {
        // Before the first byte is in the file. Windows ignores the mode.
        if (options.private && WINDOWS) await restrict(temporary)
        else if (existing && !options.private && !WINDOWS) await file.chmod(existing.mode & 0o777)
        await file.writeFile(data)
        await file.sync()
      } finally { await file.close() }
      await patiently(20, () => rename(temporary, target))
    } catch (e) { await rm(temporary, { force: true }); throw e }
  } catch (e) { throw toBackendError(e, { path, fallback: 'local-io' }) }
}

/** Removes inherited permissions and gives access to the current user only. */
async function restrict(path: string): Promise<void> {
  const { username } = userInfo()
  const account = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${username}` : username
  await promisify(execFile)(system32('icacls.exe'), [path, '/inheritance:r', '/grant:r', `${account}:F`], { windowsHide: true })
}

const MAX_SIZE = 16 * 1024 * 1024

/** Content of a settings file or bookmark, which may come from somebody else: anything larger than `limit` or not a regular file is rejected. */
export async function readSmallFile(path: string, limit = MAX_SIZE): Promise<Buffer> {
  try {
    const info = await patiently(10, () => stat(path))
    if (!info.isFile()) throw new BackendError('invalid-argument', `${basename(path)} is not a file`, { path })
    if (info.size > limit) throw new BackendError('invalid-argument', `${basename(path)} is too large`, { path })
    return await patiently(10, () => readFile(path))
  } catch (e) { throw isBusy(e) ? new BackendError('local-io', `${basename(path)} is in use by another program or access is denied`, { path, cause: e }) : toBackendError(e, { path, fallback: 'local-io' }) }
}

/** Text of a file, or undefined when there is none. */
export async function readOptional(path: string): Promise<string | undefined> {
  try { return (await readSmallFile(path)).toString('utf8') } catch (e) {
    if (toBackendError(e).code === 'local-not-found') return undefined
    throw e
  }
}

/** For the start of the application, when nothing can wait for a promise. Undefined when the file cannot be read. */
export function readTextSync(path: string): string | undefined {
  for (const end = Date.now() + 100; ;) {
    try { return readFileSync(path, 'utf8') } catch (e) { if (!isBusy(e) || Date.now() > end) return undefined }
  }
}

/** Nobody keeps a lock that long; its owner has ended. */
const LOCK_LIMIT = 10_000
/** Others that found the same abandoned lock have replaced it by then. */
const SETTLE_MS = 50

/**
 * Runs `fn` while no other process does the same for `path`. For reading, changing and replacing a small file: `fn` must not
 * wait for the user or a server, because the lock is taken over after 10 seconds, and must not lock the same path again.
 */
export async function locked<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const lock = `${path}.lock`
  const token = randomUUID()
  const owns = () => patiently(10, () => readFile(lock, 'utf8')).then(text => text === token, () => false)
  try { await acquire(lock, token, owns) } catch (e) { throw toBackendError(e, { path, fallback: 'local-io' }) }
  // A successor may have taken over in the meantime, e.g. after the computer was asleep.
  try { return await fn() } finally { if (await owns()) await patiently(10, () => rm(lock, { force: true })).catch(() => undefined) }
}

async function acquire(lock: string, token: string, owns: () => Promise<boolean>): Promise<void> {
  await mkdir(dirname(lock), { recursive: true, mode: 0o700 })
  let seen = { owner: '', since: 0 }
  for (let refused = 0; ;) {
    try { return await createLock(lock, token) } catch (e) {
      // Windows also refuses names that are about to be deleted.
      if (codeOf(e) === 'EEXIST') refused = 0
      else if (!isBusy(e) || ++refused > 50) throw e
    }
    const info = await stat(lock).catch(() => undefined)
    if (info) {
      const owner = `${info.ino}:${info.mtimeMs}`
      if (owner !== seen.owner) seen = { owner, since: Date.now() }
      // The second condition does not depend on the clock of a file server.
      if (Date.now() - info.mtimeMs > LOCK_LIMIT || Date.now() - seen.since > LOCK_LIMIT) {
        const next = `${lock}.${token}`
        await createLock(next, token)
        await rename(next, lock).catch(() => rm(next, { force: true }))
        await sleep(SETTLE_MS)
        if (await owns()) return
      }
    }
    await sleep(5 + Math.random() * 20)
  }
}

async function createLock(path: string, token: string): Promise<void> {
  const file = await open(path, 'wx', 0o600)
  try { await file.writeFile(token) } catch (e) { await file.close(); await rm(path, { force: true }); throw e }
  await file.close()
}

/** Keeps a damaged file for manual repair. Renamed instead of copied, because a copy would lose the access rights. */
async function setAside(path: string): Promise<void> {
  const target = await realpath(path)
  for (let i = 1; ; i++) {
    const name = `${target}.broken${i === 1 ? '' : i}`
    if (await stat(name).then(() => true, () => false)) continue
    return patiently(20, () => rename(target, name))
  }
}

export interface JsonFile<T extends object> {
  /** Current content; undefined when the file is missing or damaged. Rejects when it cannot be read. */
  read(): Promise<T | undefined>
  /** Applies a change to the current content, so that changes of other processes survive. Resolves with the result. */
  update(change: (current: Partial<T>) => T): Promise<T>
}

export function jsonFile<T extends object>(path: string, options: WriteFileOptions = {}): JsonFile<T> {
  const mutex = new Mutex()
  return {
    async read() { return parseJsonObject<T>(await readOptional(path) ?? '') },
    update: change => mutex.run(async () => {
      try {
        return await locked(path, async () => {
          const text = await readOptional(path) ?? ''
          const current = parseJsonObject<T>(text)
          const next = change(current ?? {})
          if (!current && text.trim()) await setAside(path)
          await writeFileAtomic(path, JSON.stringify(next, null, 2) + '\n', options)
          return next
        })
      } catch (e) { throw toBackendError(e, { path, fallback: 'local-io' }) }
    }),
  }
}

export function parseJsonObject<T extends object>(text: string): T | undefined {
  try {
    const value: unknown = JSON.parse(text.replace(/^\uFEFF/, ''))
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as T : undefined
  } catch { return undefined }
}
