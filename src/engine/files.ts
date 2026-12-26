import { createWriteStream } from 'node:fs'
import { mkdir, mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { ArchiveFormat, PathRef, RemoteItem } from '../core/contracts/index.ts'
import { BackendError } from '../core/errors.ts'
import { mapLimit } from '../core/util/async.ts'
import { basename, dirname, isDescendant, isFolder, isRoot, joinPath, refOf } from '../core/util/paths.ts'
import { emptyStream } from '../core/util/streams.ts'
import { renamed, sanitizeLocalName } from '../core/transfer/names.ts'
import { isCustomVersion } from '../core/versioning/index.ts'
import type { EngineMethods } from '../shared/api.ts'
import type { Browser, Browsers } from './browsers.ts'
import { confirm, confirmDecryption, quoted } from './context.ts'
import type { EngineContext } from './context.ts'
import { copyTree, deleteTree, findItem, isServerSide, measure, moveTree, statItem, walk } from './tree.ts'
import type { Remote } from './tree.ts'
import { urlsOf } from './urls.ts'

type FileMethods = Pick<EngineMethods, Extract<keyof EngineMethods, `files.${string}`>>

function child(parent: PathRef, name: string, type: PathRef['type']): PathRef {
  if (!name || name === '.' || name === '..' || /[/\0]/.test(name)) throw new BackendError('invalid-filename', `The name "${name}" is not allowed`)
  return { path: joinPath(parent.path, name), type }
}
/** Pre-signed links may need a request. */
const URLS_MS = 30_000
const parents = (items: PathRef[]) => items.map(i => dirname(i.path))
const label = (items: PathRef[]) => items.length === 1 ? basename(items[0]!.path) : `${items.length} items`

/** `previews` returns the folder for downloaded previews of this run. */
export function fileMethods(context: EngineContext, browsers: Browsers, previews: () => Promise<string>): FileMethods {
  const { versioning } = context
  const changed = (browser: Browser, change: Parameters<Browsers['changed']>[1]) => browsers.changed(browser.connection.host, change)

  /**
   * Listings with versions give the current file a version id as well. Deleting it by that id would destroy it for good
   * instead of hiding it behind a delete marker, therefore the id is dropped unless it belongs to an old version.
   */
  function deletable(browser: Browser, ref: PathRef): PathRef {
    if (ref.versionId === undefined) return refOf(ref)
    const listed = browser.connection.cache.get(dirname(ref.path), true) ?? browser.connection.cache.get(dirname(ref.path))
    const item = listed?.find(i => i.path === ref.path && i.versionId === ref.versionId)
    if (!item || item.attributes.previousVersion || item.attributes.deleteMarker) return refOf(ref)
    const { versionId: _, ...current } = refOf(ref)
    return current
  }

  /** Asks once for all targets that exist. Resolves with their paths, or rejects when the user declines. */
  async function existing(browser: Browser, remote: Remote, pairs: { source: PathRef; target: PathRef }[]): Promise<Set<string>> {
    const found = (await mapLimit(pairs, remote.parallel, async ({ source, target }) => {
      // A change of case addresses the very same file on such servers.
      if (!browser.connection.descriptor.caseSensitive && source.path.toLowerCase() === target.path.toLowerCase()) return undefined
      return findItem(remote, target)
    })).filter(i => i !== undefined)
    if (found.length) {
      const message = found.length === 1 ? `${found[0]!.name} already exists in this folder. Do you want to replace it?` : `These items already exist in this folder: ${quoted(found)}. Do you want to replace them?`
      if (!await confirm(browser.prompts, 'Overwrite', message, 'Replace', remote.signal)) throw new BackendError('canceled')
    }
    return new Set(found.map(i => i.path))
  }

  async function relocate(browser: Browser, how: 'move' | 'copy', pairs: { source: PathRef; target: PathRef }[]): Promise<RemoteItem[]> {
    const work = pairs.filter(p => p.source.path !== p.target.path)
    for (const { source, target } of work) {
      if (isDescendant(target.path, source.path)) throw new BackendError('invalid-argument', `${basename(source.path)} cannot be placed into itself`, { path: source.path })
    }
    if (!work.length) return []
    return browser.task(`${how === 'move' ? 'Moving' : 'Copying'} ${label(work.map(p => p.source))}`, async remote => {
      const { vaults } = browser.connection
      const exposed: string[] = []
      for (const { source, target } of work) {
        if (vaults.openWithin(source.path) && !vaults.service.find(target.path) && !await isServerSide(remote, how, source, target)) exposed.push(source.path)
      }
      await confirmDecryption(browser.prompts, exposed, remote.signal)
      const overwrite = await existing(browser, remote, work)
      const sources = work.map(p => p.source)
      const done: string[] = []
      const release = vaults.hold(sources.filter(i => !exposed.includes(i.path)).map(i => i.path))
      try {
        const items: RemoteItem[] = []
        for (const { source, target } of work) {
          await (how === 'move' ? moveTree : copyTree)(remote, await statItem(remote, source), target, overwrite.has(target.path))
          if (how === 'move') browser.connection.vaults.forget(source.path)
          items.push(await statItem(remote, target))
          done.push(target.path)
        }
        return items
      } finally {
        release()
        changed(browser, { folders: [...(how === 'move' ? parents(sources) : []), ...work.map(p => dirname(p.target.path))], trees: [...sources, ...work.map(p => p.target)].map(p => p.path), select: done })
      }
    })
  }
  const into = (items: PathRef[], directory: PathRef) => items.map(source => {
    const { versionId: _, ...current } = refOf(source)
    return { source: current, target: child(directory, basename(source.path), source.type === 'volume' ? 'directory' : source.type) }
  })

  /** Downloads a file, or a folder with its contents, into a local folder. */
  async function fetch(remote: Remote, item: RemoteItem, folder: string): Promise<string> {
    const local = join(folder, sanitizeLocalName(item.name === '/' ? 'root' : item.name))
    if (!isFolder(item)) {
      await remote.use(async s => pipeline(await s.features.read(item, { signal: remote.signal }), createWriteStream(local), { signal: remote.signal }))
      return local
    }
    const folders = new Map([[item.path, local]])
    await mkdir(local, { recursive: true })
    await walk(remote, [refOf(item)], async (items, parent) => {
      const target = folders.get(parent.path)!
      for (const i of items) if (isFolder(i)) { const path = join(target, sanitizeLocalName(i.name)); folders.set(i.path, path); await mkdir(path, { recursive: true }) }
      await mapLimit(items.filter(i => i.type === 'file'), remote.parallel, i => fetch(remote, i, target))
    })
    return local
  }
  const fetched = new Map<string, string>()

  return {
    async 'files.mkdir'(id, parent, name, options = {}) {
      const browser = browsers.get(id)
      const target = child(parent, name, browser.connection.descriptor.volumesAtRoot && isRoot(parent) ? 'volume' : 'directory')
      return browser.task(`Creating folder ${name}`, async remote => {
        const item = await remote.use(async s => {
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
        const info = await browser.connection.vaults.create(remote, target, options.passphrase, options.save === true)
        changed(browser, { folders: [parent.path, target.path], trees: [target.path], select: [target.path] })
        return info
      })
    },

    async 'files.touch'(id, parent, name) {
      const browser = browsers.get(id)
      const target = child(parent, name, 'file')
      return browser.task(`Creating file ${name}`, async remote => {
        if (await findItem(remote, target)) throw new BackendError('conflict', `${name} already exists`, { path: target.path })
        await remote.use(async s => {
          if (s.features.touch) return void await s.features.touch(target, { signal: remote.signal })
          if (!s.features.write) throw new BackendError('unsupported', 'Files cannot be created on this server')
          await s.features.write(target, emptyStream(), { size: 0, exists: false, signal: remote.signal })
        })
        changed(browser, { folders: [parent.path], select: [target.path] })
        return statItem(remote, target)
      })
    },

    async 'files.symlink'(id, target, name) {
      const browser = browsers.get(id)
      const folder: PathRef = { path: dirname(target.path), type: 'directory' }
      const link = child(folder, name, 'symlink')
      return browser.task(`Creating link ${name}`, async remote => {
        const item = await remote.use(async s => {
          if (!s.features.symlink) throw new BackendError('unsupported', 'Links cannot be created on this server')
          // Relative, so that the link survives when the folder is moved.
          return s.features.symlink(link, basename(target.path), { signal: remote.signal })
        })
        changed(browser, { folders: [folder.path], select: [item.path] })
        return item
      })
    },

    async 'files.rename'(id, item, name) {
      const target = child({ path: dirname(item.path), type: 'directory' }, name, item.type)
      const [renamed] = await relocate(browsers.get(id), 'move', [{ source: refOf(item), target }])
      return renamed ?? browsers.get(id).task(`Reading ${name}`, remote => statItem(remote, item))
    },
    async 'files.move'(id, items, directory) { return relocate(browsers.get(id), 'move', into(items, directory)) },
    async 'files.copy'(id, items, directory) {
      const browser = browsers.get(id)
      const format = browser.connection.options.getString('browser.duplicate.format', '{0} ({1}){2}')
      // Pasted into the same folder: the copy gets a name of its own.
      return relocate(browser, 'copy', into(items, directory).map(({ source, target }) =>
        source.path === target.path ? { source, target: child(directory, renamed(basename(source.path), format, Date.now()), target.type) } : { source, target }))
    },
    async 'files.duplicate'(id, item, name) {
      const target = child({ path: dirname(item.path), type: 'directory' }, name, item.type)
      if (target.path === item.path) throw new BackendError('invalid-argument', 'The copy needs another name', { path: item.path })
      return (await relocate(browsers.get(id), 'copy', [{ source: refOf(item), target }]))[0]!
    },

    async 'files.delete'(id, items, options = {}) {
      const browser = browsers.get(id)
      const trash = options.trash ?? browser.connection.options.getBoolean('browser.delete.trash', true)
      // Items inside of other selected folders are gone with them.
      const refs = items.filter(i => !items.some(o => isFolder(o) && isDescendant(i.path, o.path))).map(i => deletable(browser, i))
      if (!refs.length) return
      await browser.task(`Deleting ${label(refs)}`, async remote => {
        try {
          await deleteTree(remote, refs, trash)
          for (const ref of refs) if (isFolder(ref)) browser.connection.vaults.forget(ref.path)
        } finally { changed(browser, { folders: parents(refs), trees: refs.map(r => r.path) }) }
      })
    },

    async 'files.revert'(id, version) {
      const browser = browsers.get(id)
      await browser.task(`Reverting ${basename(version.path)}`, async remote => {
        await remote.use(async s => {
          if (isCustomVersion(version.path)) return versioning.revert(s, version, remote.signal)
          if (!s.features.versioning?.revert) throw new BackendError('unsupported', 'Previous versions cannot be restored on this server')
          return s.features.versioning.revert(version, { signal: remote.signal })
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
      const folder: PathRef = { path: dirname(items[0]!.path), type: 'directory' }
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

    async 'files.shareRecipients'(id, item) {
      return browsers.get(id).task(`Reading recipients for ${basename(item.path)}`, remote => remote.use(async s => await s.features.share?.recipients?.(item, { signal: remote.signal }) ?? []))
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
        const key = JSON.stringify([browser.connection.host.uuid, ref.path, ref.versionId, size, modified, etag])
        const known = isFolder(item) ? undefined : fetched.get(key)
        if (known) return known
        const local = await fetch(remote, { ...item, ...refOf(ref), type: item.type }, await mkdtemp(join(await previews(), 'p-')))
        fetched.set(key, local)
        return local
      })
    },

    async 'files.lockVault'(id, directory) {
      const browser = browsers.get(id)
      browser.connection.vaults.lock(directory)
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
