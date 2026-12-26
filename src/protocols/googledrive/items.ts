import type { ItemAttributes, PathRef, RemoteItem } from '../../core/contracts/index.ts'
import { joinPath, makeItem } from '../../core/util/paths.ts'
import { toSegment } from './names.ts'
import { parentIdOf } from './tree.ts'
import type { DriveTree } from './tree.ts'
import { FOLDER, SHORTCUT } from './types.ts'
import type { DriveFile, Revision, SharedDrive } from './types.ts'

/** Maps one file. `target` is what a shortcut points to: null when it does not exist (anymore), undefined when it was not looked up. */
export function toItem(tree: DriveTree, path: string, file: DriveFile, target?: DriveFile | null): RemoteItem {
  const shortcut = file.mimeType === SHORTCUT
  const content = shortcut && target ? target : file
  const targetType = target === undefined ? file.shortcutDetails?.targetMimeType : target?.mimeType
  const parentId = parentIdOf(path, file)
  const item = makeItem(path, shortcut ? 'symlink' : file.mimeType === FOLDER ? 'directory' : 'file', attributesOf(tree, content), { fileId: file.id, ...(parentId !== undefined && { parentId }) })
  // Names with characters that a path cannot contain.
  const title = tree.title(file)
  if (title !== item.name) item.attributes.displayName = title
  if (file.trashed) item.attributes.trashed = true
  if (shortcut) {
    item.linkTarget = content.webViewLink ?? file.shortcutDetails?.targetId ?? ''
    if (targetType !== undefined) item.linkTargetType = targetType === FOLDER ? 'directory' : 'file'
  }
  return item
}

function attributesOf(tree: DriveTree, file: DriveFile): ItemAttributes {
  const { size, modifiedTime, createdTime, viewedByMeTime, md5Checksum, version, webViewLink, mimeType, capabilities: can, owners: [owner] = [] } = file
  const folder = mimeType === FOLDER
  const view = tree.viewOf(mimeType)
  const contentType = view ? view.exportType : folder || mimeType === SHORTCUT ? undefined : mimeType
  const readable = folder ? can?.canListChildren : can?.canDownload
  // Documents are edited in the web browser and not by uploading a file.
  const writable = view ? false : folder ? can?.canAddChildren : can?.canEdit
  const person = owner?.emailAddress ?? owner?.displayName
  return {
    // The size reported for documents is the storage they use, not the length of an export.
    ...(size !== undefined && !view && { size: Number(size) }),
    ...(modifiedTime && { modified: Date.parse(modifiedTime) }),
    ...(createdTime && { created: Date.parse(createdTime) }),
    ...(viewedByMeTime && { accessed: Date.parse(viewedByMeTime) }),
    ...(md5Checksum && { checksum: { algorithm: 'md5', hash: md5Checksum.toLowerCase() } }),
    ...(contentType && { contentType }), ...(person && { owner: person }), ...(version && { revision: version }), ...(webViewLink && { link: webViewLink }),
    ...(readable !== undefined && { readable }), ...(writable !== undefined && { writable }),
  }
}

/** Files of one folder. Shortcuts get the attributes of their targets. */
export async function toItems(tree: DriveTree, parent: string, files: DriveFile[], signal?: AbortSignal): Promise<RemoteItem[]> {
  const targets = await tree.targets(files, signal)
  return files.map(file => toItem(tree, joinPath(parent, tree.segment(file)), file, targets.get(file.shortcutDetails?.targetId ?? '') ?? null))
}

export function driveItem(parent: string, drive: SharedDrive): RemoteItem {
  const { id, name, createdTime, hidden, capabilities: can } = drive
  const item = makeItem(joinPath(parent, toSegment(name)), 'volume', {
    ...(createdTime && { created: Date.parse(createdTime) }), ...(hidden && { hidden }), link: `https://drive.google.com/drive/folders/${encodeURIComponent(id)}`,
    ...(can?.canListChildren !== undefined && { readable: can.canListChildren }), ...(can?.canAddChildren !== undefined && { writable: can.canAddChildren }),
  }, { fileId: id })
  if (name !== item.name) item.attributes.displayName = name
  return item
}

export function revisionItem(file: PathRef, id: string, revision: Revision): RemoteItem {
  const { size, modifiedTime, md5Checksum, lastModifyingUser: user } = revision
  const person = user?.emailAddress ?? user?.displayName
  return makeItem(file.path, 'file', {
    previousVersion: true, revision: revision.id,
    ...(size !== undefined && { size: Number(size) }), ...(modifiedTime && { modified: Date.parse(modifiedTime) }),
    ...(md5Checksum && { checksum: { algorithm: 'md5', hash: md5Checksum.toLowerCase() } }), ...(person && { owner: person }),
  }, { fileId: id, ...(file.parentId !== undefined && { parentId: file.parentId }), versionId: revision.id })
}
