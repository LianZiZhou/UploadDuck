import { spool } from '../webdav/body.ts'
import { WebDavSession } from '../webdav/session.ts'
import type { DavUpload } from '../webdav/session.ts'
import type { HttpResponse } from '../../core/net/http.ts'
import { CountingStream } from '../../core/util/streams.ts'

/**
 * freenet Cloud, a SabreDAV server. It refuses uploads in chunked encoding, or stores them empty when a web server in
 * front drops the content (https://sabre.io/dav/0bytes/), so every upload has to announce its length.
 */
export class FreenetSession extends WebDavSession {
  protected override async upload(upload: DavUpload): Promise<HttpResponse> {
    if (upload.size !== undefined) return super.upload(upload)
    const counter = new CountingStream()
    upload.source.once('error', e => counter.destroy(e))
    const file = await spool(upload.source.pipe(counter), upload.signal).finally(() => upload.source.destroy())
    try {
      return await super.upload({ ...upload, source: file.open(), size: counter.bytes })
    } finally {
      await file.remove()
    }
  }
}
