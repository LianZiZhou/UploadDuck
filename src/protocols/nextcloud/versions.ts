import type { RemoteItem, VersioningFeature } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { basename, encodeRfc3986, makeItem } from '../../core/util/paths.ts'
import { dav as davName, isCollection, propertyDate, propertyNumber } from '../webdav/multistatus.ts'
import { propfind } from './dav.ts'
import type { DavFiles } from './dav.ts'
import type { DavCollections } from './endpoint.ts'

/** Previous versions are kept in a collection per file id, apart from the files themselves. */
export class Versions {
  readonly #dav: DavFiles
  readonly #collections: DavCollections
  constructor(dav: DavFiles, collections: DavCollections) { this.#dav = dav; this.#collections = collections }

  #folder(fileId: string): string {
    const id = encodeRfc3986(fileId)
    return this.#dav.flavor === 'nextcloud' ? `${this.#collections.versions}/versions/${id}` : `${this.#collections.meta}/${id}/v`
  }

  /** Encoded URL path of one version. */
  href(fileId: string, versionId: string): string { return `${this.#folder(fileId)}/${encodeRfc3986(versionId)}` }

  feature(deletable: boolean): VersioningFeature {
    const { origin, flavor } = this.#dav
    return {
      deletable,
      versions: async (file, options = {}) => {
        const current = await this.#dav.stat({ path: file.path, type: file.type }, options)
        if (!current.fileId) return []
        const { fileId } = current
        const names = ['getlastmodified', 'getcontentlength', 'getcontenttype', 'resourcetype'].map(davName)
        const resources = await propfind(this.#dav, this.#folder(fileId), 1, names, options.signal)
        // Nextcloud also lists the current content, under its modification date.
        const currentId = flavor === 'nextcloud' && current.attributes.modified !== undefined ? String(Math.floor(current.attributes.modified / 1000)) : undefined
        return resources.flatMap((r): RemoteItem[] => {
          const versionId = basename(r.path)
          if (isCollection(r) || versionId === currentId) return []
          const size = propertyNumber(r, davName('getcontentlength'))
          const modified = propertyDate(r, davName('getlastmodified'))
          return [makeItem(file.path, 'file', { previousVersion: true, ...(size !== undefined && { size }), ...(modified !== undefined && { modified }) }, { fileId, versionId })]
        }).sort((a, b) => (b.attributes.modified ?? 0) - (a.attributes.modified ?? 0))
      },
      revert: async (version, options = {}) => {
        const nextcloud = flavor === 'nextcloud'
        const current = nextcloud && version.fileId ? undefined : await this.#dav.stat({ path: version.path, type: 'file' }, options)
        // The others copy the version to a path, where another file may be by now.
        if (current && version.fileId && current.fileId !== version.fileId) throw new BackendError('conflict', 'The file was renamed or replaced since the version was listed', { path: version.path })
        const destination = nextcloud ? `${origin}${this.#collections.versions}/restore/target` : this.#dav.urlFor({ path: version.path, type: 'file' }).href
        const url = this.#dav.urlFor({ ...current && { fileId: current.fileId! }, ...version })
        await this.#dav.send({
          method: nextcloud ? 'MOVE' : 'COPY', url, headers: { destination, overwrite: 'T' },
          ...(options.signal && { signal: options.signal }),
        })
      },
    }
  }
}
