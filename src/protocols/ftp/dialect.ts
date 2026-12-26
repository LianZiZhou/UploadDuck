import { normalizePath } from '../../core/util/paths.ts'

/**
 * Path syntax of the server. Paths of the application are always `/`-separated:
 * `dos`  `C:\Data\x`                -> `/C:/Data/x`
 * `vms`  `DISK:[A.B]X.TXT`          -> `/DISK:/A/B/X.TXT`
 * `mvs`  `'USER.SRC(MEMBER)'`       -> `/'USER.'/SRC/MEMBER`, everything else on the server is a UNIX path
 */
export type Dialect = 'unix' | 'dos' | 'vms' | 'mvs'

/** Interprets the working directory reported by PWD. */
export function fromNative(directory: string): { dialect: Dialect; path: string } {
  const vms = /^([^:[\]]+:)?\[([^\]]*)\]$/.exec(directory)
  if (vms) return { dialect: 'vms', path: normalizePath([vms[1] ?? '', ...vms[2]!.split('.').filter(p => p !== '000000')].join('/')) }
  if (/^'.+'$/.test(directory)) return { dialect: 'mvs', path: '/' + directory }
  if (/^[A-Za-z]:([\\/]|$)/.test(directory)) return { dialect: 'dos', path: normalizePath(directory.replaceAll('\\', '/')) }
  return { dialect: 'unix', path: normalizePath(directory) }
}

export function toNative(dialect: Dialect, path: string, folder: boolean): string {
  const parts = path.split('/').filter(Boolean)
  const first = parts[0] ?? ''
  if (dialect === 'dos' && /^[A-Za-z]:$/.test(first)) return parts.length === 1 ? first + '\\' : parts.join('\\')
  if (dialect === 'mvs' && first.startsWith("'")) {
    let dataset = first.slice(1, -1)
    const names = parts.slice(1)
    while (dataset.endsWith('.') && names.length) dataset += names.shift()
    return `'${dataset}${names.length ? `(${names.join('.')})` : ''}'`
  }
  if (dialect === 'vms' && parts.length) {
    const device = first.endsWith(':') ? parts.shift()! : ''
    const file = folder ? '' : parts.pop() ?? ''
    return `${device}[${parts.join('.') || '000000'}]${file}`
  }
  return path
}

/** `257 "/a ""quoted"" folder" is the current directory` */
export function parsePwd(text: string): string {
  const quoted = /"((?:[^"]|"")*)"/.exec(text)
  return quoted ? quoted[1]!.replaceAll('""', '"') : text.trim().split(/\s+/)[0] ?? ''
}
