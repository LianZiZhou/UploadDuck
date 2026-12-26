import { randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import { BackendError } from '../../core/errors.ts'
import type { HttpRequest } from '../../core/net/http.ts'

/** A `multipart/form-data` body with one file. Quotes and line breaks in the name are escaped as browsers do. */
export function fileForm(field: string, name: string, source: Readable, options: { contentType?: string; size?: number }): Pick<HttpRequest, 'headers' | 'body' | 'contentLength'> {
  const { contentType = 'application/octet-stream', size } = options
  const boundary = `UploadDuck-${randomBytes(16).toString('hex')}`
  const escape = (s: string) => s.replace(/["\r\n]/g, encodeURIComponent)
  const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${escape(name)}"\r\nContent-Type: ${contentType.replace(/[\r\n]/g, '')}\r\n\r\n`)
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`)
  async function* parts(): AsyncGenerator<Uint8Array> {
    yield head
    let sent = 0
    for await (const chunk of source as AsyncIterable<Buffer>) {
      sent += chunk.length
      if (size !== undefined && sent > size) throw new BackendError('interoperability', `Expected ${size} bytes, got more`)
      yield chunk
    }
    if (size !== undefined && sent < size) throw new BackendError('interoperability', `Expected ${size} bytes, got ${sent}`)
    yield tail
  }
  return {
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    body: Readable.from(parts(), { objectMode: false }),
    ...(size !== undefined && { contentLength: head.length + size + tail.length }),
  }
}
