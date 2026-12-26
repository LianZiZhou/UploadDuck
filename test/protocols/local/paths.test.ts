import { describe, expect, it } from 'vitest'
import { assertCreatable, fromNativePath, isVolume, toNativeName, toNativePath } from '../../../src/protocols/local/paths.ts'

describe('Windows paths', () => {
  const pairs: [string, string][] = [
    ['C:\\', '/C:'], ['C:\\Users\\me', '/C:/Users/me'], ['D:\\a b\\ü.txt', '/D:/a b/ü.txt'],
    ['\\\\server\\share\\', '/server/share'], ['\\\\server\\share\\dir\\f.txt', '/server/share/dir/f.txt'],
  ]
  it.each(pairs)('%s <-> %s', (native, remote) => {
    expect(fromNativePath(native, 'win32')).toBe(remote)
    expect(toNativePath(remote, 'win32')).toBe(native)
  })
  it('accepts every absolute notation', () => {
    expect(fromNativePath('c:/Users/me/', 'win32')).toBe('/C:/Users/me')
    expect(fromNativePath('C:', 'win32')).toBe('/C:')
    expect(fromNativePath('\\\\?\\C:\\very\\long', 'win32')).toBe('/C:/very/long')
    expect(fromNativePath('\\\\?\\UNC\\server\\share\\x', 'win32')).toBe('/server/share/x')
    expect(toNativePath('/c:/x', 'win32')).toBe('C:\\x')
  })
  it('rejects relative and device paths', () => {
    for (const path of ['x', '\\x', 'C:x', '\\\\.\\PhysicalDrive0', '\\\\?\\Volume{1}\\', '']) expect(() => fromNativePath(path, 'win32')).toThrow('not absolute')
  })
  it('cannot be tricked into leaving the folder', () => {
    for (const path of ['/C:/a/..\\..\\b', '/C:/a/../b', '/C:/a/f.txt:stream', '/C:/a/C:', '/C:/a/\0', '/server/share/..']) {
      expect(() => toNativePath(path, 'win32')).toThrow(expect.objectContaining({ code: 'invalid-filename' }))
    }
    for (const path of ['/', '/server']) expect(() => toNativePath(path, 'win32')).toThrow(expect.objectContaining({ code: 'unsupported' }))
  })
  it('knows volumes', () => {
    expect(['/', '/C:', '/C:/x', '/server', '/server/share', '/server/share/x'].map(p => isVolume(p, 'win32'))).toEqual([false, true, false, false, true, false])
    expect(isVolume('/C:', 'linux')).toBe(false)
  })
  it('makes names from servers storable', () => {
    const names: [string, string][] = [
      ['a:b?.txt', 'a_b_.txt'], ['a/b\\c', 'a_b_c'], ['end.', 'end_'], ['end. .', 'end___'], ['nul', 'nul_'], ['COM1.txt', 'COM1_.txt'], ['con .x', 'con_ .x'],
      ['console.log', 'console.log'], ['..', '__'], ['', '_'], ['.hidden', '.hidden'], ['ok ü 中.txt', 'ok ü 中.txt'], ['tab\t', 'tab_'],
    ]
    for (const [name, native] of names) expect(toNativeName(name, 'win32')).toBe(native)
    expect(() => assertCreatable('/C:/a/nul.txt', 'win32')).toThrow(expect.objectContaining({ code: 'invalid-filename' }))
    expect(() => assertCreatable('/C:/a/fine.txt', 'win32')).not.toThrow()
  })
})

describe('UNIX paths', () => {
  it('are the same on both sides', () => {
    for (const path of ['/', '/home/me', '/a:b/c\\d', '/C:/x']) {
      expect(toNativePath(path, 'linux')).toBe(path)
      expect(fromNativePath(path, 'linux')).toBe(path)
    }
    expect(fromNativePath('/a//b/', 'darwin')).toBe('/a/b')
  })
  it('rejects what is not a path', () => {
    expect(() => fromNativePath('home', 'linux')).toThrow('not absolute')
    for (const path of ['/a/../b', '/a/\0']) expect(() => toNativePath(path, 'linux')).toThrow(expect.objectContaining({ code: 'invalid-filename' }))
  })
  it('only replaces slashes in names', () => {
    expect(toNativeName('a/b:c?', 'linux')).toBe('a_b:c?')
    expect(toNativeName('..', 'linux')).toBe('__')
  })
})
