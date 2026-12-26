import type { Acl, AclEntry, CdnDistribution, CdnFeature, PathRef, RemoteItem, Session } from '../core/contracts/index.ts'
import { BackendError, toBackendError } from '../core/errors.ts'
import { mapLimit } from '../core/util/async.ts'
import { basename, dirname, isFolder, volumeOf } from '../core/util/paths.ts'
import type { EngineMethods, InfoData } from '../shared/api.ts'
import type { Browser, Browsers } from './browsers.ts'
import { customOrigin, customVersions } from './capabilities.ts'
import type { EngineContext } from './context.ts'
import { forEach, listFolder, statItem, together } from './tree.ts'
import type { Remote } from './tree.ts'
import { urlsOf } from './urls.ts'

type InfoMethods = Pick<EngineMethods, Extract<keyof EngineMethods, `info.${string}`>>

/** Problems of one property that must not hide the others. */
const TOLERATED = new Set(['unsupported', 'access-denied', 'not-found', 'interoperability', 'invalid-argument', 'conflict', 'locked'])
/** Checksums may be computed by reading the whole file on the server. */
const CHECKSUM_MS = 10_000

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
/** The value all items agree on. */
const common = <T>(values: T[]): T | undefined => values.every(v => same(v, values[0])) ? values[0] : undefined

export function commonMetadata(sets: Record<string, string>[]): Record<string, string> {
  return Object.fromEntries(Object.entries(sets[0] ?? {}).filter(([k, v]) => sets.every(s => s[k] === v)))
}
const entryKey = (e: AclEntry) => [e.kind, e.identifier, e.role].join('\n')
export function commonAcl(acls: Acl[]): Acl {
  const canned = common(acls.map(a => a.canned))
  return { entries: (acls[0]?.entries ?? []).filter(e => acls.every(a => a.entries.some(x => entryKey(x) === entryKey(e)))), ...(canned !== undefined && { canned }) }
}
/** Applies the difference between what was shown and what was entered; everything else of `own` stays. */
export function mergeMetadata(own: Record<string, string>, shown: Record<string, string>, entered: Record<string, string>): Record<string, string> {
  const kept = Object.entries(own).filter(([k]) => !(k in shown) || k in entered)
  return { ...Object.fromEntries(kept), ...Object.fromEntries(Object.entries(entered).filter(([k, v]) => shown[k] !== v)) }
}
export function mergeAcl(own: Acl, shown: Acl, entered: Acl): Acl {
  const has = (acl: Acl, e: AclEntry) => acl.entries.some(x => entryKey(x) === entryKey(e))
  const kept = own.entries.filter(e => !has(shown, e) || has(entered, e))
  return { entries: [...kept, ...entered.entries.filter(e => !has(shown, e) && !own.entries.some(x => entryKey(x) === entryKey(e)))], ...(entered.canned !== undefined && entered.canned !== shown.canned && { canned: entered.canned }) }
}

/** Mode for a file below a folder that is changed recursively: it does not become executable unless it has been before. */
export function recursiveMode(current: number | undefined, mode: number): number {
  const executable = current === undefined ? 0 : current & 0o111
  return executable ? mode : mode & ~0o111
}

