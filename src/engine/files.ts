import { createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { ArchiveFormat, PathRef, RemoteItem, VaultInfo } from '../core/contracts/index.ts'
import { BackendError, toBackendError } from '../core/errors.ts'
import { mapLimit } from '../core/util/async.ts'
import { basename, childRef, dirname, isFolder, isRoot, refOf } from '../core/util/paths.ts'
import { emptyStream } from '../core/util/streams.ts'
import { renamed } from '../core/transfer/names.ts'
import { LocalNames } from '../core/transfer/walk.ts'
import { isCustomVersion } from '../core/versioning/index.ts'
import type { EngineMethods } from '../shared/api.ts'
import type { Browser, Browsers } from './browsers.ts'
import type { EngineContext } from './context.ts'
import type { Edits } from './edits.ts'
import { checkCrossings, outermost, relocate } from './relocate.ts'
import { change, create, deleteTree, findItem, measure, statItem, walk } from './tree.ts'
import type { Remote } from './tree.ts'
import { urlsOf } from './urls.ts'
import type { Crossing } from './vaults.ts'

type FileMethods = Pick<EngineMethods, Extract<keyof EngineMethods, `files.${string}`>>

function child(parent: PathRef, name: string, type: PathRef['type']): PathRef {
  if (!name || name === '.' || name === '..' || /[/\0]/.test(name)) throw new BackendError('invalid-filename', `The name "${name}" is not allowed`)
  return childRef(parent, name, type)
}
/** The folder of an item. */
const folderOf = (item: PathRef): PathRef => ({ path: dirname(item.path), type: 'directory', ...(item.parentId !== undefined && { fileId: item.parentId }) })
/** Pre-signed links may need a request. */
const URLS_MS = 30_000
const parents = (items: PathRef[]) => items.map(i => dirname(i.path))
const label = (items: PathRef[]) => items.length === 1 ? basename(items[0]!.path) : `${items.length} items`

/** `previews` returns the folder for downloaded previews of this run. */
export function fileMethods(context: EngineContext, browsers: Browsers, edits: Edits, previews: () => Promise<string>): FileMethods {
  const { versioning } = context
  const changed = (browser: Browser, change: Parameters<Browsers['changed']>[1]) => browsers.changed(browser.connection.host, change)

  /**
   * Listings with versions give the current file a version id as well. Deleting it by that id would destroy it for good
   * instead of hiding it behind a delete marker, therefore the id is dropped when it belongs to the current file. Unfinished
   * uploads have an id of their own beside it.
   */
  async function deletable(browser: Browser, remote: Remote, ref: PathRef): Promise<PathRef> {
    if (ref.versionId === undefined) return refOf(ref)
    const { versionId, ...current } = refOf(ref)
    const { cache } = browser.connection
    const listed = cache.at(dirname(ref.path)).find(i => i.path === ref.path && i.versionId === versionId)
    const isCurrent = listed ? !listed.attributes.previousVersion && !listed.attributes.deleteMarker && !listed.attributes.incompleteUpload : (await findItem(remote, current))?.versionId === versionId
    return isCurrent ? current : refOf(ref)
  }

  async function transfer(browser: Browser, how: 'move' | 'copy', pairs: Crossing[]): Promise<RemoteItem[]> {
    const { vaults, descriptor: { caseSensitive }, host } = browser.connection
    const work = pairs.filter(p => p.source.path !== p.target.path)
    if (!work.length) return []
    checkCrossings(work, caseSensitive)
    const sources = work.map(p => p.source)
    return browser.task(`${how === 'move' ? 'Moving' : 'Copying'} ${label(sources)}`, async remote => {
      const done: string[] = [], removed: string[] = [], moved: { from: string; to: string }[] = []
      try {
        return await relocate({ remote, vaults, prompts: browser.prompts, caseSensitive }, how, work, (source, target, stored) => {
          done.push(target.path)
          if (how === 'copy') return
          if (isFolder(source)) { if (stored) moved.push({ from: source.path, to: target.path }); else removed.push(source.path) }
          edits.moved(host, source, target, { vault: vaults.around(target.path), stored })
        })
      } finally {
        changed(browser, { folders: [...(how === 'move' ? parents(sources) : []), ...work.map(p => dirname(p.target.path))], trees: [...sources, ...work.map(p => p.target)].map(p => p.path), select: done, removed, moved })
      }
    })
  }
  const into = (items: PathRef[], directory: PathRef): Crossing[] => outermost(items).map(source => {
    const { versionId: _, ...current } = refOf(source)
    return { source: current, target: child(directory, basename(source.path), source.type === 'volume' ? 'directory' : source.type) }
  })

  /** Downloads a file, or a folder with its contents, into a local folder. */
  async function fetch(remote: Remote, item: RemoteItem, folder: string, names = new LocalNames()): Promise<string> {
    const local = join(folder, names.choose(item.name === '/' ? 'root' : item.name))
    if (!isFolder(item)) {
      await remote.use(async s => pipeline(await s.features.read(item, { signal: remote.signal }), createWriteStream(local, { mode: 0o600 }), { signal: remote.signal }))
      return local
    }
    // Folders with the same path differ by id.
    const key = (f: PathRef) => `${f.path}\n${f.fileId ?? ''}`
    const folders = new Map([[key(item), local]])
    await mkdir(local, { recursive: true })
    await walk(remote, [refOf(item)], async (items, parent) => {
      const target = folders.get(key(parent))!, chosen = new LocalNames()
      for (const i of items) if (isFolder(i)) { const path = join(target, chosen.choose(i.name)); folders.set(key(i), path); await mkdir(path, { recursive: true }) }
      await mapLimit(items.filter(i => i.type === 'file'), remote.parallel, i => fetch(remote, i, target, chosen))
    })
    return local
  }

  return {
    async 'files.mkdir'(id, parent, name, options = {}) {
      const browser = browsers.get(id)
      const target = child(parent, name, browser.connection.descriptor.volumesAtRoot && isRoot(parent) ? 'volume' : 'directory')
      return browser.task(`Creating folder ${name}`, async remote => {
        const item = await create(remote, target, async s => {
          if (!s.features.mkdir) throw new BackendError('unsupported', 'Folders cannot be created on this server')
          return s.features.mkdir(target, { signal: remote.signal, ...(options.region && { region: options.region }) })
        })
        changed(browser, { folders: [parent.path], select: [item.path] })
        return item
      })
    },

    async 'files.mkvault'(id, parent, name, options) {
      const browser = browsers.get(id)
      const volume = browser.connection.descriptor.volumesAtRoot && isRoot(parent)
      const target = child(parent, name, volume ? 'volume' : 'directory')
      return browser.task(`Creating vault ${name}`, async remote => {
        if (await findItem(remote, target)) throw new BackendError('conflict', `${name} already exists`, { path: target.path })
        if (volume) await remote.use(async s => s.features.mkdir?.(target, { signal: remote.signal, ...(options.region && { region: options.region }) }))
        let info: VaultInfo
        try { info = await browser.connection.vaults.create(remote, target, options.passphrase, options.save === true) } catch (e) {
          // Half a vault cannot be opened, and would be in the way of the next attempt.
          if (!volume && !remote.signal.aborted) await deleteTree(remote, [target]).catch(() => undefined)
          throw e
        }
        changed(browser, { folders: [parent.path, target.path], trees: [target.path], select: [target.path] })
        return info
      })
    },

    async 'files.touch'(id, parent, name) {
      const browser = browsers.get(id)
      const target = child(parent, name, 'file')
      return browser.task(`Creating file ${name}`, async remote => {
        if (await findItem(remote, target)) throw new BackendError('conflict', `${name} already exists`, { path: target.path })
        const item = await create(remote, target, async s => {
          if (s.features.touch) return s.features.touch(target, { signal: remote.signal })
          if (!s.features.write) throw new BackendError('unsupported', 'Files cannot be created on this server')
          await s.features.write(target, emptyStream(), { size: 0, exists: false, signal: remote.signal })
          return s.features.stat(target, { signal: remote.signal })
        })
        changed(browser, { folders: [parent.path], select: [target.path] })
        return item
      })
    },

    async 'files.symlink'(id, target, name) {
      const browser = browsers.get(id)
      const folder = folderOf(target)
      const link = child(folder, name, 'symlink')
      return browser.task(`Creating link ${name}`, async remote => {
        const item = await create(remote, link, async s => {
          if (!s.features.symlink) throw new BackendError('unsupported', 'Links cannot be created on this server')
          // Relative, so that the link survives when the folder is moved.
          return s.features.symlink(link, basename(target.path), { signal: remote.signal })
        })
        changed(browser, { folders: [folder.path], select: [item.path] })
        return item
      })
    },

    async 'files.rename'(id, item, name) {
      const target = child(folderOf(item), name, item.type)
      const [renamed] = await transfer(browsers.get(id), 'move', [{ source: refOf(item), target }])
      return renamed ?? browsers.get(id).task(`Reading ${name}`, remote => statItem(remote, item))
    },
    async 'files.move'(id, items, directory) { return transfer(browsers.get(id), 'move', into(items, directory)) },
    async 'files.copy'(id, items, directory) {
      const browser = browsers.get(id)
      const format = browser.connection.options.getString('browser.duplicate.format', '{0} ({1}){2}')
      // Pasted into the same folder: the copy gets a name of its own.
      return transfer(browser, 'copy', into(items, directory).map(({ source, target }) =>
        source.path === target.path ? { source, target: child(directory, renamed(basename(source.path), format, Date.now()), target.type) } : { source, target }))
    },
    async 'files.duplicate'(id, item, name) {
      const target = child(folderOf(item), name, item.type)
      if (target.path === item.path) throw new BackendError('invalid-argument', 'The copy needs another name', { path: item.path })
      return (await transfer(browsers.get(id), 'copy', [{ source: refOf(item), target }]))[0]!
    },

    async 'files.delete'(id, items, options = {}) {
      const browser = browsers.get(id)
      const trash = options.trash ?? browser.connection.options.getBoolean('browser.delete.trash', true)
      const wanted = outermost(items)
      if (!wanted.length) return
      await browser.task(`Deleting ${label(wanted)}`, async remote => {
        await browser.connection.vaults.protect(remote, wanted.map(i => i.path))
        const refs = await mapLimit(wanted, remote.parallel, i => deletable(browser, remote, i)), removed: string[] = []
        try {
          await deleteTree(remote, refs, trash)
          removed.push(...refs.filter(isFolder).map(r => r.path))
        } finally { changed(browser, { folders: parents(refs), trees: refs.map(r => r.path), removed }) }
      })
    },

    async 'files.revert'(id, version) {
      const browser = browsers.get(id)
      await browser.task(`Reverting ${basename(version.path)}`, async remote => {
        await change(remote, async s => {
          if (isCustomVersion(version.path)) { await versioning.revert(s, version, remote.signal); return true }
          if (!s.features.versioning?.revert) throw new BackendError('unsupported', 'Previous versions cannot be restored on this server')
          await s.features.versioning.revert(version, { signal: remote.signal })
          return true
        }, async s => {
          if (!isCustomVersion(version.path)) return undefined
          // When the version has left its folder, the lost attempt has restored it.
          return s.features.stat(version, { signal: remote.signal }).then(() => undefined, e => { if (toBackendError(e).code === 'not-found') return true; throw e })
        })
        const folder = dirname(version.path)
        changed(browser, { folders: isCustomVersion(version.path) ? [folder, dirname(folder)] : [folder] })
      })
    },

    async 'files.restore'(id, items, days) {
      const browser = browsers.get(id)
      if (!Number.isInteger(days) || days < 1) throw new BackendError('invalid-argument', 'Enter the number of days the file shall be available')
      await browser.task(`Restoring ${label(items)}`, async remote => {
        const restore = (item: RemoteItem) => remote.use(async s => {
          if (!s.features.restore) throw new BackendError('unsupported', 'Nothing can be restored from an archive on this server')
          if (!isFolder(item) && s.features.restore.supported(item)) await s.features.restore.restore(item, days, { signal: remote.signal })
        })
        const roots = await mapLimit(items, remote.parallel, i => statItem(remote, i))
        await mapLimit(roots, remote.parallel, restore)
        await walk(remote, roots.filter(isFolder), async found => { await mapLimit(found, remote.parallel, restore) })
        changed(browser, { folders: parents(items) })
      })
    },

    async 'files.archive'(id, items, format: ArchiveFormat) {
      const browser = browsers.get(id)
      if (!items.length) return
      const folder = folderOf(items[0]!)
      await browser.task(`Creating archive of ${label(items)}`, async remote => {
        const base = items.length === 1 ? basename(items[0]!.path) : 'Archive'
        let target = child(folder, `${base}.${format}`, 'file')
        for (let i = 2; await findItem(remote, target); i++) target = child(folder, `${base} ${i}.${format}`, 'file')
        await remote.use(async s => {
          if (!s.features.archive) throw new BackendError('unsupported', 'Archives cannot be created on this server')
          await s.features.archive.create(items.map(refOf), target, format, { signal: remote.signal })
        })
        changed(browser, { folders: [folder.path], select: [target.path] })
      })
    },

    async 'files.expand'(id, items) {
      const browser = browsers.get(id)
      await browser.task(`Expanding ${label(items)}`, async remote => {
        try {
          for (const item of items) {
            await remote.use(async s => {
              if (!s.features.archive?.canExpand(item)) throw new BackendError('unsupported', `${basename(item.path)} cannot be expanded on this server`, { path: item.path })
              await s.features.archive.expand(item, { signal: remote.signal })
            })
          }
        } finally { changed(browser, { folders: parents(items) }) }
      })
    },

    async 'files.size'(id, items) {
      return browsers.get(id).task(`Calculating size of ${label(items)}`, async remote => measure(remote, await mapLimit(items, remote.parallel, i => statItem(remote, i))))
    },

    async 'files.urls'(id, item) {
      const { connection, home } = browsers.get(id)
      // Opened with every context menu; not worth an entry in the activity window.
      const urls = await connection.pool.use(s => urlsOf(s, connection.host, home.path, item, AbortSignal.timeout(URLS_MS)))
      return [...urls, ...await connection.cdnUrls(item)]
    },

    async 'files.shareRecipients'(id, item, query) {
      return browsers.get(id).task(`Reading recipients for ${basename(item.path)}`, remote => remote.use(async s => await s.features.share?.recipients?.(item, { signal: remote.signal, ...(query && { query }) }) ?? []))
    },
    async 'files.share'(id, item, { direction, ...options }) {
      const browser = browsers.get(id)
      return browser.task(`Sharing ${basename(item.path)}`, async remote => {
        const url = await remote.use(async s => {
          const share = s.features.share?.[direction]
          if (!share?.supported(item)) throw new BackendError('unsupported', `${basename(item.path)} cannot be shared`, { path: item.path })
          return share.create(item, { ...options, signal: remote.signal })
        })
        changed(browser, { folders: [dirname(item.path)] })
        return url
      })
    },

    async 'files.preview'(id, ref) {
      const browser = browsers.get(id)
      return browser.task(`Downloading ${basename(ref.path)}`, async remote => {
        const item = await statItem(remote, ref)
        const { size, modified, etag } = item.attributes
        const { previews: known, vaults } = browser.connection
        const key = JSON.stringify([ref.path, ref.fileId, ref.versionId, size, modified, etag])
        const previous = isFolder(item) ? undefined : known.get(key)
        // Whoever got the file may have moved it away.
        if (previous && await stat(previous.path).then(s => s.isFile(), () => false)) return previous.path
        const folder = await mkdtemp(join(await previews(), 'p-'))
        known.set(key, { folder, path: folder, vaults: [...vaults.containing([ref.path]), ...vaults.within([ref.path])] })
        try {
          const path = await fetch(remote, { ...item, ...refOf(ref), type: item.type }, folder)
          const entry = known.get(key)
          // The vault was locked in the meantime.
          if (!entry) throw new BackendError('canceled')
          entry.path = path
          return path
        } catch (e) {
          known.delete(key)
          await rm(folder, { recursive: true, force: true }).catch(() => undefined)
          throw e
        }
      })
    },

    async 'files.lockVault'(id, directory) {
      const browser = browsers.get(id), { connection } = browser
      await edits.closeVault(connection, directory.path)
      await connection.vaults.close(directory, () => browsers.vaultClosing(connection, directory.path))
      await connection.removePreviews([directory.path])
      browsers.vaultChanged(browser, directory.path)
    },
    async 'files.unlockVault'(id, directory) {
      const browser = browsers.get(id)
      const open = await browser.task(`Unlocking vault ${basename(directory.path)}`, remote => browser.connection.vaults.unlock(remote, directory, browser.prompts))
      if (!open) throw new BackendError('canceled')
      browsers.vaultChanged(browser, directory.path)
    },
  }
}
