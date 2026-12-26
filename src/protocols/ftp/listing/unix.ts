import type { ItemType } from '../../../core/contracts/index.ts'
import { fullYear, isDate, monthOf, recent, UTC } from './time.ts'
import { attributes } from './types.ts'
import type { LineParser, ParseContext } from './types.ts'

const TIME = '\\d{1,2}:\\d{2}(?::\\d{2})?'
const SECONDS = '\\d{1,2}:\\d{2}:\\d{2}'
const MONTH = '[^\\d\\s]{3,5}'
/** Whatever may follow a date is only taken for a part of it in formats that always have it, since names like `2019 Budget.xlsx` are common. */
export const DATE = [
  `${MONTH}\\s+\\d{1,2},?\\s+(?:${SECONDS}\\s+\\d{4}(?=\\s)|${TIME}|\\d{4})`, // Jan  5 12:30 | Jan  5  2019 | Jan  5 12:30:11 2019
  `\\d{1,2}\\.?\\s+${MONTH}\\s+(?:${TIME}|\\d{4})`, // 5 Jan 12:30 | 5. Jan 2019
  `\\d{4}[-/.]\\d{1,2}[-/.]\\d{1,2}(?:\\s+${SECONDS}(?:\\.\\d+)?\\s+[-+]\\d{4}|\\s+${TIME}(?:\\.\\d+)?|\\s(?=\\s))?`, // 2019-01-05 12:30:11.000000000 +0100 | 2019-01-05 12:30 | 2019-01-05
  `\\d{1,2}-\\d{1,2}\\s+${TIME}`, // 01-05 12:30
  `\\d{1,2}[./]\\d{1,2}[./]\\d{2,4}\\s+${TIME}`, // 05.01.2019 12:30
  `\\d{1,2}月\\s*\\d{1,2}日?\\s+(?:${TIME}|\\d{4}年?)`, // 1月 5日 12:30
].join('|')

/** Parses any of the date formats above; undefined when it is not a valid date. */
export function parseDate(text: string, { zone, now }: ParseContext): number | undefined {
  const [, h = '0', mi = '0', s = '0'] = /(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(text) ?? []
  const time = [Number(h), Number(mi), Number(s)] as const
  const at = (year: number, month: number, day: number) => isDate(year, month, day) ? zone.toEpoch(year, month, day, ...time) : undefined
  let m = /^(\d{4})\D(\d{1,2})\D(\d{1,2})/.exec(text)
  if (m) {
    const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])]
    const offset = /([-+])(\d{2})(\d{2})$/.exec(text)
    if (!offset || !text.includes(':')) return at(year, month, day)
    if (!isDate(year, month, day)) return undefined
    return UTC.toEpoch(year, month, day, ...time) - Number(offset[1] + '1') * (Number(offset[2]) * 60 + Number(offset[3])) * 60_000
  }
  m = /^(\d{1,2})([./])(\d{1,2})[./](\d{2,4})/.exec(text)
  if (m) {
    // 05.01.2019 is the fifth of January; 01/05/2019 as well, unless the numbers rule it out.
    const [a, b, year] = [Number(m[1]), Number(m[3]), fullYear(m[4]!)]
    return m[2] === '.' || a > 12 ? at(year, b, a) : at(year, a, b)
  }
  m = /^(\d{1,2})-(\d{1,2})/.exec(text)
  if (m) return recent(zone, now, Number(m[1]), Number(m[2]), ...time)
  const [a = '', b = '', ...rest] = text.replace(/月\s*/, '月 ').split(/\s+/)
  const dayFirst = /^\d+\.?$/.test(a)
  const [name, day] = dayFirst ? [b, parseInt(a)] : [a, parseInt(b)]
  const month = name.endsWith('月') ? parseInt(name) : monthOf(name)
  if (month === undefined) return undefined
  const year = /^\d{4}/.exec(rest.at(-1) ?? '')?.[0]
  return year ? at(Number(year), month, day) : recent(zone, now, month, day, ...time)
}

const HEAD = /^([-a-zA-Z])([-rwxXsStTlL]{9})[.+@]?(?:\s*\d+(?=\s))?/
/** Device numbers or size, and the date. Exactly one blank separates it from the name, further ones belong to the name. Searching for it takes linear time. */
const DETAILS = new RegExp(`(?<!\\d)(\\d+,\\s*)?(\\d+)\\s+(${DATE})(?:\\s|$)`, 'u')
const NOISE = /^(total|gesamt|insgesamt|totale|итого|总用量|合計)\s+\d/i

/** `ls -l` in its many variations. */
export function unixParser(context: ParseContext): LineParser {
  return line => {
    const head = HEAD.exec(line)
    if (!head) return NOISE.test(line) ? null : undefined
    const [columns, kind = '-', permissions = ''] = head
    let from = columns.length
    let m = DETAILS.exec(line.slice(from))
    // What looks like the number of links may be the size.
    if (!m) m = DETAILS.exec(line.slice(from = 10))
    if (!m) return undefined
    const [details, device, size = '', date = ''] = m
    const accounts = line.slice(from, from + m.index)
    const rest = line.slice(from + m.index + details.length)
    const type: ItemType = kind === 'd' ? 'directory' : kind === 'l' ? 'symlink' : 'file'
    // The group may contain blanks (`Domain Users`), and some servers leave it out.
    const [owner, ...group] = accounts.split(/\s+/).filter(Boolean)
    const arrow = type === 'symlink' ? rest.indexOf(' -> ') : -1
    return {
      name: arrow < 0 ? rest : rest.slice(0, arrow), type, ...(arrow >= 0 && { linkTarget: rest.slice(arrow + 4) }),
      attributes: attributes({
        size: type === 'file' && !device ? Number(size) : undefined, modified: parseDate(date, context),
        mode: parseMode(permissions), owner, group: group.join(' ') || undefined,
      }),
    }
  }
}

/** `rwsr-x--T` to mode bits. */
export function parseMode(p: string): number {
  let mode = 0
  for (let i = 0; i < 9; i++) if (/[rwxXst]/.test(p.charAt(i))) mode |= 0o400 >> i
  if (/s/i.test(p.charAt(2))) mode |= 0o4000
  if (/[sl]/i.test(p.charAt(5))) mode |= 0o2000
  if (/t/i.test(p.charAt(8))) mode |= 0o1000
  return mode
}
