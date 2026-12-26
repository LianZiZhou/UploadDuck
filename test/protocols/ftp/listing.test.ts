import { describe, expect, it } from 'vitest'
import { listParser } from '../../../src/protocols/ftp/listing/index.ts'
import { parseFacts } from '../../../src/protocols/ftp/listing/mlsx.ts'
import { createZone, formatTimestamp, parseTimestamp } from '../../../src/protocols/ftp/listing/time.ts'
import type { ListEntry } from '../../../src/protocols/ftp/listing/types.ts'

const now = Date.UTC(2024, 5, 15, 12)
function parse(system: string, lines: string[], o: { timezone?: string; folder?: string; now?: number } = {}): (ListEntry | null | undefined)[] {
  const parser = listParser(system, { zone: createZone(o.timezone ?? 'UTC'), now: o.now ?? now, folder: o.folder ?? 'folder' })
  return lines.map(parser)
}
const one = (line: string, system = '', o = {}) => parse(system, [line], o)[0]
const names = (entries: (ListEntry | null | undefined)[]) => entries.filter(e => e).map(e => `${e!.name}${e!.type === 'directory' ? '/' : ''}`)

describe('UNIX', () => {
  it('parses the common format', () => {
    expect(parse('UNIX Type: L8', [
      'total 24',
      'drwxr-xr-x   5 duck     staff        4096 Jan  5 09:31 pub',
      '-rw-r--r--   1 duck     staff     1234567 Dec 24  2021 archive.tar.gz',
      'lrwxrwxrwx   1 root     root           11 Mar 10 08:00 latest -> /srv/1.2 beta',
    ])).toEqual([
      null,
      { name: 'pub', type: 'directory', attributes: { modified: Date.UTC(2024, 0, 5, 9, 31), mode: 0o755, owner: 'duck', group: 'staff' } },
      { name: 'archive.tar.gz', type: 'file', attributes: { size: 1234567, modified: Date.UTC(2021, 11, 24), mode: 0o644, owner: 'duck', group: 'staff' } },
      { name: 'latest', type: 'symlink', linkTarget: '/srv/1.2 beta', attributes: { modified: Date.UTC(2024, 2, 10, 8), mode: 0o777, owner: 'root', group: 'root' } },
    ])
  })
  it('takes the last year for dates that would be in the future', () => {
    expect(one('-rw-r--r-- 1 a b 1 Jun 16 11:00 tomorrow')?.attributes.modified).toBe(Date.UTC(2024, 5, 16, 11))
    expect(one('-rw-r--r-- 1 a b 1 Jun 17 11:00 x')?.attributes.modified).toBe(Date.UTC(2023, 5, 17, 11))
    expect(one('-rw-r--r-- 1 a b 1 Dec 31 23:59 x', '', { now: Date.UTC(2024, 0, 1, 0, 5) })?.attributes.modified).toBe(Date.UTC(2023, 11, 31, 23, 59))
    expect(one('-rw-r--r-- 1 a b 1 Feb 29 10:00 x', '', { now: Date.UTC(2025, 1, 1) })?.attributes.modified).toBe(Date.UTC(2024, 1, 29, 10))
  })
  it('keeps blanks in names', () => {
    expect(one('-rw-r--r--   1 a  b   12 Jan  5  2020  two  blanks ')?.name).toBe(' two  blanks ')
    expect(one('-rw-r--r--   1 a  b   12 Jan  5  2020 1 Jan 5 2020 x')?.name).toBe('1 Jan 5 2020 x')
  })
  it('does not take the beginning of a name for a part of the date', () => {
    expect(one('-rw-r--r-- 1 duck staff 42 Jun  5 12:30 2023 Budget.xlsx')).toMatchObject({ name: '2023 Budget.xlsx', attributes: { modified: Date.UTC(2024, 5, 5, 12, 30) } })
    expect(one('drwxr-xr-x 2 duck staff 42 Jun  5 12:30 2023')?.name).toBe('2023')
    expect(one('-rw-r--r-- 1 duck staff 42 2023-02-03 14:15 +1234 x')).toMatchObject({ name: '+1234 x', attributes: { modified: Date.UTC(2023, 1, 3, 14, 15) } })
    expect(one('-rw-r--r-- 1 duck staff 42 Feb  3 14:15:16 2023 2022 a.txt')?.name).toBe('2022 a.txt')
    // `ls --time-style=iso` fills the column of old files with a blank.
    expect(one('-rw-r--r-- 1 duck staff 42 2002-03-30  old.txt')).toMatchObject({ name: 'old.txt', attributes: { modified: Date.UTC(2002, 2, 30) } })
  })
  it('keeps control characters in names', () => {
    expect(one('-rw-r--r-- 1 duck staff 42 Jun  5 12:30 Icon\r')?.name).toBe('Icon\r')
    expect(one('-rw-r--r-- 1 duck staff 42 Jun  5 12:30 a\u2028b')?.name).toBe('a\u2028b')
    expect(one('04-27-23  09:09PM       <DIR>          a\u0085\rb')?.name).toBe('a\u0085\rb')
  })
  it('understands special permission bits and access control lists', () => {
    expect(one('drwxrws--T+  2 a b 4096 Jan  5  2020 x')?.attributes.mode).toBe(0o3770)
    expect(one('-rwsr-xr-x.  1 a b 4096 Jan  5  2020 x')?.attributes.mode).toBe(0o4755)
    expect(one('-rwSr--r--@  1 a b 4096 Jan  5  2020 x')?.attributes.mode).toBe(0o4644)
    expect(one('drwxrwxr-x+1234 a b 4096 Jan  5  2020 x')?.name).toBe('x')
  })
  it.each([
    ['-rw-r--r-- 1 duck staff 42 2023-02-03 14:15 iso', Date.UTC(2023, 1, 3, 14, 15)],
    ['-rw-r--r-- 1 duck staff 42 2023-02-03 14:15:16.123456789 +0200 full iso', Date.UTC(2023, 1, 3, 12, 15, 16)],
    ['-rw-r--r-- 1 duck staff 42 02-03 14:15 short iso', Date.UTC(2024, 1, 3, 14, 15)],
    ['-rw-r--r-- 1 duck staff 42 3 Feb 14:15 day first', Date.UTC(2024, 1, 3, 14, 15)],
    ['-rw-r--r-- 1 duck staff 42 3. Feb 2023 german', Date.UTC(2023, 1, 3)],
    ['-rw-r--r-- 1 duck staff 42 Mär  3  2023 german', Date.UTC(2023, 2, 3)],
    ['-rw-r--r-- 1 duck staff 42 févr. 3 14:15 french', Date.UTC(2024, 1, 3, 14, 15)],
    ['-rw-r--r-- 1 duck staff 42 Feb  3 14:15:16 2023 with seconds', Date.UTC(2023, 1, 3, 14, 15, 16)],
    ['-rw-r--r-- 1 duck staff 42 03.02.2023 14:15 dots', Date.UTC(2023, 1, 3, 14, 15)],
    ['-rw-r--r-- 1 duck staff 42  2月  3 14:15 japanese', Date.UTC(2024, 1, 3, 14, 15)],
    ['-rw-r--r-- 1 duck staff 42  2月 3日 2023年 chinese', Date.UTC(2023, 1, 3)],
  ])('parses the date of %s', (line, modified) => {
    expect(one(line)).toMatchObject({ type: 'file', attributes: { size: 42, modified, owner: 'duck', group: 'staff' } })
  })
  it('copes with missing, numeric and odd columns', () => {
    expect(one('-rw-r--r--   1 1000     100          512 Jan  5  2020 numeric')?.attributes).toMatchObject({ size: 512, owner: '1000', group: '100' })
    expect(one('-rw-r--r--   1 duck 512 Jan  5  2020 no group')?.attributes).toEqual({ size: 512, owner: 'duck', mode: 0o644, modified: Date.UTC(2020, 0, 5) })
    expect(one('-rw-r--r--   1 duck Domain Users 512 Jan  5  2020 blank')?.attributes).toMatchObject({ size: 512, owner: 'duck', group: 'Domain Users' })
    expect(one('-rw-r--r--   1 duck     staff12345678901 Jan  5  2020 joined')?.attributes.size).toBe(12345678901)
    const device = one('brw-rw----   1 root     disk       8,   1 Jan  5  2020 sda1')
    expect(device).toMatchObject({ name: 'sda1', type: 'file', attributes: { owner: 'root', group: 'disk' } })
    expect(device?.attributes.size).toBeUndefined()
    expect(one('drwxrwxr-x               folder        2 May 10  1996 network')).toMatchObject({ name: 'network', type: 'directory' })
  })
  it('does not take ownership columns for a date', () => {
    expect(one('-rw-r--r-- 1 user12 345 678 Jan  5  2020 x')?.attributes).toMatchObject({ size: 678, owner: 'user12', group: '345' })
  })
})

