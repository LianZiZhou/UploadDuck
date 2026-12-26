/** Converts wall clock times of the server to epoch milliseconds. */
export interface Zone { toEpoch(year: number, month: number, day: number, hour?: number, minute?: number, second?: number): number }

export const UTC: Zone = { toEpoch: (y, mo, d, h = 0, mi = 0, s = 0) => Date.UTC(y, mo - 1, d, h, mi, s) }
const LOCAL: Zone = { toEpoch: (y, mo, d, h = 0, mi = 0, s = 0) => new Date(y, mo - 1, d, h, mi, s).getTime() }
const QUARTER = 15 * 60_000

/** Without a time zone the server is assumed to use the local one. Months count from 1. */
export function createZone(timezone?: string): Zone {
  if (!timezone) return LOCAL
  let format: Intl.DateTimeFormat
  try {
    format = new Intl.DateTimeFormat('en-US', { timeZone: timezone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
  } catch {
    return LOCAL
  }
  // Formatting is slow and offsets only change at quarter hours.
  const offsets = new Map<number, number>()
  const offsetAt = (epoch: number): number => {
    const slot = Math.floor(epoch / QUARTER)
    let offset = offsets.get(slot)
    if (offset === undefined) {
      const part = Object.fromEntries(format.formatToParts(slot * QUARTER).map(p => [p.type, Number(p.value)]))
      offset = Date.UTC(part.year!, part.month! - 1, part.day!, part.hour!, part.minute!, part.second!) - slot * QUARTER
      offsets.set(slot, offset)
    }
    return offset
  }
  return {
    toEpoch(...time) {
      const wall = UTC.toEpoch(...time)
      const guess = wall - offsetAt(wall)
      return wall - offsetAt(guess)
    },
  }
}

const MONTHS = new Map([
  'jan janv gen ene янв', 'feb févr fév fev фев', 'mar märz mär mrz mars maa mrt мар', 'apr avr avri abr апр', 'may mai mag maj mei maio май мая', 'jun juin giu июн',
  'jul juil lug июл', 'aug août aoû ago авг', 'sep sept set сен', 'oct okt ott out окт', 'nov ноя', 'dec dez déc dic дек',
].flatMap((names, i) => names.split(' ').map(n => [n, i + 1] as const)))

/** Month from 1, for the abbreviations of common languages. */
export function monthOf(name: string): number | undefined {
  const key = name.toLowerCase().replace(/\.$/, '')
  return MONTHS.get(key) ?? MONTHS.get(key.slice(0, 3))
}

/** Two-digit years up to 69 belong to this century. */
export function fullYear(year: string): number {
  const n = Number(year)
  return year.length > 2 ? n : n < 70 ? 2000 + n : 1900 + n
}

export function isDate(year: number, month: number, day: number): boolean {
  return month >= 1 && month <= 12 && day >= 1 && day <= new Date(Date.UTC(year, month, 0)).getUTCDate()
}

/** Listings omit the year of recent files: takes the latest year that does not put the date into the future, with a day of tolerance for clock skew. */
export function recent(zone: Zone, now: number, month: number, day: number, hour: number, minute: number, second = 0): number | undefined {
  const latest = new Date(now).getUTCFullYear() + 1
  for (let year = latest; year > latest - 9; year--) {
    if (!isDate(year, month, day)) continue
    const epoch = zone.toEpoch(year, month, day, hour, minute, second)
    if (epoch <= now + 86_400_000) return epoch
  }
  return undefined
}

/** `20240229123456[.789]` in UTC, used by MDTM and MLSx (RFC 3659). */
export function parseTimestamp(value: string): number | undefined {
  // `19100...` was written by servers with a year 2000 bug.
  const m = /^(\d{4}|19\d{3})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(?:\.(\d+))?$/.exec(value.trim())
  if (!m) return undefined
  const year = m[1]!.length === 5 ? 1900 + Number(m[1]!.slice(2)) : Number(m[1])
  if (!isDate(year, Number(m[2]), Number(m[3]))) return undefined
  return Date.UTC(year, Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]), m[7] ? Math.floor(Number(`0.${m[7]}`) * 1000) : 0)
}

export function formatTimestamp(epoch: number): string {
  return new Date(epoch).toISOString().replace(/\..*$/, '').replace(/\D/g, '')
}