export function infoMethods(context: EngineContext, browsers: Browsers): InfoMethods {
  const { versioning } = context

  /** Undefined when the server does not offer `read` or refuses it for this item. */
  async function optional<T>(remote: Remote, read: (session: Session) => Promise<T> | T | undefined): Promise<T | undefined> {
    try { return await remote.use(async s => read(s)) } catch (e) {
      const err = toBackendError(e)
      if (remote.signal.aborted || !TOLERATED.has(err.code)) throw err
      context.log.debug('Information is not available', { reason: err.message })
      return undefined
    }
  }

  const volume = (item: PathRef): PathRef => {
    const name = volumeOf(item.path)
    return item.type === 'volume' || name === undefined ? item : { path: '/' + name, type: 'volume', ...(item.region !== undefined && { region: item.region }) }
  }

  async function cdnFeature(browser: Browser, session: Session): Promise<{ feature: CdnFeature; volume(item: PathRef): PathRef } | undefined> {
    if (session.features.cdn) return { feature: session.features.cdn, volume }
    if (!customOrigin(browser.connection.descriptor, session.features)) return undefined
    return { feature: await browser.connection.cdn(), volume: () => ({ path: browser.connection.host.defaultPath ?? '/', type: 'directory' }) }
  }
  async function withCdn<T>(browser: Browser, title: string, fn: (cdn: { feature: CdnFeature; volume(item: PathRef): PathRef }, remote: Remote) => Promise<T>): Promise<T> {
    return browser.task(title, async remote => {
      const cdn = await remote.use(s => cdnFeature(browser, s))
      if (!cdn) throw new BackendError('unsupported', 'No distribution is available for this server')
      const result = await fn(cdn, remote)
      await saveCustom(browser)
      return result
    })
  }
  /** The access key id of CloudFront is remembered in the bookmark. */
  async function saveCustom(browser: Browser): Promise<void> {
    const { uuid, custom } = browser.connection.host
    if (custom) await context.bookmarks.update(uuid, b => ({ ...b, custom: { ...b.custom, ...custom } }))
  }

  type Reader = (browser: Browser, remote: Remote, items: RemoteItem[]) => Promise<Omit<InfoData, 'items'>>
  const urls = (browser: Browser, remote: Remote, item: RemoteItem) => optional(remote, s => urlsOf(s, browser.connection.host, browser.home.path, item, remote.signal))

  const readers: Record<Parameters<EngineMethods['info.read']>[2], Reader> = {
    async general(browser, remote, items) {
      const [item] = items
      if (items.length !== 1 || !item) return {}
      const [links, checksum] = await Promise.all([
        urls(browser, remote, item),
        item.attributes.checksum ?? (isFolder(item) ? undefined : optional(remote, s => {
          const signal = AbortSignal.any([remote.signal, AbortSignal.timeout(CHECKSUM_MS)])
          return s.features.checksum?.(item, undefined, { signal }).catch(e => { if (signal.aborted && !remote.signal.aborted) return undefined; throw e })
        })),
      ])
      return { ...(links && { urls: links }), ...(checksum && { checksum }) }
    },

    async permissions() { return {} },

    async acl(_browser, remote, items) {
      const acls = await mapLimit(items, remote.parallel, i => optional(remote, s => s.features.acl?.get(i, { signal: remote.signal })))
      const editor = await optional(remote, s => s.features.acl && { roles: s.features.acl.roles(items[0]!), grantees: s.features.acl.grantees(items[0]!) })
      const known = acls.filter(a => a !== undefined)
      return editor && known.length === items.length ? { acl: { value: commonAcl(known), ...editor } } : {}
    },

    async metadata(_browser, remote, items) {
      const sets = await mapLimit(items, remote.parallel, i => optional(remote, s => s.features.metadata?.get(i, { signal: remote.signal })))
      const suggestions = await optional(remote, s => s.features.metadata && (s.features.metadata.suggestions ?? []))
      const known = sets.filter(m => m !== undefined)
      return suggestions && known.length === items.length ? { metadata: { value: commonMetadata(known), suggestions } } : {}
    },

    async versions(browser, remote, items) {
      const [item] = items
      if (items.length !== 1 || !item || isFolder(item)) return {}
      const versions = await optional(remote, async s => {
        const native = s.features.versioning
        if (native) return { items: await native.versions(item, { signal: remote.signal }), revert: Boolean(native.revert), delete: native.deletable }
        if (!customVersions(s.features, browser.connection.options)) return undefined
        return { items: await versioning.list(s, item, remote.signal), revert: true, delete: true }
      })
      return versions ? { versions } : {}
    },

    async s3(browser, remote, items) {
      const first = items[0]
      if (!first) return {}
      const container = volume(first)
      const o = { signal: remote.signal }
      const files = items.filter(i => !isFolder(i))
      // Folders have neither; the choice is still offered, because it is applied to their contents.
      const ofFiles = async <T>(read: (s: Session, item: RemoteItem) => Promise<T | undefined> | undefined) =>
        files.length === items.length ? common(await mapLimit(files, remote.parallel, i => optional(remote, s => read(s, i)))) : undefined
      const [links, classes, storageClass, algorithms, encryption, location, versions, lifecycle, logging, targets, acceleration] = await Promise.all([
        items.length === 1 && !isFolder(first) ? urls(browser, remote, first) : undefined,
        optional(remote, s => s.features.storageClass?.options(first)),
        ofFiles((s, i) => s.features.storageClass?.get(i, o)),
        optional(remote, s => s.features.encryption?.options(first, o)),
        ofFiles((s, i) => s.features.encryption?.get(i, o)),
        optional(remote, s => s.features.location?.get(container, o)),
        optional(remote, s => s.features.versioning?.config?.get(container, o)),
        optional(remote, async s => s.features.lifecycle && { value: await s.features.lifecycle.get(container, o), transitionClasses: s.features.lifecycle.transitionClasses }),
        optional(remote, async s => s.features.logging && { value: await s.features.logging.get(container, o), ...(s.features.logging.account && { account: true }) }),
        optional(remote, s => s.features.logging?.targets?.(container, o)),
        optional(remote, s => s.features.transferAcceleration?.get(container, o)),
      ])
      return {
        ...(links && { urls: links }), ...(classes?.length && { storageClass: { options: classes, ...(storageClass !== undefined && { value: storageClass }) } }),
        ...(algorithms && { encryption: { options: algorithms, ...(encryption && { value: encryption }) } }), ...(location !== undefined && { location }),
        ...(versions && { versioning: versions }), ...(lifecycle && { lifecycle }), ...(logging && { logging: { ...logging, targets: targets ?? [] } }),
        ...(acceleration !== undefined && { transferAcceleration: acceleration }),
      }
    },

    async cdn(browser, remote, items) {
      const cdn = items[0] && await remote.use(s => cdnFeature(browser, s))
      if (!cdn) return {}
      const { feature } = cdn
      const container = cdn.volume(items[0]!)
      const methods = feature.methods(container)
      if (!methods[0]) return {}
      const distribution = await feature.read(container, methods[0], { signal: remote.signal })
      await saveCustom(browser)
      const [targets, links] = await Promise.all([
        optional(remote, s => s.features.logging?.targets?.(volume(items[0]!), { signal: remote.signal })),
        items.length === 1 ? urls(browser, remote, items[0]!) : undefined,
      ])
      return {
        cdn: { name: feature.name, methods, distribution, supports: { ...feature.supports, purge: Boolean(feature.purge) } },
        ...(targets && { logging: { value: distribution.logging ?? { enabled: false }, targets } }),
        ...((links || items.length === 1) && { urls: [...links ?? [], ...await browser.connection.cdnUrls(items[0]!)] }),
      }
    },
  }

  /** Runs a change of attributes and refreshes the listings that show them. `{0}` in `title` stands for the name. */
  async function modify(id: string, title: string, items: PathRef[], fn: (remote: Remote, items: RemoteItem[]) => Promise<void>, recursive = false): Promise<void> {
    const browser = browsers.get(id)
    const name = items.length === 1 ? basename(items[0]!.path) : `${items.length} items`
    await browser.task(title.replace('{0}', () => name), async remote => {
      try { await fn(remote, await mapLimit(items, remote.parallel, i => statItem(remote, i))) } finally {
        browsers.changed(browser.connection.host, { folders: items.map(i => dirname(i.path)), ...(recursive && { trees: items.filter(isFolder).map(i => i.path) }) })
      }
    })
  }
  const setVolume = (id: string, title: string, item: PathRef, fn: (s: Session, volume: PathRef, o: { signal: AbortSignal }) => Promise<void> | undefined) =>
    browsers.get(id).task(title.replace('{0}', () => basename(item.path)), remote => remote.use(async s => {
      const running = fn(s, item, { signal: remote.signal })
      if (!running) throw new BackendError('unsupported', 'The server does not offer this setting')
      await running
    }))
  const need = <T>(feature: T | undefined): T => { if (!feature) throw new BackendError('unsupported', 'The server does not offer this setting'); return feature }
  /** Storage class and encryption belong to files, or to a volume as the default for new files. */
  const setOfFiles = (id: string, title: string, items: PathRef[], fn: (s: Session, item: PathRef, o: { signal: AbortSignal }) => Promise<void>) =>
    modify(id, title, items, async (remote, found) => {
      await forEach(remote, found, found.some(i => i.type === 'directory'), async item => {
        if (item.type !== 'directory') await remote.use(s => fn(s, item, { signal: remote.signal }))
      })
    }, true)

  return {
    async 'info.read'(id, items, tab) {
      const browser = browsers.get(id)
      return browser.task(`Reading information about ${items.length === 1 ? basename(items[0]!.path) : `${items.length} items`}`, async remote => {
        const current = await mapLimit(items, remote.parallel, i => statItem(remote, i))
        return { items: current, ...await readers[tab](browser, remote, current) }
      })
    },

    async 'info.setPermissions'(id, items, mode, { recursive, mask = 0o7777 }) {
      await modify(id, 'Changing permissions of {0}', items, async (remote, found) => {
        const merged = (current: number | undefined, wanted: number) => ((current ?? 0) & ~mask) | (wanted & mask)
        const set = (remote: Remote, item: RemoteItem, below: boolean) => {
          const current = item.attributes.mode
          const next = merged(current, below && !isFolder(item) ? recursiveMode(current, mode) : mode)
          return next === current ? undefined : remote.use(s => need(s.features.permissions).set(item, next, { signal: remote.signal }))
        }
        for (const item of found) {
          // A folder has to be readable while its contents are visited.
          const last = recursive && isFolder(item) && (merged(item.attributes.mode, mode) & 0o500) !== 0o500
          if (!last) await set(remote, item, false)
          if (recursive && isFolder(item)) await together(remote, r => setBelow(r, item, i => set(r, i, true), last))
          if (last) await set(remote, item, false)
        }
      }, recursive)
    },

    async 'info.setOwner'(id, items, owner, group, recursive = false) {
      await modify(id, 'Changing owner of {0}', items, (remote, found) => forEach(remote, found, recursive, item => remote.use(async s => {
        const feature = need(s.features.permissions)
        if (owner !== undefined) await need(feature.setOwner)?.call(feature, item, owner, { signal: remote.signal })
        if (group !== undefined) await need(feature.setGroup)?.call(feature, item, group, { signal: remote.signal })
      })), recursive)
    },

    async 'info.setTimestamp'(id, items, modified) {
      await modify(id, 'Changing timestamp of {0}', items, (remote, found) => forEach(remote, found, false, item => remote.use(s => need(s.features.timestamps).set(item, { modified }, { signal: remote.signal }))))
    },

    async 'info.setAcl'(id, items, acl, recursive = false) {
      await modify(id, 'Changing access control list of {0}', items, async (remote, found) => {
        const get = (item: PathRef) => remote.use(s => need(s.features.acl).get(item, { signal: remote.signal }))
        const set = (item: PathRef, value: Acl) => remote.use(s => need(s.features.acl).set(item, value, { signal: remote.signal }))
        if (found.length === 1 && !recursive) return set(found[0]!, acl)
        const shown = commonAcl(await mapLimit(found, remote.parallel, get))
        await forEach(remote, found, recursive, async item => {
          const own = await get(item)
          const next = mergeAcl(own, shown, acl)
          if (!same(own.entries, next.entries) || next.canned !== undefined) await set(item, next)
        })
      }, recursive)
    },

    async 'info.setMetadata'(id, items, metadata, recursive = false) {
      await modify(id, 'Changing metadata of {0}', items, async (remote, found) => {
        const get = (item: PathRef) => remote.use(s => need(s.features.metadata).get(item, { signal: remote.signal }))
        const set = (item: PathRef, value: Record<string, string>) => remote.use(s => need(s.features.metadata).set(item, value, { signal: remote.signal }))
        if (found.length === 1 && !recursive) return set(found[0]!, metadata)
        // Buckets have no metadata; theirs is that of the files in them.
        const files = recursive ? found.filter(i => i.type !== 'volume') : found
        const shown = commonMetadata(await mapLimit(files, remote.parallel, get))
        await forEach(remote, found, recursive, async item => {
          if (recursive && item.type === 'volume') return
          const own = await get(item)
          const next = mergeMetadata(own, shown, metadata)
          if (!same(own, next)) await set(item, next)
        })
      }, recursive)
    },

    'info.setStorageClass': (id, items, storageClass) => setOfFiles(id, 'Changing storage class of {0}', items, (s, item, o) => need(s.features.storageClass).set(item, storageClass, o)),
    'info.setEncryption': (id, items, setting) => setOfFiles(id, 'Changing encryption of {0}', items, (s, item, o) => need(s.features.encryption).set(item, setting, o)),
    async 'info.setVersioning'(id, item, config) { await setVolume(id, 'Changing versioning of {0}', item, (s, v, o) => s.features.versioning?.config?.set(v, config, o)) },
    async 'info.setLifecycle'(id, item, config) { await setVolume(id, 'Changing lifecycle of {0}', item, (s, v, o) => s.features.lifecycle?.set(v, config, o)) },
    async 'info.setLogging'(id, item, config) { await setVolume(id, 'Changing logging of {0}', item, (s, v, o) => s.features.logging?.set(v, config, o)) },
    async 'info.setTransferAcceleration'(id, item, enabled) { await setVolume(id, 'Changing transfer acceleration of {0}', item, (s, v, o) => s.features.transferAcceleration?.set(v, enabled, o)) },

    async 'info.readCdn'(id, item, method) {
      return withCdn(browsers.get(id), `Reading distribution of ${basename(item.path)}`, (cdn, remote) => cdn.feature.read(cdn.volume(item), method, { signal: remote.signal }))
    },
    async 'info.setCdn'(id, item, distribution: CdnDistribution) {
      return withCdn(browsers.get(id), `Writing distribution of ${basename(item.path)}`, (cdn, remote) => cdn.feature.write(cdn.volume(item), distribution, { signal: remote.signal }))
    },
    async 'info.purgeCdn'(id, items, method) {
      if (!items[0]) return
      await withCdn(browsers.get(id), `Invalidating ${items.length === 1 ? basename(items[0].path) : `${items.length} items`}`, async (cdn, remote) => {
        if (!cdn.feature.purge) throw new BackendError('unsupported', 'Files cannot be invalidated')
        await cdn.feature.purge(cdn.volume(items[0]!), method, items, { signal: remote.signal })
      })
    },
  }
}

/** Applies `set` below `folder`: contents before their folder when `inner`, else the folder first. */
async function setBelow(remote: Remote, folder: PathRef, set: (item: RemoteItem) => Promise<void> | undefined, inner: boolean): Promise<void> {
  const items = await listFolder(remote, folder)
  // Links lead elsewhere.
  await mapLimit(items.filter(i => i.type !== 'symlink'), remote.parallel, async item => {
    if (!inner) await set(item)
    if (isFolder(item)) await setBelow(remote, item, set, inner)
    if (inner) await set(item)
  })
}
