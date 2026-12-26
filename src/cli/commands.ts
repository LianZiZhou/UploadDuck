import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { ExistsAction, PathRef, RemoteItem, SyncAction, TransferRoot } from '../core/contracts/index.ts'
import { BackendError, toBackendError } from '../core/errors.ts'
import { sanitizeLocalName } from '../core/transfer/index.ts'
import { throwIfAborted } from '../core/util/async.ts'
import { basename, dirname, isDescendant, isFolder, joinPath, normalizePath, refOf, volumeOf } from '../core/util/paths.ts'
import { emptyStream } from '../core/util/streams.ts'
import { createCustomOriginCdn } from '../protocols/cdn/index.ts'
import { customOrigin } from '../engine/capabilities.ts'
import { relocate } from '../engine/relocate.ts'
import { deleteTree, listFolder } from '../engine/tree.ts'
import { crossVaults } from '../engine/vaults.ts'
import { SYNC_ACTIONS, UsageError } from './arguments.ts'
import type { Command } from './arguments.ts'
import { defaultDirection } from './context.ts'
import type { Context, Opened } from './context.ts'
import { edit } from './edit.ts'
import { formatLong, printable } from './format.ts'
import { expandLocal, localName, parseLocal } from './local.ts'
import type { Server } from './server.ts'
import { transfer } from './transfers.ts'

type Run = (context: Context, args: string[]) => Promise<void>

const info = ({ options, terminal }: Context, text: string) => { if (!options.quiet) terminal.message(text) }
const one = async (context: Context, args: string[]): Promise<Opened> => (await context.open([args[0]!]))[0]!
function literal({ url, target }: Opened): void { if (target.pattern) throw new UsageError(`Wildcards cannot be used here: ${url}. Write %2A and %3F for a * or ? in a name`) }

// ---- listings

/** A vault holds only a few files at its top; a longer listing is no vault and is printed as it arrives. */
const VAULT_LIMIT = 1000

const list = (long: boolean): Run => async (context, args) => {
  const { terminal, signal } = context, { target, server } = await one(context, args)
  const print = async (items: RemoteItem[]) => {
    for (const item of items) { throwIfAborted(signal); await terminal.print(long ? formatLong(item, terminal.name) : terminal.name(item.name) + (isFolder(item) ? '/' : '')) }
  }
  if (target.pattern) return print(await server.expand(target))
  const folder = await server.find(await server.path(target), { folder: target.folder })
  if (!isFolder(folder) && folder.linkTargetType !== 'directory') return print([folder])

  async function show(): Promise<void> {
    let streaming = false, failure: unknown
    const items = await server.remote.use(async s => {
      const first: RemoteItem[] = []
      try {
        for await (const chunk of s.features.list(folder, { signal })) {
          if (streaming) { await print(chunk); continue }
          for (const item of chunk) first.push(item)
          if (first.length > VAULT_LIMIT) { streaming = true; await print(first) }
        }
      } catch (e) {
        // Another attempt would print everything twice.
        if (!streaming) throw e
        failure = e
      }
      return first
    })
    if (failure) throw failure
    if (streaming) return
    if (await server.detected(folder, items)) return show()
    await print(items.sort((a, b) => a.name < b.name ? -1 : 1))
  }
  await show()
}

// ---- transfers

/** Whether to cancel is known once a file exists, so the engine has to ask then. */
const existsAction = ({ options }: Context): { exists?: ExistsAction } => options.existing === undefined ? {} : { exists: options.existing === 'cancel' ? 'ask' : options.existing as ExistsAction }
const isDirectory = async (path: string) => (await stat(path).catch(() => undefined))?.isDirectory() === true

/** Files that would replace each other get different names, which nobody would notice otherwise. */
function announceNumbers(context: Context, names: string[]): void {
  const seen = new Set<string>(), twice = new Set<string>()
  for (const name of names) (seen.has(name) ? twice : seen).add(name)
  if (twice.size) info(context, `Several files have the same name, and all but the first get a number: ${[...twice].map(printable).join(', ')}`)
}

