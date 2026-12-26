import { BackendError } from '../../core/errors.ts'

/**
 * SMB forbids control characters and `" * : < > ? \ |` in names, and names cannot end with a space or period.
 * Servers and clients on macOS and Linux replace them by these private Unicode characters (Services for Macintosh).
 */
const FORBIDDEN = '"*:<>?\\|'
const REPLACEMENTS = '\uf020\uf021\uf022\uf023\uf024\uf025\uf026\uf027'
const SPACE = '\uf028'
const PERIOD = '\uf029'

/** Whether a name from the server is the name of one entry and not a path. */
export const isEntryName = (name: string): boolean => name !== '' && name !== '.' && name !== '..' && !/[\\/\0]/.test(name)

/** One path segment as it is sent to the server. */
export function toWire(name: string, map: boolean): string {
  // Without replacement a colon would address a hidden stream of another file.
  if (name === '' || name === '.' || name === '..' || name.includes('\0') || !map && /[\\:]/.test(name)) throw new BackendError('invalid-filename', `Invalid file name ${JSON.stringify(name)}`)
  if (!map) return name
  return name
    .replace(/[\u0001-\u001f]/g, c => String.fromCharCode(0xf000 + c.charCodeAt(0)))
    .replace(/["*:<>?\\|]/g, c => REPLACEMENTS[FORBIDDEN.indexOf(c)]!)
    .replace(/[ .]$/, c => c === ' ' ? SPACE : PERIOD)
}

/** Reverses `toWire`. Spaces and periods are only replaced at the end; elsewhere the name would become that of another file. */
export function fromWire(name: string, map: boolean): string {
  if (!map) return name
  const out = name.replace(/[\uf001-\uf01f\uf020-\uf027]|[\uf028\uf029]$/g, c => {
    const code = c.charCodeAt(0)
    return code < 0xf020 ? String.fromCharCode(code - 0xf000) : c === SPACE ? ' ' : c === PERIOD ? '.' : FORBIDDEN[code - 0xf020]!
  })
  return out === '.' || out === '..' ? name : out
}
