import { describe, expect, it } from 'vitest'
import { builtinDescriptors, loadProtocol } from '../../../src/protocols/index.ts'
import { parseReferral } from '../../../src/protocols/smb/namespace.ts'
import { parseReparsePoint } from '../../../src/protocols/smb/reparse.ts'
import { parseShares } from '../../../src/protocols/smb/shares.ts'
import { SmbError } from '../../../src/protocols/smb/status.ts'
import { utf16 } from '../../../src/protocols/smb/wire.ts'

const u16 = (...values: number[]) => { const b = Buffer.alloc(values.length * 2); values.forEach((v, i) => b.writeUInt16LE(v, i * 2)); return b }
const u32 = (...values: number[]) => { const b = Buffer.alloc(values.length * 4); values.forEach((v, i) => b.writeUInt32LE(v, i * 4)); return b }
const text = (s: string) => utf16(`${s}\0`)

describe('smb structures', () => {
  it('is registered', async () => {
    expect(builtinDescriptors.find(d => d.id === 'smb')).toMatchObject({ schemes: ['smb', 'cifs'], defaultPort: 445, secure: false, volumesAtRoot: true, caseSensitive: false, anonymousConfigurable: true })
    expect((await loadProtocol('smb')).resumeUpload).toBe(true)
  })
  it('reads DFS referrals of all versions ([MS-DFSC] 2.2.5)', () => {
    const target = '\\files\\share'
    const v1 = text(target)
    expect(parseReferral(Buffer.concat([u16(20, 1), u32(2), u16(1, 8 + v1.length, 0, 0), v1]))).toEqual({ consumed: 10, targets: [target], ttl: 300 })
    const path = text('\\dom\\root')
    // Two entries of 22 bytes, whose strings follow behind the last one.
    const v2 = (rest: number, address: number) => Buffer.concat([u16(2, 22, 1, 0), u32(0, 600), u16(rest, rest, address)])
    const second = text('\\backup\\share')
    expect(parseReferral(Buffer.concat([u16(20, 2), u32(3), v2(44, 44 + path.length), v2(22, 22 + path.length + v1.length), path, v1, second]))).toEqual({ consumed: 10, targets: [target, '\\backup\\share'], ttl: 600 })
    const v3 = Buffer.concat([u16(3, 34, 0, 0), u32(60), u16(34, 34, 34 + path.length), Buffer.alloc(16), path, v1])
    expect(parseReferral(Buffer.concat([u16(20, 1), u32(2), v3]))).toEqual({ consumed: 10, targets: [target], ttl: 60 })
    // A list of domain controllers names no targets.
    const names = Buffer.concat([u16(3, 34, 0, 2), u32(60), u16(34, 1, 34), Buffer.alloc(16), path])
    expect(parseReferral(Buffer.concat([u16(20, 1), u32(2), names])).targets).toEqual([])
    expect(() => parseReferral(u16(20, 1, 0, 0))).toThrow(RangeError)
  })
  it('reports why shares are not listed', () => {
    expect(() => parseShares(u32(1, 1, 0x20000, 0, 0, 0, 0, 5))).toThrowError(expect.objectContaining({ code: 'access-denied' }))
    expect(() => parseShares(u32(1, 1, 0x20000, 0, 0, 0, 0, 87))).toThrowError(expect.objectContaining({ code: 'interoperability' }))
    expect(parseShares(u32(1, 1, 0x20000, 0, 0, 0, 0, 0))).toEqual([])
  })
  it('reads junctions and links of the Windows subsystem for Linux ([MS-FSCC] 2.1.2)', () => {
    const target = utf16('\\??\\D:\\Data')
    const junction = Buffer.concat([u32(0xa0000003), u16(8 + target.length, 0, 0, target.length, target.length, 0), target])
    expect(parseReparsePoint(junction)).toEqual({ tag: 0xa0000003, target: 'D:\\Data' })
    const linux = Buffer.from('../ümlaut')
    expect(parseReparsePoint(Buffer.concat([u32(0xa000001d), u16(4 + linux.length, 0), u32(2), linux]))).toEqual({ tag: 0xa000001d, target: '../ümlaut' })
    expect(parseReparsePoint(Buffer.concat([u32(0x9000001a), u32(0)]))).toEqual({ tag: 0x9000001a })
  })
  it('maps errors by what the user can do', () => {
    for (const [status, code, name] of [[0xc0000043, 'locked', 'STATUS_SHARING_VIOLATION'], [0xc000007f, 'quota-exceeded', 'STATUS_DISK_FULL'], [0xc0000072, 'login-failure', 'STATUS_ACCOUNT_DISABLED'], [0xc0000033, 'invalid-filename', 'STATUS_OBJECT_NAME_INVALID'], [0xc0aa0001, 'unknown', '0xc0aa0001']] as const) {
      expect(new SmbError(status, { path: '/x' })).toMatchObject({ code, status: name, path: '/x' })
    }
  })
})
