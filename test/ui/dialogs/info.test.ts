import { describe, expect, it } from 'vitest'
import type { Capabilities } from '../../../src/shared/api.ts'
import { defineProtocol } from '../../../src/core/session/descriptor.ts'
import { makeItem } from '../../../src/core/util/paths.ts'
import { common, completeEntries, countItems, defaultHeaderValue, editableDate, knownSize, parseDate, supportedTabs, toMetadata, toRows, volumeRef } from '../../../src/ui/windows/info/model.ts'

const descriptor = defineProtocol({ id: 's3', name: 'S3', description: 'S3', schemes: ['s3'], category: 'storage', secure: true, defaultPort: 443, volumesAtRoot: true })
const none = { archive: [], regions: [] } as unknown as Capabilities
const file = makeItem('/b/a.txt', 'file', { size: 10, owner: 'x', mode: 0o644 })
const other = makeItem('/b/c.txt', 'file', { size: 5, owner: 'x', mode: 0o600 })
const folder = makeItem('/b/d', 'directory', { owner: 'x' })

describe('info window', () => {
  it('offers only supported tabs', () => {
    const all = { ...none, permissions: true, acl: true, metadata: true, versions: true, location: true, cdn: true }
    expect(supportedTabs({ capabilities: none, descriptor }, [file])).toEqual(['general'])
    expect(supportedTabs({ capabilities: all, descriptor }, [file])).toEqual(['general', 'permissions', 'acl', 'metadata', 'versions', 's3', 'cdn'])
    expect(supportedTabs({ capabilities: all, descriptor }, [file, other])).not.toContain('versions')
    expect(supportedTabs({ capabilities: all, descriptor }, [folder])).not.toContain('versions')
    expect(supportedTabs({ capabilities: all, descriptor }, [makeItem('/', 'directory')])).toEqual(['general'])
    expect(supportedTabs({ capabilities: all, descriptor }, [])).toEqual([])
  })
  it('summarises several items', () => {
    expect(common([file, other], i => i.attributes.owner)).toBe('x')
    expect(common([file, other], i => i.attributes.mode)).toBeUndefined()
    expect(countItems([file, other, folder])).toEqual({ files: 2, folders: 1 })
    expect(knownSize([file, other])).toBe(15)
    expect(knownSize([file, folder])).toBeUndefined()
  })
  it('finds the bucket of a selection', () => {
    expect(volumeRef({ ...file, region: 'eu-central-1' }, true)).toEqual({ path: '/b', type: 'volume', region: 'eu-central-1' })
    expect(volumeRef(file, false)).toEqual({ path: '/', type: 'volume' })
  })
  it('edits dates', () => {
    const time = new Date(2026, 1, 3, 4, 5, 6).getTime()
    expect(editableDate(time)).toBe('2026-02-03 04:05:06')
    expect(parseDate(editableDate(time))).toBe(time)
    expect(parseDate('2026-02-03')).toBe(new Date(2026, 1, 3).getTime())
    expect(['2026-02-30', '2026-13-01', '2026-01-01 25:00', 'yesterday', ''].map(parseDate)).toEqual(Array(5).fill(undefined))
  })
  it('converts metadata without losing headers', () => {
    const value = { 'Content-Type': 'text/html', 'x-amz-meta-a': '1' }
    expect(toMetadata(toRows(value))).toEqual(value)
    expect(toMetadata([{ name: '', value: 'x' }, { name: 'content-type', value: 'a' }, { name: ' Content-Type ', value: 'b' }])).toEqual({ 'Content-Type': 'b' })
    expect(defaultHeaderValue('Expires', 60, 0)).toBe('Fri, 01 Jan 1971 00:00:00 GMT')
    expect(defaultHeaderValue('Cache-Control', 60)).toBe('public,max-age=60')
  })
  it('holds back incomplete access control entries', () => {
    expect(completeEntries([{ kind: 'email', identifier: ' ', role: 'READ' }, { kind: 'email', identifier: 'a@b.c', role: 'READ' }])).toHaveLength(1)
  })
})