describe('time zones', () => {
  const time = (month: string, timezone: string) => one(`-rw-r--r-- 1 a b 1 ${month}  5 12:00 x`, '', { timezone })?.attributes.modified
  it('converts from the zone of the server including daylight saving time', () => {
    expect(time('Jan', 'Europe/Zurich')).toBe(Date.UTC(2024, 0, 5, 11))
    expect(time('Jun', 'Europe/Zurich')).toBe(Date.UTC(2024, 5, 5, 10))
    expect(time('Jun', 'America/New_York')).toBe(Date.UTC(2024, 5, 5, 16))
    expect(time('Jan', 'Asia/Kolkata')).toBe(Date.UTC(2024, 0, 5, 6, 30))
  })
  it('is exact around transitions', () => {
    const zone = createZone('Europe/Zurich')
    expect(zone.toEpoch(2024, 3, 31, 1, 59)).toBe(Date.UTC(2024, 2, 31, 0, 59))
    expect(zone.toEpoch(2024, 3, 31, 3, 0)).toBe(Date.UTC(2024, 2, 31, 1, 0))
    expect(zone.toEpoch(2024, 10, 27, 3, 0)).toBe(Date.UTC(2024, 9, 27, 2, 0))
  })
  it('assumes the local zone by default', () => {
    const parser = listParser('', { zone: createZone(), now, folder: '' })
    expect(parser('-rw-r--r-- 1 a b 1 Jan  5 12:00 x')?.attributes.modified).toBe(new Date(2024, 0, 5, 12).getTime())
  })
})

