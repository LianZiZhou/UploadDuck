import { spool } from '../webdav/body.ts'
import { WebDavSession } from '../webdav/session.ts'
import type { DavUpload } from '../webdav/session.ts'
import type { HttpResponse } from '../../core/net/http.ts'

/**
 * freenet Cloud, a SabreDAV server. It refuses uploads in chunked encoding, or stores them empty when a web server in
 * front drops the content (https://sabre.io/dav/0bytes/), so every upload has to announce its length.
 */
export class FreenetSession extends WebDavSession {
  protected override async upload(upload: DavUpload): Promise<HttpResponse> {
    if (upload.size !== undefined) return super.upload(upload)
    const file = await spool(upload.source, upload.signal).finally(() => upload.source.destroy())
    try {
      return await super.upload({ ...upload, source: file.open(), size: file.size })
    } finally {
      await file.remove()
    }
  }
}