const download: Run = async (context, args) => {
  const local = parseLocal(args[1] ?? '.', context.profiles)
  const { target, server } = await one(context, args)
  const items = target.pattern ? await server.expand(target, { inside: true }) : [await server.find(await server.path(target), { folder: target.folder, inside: true })]
  const inside = local.folder || await isDirectory(local.path)
  if (target.pattern && !inside && items.length > 1) throw new UsageError(`${items.length} files match. The local path has to be a folder: ${args[1]}/`)
  const roots = items.map((item): TransferRoot => {
    // With a slash at the end, the contents of the folder are wanted.
    const contents = !target.pattern && (target.folder || item.path === '/')
    return { remote: refOf(item), local: contents || !inside ? local.path : join(local.path, sanitizeLocalName(item.name)) }
  })
  announceNumbers(context, roots.map(r => r.local!))
  await transfer(context, { kind: 'download', server, roots, ...existsAction(context) })
}

const upload: Run = async (context, args) => {
  const locals = await expandLocal(args.slice(1).map(a => parseLocal(a, context.profiles)))
  const opened = await one(context, args)
  literal(opened)
  const { target, server } = opened
  if (locals.filter(l => l.isFolder && l.folder).length > 1) throw new UsageError('Only one folder can be uploaded without its name. Leave out the / at the end of the others')
  if (locals.length > 1 && !target.folder) throw new UsageError(`Several files need a remote folder: ${args[0]}/`)
  const path = await server.path(target)
  // Something below the folder is written, so that the folder itself may be the vault.
  await server.prepare(target.folder ? joinPath(path, '-') : path)
  const roots = locals.map((local): TransferRoot => {
    const whole = !target.folder || (local.isFolder && local.folder)
    return { remote: server.ref(whole ? path : joinPath(path, localName(local.path)), local.isFolder ? 'directory' : 'file'), local: local.path }
  })
  announceNumbers(context, roots.map(r => r.remote.path))
  await transfer(context, { kind: 'upload', server, roots, ...existsAction(context) })
}

const synchronize: Run = async (context, args) => {
  const local = parseLocal(args[1]!, context.profiles)
  const opened = await one(context, args)
  literal(opened)
  const { target, server } = opened, { existing } = context.options
  const choice = existing === undefined ? undefined : SYNC_ACTIONS[existing as keyof typeof SYNC_ACTIONS][0]
  const sync: SyncAction | undefined = choice === 'default' ? defaultDirection(context.preferences) : choice
  if (sync === 'cancel') return
  const here = await stat(local.path).catch((e: unknown) => { if (toBackendError(e).code === 'local-not-found') return undefined; throw toBackendError(e, { path: local.path, fallback: 'local-io' }) })
  if (here && !here.isDirectory()) throw new UsageError(`${printable(local.path)} is a file. Only folders can be synchronized`)
  if (!here && sync === 'upload') throw new BackendError('local-not-found', 'The folder does not exist', { path: local.path })
  const path = await server.path(target)
  await server.prepare(joinPath(path, '-'))
  const there = await server.look(path)
  if (there && !isFolder(there) && there.linkTargetType !== 'directory') throw new UsageError(`${printable(path)} is a file. Only folders can be synchronized`)
  if (!there && sync === 'download') throw new BackendError('not-found', 'The folder does not exist', { path })
  await transfer(context, { kind: 'sync', server, roots: [{ remote: server.ref(path, 'directory'), local: local.path }], ...(sync && { sync }) })
}

/** Checks the arguments of --copy and --move: the target is a complete path. */
async function pair(context: Context, args: string[]) {
  const [from, to] = await context.open([args[0]!, args[1]!]) as [Opened, Opened]
  literal(from); literal(to)
  const source = await from.server.find(await from.server.path(from.target), { folder: from.target.folder })
  const path = await to.server.path(to.target)
  if (to.target.folder && !isFolder(source)) throw new UsageError(`The target has to include the name of the file: ${args[1]}${source.name}`)
  if (from.server === to.server) {
    if (source.path === path) throw new UsageError('Source and target are the same')
    if (isDescendant(path, source.path)) throw new UsageError('A folder cannot be placed into itself')
  }
  await to.server.prepare(path)
  const { vault } = context.options
  if (vault !== undefined && !from.server.vaults.containing([source.path]).length && !to.server.vaults.containing([path]).length) throw new UsageError(`Neither the source nor the target is in the vault ${vault}`)
  return { from: from.server, to: to.server, source, target: to.server.ref(path, isFolder(source) ? 'directory' : 'file') }
}

