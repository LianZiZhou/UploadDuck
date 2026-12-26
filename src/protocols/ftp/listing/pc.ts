import { fullYear, isDate } from './time.ts'
import { DATE, parseDate } from './unix.ts'
import { attributes } from './types.ts'
import type { LineParser, ParseContext } from './types.ts'

/** Dates of DOS-like listings are month first unless the numbers rule that out. */
function pcDate({ zone }: ParseContext, a: string, separator: string, b: string, c: string, hour: string, minute: string, half?: string): number | undefined {
  const [first, second, last] = [Number(a), Number(b), Number(c)]
  const [year, month, day] = a.length === 4 ? [first, second, last]
    : separator === '.' || first > 12 ? [fullYear(c), second, first] : [fullYear(c), first, second]
  if (!isDate(year, month, day)) return undefined
  const h = half ? Number(hour) % 12 + (/^p/i.test(half) ? 12 : 0) : Number(hour)
  return zone.toEpoch(year, month, day, h, Number(minute))
}

const DOS = /^(\d{1,4})([-./])(\d{1,2})[-./](\d{1,4})\s+(\d{1,2}):(\d{2})(?::\d{2})?(?:\s?([AaPp][Mm]?))?\s+(?:<(DIR|JUNCTION|SYMLINKD?)>(?:\s{10}|\s+)|([\d,.]+)\s)(.+)$/s

/** `name [target]` or `name -> target`. */
function splitLink(text: string): { name: string; linkTarget?: string } {
  const bracket = text.endsWith(']') ? text.indexOf(' [') : -1
  if (bracket > 0) return { name: text.slice(0, bracket), linkTarget: text.slice(bracket + 2, -1) }
  const arrow = text.indexOf(' -> ')
  return arrow > 0 ? { name: text.slice(0, arrow), linkTarget: text.slice(arrow + 4) } : { name: text }
}

/** Windows and IIS: `04-27-24  09:09PM       <DIR>          name`. */
export function dosParser(context: ParseContext): LineParser {
  return line => {
    const m = DOS.exec(line)
    if (!m) return undefined
    const [, a = '', separator = '', b = '', c = '', hour = '', minute = '', half, kind, size = '', rest = ''] = m
    // Junctions are links as well: nobody must delete the contents of their targets.
    const link = kind !== undefined && kind !== 'DIR'
    return {
      ...(link ? splitLink(rest) : { name: rest }), type: !kind ? 'file' : link ? 'symlink' : 'directory',
      attributes: attributes({ size: kind ? undefined : Number(size.replace(/[,.]/g, '')), modified: pcDate(context, a, separator, b, c, hour, minute, half) }),
    }
  }
}

const OS2 = /^\s*(\d+)\s+((?:[A-Z]+\s+)*?)(DIR\s+)?(\d{1,2})-(\d{1,2})-(\d{2,4})\s+(\d{1,2}):(\d{2})\s+(.+)$/s

/** OS/2: `     0           DIR   05-12-97   16:44  PSFONTS`. */
export function os2Parser(context: ParseContext): LineParser {
  return line => {
    const m = OS2.exec(line)
    if (!m) return undefined
    const [, size, , folder, month = '', day = '', year = '', hour = '', minute = '', name = ''] = m
    return { name, type: folder ? 'directory' : 'file', attributes: attributes({ size: folder ? undefined : Number(size), modified: pcDate(context, month, '-', day, year, hour, minute) }) }
  }
}

const NETWARE = new RegExp(`^([-d])\\s*\\[([-A-Z]{8,10})\\]\\s+(?:\\d+\\s+)?(\\S+)\\s+(\\d+)\\s+(${DATE})\\s(.+)$`, 'us')

/** Novell NetWare: `d [R----F--] supervisor            512       Jan 16 18:53    login`. */
export function netwareParser(context: ParseContext): LineParser {
  return line => {
    const m = NETWARE.exec(line)
    if (!m) return /^total \d+$/.test(line) ? null : undefined
    const [, kind, rights = '', owner, size, date = '', name = ''] = m
    const folder = kind === 'd'
    return {
      name: name.trimStart(), type: folder ? 'directory' : 'file',
      attributes: attributes({ size: folder ? undefined : Number(size), modified: parseDate(date, context), owner, readable: rights.includes('R'), writable: rights.includes('W') }),
    }
  }
}

/** EPLF (publicfile, anonftpd): `+i8388621.29609,m824255902,/,\tdev`. */
export function eplfParser(): LineParser {
  return line => {
    const m = /^\+([^\t]*)\t(.+)$/s.exec(line)
    if (!m) return undefined
    const facts = m[1]!.split(',')
    const fact = (key: string) => facts.find(f => f.startsWith(key))?.slice(key.length)
    const [size, modified, mode] = [fact('s'), fact('m'), fact('up')]
    return {
      name: m[2]!, type: facts.includes('/') ? 'directory' : 'file',
      attributes: attributes({ size: size ? Number(size) : undefined, modified: modified ? Number(modified) * 1000 : undefined, mode: mode ? parseInt(mode, 8) : undefined }),
    }
  }
}
