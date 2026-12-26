import { PassThrough, pipeline } from 'node:stream'
import type { Readable } from 'node:stream'
import { pipeline as pump } from 'node:stream/promises'
import type { Host, LoginCallback, PathRef, ProtocolDescriptor, ReadOptions } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { rangeHeader } from '../../core/net/http.ts'
import type { HttpResponse } from '../../core/net/http.ts'
import { throwIfAborted } from '../../core/util/async.ts'
import { bufferStream, emptyStream, SliceStream } from '../../core/util/streams.ts'
import { FILES, located, reasonOf } from './api.ts'
import type { ApiRequest } from './api.ts'
import { linkContent } from './documents.ts'
import type { DriveTree } from './tree.ts'
import { FOLDER } from './types.ts'
import type { DriveFile } from './types.ts'
import { revisionUrl } from './versions.ts'

/** Response body whose failures are reported as `BackendError`. */
function bodyOf(response: HttpResponse, path: string, signal?: AbortSignal): Readable {
  const stream = new PassThrough({ destroy: (e, done) => done(e && located(toBackendError(e, { fallback: 'connection-lost' }), path, signal)) })
  pump(response.body, stream, signal ? { signal } : {}).catch(() => { /* surfaces in the result */ })
  return stream
}

function slice(source: Readable, offset: number, length: number | undefined): Readable {
  return offset === 0 && length === undefined ? source : pipeline(source, new SliceStream(offset, length), () => { /* surfaces in the result */ })
}

export class DriveReader {
  readonly #tree: DriveTree
  readonly #confirm: (file: DriveFile) => Promise<boolean>
  /** Answers to the question whether to download malware, shared by all segments of a download. */
  readonly #acknowledged = new Map<string, Promise<boolean>>()

  constructor(tree: DriveTree, login: LoginCallback, host: Host, descriptor: ProtocolDescriptor) {
    this.#tree = tree
    this.#confirm = file => login.confirm(host.nickname || descriptor.name,
      `Google Drive has flagged ${file.name} as malware or spam. Acknowledge the risk of downloading known malware or other abusive file?`, { ok: 'Continue', cancel: 'Cancel' })
  }

  async read(ref: PathRef, options: ReadOptions = {}): Promise<Readable> {
    const { offset = 0, length, signal } = options
    const tree = this.#tree
    try {
      throwIfAborted(signal)
      const file = await tree.follow(await tree.find(ref, signal, true), signal)
      if (file.mimeType === FOLDER) throw new BackendError('unsupported', 'Folders have no content')
      if (length === 0) return emptyStream()
      const view = tree.viewOf(file.mimeType)
      if (!view) return await this.#blob(ref, file, offset, length, signal)
      // Exports have no known size and cannot be read in ranges.
      if (view.exportType) return slice(bodyOf(await this.#export(ref, file, view.exportType, signal), ref.path, signal), offset, length)
      return slice(bufferStream(linkContent(view.extension, file.name, file.webViewLink ?? `https://drive.google.com/open?id=${encodeURIComponent(file.id)}`)), offset, length)
    } catch (e) {
      throw located(e, ref.path, signal)
    }
  }

  async #blob(ref: PathRef, file: DriveFile, offset: number, length: number | undefined, signal?: AbortSignal): Promise<Readable> {
    const range = rangeHeader(offset, length)
    const request: ApiRequest = {
      ...(ref.versionId === undefined
        ? { url: `${FILES}/${encodeURIComponent(file.id)}`, query: { alt: 'media', supportsAllDrives: true } }
        : { url: revisionUrl(file.id, ref.versionId), query: { alt: 'media' } }),
      // 416: nothing left at this offset.
      ids: [file.id], allow: [416], ...(range && { headers: { range } }), ...(signal && { signal }),
    }
    const response = await this.#download(file, request)
    if (response.status === 416) { await response.discard(); return emptyStream() }
    const body = bodyOf(response, ref.path, signal)
    return range && response.status !== 206 ? slice(body, offset, length) : body
  }

  /** Files that Google regards as harmful are only delivered after the user has accepted the risk. */
  async #download(file: DriveFile, request: ApiRequest): Promise<HttpResponse> {
    const { api } = this.#tree
    const acknowledged: ApiRequest = { ...request, query: { ...request.query, acknowledgeAbuse: true } }
    if (await this.#acknowledged.get(file.id)) return api.request(acknowledged)
    try {
      return await api.request(request)
    } catch (e) {
      if (reasonOf(e) !== 'cannotDownloadAbusiveFile') throw e
      let answer = this.#acknowledged.get(file.id)
      if (!answer) {
        // Only consent is remembered; after a refusal the next attempt asks again.
        answer = this.#confirm(file).then(accepted => { if (!accepted) this.#acknowledged.delete(file.id); return accepted }, (error: unknown) => { this.#acknowledged.delete(file.id); throw error })
        this.#acknowledged.set(file.id, answer)
      }
      if (await answer) return api.request(acknowledged)
      throw e
    }
  }

  async #export(ref: PathRef, file: DriveFile, mimeType: string, signal?: AbortSignal): Promise<HttpResponse> {
    const { api } = this.#tree
    const common = { ids: [file.id], ...(signal && { signal }) }
    if (ref.versionId === undefined) {
      try {
        return await api.request({ url: `${FILES}/${encodeURIComponent(file.id)}/export`, query: { mimeType }, ...common })
      } catch (e) {
        // More than 10 MB; the links used by the web interface have no such limit.
        if (reasonOf(e) !== 'exportSizeLimitExceeded') throw e
      }
    }
    const source = ref.versionId === undefined
      ? { url: `${FILES}/${encodeURIComponent(file.id)}`, query: { fields: 'exportLinks', supportsAllDrives: true } }
      : { url: revisionUrl(file.id, ref.versionId), query: { fields: 'exportLinks' } }
    const url = (await api.json<{ exportLinks?: Record<string, string> }>({ ...source, ...common })).exportLinks?.[mimeType]
    if (!url) throw new BackendError('unsupported', 'Google Drive does not export this document in the selected format')
    return api.request({ url, ...common })
  }
}