describe('Windows', () => {
  it('parses IIS listings', () => {
    expect(parse('Windows_NT', [
      '04-27-23  09:09PM       <DIR>          licensed',
      '07-18-23  12:16AM       <DIR>          spaces in name',
      '10-13-2023  12:45PM              9276813 big file.zip',
      '09-05-23  17:22                  1,589 readme.htm',
      '03-02-23  10:16AM       <JUNCTION>     data [D:\\data]',
      '03-02-23  10:16AM       <SYMLINK>      link.txt [C:\\target.txt]',
    ])).toEqual([
      { name: 'licensed', type: 'directory', attributes: { modified: Date.UTC(2023, 3, 27, 21, 9) } },
      { name: 'spaces in name', type: 'directory', attributes: { modified: Date.UTC(2023, 6, 18, 0, 16) } },
      { name: 'big file.zip', type: 'file', attributes: { size: 9276813, modified: Date.UTC(2023, 9, 13, 12, 45) } },
      { name: 'readme.htm', type: 'file', attributes: { size: 1589, modified: Date.UTC(2023, 8, 5, 17, 22) } },
      // Deleting the contents of a junction would delete the files of another folder.
      { name: 'data', type: 'symlink', linkTarget: 'D:\\data', attributes: { modified: Date.UTC(2023, 2, 2, 10, 16) } },
      { name: 'link.txt', type: 'symlink', linkTarget: 'C:\\target.txt', attributes: { modified: Date.UTC(2023, 2, 2, 10, 16) } },
    ])
  })
  it('takes every kind of reparse point for a link', () => {
    expect(one('03-02-23  10:16AM       <SYMLINKD>     docs [C:\\Documents]')).toMatchObject({ name: 'docs', type: 'symlink', linkTarget: 'C:\\Documents' })
    expect(one('03-02-23  10:16AM       <JUNCTION>     data -> D:\\data')).toMatchObject({ name: 'data', type: 'symlink', linkTarget: 'D:\\data' })
    expect(one('03-02-23  10:16AM       <JUNCTION>     data')).toEqual({ name: 'data', type: 'symlink', attributes: { modified: Date.UTC(2023, 2, 2, 10, 16) } })
  })
  it('parses other date orders', () => {
    expect(one('27.04.2023  09:09       <DIR>          german')?.attributes.modified).toBe(Date.UTC(2023, 3, 27, 9, 9))
    expect(one('2023-04-27  09:09       <DIR>          iso')?.attributes.modified).toBe(Date.UTC(2023, 3, 27, 9, 9))
    expect(one('27/04/2023  09:09       <DIR>          british')?.attributes.modified).toBe(Date.UTC(2023, 3, 27, 9, 9))
  })
  it('accepts UNIX style listings of Windows servers', () => {
    expect(names(parse('Windows_NT', ['drwxrwxrwx   1 owner    group               0 May 10 14:00 folder', '-rwxrwxrwx   1 owner    group            1024 May 10  2020 file.txt']))).toEqual(['folder/', 'file.txt'])
  })
  it('parses OS/2 listings', () => {
    expect(parse('OS/2', ['     0           DIR   05-12-97   16:44  PSFONTS', '  73098          A     04-06-97   15:15  ds0.internic.net'])).toEqual([
      { name: 'PSFONTS', type: 'directory', attributes: { modified: Date.UTC(1997, 4, 12, 16, 44) } },
      { name: 'ds0.internic.net', type: 'file', attributes: { size: 73098, modified: Date.UTC(1997, 3, 6, 15, 15) } },
    ])
  })
})

