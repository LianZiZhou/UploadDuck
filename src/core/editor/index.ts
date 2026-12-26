import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import type { Host } from '../contracts/host.ts'
import type { PathRef, RemoteItem } from '../contracts/item.ts'
import type { PreferenceStore, CustomVersioning, EditorApp, EditorService, SessionPool } from '../contracts/services.ts'
import { BackendError } from '../errors.ts'
import { basename } from '../util/paths.ts'
import { isBrowser, isInterpreter, systemApps } from './apps.ts'
import type { AppRegistry } from './apps.ts'
import { mediaTypes } from './linux.ts'
import { EditSession } from './edit.ts'
import { removeLeftovers } from './leftovers.ts'
import { privateFolder } from './private-folder.ts'

export type { AppRegistry } from './apps.ts'

export interface EditorServiceOptions {
  /** Folder for working copies, e.g. `<temp>/edit`. */
  temp: string
  preferences: PreferenceStore
  versioning: CustomVersioning
  /** Replaces the applications of the operating system. */
  apps?: AppRegistry
  /** Quiet time after the last write before a file is uploaded, ms. */
  debounce?: number
  /** A working copy with changes that never reached the server was found after a crash. */
  onRecovered?: (path: string) => void
}
export interface EditOptions {
  /** Id of an `EditorApp`. */
  editor?: string
  signal?: AbortSignal
  onUploaded?: (file: RemoteItem) => void
  onError?: (e: unknown) => void
  /**
   * The file was changed on the server since it was opened. Resolves with whether to replace it.
   * Without a handler the upload fails with `conflict`.
   */
  onConflict?: (file: RemoteItem, remote: RemoteItem) => Promise<boolean>
  /** Throws when nothing may be written to `file` at the moment. The changes stay in the working copy. */
  beforeUpload?: (file: PathRef) => void
}
export interface OpenEdit {
  localPath: string
  /** False when the file was open already; it still uses the pool it was opened with then. */
  isNew: boolean
  /** Resolves when the file is not watched anymore. */
  closed: Promise<void>
  close(): Promise<void>
}
export interface DesktopEditorService extends EditorService {
  edit(pool: SessionPool, file: RemoteItem, options?: EditOptions): Promise<OpenEdit>
  /** A file or folder was moved. Files that are open follow it. */
  moved(isServer: (host: Host) => boolean, source: RemoteItem, target: RemoteItem): void
  /** Uploads the changes of some of the open files and stops watching them. */
  closeWhere(matches: (host: Host, file: PathRef) => boolean): Promise<void>
}

const CACHE_MS = 60_000

export function createEditorService(options: EditorServiceOptions): DesktopEditorService {
  const { preferences, versioning, temp } = options
  const apps = options.apps ?? systemApps(temp)
  const open = new Set<EditSession>()
  const known = new Map<string, { at: number; apps: Promise<EditorApp[]> }>()
  const ready = privateFolder(temp).then(() => removeLeftovers(temp, options.onRecovered))
  // Reported to whoever opens a file.
  ready.catch(() => undefined)

  /** Looking up applications starts helper programs, therefore results are kept for a short time. */
  function find(fileName: string): Promise<EditorApp[]> {
    const key = /\.[^.]+$/.exec(fileName)?.[0].toLowerCase() ?? ''
    const hit = known.get(key)
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.apps
    const found = apps.find(fileName).catch(() => { known.delete(key); return [] })
    known.set(key, { at: Date.now(), apps: found })
    return found
  }

  async function editors(fileName: string): Promise<EditorApp[]> {
    const textual = !fileName || mediaTypes(fileName).includes('text/plain')
    const own = (await find(fileName || 'untitled.txt')).filter(a => !isInterpreter(a))
    // Everything can edit text, including files of unknown type.
    const all = [...own.filter(a => !isBrowser(a)), ...(textual || !own.length ? await find('untitled.txt') : []), ...own.filter(isBrowser)]
    return [...new Map(all.map(a => [a.id, a])).values()]
  }

  async function resolve(id: string, fileName: string): Promise<EditorApp | undefined> {
    const found = [...await editors(fileName), ...await editors('')].find(a => a.id === id)
    return found ?? (existsSync(id) ? { id, name: basename(id.replace(/\\/g, '/')).replace(/\.(exe|app)$/i, ''), path: id } : undefined)
  }

  async function choose(fileName: string, requested: string | undefined): Promise<EditorApp> {
    if (requested) {
      const app = await resolve(requested, fileName)
      if (!app) throw new BackendError('local-not-found', 'The application is not installed anymore', { path: requested })
      return app
    }
    const id = preferences.getString('editor.id', '')
    const preferred = id ? await resolve(id, fileName) : undefined
    if (preferred && preferences.getBoolean('editor.alwaysUseDefault', false)) return preferred
    const registered = (await find(fileName)).filter(a => !isInterpreter(a) && !isBrowser(a))[0]
    const app = registered ?? preferred ?? (await editors(fileName))[0]
    if (!app) throw new BackendError('local-not-found', 'No external editor available')
    return app
  }

  /** The session of a file that is open already, or a new one. */
  async function join(pool: SessionPool, file: RemoteItem, o: EditOptions): Promise<{ session: EditSession; isNew: boolean }> {
    for (;;) {
      const existing = [...open].find(s => s.isFor(pool.host, file))
      if (!existing) break
      if (await existing.join(o)) return { session: existing, isNew: false }
    }
    const session = new EditSession({ pool, file, folder: temp, id: randomUUID(), preferences, versioning, debounce: options.debounce ?? 400, options: o })
    open.add(session)
    void session.closed.then(() => { open.delete(session) })
    await session.start(o.signal)
    return { session, isNew: true }
  }
  const closeWhere: DesktopEditorService['closeWhere'] = async matches => {
    await Promise.all([...open].filter(s => matches(s.address.host, s.address.file)).map(s => s.close()))
  }

  return {
    editors, closeWhere,

    async edit(pool, file, o = {}) {
      await ready
      const app = await choose(file.name, o.editor)
      const { session, isNew } = await join(pool, file, o)
      try { await apps.open(app, session.localPath) } catch (e) { if (isNew) await session.close(); throw e }
      return { localPath: session.localPath, isNew, closed: session.closed, close: () => session.close() }
    },

    moved(isServer, source, target) { for (const s of open) if (isServer(s.address.host)) s.moved(source, target) },
    closeAll: () => closeWhere(() => true),
  }
}
