import type { Host, RemoteItem } from '../core/contracts/index.ts'
import type { OpenEdit } from '../core/editor/index.ts'
import { BackendError, isCanceled, toBackendError } from '../core/errors.ts'
import { basename, dirname, isDescendant } from '../core/util/paths.ts'
import type { BrowserId } from '../shared/api.ts'
import type { Browsers } from './browsers.ts'
import type { Connection } from './connection.ts'
import { confirm, sameServer } from './context.ts'
import type { EngineContext } from './context.ts'
import { whileOpen } from './vaults.ts'

interface Opened { connection: Connection; path: string; /** The vault the file belongs to. */ vault: string | undefined; edit?: OpenEdit }

/** Files that are open in external editors. */
export class Edits {
  readonly #context: EngineContext
  readonly #browsers: Browsers
  readonly #open = new Set<Opened>()

  constructor(context: EngineContext, browsers: Browsers) { this.#context = context; this.#browsers = browsers }

  async open(id: BrowserId, item: RemoteItem, application?: string): Promise<void> {
    const { activities, editor, prompts } = this.#context
    const { connection } = this.#browsers.get(id)
    const { host, descriptor, vaults } = connection
    const opened: Opened = { connection, path: item.path, vault: vaults.around(item.path) }
    this.#open.add(opened)
    connection.retain(opened)
    let opening = true
    const check = () => {
      if (opened.vault === undefined ? vaults.around(opened.path) !== undefined : !vaults.isOpen(opened.vault)) {
        // A stored file that was opened before its vault would overwrite another one, or be encrypted twice.
        throw new BackendError('vault-failure', opened.vault === undefined ? `The file ${basename(opened.path)} does not exist any more.` : 'The vault of the file is locked. Unlock it and save the file again', { path: opened.path })
      }
    }
    let uploading: AbortSignal | undefined
    try {
      await activities.run(id, `Opening ${item.name}`, async task => {
        const edit = await editor.edit({
          host, descriptor, size: 1, close: async () => {},
          // Uploads do not depend on the window. They may happen long after it is gone.
          use: async (fn, o) => opening
            ? connection.pool.use(s => { task.running(); return fn(whileOpen(s, check)) }, o)
            : activities.run(undefined, `Uploading ${item.name}`, t => { uploading = t.signal; return connection.upload(pool => pool.use(s => { t.running(); return fn(whileOpen(s, check)) }, { ...o, signal: t.signal })) }),
        }, item, {
          signal: task.signal, ...(application && { editor: application }),
          onUploaded: file => this.#browsers.changed(host, { folders: [dirname(file.path)] }),
          onConflict: (file, { attributes: { modified } }) => confirm(prompts.for(id), 'File has changed', modified
            ? `${file.name} was changed on the server on ${new Date(modified).toLocaleString()}. Do you want to replace it with your version?`
            : `${file.name} was changed on the server since you opened it. Do you want to replace it with your version?`, 'Replace', uploading),
          onError: e => this.#report(id, item, e),
        })
        opened.edit = edit
        // Locked while the program was being started: nothing readable may stay behind.
        try { check() } catch (e) { await edit.close(); throw e }
        this.#browsers.track(connection, edit)
        void edit.closed.then(() => { this.#open.delete(opened) })
      })
    } catch (e) {
      this.#open.delete(opened)
      throw e
    } finally {
      opening = false
      await this.#browsers.release(connection, opened)
    }
  }

  /** The changes stay in the working copy and go with the next save. */
  #report(id: BrowserId, item: RemoteItem, e: unknown): void {
    const { hub, log, platform } = this.#context
    const error = toBackendError(e)
    if (isCanceled(error)) return
    log.warn('An edited file was not uploaded', { path: item.path, reason: error.message })
    platform.notify('Upload failed', `${item.name}: ${error.message}`)
    if (hub.has(id)) hub.emitTo(id, 'browser.error', { browser: id, error: error.toJSON() }); else hub.emit('browser.error', { error: error.toJSON() })
  }

  /** Open files follow what is moved. `vault` is the one that holds `target`; `stored` says that vaults were moved as they are. */
  moved(host: Host, source: RemoteItem, target: RemoteItem, { vault, stored }: { vault: string | undefined; stored: boolean }): void {
    for (const o of this.#open) {
      if (!sameServer(o.connection.host, host) || (o.path !== source.path && !isDescendant(o.path, source.path))) continue
      o.path = target.path + o.path.slice(source.path.length)
      // The vault itself has moved, or the file has left it or got into one.
      o.vault = stored && o.vault !== undefined && !isDescendant(source.path, o.vault) ? target.path + o.vault.slice(source.path.length) : vault
    }
    this.#context.editor.moved(h => sameServer(h, host), source, target)
  }

  /** Uploads the changes to files of a vault that is about to be locked, and removes their decrypted copies. */
  async closeVault(connection: Connection, vault: string): Promise<void> {
    await Promise.all([...this.#open].filter(o => o.connection === connection && o.vault === vault).map(o => o.edit?.close()))
  }
}
