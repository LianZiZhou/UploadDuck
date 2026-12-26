import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createAppPaths } from '../../src/core/preferences/index.ts'
import { createServices } from '../../src/engine/services.ts'

let root: string
beforeEach(async () => { await mkdir(resolve('.tmp/engine'), { recursive: true }); root = await mkdtemp(resolve('.tmp/engine/services-')) })
afterEach(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))

it('tells the user about damaged bookmarks, but not about the history', async () => {
  const sub = (name: string) => join(root, name)
  const paths = createAppPaths({ support: root, bookmarks: sub('Bookmarks'), history: sub('History'), profiles: sub('Profiles'), sessions: sub('Sessions'), transfers: sub('Transfers'), logs: sub('Logs'), temp: sub('Temp'), downloads: sub('Downloads') })
  for (const folder of [paths.bookmarks, paths.history]) { await mkdir(folder, { recursive: true }); await writeFile(join(folder, 'Server.duck'), 'garbage') }
  const notifications: string[][] = []
  const services = await createServices(paths, { openExternal: async () => {}, notify: (title, body) => { notifications.push([title, body]) }, resolveSystemProxy: async () => 'DIRECT', setProgress() {} })
  try {
    // Reported after a while, because another program may still be writing the file.
    await vi.waitFor(() => expect(notifications).not.toEqual([]), { timeout: 10_000 })
    await new Promise(r => setTimeout(r, 500))
    expect(notifications).toEqual([['Damaged bookmark', `Server.duck cannot be read. The file is kept in ${paths.bookmarks}`]])
    expect(await readFile(join(paths.bookmarks, 'Server.duck'), 'utf8')).toBe('garbage')
  } finally {
    services.bookmarks.close(); services.history.close()
    await services.log.close()
  }
})
