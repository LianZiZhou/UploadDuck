import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { afterAll } from 'vitest'
import type { BookmarkImporter } from '../../../src/core/contracts/index.ts'
import type { ImportEnvironment } from '../../../src/core/importers/environment.ts'
import { createImporters } from '../../../src/core/importers/index.ts'
import { findKey, parseRegistryExport } from '../../../src/core/importers/registry.ts'

/** A user profile in a temporary folder. Nothing of the real machine is visible to the importers. */
export interface FakeMachine { root: string; env: ImportEnvironment; file(path: string, content: string | Uint8Array): Promise<string>; importer(id: string): BookmarkImporter }

const roots: string[] = []
afterAll(async () => { for (const root of roots) await rm(root, { recursive: true, force: true }) })

export async function fakeMachine(registry = 'Windows Registry Editor Version 5.00\r\n'): Promise<FakeMachine> {
  const base = join(import.meta.dirname, '..', '..', '..', '.tmp', 'importers')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'machine-'))
  roots.push(root)
  const hives = parseRegistryExport(registry)
  const env: ImportEnvironment = {
    home: join(root, 'home'), appData: join(root, 'AppData', 'Roaming'), localAppData: join(root, 'AppData', 'Local'),
    programData: join(root, 'ProgramData'), windows: join(root, 'Windows'), programFiles: [join(root, 'Program Files')],
    config: join(root, 'home', '.config'), registry: async key => findKey(hives, key),
  }
  const importers = createImporters(env)
  return {
    root, env,
    async file(path, content) {
      const target = join(root, path)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, content)
      return target
    },
    importer(id) {
      const found = importers.find(i => i.id === id)
      if (!found) throw new Error(`No importer ${id}`)
      return found
    },
  }
}

export const lines = (...text: string[]) => text.join('\r\n') + '\r\n'
