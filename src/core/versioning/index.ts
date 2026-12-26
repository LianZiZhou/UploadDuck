import type { OptionReader } from '../contracts/context.ts'
import type { PathRef, RemoteItem } from '../contracts/item.ts'
import type { CustomVersioning } from '../contracts/services.ts'
import type { Session } from '../contracts/session.ts'
import { BackendError, toBackendError } from '../errors.ts'
import { basename, dirname, extname, isFolder, joinPath } from '../util/paths.ts'

/** Hidden folder next to the versioned files. */
export const VERSIONS_FOLDER = '.duckversions'

const STAMP = /^\d{14}\.\d{3}$/
const VERSION_NAME = /^(.+)-\d{14}\.\d{3}(\.[^.]+)?$/

/** `name.txt` -> `name-20230906102017.762.txt`, in UTC. */
export function versionName(name: string, date: Date): string {
  const [base, suffix] = split(name)
  return `${base}-${date.toISOString().replace(/[-:TZ]/g, '')}${suffix}`
}

/** `name-20230906102017.762.txt` -> `name.txt`, or undefined when `name` is not a version. */
export function originalName(name: string): string | undefined {
  const m = VERSION_NAME.exec(name)
  return m ? m[1]! + (m[2] ?? '') : undefined
}

/** True for files below a `.duckversions` folder. */
export function isCustomVersion(path: string): boolean {
  return basename(dirname(path)) === VERSIONS_FOLDER && originalName(basename(path)) !== undefined
}

function split(name: string): [string, string] {
  const ext = extname(name)
  return ext ? [name.slice(0, -ext.length - 1), '.' + ext] : [name, '']
}

function timestampOf(version: string, name: string): string | undefined {
  const [base, suffix] = split(name)
  if (!version.startsWith(base + '-') || !version.endsWith(suffix)) return undefined
  const stamp = version.slice(base.length + 1, suffix ? -suffix.length : undefined)
  return STAMP.test(stamp) ? stamp : undefined
}

/**
 * Keeps previous versions of files in `.duckversions` on servers without native versioning.
 * `options` is asked on every call, so that preference changes and bookmark overrides apply at once.
 */
export function createCustomVersioning(options: (session: Session) => OptionReader): CustomVersioning {
  const folderOf = (file: PathRef): PathRef => ({ path: joinPath(dirname(file.path), VERSIONS_FOLDER), type: 'directory' })

  async function relocate(session: Session, source: PathRef, target: PathRef, signal?: AbortSignal): Promise<void> {
    const { move, copy, delete: remove } = session.features
    const o = { overwrite: true, ...(signal && { signal }) }
    if (move?.supported(source, target)) await move.run(source, target, o)
    else if (copy?.supported(source, target) && remove) { await copy.run(source, target, o); await remove.run([source], o) }
    else throw new BackendError('unsupported', 'The server can neither move nor copy files', { path: source.path })
  }

  async function list(session: Session, file: PathRef, signal?: AbortSignal): Promise<RemoteItem[]> {
    const name = basename(file.path)
    const found: { stamp: string; item: RemoteItem }[] = []
    try {
      for await (const chunk of session.features.list(folderOf(file), signal ? { signal } : {})) {
        for (const item of chunk) {
          const stamp = isFolder(item) ? undefined : timestampOf(item.name, name)
          if (stamp) found.push({ stamp, item: { ...item, attributes: { ...item.attributes, previousVersion: true } } })
        }
      }
    } catch (e) {
      if (toBackendError(e).code !== 'not-found') throw e
    }
    return found.sort((a, b) => a.stamp < b.stamp ? 1 : -1).map(v => v.item)
  }

  /** Moves the current file into the versions folder. */
  async function archive(session: Session, file: PathRef, signal?: AbortSignal): Promise<void> {
    const folder = folderOf(file)
    const target: PathRef = { path: joinPath(folder.path, versionName(basename(file.path), new Date())), type: 'file' }
    try {
      await relocate(session, file, target, signal)
    } catch (e) {
      // The folder is missing before the first version; servers report that in different ways.
      if (!session.features.mkdir || signal?.aborted) throw e
      try { await session.features.mkdir(folder, signal ? { signal } : {}) } catch { throw e }
      await relocate(session, file, target, signal)
    }
  }

  return {
    enabled(session, file) {
      const { features } = session
      const o = options(session)
      if (!o.getBoolean('versioning.enable', false) || features.versioning || isFolder(file)) return false
      if (!features.mkdir || !features.delete || !(features.move || features.copy)) return false
      if (basename(dirname(file.path)) === VERSIONS_FOLDER) return false
      try { return new RegExp(`^(?:${o.getString('versioning.include.regex', '.*')})$`, 'u').test(basename(file.path)) } catch { return true }
    },

    async save(session, file, signal) {
      await archive(session, file, signal)
      const limit = Math.max(0, options(session).getNumber('versioning.limit', 5))
      const obsolete = (await list(session, file, signal)).slice(limit)
      if (obsolete.length) await session.features.delete?.run(obsolete, signal ? { signal } : {})
    },

    list,

    async revert(session, version, signal) {
      const name = originalName(basename(version.path))
      if (!name || !isCustomVersion(version.path)) throw new BackendError('invalid-argument', 'Not a previous version', { path: version.path })
      const file: PathRef = { path: joinPath(dirname(dirname(version.path)), name), type: 'file' }
      try {
        // Not pruned: that could delete the very version being restored.
        await archive(session, await session.features.stat(file, signal ? { signal } : {}), signal)
      } catch (e) {
        if (toBackendError(e).code !== 'not-found') throw e
      }
      await relocate(session, version, file, signal)
    },
  }
}
