import { fullYear, isDate, monthOf } from './time.ts'
import { attributes } from './types.ts'
import type { LineParser, ListEntry, ParseContext } from './types.ts'

const VMS = /^(\S+;\d+)\s+\d+(?:\/\d+)?\s+(\d{1,2})-([A-Za-z]{3})-(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?\s*(?:\[([^\]]*)\])?\s*(?:\(([^)]*)\))?\s*$/

/**
 * OpenVMS. Long names push the details to the next line. Only the newest version of a file is reported, without version
 * number. The size in blocks is left out, since only the exact number of bytes can be compared with a transferred file.
 */
export function vmsParser({ zone }: ParseContext): LineParser {
  let pending = ''
  const seen = new Set<string>()
  const entry = (name: string, attributes: ListEntry['attributes']): ListEntry | null => {
    const folder = /\.DIR;\d+$/i.test(name)
    const plain = name.replace(folder ? /\.DIR;\d+$/i : /\.?;\d+$/, '')
    if (seen.has(name.replace(/;\d+$/, ''))) return null
    seen.add(name.replace(/;\d+$/, ''))
    return { name: plain, type: folder ? 'directory' : 'file', attributes }
  }
  return line => {
    if (/^\S+;\d+$/.test(line.trim())) { pending = line.trim(); return null }
    const text = pending && /^\s/.test(line) ? pending + line : line
    pending = ''
    const m = VMS.exec(text)
    if (!m) {
      const failed = /^(\S+;\d+)\s+%\S+-\S-/.exec(text)
      if (failed) return entry(failed[1]!, {})
      return /^(Directory\s+\S*\[|(Grand )?Total of \d+ )/i.test(line) ? null : undefined
    }
    const [, name = '', day, monthName = '', year, hour, minute, second = '0', account, protection] = m
    const month = monthOf(monthName)
    const [group, owner] = account?.includes(',') ? account.split(',') : [undefined, account]
    return entry(name, attributes({
      modified: month ? zone.toEpoch(Number(year), month, Number(day), Number(hour), Number(minute), Number(second)) : undefined,
      owner: owner?.trim() || undefined, group: group?.trim(), mode: protection === undefined ? undefined : vmsMode(protection),
    }))
  }
}

/** `RWED,RWED,RE,` for system, owner, group and world. */
function vmsMode(protection: string): number {
  return protection.split(',').slice(1, 4).reduce((mode, p, i) => mode
    | ((p.includes('R') ? 4 : 0) | (p.includes('W') ? 2 : 0) | (p.includes('E') ? 1 : 0)) << (6 - 3 * i), 0)
}

const DATASET = /^\S+\s+\S+\s+(\d{4}\/\d{2}\/\d{2}|\*\*NONE\*\*)\s.*?\s(PS|PO|PDSE|DA|VS|IS|PS-E|PS-L|PO-E)\s+([^\s']+)$/
const MEMBER = /^\s*([A-Z0-9$#@]{1,8})(?:\s+\d\d\.\d\d\s+(\d{4}\/\d\d\/\d\d)\s+(\d{4}\/\d\d\/\d\d)\s+(\d\d:\d\d)(?::\d\d)?\s.*\s(\S+))?\s*$/
const LOAD_MODULE = /^\s*([A-Z0-9$#@]{1,8})\s+[0-9A-F]{6,8}\s+[0-9A-F]{6}\b/

/** z/OS (MVS): data sets, members of partitioned data sets and load modules. The header line tells them apart. */
export function mvsParser({ zone }: ParseContext): LineParser {
  let format: 'datasets' | 'members' | 'modules' | undefined
  const date = (day?: string, time = '00:00') => {
    const [y = 0, mo = 0, d = 0] = day?.split('/').map(Number) ?? []
    const [h, mi] = time.split(':').map(Number)
    return isDate(y, mo, d) ? zone.toEpoch(y, mo, d, h, mi) : undefined
  }
  return line => {
    if (/^Volume\s+Unit\s+.*Dsname/i.test(line)) { format = 'datasets'; return null }
    if (/^\s*Name\s+VV\.MM\s/i.test(line)) { format = 'members'; return null }
    if (/^\s*Name\s+Size\s+TTR\s/i.test(line)) { format = 'modules'; return null }
    if (!format) return undefined
    if (format === 'datasets') {
      const m = DATASET.exec(line)
      if (m) return { name: m[3]!, type: m[2]!.startsWith('P') && !m[2]!.startsWith('PS') ? 'directory' : 'file', attributes: attributes({ accessed: date(m[1]) }) }
      const migrated = /^(?:Migrated|MIGRAT\S*|ARCIVE.*Device)\s+(?:\S+\s+)*?([^\s']+)$/i.exec(line)
      if (migrated) return { name: migrated[1]!, type: 'file', attributes: {} }
      // Stands for all data sets with this prefix (SITE DIRECTORYMODE). The period keeps it apart from a partitioned data set.
      const prefix = /^Pseudo Directory\s+([^\s']+)$/i.exec(line)
      return prefix ? { name: prefix[1]!.replace(/\.?$/, '.'), type: 'directory', attributes: {} } : undefined
    }
    const m = (format === 'members' ? MEMBER : LOAD_MODULE).exec(line)
    if (!m) return undefined
    // The size of a module is not the number of bytes that are transferred.
    if (format === 'modules') return { name: m[1]!, type: 'file', attributes: {} }
    return { name: m[1]!, type: 'file', attributes: attributes({ created: date(m[2]), modified: date(m[3], m[4]), owner: m[5] }) }
  }
}

const AS400 = /^(\S+)\s+(?:(\d+)\s+)?(?:(\d{1,4})[/.-](\d{1,2})[/.-](\d{1,4})\s+(\d{1,2}):(\d{2}):(\d{2})\s+)?(\*[A-Z0-9]+)\s+(\S.*)$/s
/** Database files and libraries contain other objects. */
const AS400_FOLDERS = new Set(['*DIR', '*DDIR', '*LIB', '*FLR', '*FILE'])

/** IBM i (OS/400): `QSYS            77824 02/23/00 15:09:55 *DIR       QOpenSys/`. */
export function as400Parser({ zone, folder }: ParseContext): LineParser {
  return line => {
    const m = AS400.exec(line)
    if (!m) return undefined
    const [, owner, size, a = '', b = '', c = '', hour, minute, second, kind = '', path = ''] = m
    // Listings of a library also show the members of its files as `FILE.FILE/MEMBER.MBR`.
    const parts = path.trimEnd().replace(/\/$/, '').split('/')
    const name = parts.pop()!
    if (parts.length && parts.at(-1)!.toUpperCase() !== folder.toUpperCase()) return null
    const type = AS400_FOLDERS.has(kind) || path.trimEnd().endsWith('/') ? 'directory' : kind === '*SYMLNK' ? 'symlink' : 'file'
    // The order depends on the job; year first is the default of the IFS listing.
    const [year, month, day] = [[a, b, c], [c, a, b], [c, b, a]].map(o => [o[0] ? fullYear(o[0]) : 0, Number(o[1]), Number(o[2])] as const).find(o => isDate(...o)) ?? [0, 0, 0]
    return {
      name, type, attributes: attributes({
        size: type === 'file' && size !== undefined ? Number(size) : undefined, owner,
        modified: month ? zone.toEpoch(year, month, day, Number(hour), Number(minute), Number(second)) : undefined,
      }),
    }
  }
}
