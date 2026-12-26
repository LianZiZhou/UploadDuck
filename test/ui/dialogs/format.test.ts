import { afterEach, describe, expect, it } from 'vitest'
import { makeItem } from '../../../src/core/util/paths.ts'
import { setCatalogue } from '../../../src/shared/i18n.ts'
import { formatDate, formatDateLong, formatDuration, formatKind, formatProgress, formatSize, formatSizeExact, formatSpeed, itemIcon } from '../../../src/ui/windows/shared/format.ts'
import { formatMode, formatOctal, formatPermissions, mergeModes, parseOctal, withBit } from '../../../src/ui/windows/shared/permissions.ts'

afterEach(() => setCatalogue('en', {}))

describe('format', () => {
  it('scales sizes by 1024', () => {
    expect([0, 1, 1023, 1024, 1_830_112, 1024 ** 2 - 1, 5 * 1024 ** 4].map(formatSize)).toEqual(['0 B', '1 B', '1,023 B', '1.0 KB', '1.7 MB', '1.0 MB', '5.0 TB'])
    expect([undefined, -1, Number.NaN].map(formatSize)).toEqual(['--', '--', '--'])
    expect(formatSizeExact(1)).toBe('1 byte')
    expect(formatSizeExact(1_830_112)).toBe('1.7 MB (1,830,112 bytes)')
  })
  it('formats speeds and progress', () => {
    expect(formatSpeed(422_195)).toBe('412.3 KB/sec')
    expect(formatProgress(1_830_112, 5_120_400)).toBe('1.7 MB of 4.9 MB (35%)')
    expect(formatProgress(999, 1000)).toContain('(99%)')
    expect(formatProgress(0, 0)).toContain('(100%)')
    expect(formatProgress(10, undefined)).toBe('10 B')
  })
  it('formats durations', () => {
    expect([0, 1, 8, 59.6, 90, 3600, 7_800, 86_400, 200_000].map(formatDuration)).toEqual(['0 seconds', '1 second', '8 seconds', '1 minute', '2 minutes', '1 hour', '2 hours 10 minutes', '1 day', '2 days'])
    expect(formatDuration(Infinity)).toBe('--')
  })
  it('formats dates in local time and follows the language', () => {
    const time = new Date(2026, 5, 1, 9, 30, 5).getTime()
    expect(formatDate(time)).toMatch(/^6\/1\/2026 9:30\sAM$/)
    expect(formatDateLong(time)).toMatch(/^Monday, June 1, 2026 9:30:05\sAM$/)
    setCatalogue('de', {})
    expect(formatDate(time)).toBe('1.6.2026 09:30')
    expect(formatSize(1_830_112)).toBe('1,7 MB')
  })
  it('names kinds and icons', () => {
    expect(formatKind(makeItem('/a/index.HTML', 'file'))).toBe('HTML Document')
    expect(formatKind(makeItem('/a/x.foo', 'file'))).toBe('FOO File')
    expect(formatKind(makeItem('/a/.bashrc', 'file'))).toBe('File')
    expect(formatKind(makeItem('/a', 'volume'))).toBe('Volume')
    expect(itemIcon(makeItem('/a/photo.jpg', 'file', { previousVersion: true }))).toEqual({ name: 'file-image', ghosted: true })
    expect(itemIcon(makeItem('/a/latest', 'symlink', {}, { linkTargetType: 'directory' }))).toEqual({ name: 'folder', badge: 'symlink' })
  })
})

describe('permissions', () => {
  it('writes modes like ls', () => {
    expect(formatMode(0o644)).toBe('rw-r--r--')
    expect(formatMode(0o755, 'directory')).toBe('drwxr-xr-x')
    expect(formatMode(0o4755)).toBe('rwsr-xr-x')
    expect(formatMode(0o7000)).toBe('--S--S--T')
    expect(formatMode(0o1777, 'directory')).toBe('drwxrwxrwt')
    expect(formatPermissions(0o755)).toBe('rwxr-xr-x (755)')
    expect(formatPermissions(undefined)).toBe('--')
  })
  it('merges several modes and keeps differing digits in octal notation', () => {
    const merged = mergeModes([0o644, 0o664])
    expect(merged).toEqual({ mode: 0o644, mixed: 0o020 })
    expect(formatOctal(merged)).toBe('6-4')
    expect(parseOctal('6-4')).toEqual({ mode: 0o604, mixed: 0o070 })
    expect(formatOctal(withBit(merged, 0o020, true))).toBe('664')
    expect(mergeModes([])).toEqual({ mode: 0, mixed: 0 })
  })
  it('accepts only octal digits', () => {
    expect(parseOctal('4755')).toEqual({ mode: 0o4755, mixed: 0 })
    expect(['', '64', '888', '07555', 'rwx'].map(parseOctal)).toEqual(Array(5).fill(undefined))
    for (const mode of [0, 0o7, 0o644, 0o1777, 0o7777]) expect(parseOctal(formatOctal(mode))?.mode).toBe(mode)
  })
})