it('parses NetWare listings', () => {
  expect(parse('NETWARE Type: L8', [
    'total 0',
    'd [R----F--] supervisor            512       Jan 16 18:53    login',
    '- [RWCEAFMS] admin             214059       Oct 20  2003    cx.exe',
  ])).toEqual([
    null,
    { name: 'login', type: 'directory', attributes: { modified: Date.UTC(2024, 0, 16, 18, 53), owner: 'supervisor', readable: true, writable: false } },
    { name: 'cx.exe', type: 'file', attributes: { size: 214059, modified: Date.UTC(2003, 9, 20), owner: 'admin', readable: true, writable: true } },
  ])
})

// The number of blocks is no size in bytes: transfers would fail or resume at a wrong position.
it('parses VMS listings with wrapped lines and versions', () => {
  expect(parse('VMS OpenVMS V8.4', [
    'Directory DISK$USER:[SMITH]',
    '',
    'README.TXT;4                2/3    18-APR-2023 10:40:36.12  [GROUP,SMITH]  (RWED,RWED,RE,)',
    'README.TXT;3                2      17-APR-2023 10:40  [GROUP,SMITH]  (RWED,RWED,RE,)',
    'SRC.DIR;1                   1       5-MAR-1993 18:09  [SYSTEM]  (RWE,RWE,RE,E)',
    'A_VERY_LONG_FILE_NAME_THAT_NEEDS_ITS_OWN_LINE.DAT;1',
    '                          115/117  12-FEB-2022 08:00  [GROUP,SMITH]  (RWED,RWED,,)',
    'SECRET.TXT;1  %RMS-E-PRV, insufficient privilege or file protection violation',
    'Total of 5 files, 120/123 blocks.',
  ])).toEqual([
    null, undefined,
    { name: 'README.TXT', type: 'file', attributes: { modified: Date.UTC(2023, 3, 18, 10, 40, 36), owner: 'SMITH', group: 'GROUP', mode: 0o750 } },
    null,
    { name: 'SRC', type: 'directory', attributes: { modified: Date.UTC(1993, 2, 5, 18, 9), owner: 'SYSTEM', mode: 0o751 } },
    null,
    { name: 'A_VERY_LONG_FILE_NAME_THAT_NEEDS_ITS_OWN_LINE.DAT', type: 'file', attributes: { modified: Date.UTC(2022, 1, 12, 8), owner: 'SMITH', group: 'GROUP', mode: 0o700 } },
    { name: 'SECRET.TXT', type: 'file', attributes: {} },
    null,
  ])
})

