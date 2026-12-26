import type { PathRef, RemoteItem } from '../core/contracts/index.ts'
import { joinPath } from '../core/util/paths.ts'
import type { EngineMethods } from '../shared/api.ts'
import type { Browsers } from './browsers.ts'
import type { VaultAccess } from './vaults.ts'

type Method = (id: string, ...args: unknown[]) => Promise<unknown>
/** Requests about files. Those that open and close vaults change the view themselves. */
const ABOUT_FILES = /^(files\.(?!mkvault$|lockVault$|unlockVault$)|info\.|browser\.(resolve|search)$|editor\.open$)/
/** Requests whose first argument is a folder that something is created or searched in. */
const IN_FOLDER = new Set(['files.mkdir', 'files.touch', 'browser.search'])
/** Requests whose second argument is the target. */
const TO_FOLDER = new Set(['files.move', 'files.copy'])

/**
 * Windows keep items for a long time: on the clipboard, as search results, in info windows, while a question is open. When a
 * vault was opened or locked since, their paths lead to other files, and the request is refused before it does anything. The
 * same holds for a change while the request is being carried out.
 */
export function watchVaults(methods: EngineMethods, browsers: Browsers): void {
  for (const [name, run] of Object.entries(methods) as [string, Method][]) {
    if (!ABOUT_FILES.test(name)) continue
    const guarded: Method = async (id, first, second, ...rest) => {
      const browser = browsers.get(id), { vaults } = browser.connection
      const items = typeof first === 'object' ? [first as PathRef].flat() : []
      // Usually everything comes from a listing, and there is nothing to look for.
      const folder = IN_FOLDER.has(name) ? items[0] : TO_FOLDER.has(name) ? second as PathRef : undefined
      const unknown = [...IN_FOLDER.has(name) ? [] : items.filter(i => !i.vault).map(i => i.path), ...folder && !folder.vault ? [joinPath(folder.path, '-')] : []].filter(p => !vaults.isCharted(p))
      if (unknown.length) await browser.task(`Looking for ${unknown[0]}`, remote => vaults.approach(remote, unknown))
      const watch = IN_FOLDER.has(name) ? vaults.watch([], items[0]) : vaults.watch(items, TO_FOLDER.has(name) ? second as PathRef : undefined)
      const call = () => run(id, first, second, ...rest)
      // A file stays open in its editor for hours, and is watched there.
      if (name === 'editor.open') { watch.check(); return call() }
      return marked(vaults, await vaults.during(watch, call))
    }
    Object.assign(methods, { [name]: guarded })
  }
}

const isItem = (value: unknown): value is RemoteItem => typeof value === 'object' && value !== null && 'path' in value && 'attributes' in value
/** The windows go on working with the items they get back. */
function marked(vaults: VaultAccess, result: unknown): unknown {
  if (isItem(result)) return vaults.mark([result])[0]
  if (Array.isArray(result)) return result.every(isItem) ? vaults.mark(result) : result
  const { items } = (result ?? {}) as { items?: unknown }
  return Array.isArray(items) && items.every(isItem) ? { ...result as object, items: vaults.mark(items) } : result
}
