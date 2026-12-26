import { describe, expect, it } from 'vitest'
import { parseXml } from '../../../src/core/net/xml.ts'
import { blobChecksums, contentChecksum, fromContract, hasherOf, toContract } from '../../../src/protocols/spectra/checksum.ts'
import { objectsXml, parseJob, parsePlacement } from '../../../src/protocols/spectra/messages.ts'
import { jobObjects } from '../../../src/protocols/spectra/plans.ts'
import { signV2 } from '../../../src/protocols/s3/signer.ts'
import { encodePath } from '../../../src/core/util/paths.ts'
import { CHECKSUMS } from './blackpearl.ts'
import { sample } from './setup.ts'

describe('signature', () => {
  const credentials = { accessKeyId: 'access', secretAccessKey: 'key' }
  it('matches the vectors of the vendor SDKs', () => {
    // ds3_go_sdk headers_test.go; the path there has no leading slash, which a URL cannot express.
    const url = new URL('http://localhost/')
    expect(signV2({ method: 'PUT', url, headers: { date: 'Tue, 31 Jul 2018 17:23:50 +0000' } }, { credentials, path: encodePath('abc/1+2+3/e f g/aÀˠϠૐ༺ᎀ') }).authorization).toBe('AWS access:gmW4yg/tw02UYleIqGn5ebvKbr8=')
    // ds3_java_sdk Signature_Test.java: a blob of a job with checksum and metadata; `job` and `offset` are not signed.
    const blob = new URL('http://localhost/bucket10240012288/client00obj000019-000010000012?job=d92f0280-8c9f-40a5-b9d0-0567af375976&offset=0')
    const headers = { date: 'Thu, 31 Mar 2016 18:08:30 +0000', 'content-type': 'application/xml; charset=ISO-8859-1', 'x-amz-meta-etag': '7679088556832fcef734741c031e4020', 'content-length': '10240012288' }
    const options = { credentials: { accessKeyId: 'Yg==', secretAccessKey: 'BYY65vje' }, contentMd5: 'dnkIhVaDL873NHQcAx5AIA==' }
    expect(signV2({ method: 'PUT', url: blob, headers }, options).authorization).toBe('AWS Yg==:/FDHtkaFgjSVVgBfNfTAwrhdpCc=')
  })
})

describe('checksums', () => {
  it.each(Object.keys(CHECKSUMS) as (keyof typeof CHECKSUMS)[])('calculates %s in pieces', type => {
    const data = sample(10_007)
    const hasher = hasherOf(type)
    for (const [from, to] of [[0, 1], [1, 4096], [4096, 4099], [4099, 10_007]] as const) hasher.update(data.subarray(from, to))
    const value = hasher.digest()
    expect(value).toBe(CHECKSUMS[type].of(data))
    expect(fromContract(toContract({ type, value }), type)).toEqual({ type, value })
    expect(contentChecksum({ [CHECKSUMS[type].header]: value })).toEqual({ type, value })
  })
  it('encodes CRC-32C in network order', () => {
    const hasher = hasherOf('CRC_32C')
    hasher.update(Buffer.from('123456789'))
    expect(hasher.digest()).toBe(Buffer.from('e3069283', 'hex').toString('base64'))
  })
  it('reads the headers of the API reference', () => {
    const found = blobChecksums({ 'ds3-blob-checksum-type': 'MD5', 'ds3-blob-checksum-offset-68719476736': 'rCfop/wnvdwEuX59FikQIA==', 'ds3-blob-checksum-offset-0': 'rCfop/wnvdwEuX59FikQIA==', 'ds3-blob-checksum-offset-137438953472': 'mnhaBwDj9tR95jevtmpZgQ==' })
    expect(found?.type).toBe('MD5')
    expect(found?.values.get(137438953472)).toBe('mnhaBwDj9tR95jevtmpZgQ==')
    expect(blobChecksums({ etag: '"x"' })).toBeUndefined()
  })
})

