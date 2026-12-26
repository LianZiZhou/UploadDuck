import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { MultipartFeature, UploadedPart } from '../../../src/core/contracts/index.ts'
import { bufferStream } from '../../../src/core/util/streams.ts'
import { StorageApi } from '../../../src/protocols/googlestorage/api.ts'
import { TokenSource } from '../../../src/protocols/googlestorage/auth.ts'
import { multipartFeature } from '../../../src/protocols/googlestorage/multipart.ts'
import { file } from '../../support/conformance.ts'
import { createTestContext } from '../../support/context.ts'
import { hasPython, startMoto } from '../s3-auth/support/python.ts'
import type { Moto } from '../s3-auth/support/python.ts'

/** Google copied the multipart uploads of its XML API from S3, so an independent S3 server checks paths, documents and entity tags. */
describe.skipIf(!hasPython)('uploads in parts against moto', () => {
  let moto: Moto
  let api: StorageApi
  let mp: MultipartFeature
  beforeAll(async () => {
    moto = await startMoto()
    await fetch(`${moto.url}/bucket`, { method: 'PUT' })
    api = new StorageApi({ context: createTestContext(), origin: moto.url, tokens: new TokenSource({ obtain: async () => ({ accessToken: 'x' }) }) })
    mp = multipartFeature(api)
  }, 60_000)
  afterAll(async () => { api?.close(); await moto?.stop() })

  it('sends, lists, completes and aborts', async () => {
    const target = file('/bucket/a folder/ü & <1>.bin')
    const data = randomBytes(11 * 1024 * 1024)
    const upload = await mp.create(target, { size: data.length, contentType: 'text/x-test' })
    const cancelled = await mp.create(target, {})
    expect((await mp.pending!(target)).map(u => u.id).sort()).toEqual([upload.id, cancelled.id].sort())
    await mp.abort(cancelled)
    expect((await mp.pending!(target)).map(u => u.id)).toEqual([upload.id])
    const sizes = [5 * 1024 * 1024 + 3, 5 * 1024 * 1024 + 1]
    sizes.push(data.length - sizes[0]! - sizes[1]!)
    const parts: UploadedPart[] = []
    let offset = 0
    for (const [i, size] of sizes.entries()) { parts.push(await mp.uploadPart(upload, i + 1, bufferStream(data.subarray(offset, offset + size)), { offset, size })); offset += size }
    const listed = await mp.listParts!(upload)
    expect(listed.map(p => [p.number, p.size, p.etag])).toEqual(parts.map(p => [p.number, p.size, p.etag]))
    // moto lacks the JSON API, which is asked for the properties of the new object at the end.
    await expect(mp.complete(upload, listed)).rejects.toMatchObject({ code: 'not-found' })
    const stored = await fetch(`${moto.url}/bucket/${encodeURIComponent('a folder/ü & <1>.bin')}`)
    expect(stored.headers.get('content-type')).toBe('text/x-test')
    expect(Buffer.from(await stored.arrayBuffer()).equals(data)).toBe(true)
  })
})