const copy: Run = async (context, args) => {
  const { from, to, source, target } = await pair(context, args)
  const { prompts, signal } = context
  // Decides whether the files of an unlocked vault are copied as they are stored.
  const stored = await crossVaults([{ source: refOf(source), target }], from.vaults, to.vaults, { prompts, signal })
  await transfer(context, { kind: 'copy', server: from, target: to, roots: [{ remote: refOf(source), target }], asStored: stored.size > 0, ...existsAction(context) })
}

// ---- changes on the server

const move: Run = async (context, args) => {
  const { from, to, source, target } = await pair(context, args)
  if (from !== to) throw new UsageError('Files can only be moved on one server. Use --copy, then --delete')
  const { caseSensitive } = from.pool.descriptor
  const existing = await from.look(target.path)
  if (existing && !await isRespelled(from, source.path, target.path)) {
    const { existing: action } = context.options
    if (action === 'skip') return info(context, `${printable(target.path)} exists, nothing was moved`)
    // Some servers would delete everything in the folder first.
    if (isFolder(existing)) throw new BackendError('conflict', 'A folder with this name already exists, and folders are never replaced. The target has to be the new path including the name', { path: target.path })
    if (isFolder(source)) throw new BackendError('conflict', 'A file with the name of the folder already exists', { path: target.path })
    if (action === 'cancel' || (action === undefined && !await mayReplace(context, target.path))) throw new BackendError('conflict', 'The target already exists', { path: target.path })
  }
  await from.protect([source.path])
  // Keeps vaults encrypted, and asks before files leave one.
  await relocate({ remote: from.remote, vaults: from.vaults, prompts: context.prompts, caseSensitive, replace: true }, 'move', [{ source: refOf(source), target }])
  info(context, `Moved ${printable(source.path)} to ${printable(target.path)}`)
}

/** Whether the target is the source itself, because the server ignores case or the form of accents. */
async function isRespelled({ remote, pool }: Server, source: string, target: string): Promise<boolean> {
  const fold = (path: string) => path.normalize('NFC').toLowerCase()
  if (fold(source) !== fold(target)) return false
  if (!pool.descriptor.caseSensitive) return true
  // The protocol does not tell what the disk of the server does.
  const names = await listFolder(remote, { path: dirname(target), type: 'directory' }, { onUnreadable: () => undefined })
  return !names.some(i => i.name === basename(target))
}

async function mayReplace({ options, terminal, prompts, signal }: Context, path: string): Promise<boolean> {
  if (options.assumeyes) return true
  if (!terminal.interactive) throw new BackendError('conflict', 'The target already exists. Use --existing overwrite or --existing skip to choose what to do', { path })
  return (await prompts.ask({ kind: 'confirm', title: 'Overwrite', message: `${printable(path)} already exists. Do you want to replace it?`, ok: 'Replace', cancel: 'Cancel' }, signal)).ok
}

const remove: Run = async (context, args) => {
  const { target, server } = await one(context, args)
  const { path = '~', descriptor } = target
  if (!target.pattern && ['~', '/', normalizePath(descriptor.defaultPath ?? '')].includes(path)) throw new UsageError('The home folder and the top of a server cannot be deleted. Choose a file or folder')
  let items: RemoteItem[]
  if (target.pattern) {
    const found = await server.expand(target)
    // Folders are only deleted when the pattern says so.
    items = target.folder ? found : found.filter(i => !isFolder(i))
    if (items.length < found.length) info(context, `Folders are kept: ${found.filter(isFolder).map(i => printable(i.name)).join(', ')}. Add / to the pattern to delete folders`)
    if (!items.length) throw new BackendError('not-found', 'Only folders match the pattern', { path: args[0]! })
  } else {
    const item = await server.find(await server.path(target), { folder: target.folder })
    if (isFolder(item) && !target.folder) throw new UsageError(`${item.path} is a folder. Add / at the end to delete it with its contents`)
    items = [item]
  }
  // A link is deleted itself, never what it leads to.
  const trash = context.preferences.forHost(server.pool.host, server.pool.descriptor).getBoolean('browser.delete.trash', true)
  await server.protect(items.map(i => i.path))
  await deleteTree(server.remote, items.map(refOf), trash)
  for (const item of items) info(context, `Deleted ${printable(item.path)}`)
}

