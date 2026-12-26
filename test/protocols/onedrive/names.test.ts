import { describe, expect, it } from 'vitest'
import { graphError } from '../../../src/protocols/onedrive/errors.ts'
import { decodeId, encodeId } from '../../../src/protocols/onedrive/items.ts'
import { mapName, toServerName, uniqueSegments } from '../../../src/protocols/onedrive/names.ts'
import { volumeLength } from '../../../src/protocols/onedrive/tree.ts'

describe('names', () => {
  it('replaces forbidden characters by look-alikes', () => {
    expect(mapName('a"b*c:d<e>f?g\\h|i')).toBe('a＂b＊c：d＜e＞f？g＼h｜i')
    expect(mapName(' lead and trail  ')).toBe('␠lead and trail␠␠')
    expect(mapName('dots..')).toBe('dots.．')
    expect(mapName('bell\u0007')).toBe('bell␇')
  })
  it('leaves allowed names alone', () => {
    for (const name of ['a#b%c.txt', '~tilde', '.hidden', 'x.y.z', 'console.txt', 'com10', 'ü 中文：文件.txt', "it's & +;=@,$!()[]{}"]) expect(toServerName(name)).toBe(name)
  })
  it('rejects reserved names', () => {
    for (const name of ['CON', 'nul', 'Com1', 'LPT9', '.lock', 'Desktop.ini', '~$report.docx', 'x_vti_y']) {
      expect(() => toServerName(name)).toThrowError(expect.objectContaining({ code: 'invalid-filename' }))
    }
  })
  it('separates equal names independent of their order', () => {
    const entries = [{ n: 'Docs', h: 'a/b' }, { n: 'docs', h: 'c' }, { n: 'R&D/Lab', h: '' }]
    expect([...uniqueSegments(entries, e => e.n, e => e.h).keys()]).toEqual(['Docs (a∕b)', 'docs (c)', 'R&D∕Lab'])
    const files = [{ n: 'r.docx', h: 'Ann' }, { n: 'r.docx', h: 'Ann' }, { n: 'r.docx', h: 'Bob' }]
    expect([...uniqueSegments(files, e => e.n, e => e.h, () => true).keys()]).toEqual(['r (Ann).docx', 'r (Ann) 2.docx', 'r (Bob).docx'])
  })
})

describe('file ids', () => {
  it('keeps the shortcut and its target', () => {
    const a = { drive: 'b!x', item: '01A' }, b = { drive: 'cid', item: 'CID!12' }
    expect(encodeId({ own: a, target: a })).toBe('b!x/01A')
    for (const r of [{ own: a, target: a }, { own: a, target: b }]) expect(decodeId(encodeId(r))).toEqual(r)
    expect(decodeId('')).toBeUndefined()
  })
})

describe('path grammar', () => {
  it('finds the drive', () => {
    const cases: [Parameters<typeof volumeLength>[0], string, number][] = [
      ['onedrive', '/', 0], ['onedrive', '/My Files', 1], ['onedrive', '/My Files/a/b', 1], ['onedrive', '/Other/x', 0],
      ['sharepoint', '/Default', 0], ['sharepoint', '/Default/Drives', 0], ['sharepoint', '/Default/Drives/Documents', 3], ['sharepoint', '/Groups/g', 0], ['sharepoint', '/Groups/g/Documents/x', 3],
      ['sharepoint', '/Sites/a', 0], ['sharepoint', '/Sites/a/Sites/b/Drives/c/d', 6], ['sharepoint', '/Sites/a/Drives/Drives/Sites', 4], ['sharepoint', '/Sites/Drives/Drives/x', 4],
      ['sharepoint-site', '/sites/marketing', 0], ['sharepoint-site', '/sites/marketing/Drives/Documents/x', 4], ['sharepoint-site', '/Drives/Documents', 2], ['sharepoint-site', '/sites/m/Sites/n/Drives/d', 6],
    ]
    for (const [kind, path, length] of cases) expect([path, volumeLength(kind, path)]).toEqual([path, length])
  })
})

describe('errors', () => {
  it('prefers the most specific code', () => {
    expect(graphError(400, { code: 'invalidRequest', message: 'x', innerError: { code: 'nameAlreadyExists' } }).code).toBe('conflict')
    expect(graphError(403, { code: 'accessDenied', innererror: { code: 'quotaLimitReached' } }).code).toBe('quota-exceeded')
    expect(graphError(404, { code: 'itemNotFound', innerError: { code: 'unheardOf' } }).code).toBe('not-found')
    expect(graphError(undefined, { details: [{ code: 'nameAlreadyExists', message: 'Name already exists' }] })).toMatchObject({ code: 'conflict', message: 'Name already exists' })
  })
  it('maps statuses and pauses', () => {
    expect(graphError(429, undefined, '7')).toMatchObject({ code: 'retriable', retryAfter: 7000 })
    expect(graphError(509, undefined)).toMatchObject({ code: 'retriable', status: 509 })
    expect(graphError(503, undefined, new Date(Date.now() + 60_000).toUTCString()).retryAfter).toBeGreaterThan(50_000)
    expect(graphError(423, undefined).code).toBe('locked')
    expect(graphError(507, undefined).code).toBe('quota-exceeded')
  })
})