/** Sample response of `Create Bulk PUT` in the API reference, with the missing quote added and another chunk order. */
const JOB = `<MasterObjectList Aggregating="FALSE" BucketName="bucket1" CachedSizeInBytes="0" ChunkClientProcessingOrderGuarantee="NONE" CompletedSizeInBytes="0" EntirelyInCache="FALSE"
  JobId="823f7f21-8af4-44fd-b0f0-70c5a0ab52aa" Naked="FALSE" Name="PutJob" OriginalSizeInBytes="0" Priority="LOW" RequestType="PUT" StartDate="2015-10-07T22:33:22.000Z" Status="IN_PROGRESS">
  <Nodes><Node EndPoint="blackpearl-hostname" Id="a3f5c59e-6bdd-457d-9dde-0ffcf7236c7a"/></Nodes>
  <Objects ChunkId="e8d5e8b1-2e15-45a5-8b2d-e48a59114a40" ChunkNumber="2"><Object Id="ce6f4fef" InCache="TRUE" Latest="TRUE" Length="5" Name="o1" Offset="10" VersionId="42ed4ef4"/></Objects>
  <Objects ChunkId="2e0353e1-96d7-42a5-a507-d60f61c28d6e" ChunkNumber="1"><Object Id="2ee4f397" InCache="FALSE" Latest="TRUE" Length="10" Name="o1" Offset="0" VersionId="42ed4ef4"/></Objects>
</MasterObjectList>`

describe('messages', () => {
  it('describes objects', () => {
    expect(objectsXml([{ name: 'a "b" & <c>\n', size: 0 }, { name: 'd', offset: 0, length: 5, versionId: 'v' }]))
      .toBe('<Objects><Object Name="a &quot;b&quot; &amp; &lt;c&gt;&#10;" Size="0"/><Object Name="d" Length="5" Offset="0" VersionId="v"/></Objects>')
    expect(parseXml(objectsXml([{ name: 'a "b" & <c>\n' }])).children[0]!.attrs.Name).toBe('a "b" & <c>\n')
  })
  it('reads a job in chunk order', () => {
    const job = parseJob(parseXml(JOB))
    expect(job).toMatchObject({ jobId: '823f7f21-8af4-44fd-b0f0-70c5a0ab52aa', status: 'IN_PROGRESS' })
    expect(job.chunks.map(c => c.number)).toEqual([1, 2])
    expect(job.chunks[1]!.blobs).toEqual([{ name: 'o1', offset: 10, length: 5, inCache: true, versionId: '42ed4ef4', chunk: 'e8d5e8b1-2e15-45a5-8b2d-e48a59114a40' }])
    expect(jobObjects(job, [{ name: 'o1', size: 15 }])[0]!.blobs.map(b => b.offset)).toEqual([0, 10])
  })
  it('rejects jobs that do not fit the request', () => {
    expect(() => jobObjects(parseJob(parseXml(JOB)), [{ name: 'o1', size: 16 }])).toThrow(/does not cover/)
    expect(() => jobObjects(parseJob(parseXml(JOB)), [{ name: 'other', size: 0 }])).toThrow(/does not cover/)
    expect(() => parseJob(parseXml('<Data/>'))).toThrow(/did not return a job/)
    expect(() => parseJob(parseXml(JOB.replace('Offset="10"', 'Offset="-1"')))).toThrow(/Invalid number/)
  })
  it('merges the placement of all blobs', () => {
    const tape = (code: string, state: string) => `<PhysicalPlacement><Pools><Pool><Name>nearline</Name></Pool></Pools><Tapes><Tape><BarCode>${code}</BarCode><State>${state}</State></Tape></Tapes></PhysicalPlacement>`
    const found = parsePlacement(parseXml(`<Data><Object InCache="TRUE" Name="a">${tape('T1', 'NORMAL')}</Object><Object InCache="FALSE" Name="a">${tape('T2', 'EJECTED')}</Object></Data>`))
    expect(found.get('a')).toEqual({ cached: false, pools: ['nearline'], tapes: [{ barcode: 'T1', state: 'NORMAL' }, { barcode: 'T2', state: 'EJECTED' }], targets: [] })
  })
})