describe('z/OS', () => {
  it('parses data sets', () => {
    expect(parse('MVS is the operating system of this server. FTP Server is running on z/OS.', [
      'Volume Unit    Referred Ext Used Recfm Lrecl BlkSz Dsorg Dsname',
      'WRKLB1 3390   2023/06/12  1   15  FB      80  6160  PO  SOURCE.COBOL',
      'WRKLB2 3390   **NONE**    1    1  VB     255 27998  PS  DATA.LOG',
      'Migrated                                                OLD.BACKUP',
      'Pseudo Directory                                        ETC',
      'Something unexpected',
    ])).toEqual([
      null,
      { name: 'SOURCE.COBOL', type: 'directory', attributes: { accessed: Date.UTC(2023, 5, 12) } },
      { name: 'DATA.LOG', type: 'file', attributes: {} },
      { name: 'OLD.BACKUP', type: 'file', attributes: {} },
      { name: 'ETC.', type: 'directory', attributes: {} },
      undefined,
    ])
  })
  it('parses members and load modules', () => {
    expect(parse('MVS', [
      ' Name     VV.MM   Created       Changed      Size  Init   Mod   Id',
      'PAYROLL   01.03 2022/09/12 2023/10/11 09:37    11    11     0 SMITH',
      'NOSTATS',
    ])).toEqual([
      null,
      { name: 'PAYROLL', type: 'file', attributes: { created: Date.UTC(2022, 8, 12), modified: Date.UTC(2023, 9, 11, 9, 37), owner: 'SMITH' } },
      { name: 'NOSTATS', type: 'file', attributes: {} },
    ])
    expect(parse('MVS', [
      ' Name      Size     TTR   Alias-of AC --------- Attributes --------- Amode Rmode',
      'EZAGCCTX 0001D8   001A03          00 FO             RN RU            31    ANY',
    ])).toEqual([null, { name: 'EZAGCCTX', type: 'file', attributes: {} }])
  })
  it('parses the UNIX file system', () => {
    expect(names(parse('MVS', ['total 16', 'drwxr-xr-x   2 SMITH    GRP         8192 Jan  5  2020 bin', '-rw-r--r--   1 SMITH    GRP           12 Jan  5  2020 a.txt']))).toEqual(['bin/', 'a.txt'])
  })
})

it('parses AS/400 listings', () => {
  expect(parse('OS/400 is the remote operating system.', [
    'QSYS            77824 02/23/00 15:09:55 *DIR       QOpenSys/',
    'PEP             36864 04/03/31 14:54:49 *FILE      SOURCE.FILE',
    'PEP                                     *MEM       SOURCE.FILE/MAIN.MBR',
    'QPGMR            1532 24/01/17 10:03:02 *STMF      notes.txt',
  ], { folder: 'PEP.LIB' })).toEqual([
    { name: 'QOpenSys', type: 'directory', attributes: { owner: 'QSYS', modified: Date.UTC(2000, 1, 23, 15, 9, 55) } },
    { name: 'SOURCE.FILE', type: 'directory', attributes: { owner: 'PEP', modified: Date.UTC(2004, 2, 31, 14, 54, 49) } },
    null,
    { name: 'notes.txt', type: 'file', attributes: { size: 1532, owner: 'QPGMR', modified: Date.UTC(2024, 0, 17, 10, 3, 2) } },
  ])
  expect(parse('OS/400', ['PEP                                     *MEM       SOURCE.FILE/MAIN.MBR'], { folder: 'SOURCE.FILE' })).toEqual([
    { name: 'MAIN.MBR', type: 'file', attributes: { owner: 'PEP' } },
  ])
})