/** Path of a file or folder that does not exist yet. */
async function vacant(opened: Opened): Promise<string> {
  literal(opened)
  const path = await opened.server.path(opened.target)
  if (path === '/' || await opened.server.look(path)) throw new BackendError('conflict', 'A file or folder with this name already exists', { path })
  return path
}

const makeFolder: Run = async (context, args) => {
  const opened = await one(context, args), { server } = opened, { signal, options: { region } } = context
  const path = await vacant(opened)
  await server.remote.use(async s => {
    if (!s.features.mkdir) throw new BackendError('unsupported', 'Folders cannot be created on this server')
    await s.features.mkdir(server.ref(path, 'directory'), { signal, ...(region !== undefined && { region }) })
  })
  info(context, `Created ${printable(path)}/`)
}

const touch: Run = async (context, args) => {
  const opened = await one(context, args), { server } = opened, { signal } = context
  if (opened.target.folder) throw new UsageError('The name of a file does not end with /. Use --mkdir to create a folder')
  const path = await vacant(opened)
  await server.remote.use(async s => {
    if (s.features.touch) return void await s.features.touch(server.ref(path, 'file'), { signal })
    if (!s.features.write) throw new BackendError('unsupported', 'Files cannot be created on this server')
    await s.features.write(server.ref(path, 'file'), emptyStream(), { size: 0, exists: false, signal })
  })
  info(context, `Created ${printable(path)}`)
}

const editFile: Run = async (context, args) => {
  const opened = await one(context, args)
  literal(opened)
  const { server, target } = opened
  if (target.folder) throw new UsageError('Only files can be edited: remove the / at the end')
  const item = await server.find(await server.path(target), { folder: false })
  if (isFolder(item)) throw new UsageError(`${item.path} is a folder. Only files can be edited`)
  await edit(context, server, item)
}

/** Files do not have to exist: those that were deleted may still be in the cache. */
const purge: Run = async (context, args) => {
  const { target, server } = await one(context, args), { signal, sessions } = context
  const files = target.pattern ? (await server.expand(target)).map(refOf) : [server.ref(await server.path(target), target.folder ? 'directory' : 'file')]
  const { descriptor } = server.pool, host = { ...server.pool.host, defaultPath: target.documentRoot ?? '/' }
  const custom = await server.remote.use(async s => customOrigin(descriptor, s.features))
  const own = custom ? createCustomOriginCdn({ host, descriptor, context: await sessions.context(host, descriptor) }) : undefined
  const bucket = volumeOf(files[0]!.path)
  if (!own && descriptor.volumesAtRoot && !bucket) throw new UsageError(`Choose a bucket, for example ${args[0]}bucket/`)
  const volume: PathRef = own ? { path: host.defaultPath, type: 'directory' } : { path: `/${bucket}`, type: 'volume' }
  let purged = 0
  try {
    await server.remote.use(async s => {
      const cdn = own ?? s.features.cdn
      if (!cdn?.purge) throw new BackendError('unsupported', 'There is no content delivery network for this server')
      // One bucket may be behind several distributions; its website endpoint has no cache.
      for (const method of cdn.methods(volume).filter(m => m !== 'website')) {
        if (!(await cdn.read(volume, method, { signal })).id) continue
        await cdn.purge(volume, method, files, { signal })
        purged++
      }
    })
  } finally { own?.close() }
  if (!purged) throw new BackendError('not-found', 'There is no distribution for this server')
  info(context, `Invalidated ${files.length === 1 ? printable(files[0]!.path) : `${files.length} files`}`)
}

export const commands: Record<Command, Run> = {
  list: list(false), longlist: list(true), download, upload, synchronize, copy, move, delete: remove, mkdir: makeFolder, touch, edit: editFile, purge,
}
