import type { ItemAttributes, RemoteItem } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { isDescendant, makeItem, volumeOf } from '../../core/util/paths.ts'
import { parseDate } from './shared.ts'
import { FLAG, LOCKED, PERMISSION, ROOT_TYPE } from './types.ts'
import type { FileVersion, RootFolder, StoregateFile } from './types.ts'

/** The private and the common folder. Their display names are the volumes; the server addresses them by other paths. */
export class RootFolders {
  readonly #roots: Map<string, RootFolder>

  constructor(folders: RootFolder[]) {
    const usable = folders.filter(f => f.path && (f.rootFolderType === ROOT_TYPE.files || f.rootFolderType === ROOT_TYPE.common))
    this.#roots = new Map(usable.map(f => [(f.name || f.path).replaceAll('/', ' ').trim(), { ...f, path: f.path.replace(/\/+$/, '') }]))
  }

  get names(): string[] { return [...this.#roots.keys()] }

  toServer(path: string): string {
    const name = volumeOf(path)
    const root = name === undefined ? undefined : this.#roots.get(name)
    if (!root) throw new BackendError('not-found', `There is no root folder named ${name ?? '/'}`, { path })
    return root.path + path.slice(name!.length + 1)
  }

  toLocal(serverPath: string): string | undefined {
    for (const [name, { path }] of this.#roots) {
      const [child, parent] = [serverPath.toLowerCase(), path.toLowerCase()]
      if (child === parent || isDescendant(child, parent)) return `/${name}${serverPath.slice(path.length)}`
    }
    return undefined
  }
}

export function toItem(path: string, file: StoregateFile): RemoteItem {
  const flags = file.flags ?? 0
  const folder = (flags & FLAG.folder) !== 0
  const { permission = -1 } = file
  const known = permission >= PERMISSION.noAccess
  const modified = parseDate(file.modified)
  const created = parseDate(file.created)
  const attributes: ItemAttributes = {
    ...(!folder && file.size !== undefined && { size: file.size }),
    ...(modified !== undefined && { modified }), ...(created !== undefined && { created }),
    ...(known && { readable: permission >= PERMISSION.readOnly, writable: permission >= PERMISSION.readWrite }),
    ...((flags & FLAG.hidden) !== 0 && { hidden: true }),
    ...((flags & FLAG.locked) !== 0 && { lockToken: LOCKED }),
  }
  const type = !folder ? 'file' : path.lastIndexOf('/') === 0 ? 'volume' : 'directory'
  return makeItem(path, type, attributes, { fileId: String(file.id) })
}

export function toVersion(path: string, fileId: string, version: FileVersion): RemoteItem {
  const modified = parseDate(version.modified) ?? parseDate(version.uploaded)
  return makeItem(path, 'file', {
    previousVersion: true, revision: String(version.version),
    ...(version.size !== undefined && { size: version.size }), ...(modified !== undefined && { modified }),
  }, { fileId, versionId: String(version.version) })
}