it('parses EPLF listings', () => {
  expect(parse('', ['+i8388621.48594,m825718503,r,s280,\tdjb.html', '+i8388621.50690,m824255907,/,\t514', '+i1,m824255902,s612,up644,\ta b'])).toEqual([
    { name: 'djb.html', type: 'file', attributes: { size: 280, modified: 825718503000 } },
    { name: '514', type: 'directory', attributes: { modified: 824255907000 } },
    { name: 'a b', type: 'file', attributes: { size: 612, modified: 824255902000, mode: 0o644 } },
  ])
})

it('rejects other text', () => {
  expect(parse('', ['Directory not available', 'hello.txt', '150 Opening connection', 'ls: cannot access -a: No such file or directory'])).toEqual([undefined, undefined, undefined, undefined])
})

it('needs no more than linear time for hostile lines', () => {
  const n = 32_000
  const heads = ['-rw-r--r-- ', '-rw-r--r-- 1 a b ', '- [RWCEAFMS] a ', '04-27-23  09:09', '04-27-23  09:09PM ', 'A;1 ', 'QSYS 1 02/23/00 15:09:55 *DIR ', '0 ', '+', 'type=file;']
  const fillers = [' ', '1', 'a', ' 1', 'a ', '1 ', '1,', 'Jan 1 ', ';1', 'A ']
  const headers = ['', 'Volume Unit    Referred Ext Used Recfm Lrecl BlkSz Dsorg Dsname', ' Name     VV.MM   Created       Changed      Size  Init   Mod   Id', ' Name      Size     TTR   Alias-of']
  for (const header of headers) for (const head of [...heads, 'WRKLB1 3390 2023/06/12 ', 'MAIN 01.03 2022/09/12 2023/10/11 09:37 ', 'Migrated ']) for (const filler of fillers) {
    const line = head + filler.repeat(n / filler.length)
    const started = performance.now()
    parse('', [header, line + '!', line])
    parseFacts(line)
    expect(performance.now() - started, `${header.slice(0, 8)} ${head}${filler}`).toBeLessThan(500)
  }
}, 60_000)

describe('MLSx', () => {
  it('parses facts', () => {
    expect(parseFacts('type=file;size=1024990;modify=20230102030405.678;perm=r;UNIX.mode=0644;UNIX.owner=14;UNIX.ownername=ftp;UNIX.group=50; /tmp/cap 60.pl')).toEqual({
      name: 'cap 60.pl', type: 'file', self: false,
      attributes: { size: 1024990, modified: Date.UTC(2023, 0, 2, 3, 4, 5, 678), mode: 0o644, owner: 'ftp', group: '50', readable: true, writable: false },
    })
    expect(parseFacts('Type=dir;Modify=20230102030405;Perm=el; a; b=c;')).toMatchObject({ name: 'a; b=c;', type: 'directory', attributes: { readable: true, writable: false } })
    expect(parseFacts('type=cdir;modify=20230102030405; /tmp')).toMatchObject({ self: true, type: 'directory' })
    expect(parseFacts('type=OS.unix=slink:/target dir;unix.mode=0o777; link')).toMatchObject({ name: 'link', type: 'symlink', linkTarget: '/target dir' })
    expect(parseFacts('type=OS.unix=slink:/target;unix.mode=0o777; link')).toMatchObject({ name: 'link', type: 'symlink', linkTarget: '/target', attributes: { mode: 0o777 } })
    expect(parseFacts(' no facts')).toMatchObject({ name: 'no facts' })
    expect(parseFacts('drwxr-xr-x 2 a b 4096 Jan 5 2020 x')).toBeUndefined()
  })
  it('converts timestamps', () => {
    expect(parseTimestamp('20240229123456')).toBe(Date.UTC(2024, 1, 29, 12, 34, 56))
    expect(parseTimestamp('191000229123456')).toBe(Date.UTC(2000, 1, 29, 12, 34, 56))
    expect(parseTimestamp('20230229123456')).toBeUndefined()
    expect(formatTimestamp(Date.UTC(2024, 1, 29, 12, 34, 56, 789))).toBe('20240229123456')
  })
})
