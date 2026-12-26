import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import type { B2Services } from '../../../src/protocols/b2/services.ts'
import { write } from '../../../src/protocols/b2/upload.ts'
import type { UploadRequest } from '../../../src/protocols/b2/uploader.ts'
import { file } from '../../support/conformance.ts'

const BLOCK = Buffer.alloc(12_000_001)
/** Object mode, because byte streams would join the blocks, which means copying all of the content. */
function zeros(size: number): Readable {
  return Readable.from((function* () { for (let left = size; left > 0; left -= BLOCK.length) yield BLOCK.subarray(0, left) })())
}

/** Counts the bytes of each part, because no test can move this much data through a server. */
function counting() {
  const parts: { number: number; size: number; buffered: boolean }[] = []
  const calls: string[] = []
  const services = {
    client: { cleanUp: (work: Promise<unknown>) => work, call: async (operation: string, body: { partSha1Array?: string[] }) => { calls.push(operation); return { action: 'upload', fileId: 'large', fileInfo: {}, contentLength: parts.reduce((s, p) => s + p.size, 0), contentSha1: 'none', hashes: body.partSha1Array?.length } } },
    buckets: { id: async () => 'bucket' },
    options: { getNumber: (_key: string, fallback: number) => fallback },
    uploader: {
      forget() {},
      async send({ content, size, headers }: UploadRequest) {
        let bytes = 0
        if (content instanceof Uint8Array) bytes = content.length
        else for await (const chunk of content) bytes += (chunk as Buffer).length
        expect(bytes).toBe(size)
        parts.push({ number: Number(headers['x-bz-part-number']), size, buffered: content instanceof Uint8Array })
        return { partNumber: parts.length, contentLength: size, contentSha1: 'x' }
      },
    },
  } as unknown as B2Services
  return { services, parts, calls }
}

describe('b2 streams beyond a single upload', () => {
  it.each([
    ['5 GB', 5_000_000_000, true, 500],
    ['120 GB', 120_000_000_001, false, 10_000],
  ])('splits %s of known length', async (_name, size, buffered, count) => {
    const { services, parts, calls } = counting()
    const result = await write(services, file('/bucket/huge'), zeros(size), { size })
    expect(result.attributes.size).toBe(size)
    expect(calls).toEqual(['b2_start_large_file', 'b2_finish_large_file'])
    expect(parts.length).toBe(count)
    expect(parts.every((p, i) => p.number === i + 1 && p.buffered === buffered)).toBe(true)
    expect(Math.min(...parts.slice(0, -1).map(p => p.size))).toBeGreaterThanOrEqual(5_000_000)
  }, 60_000)

  it.each([[5_000_000_000, 100], [5_000_000_000, -100], [120_000_000_001, 5], [120_000_000_001, -5]])('cancels when a stream of %d bytes is off by %d', async (size, difference) => {
    const { services, calls } = counting()
    const actual = size + difference
    await expect(write(services, file('/bucket/huge'), zeros(actual), { size })).rejects.toMatchObject({ name: 'BackendError' })
    expect(calls).toEqual(['b2_start_large_file', 'b2_cancel_large_file'])
  }, 60_000)

  it('uses larger parts the longer a stream of unknown length gets', async () => {
    const { services, parts } = counting()
    await write(services, file('/bucket/endless'), zeros(10_050_000_000), {})
    expect([parts[0]!.size, parts[999]!.size, parts[1000]!.size, parts.length]).toEqual([10_000_000, 10_000_000, 20_000_000, 1003])
  }, 60_000)
})
