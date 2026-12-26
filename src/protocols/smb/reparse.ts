import { BackendError } from '../../core/errors.ts'
import { slice } from './wire.ts'

/** Kinds of reparse points that are links ([MS-FSCC] 2.1.2.1). Others, such as cloud or DFS placeholders, act like ordinary files. */
const ReparseTag = { MOUNT_POINT: 0xa0000003, SYMLINK: 0xa000000c, WSL_SYMLINK: 0xa000001d } as const
/** The folder is a DFS link: its contents are on another share. */
export const DFS_LINK = 0x8000000a
export const isLink = (tag: number): boolean => (Object.values(ReparseTag) as number[]).includes(tag)
const RELATIVE = 1

/** Link target for display from the answer to FSCTL_GET_REPARSE_POINT; undefined for other kinds of reparse points. */
export function parseReparsePoint(data: Buffer): { tag: number; target?: string } {
  const tag = data.readUInt32LE(0)
  if (tag === ReparseTag.WSL_SYMLINK) return { tag, target: slice(data, 12, data.readUInt16LE(4) - 4).toString('utf8') }
  if (tag !== ReparseTag.SYMLINK && tag !== ReparseTag.MOUNT_POINT) return { tag }
  const strings = tag === ReparseTag.SYMLINK ? 20 : 16
  const text = (at: number) => slice(data, strings + data.readUInt16LE(at), data.readUInt16LE(at + 2)).toString('utf16le')
  const target = text(12) || text(8).replace(/^\\\?\?\\/, '')
  const relative = tag === ReparseTag.SYMLINK && (data.readUInt32LE(16) & RELATIVE) !== 0
  return { tag, target: relative ? target.replaceAll('\\', '/') : target }
}

/**
 * New location of a file whose path crosses a symbolic link, from the error data of STATUS_STOPPED_ON_SYMLINK.
 * `unc` is server, share and the names below.
 */
export function followLink(unc: string[], error: Buffer): string[] {
  const [server, share, ...names] = unc as [string, string, ...string[]]
  const path = names.join('\\')
  const substitute = slice(error, 28 + error.readUInt16LE(16), error.readUInt16LE(18)).toString('utf16le')
  // The part of the path behind the link, with its leading separator.
  const rest = path.slice(path.length - error.readUInt16LE(14) / 2).split('\\').filter(Boolean)
  const remote = /^\\(?:\?\?\\UNC|)\\([^\\]+)\\([^\\]+)(.*)$/i.exec(substitute)
  if (remote) return [remote[1]!, remote[2]!, ...remote[3]!.split('\\').filter(Boolean), ...rest]
  if (!(error.readUInt32LE(24) & RELATIVE)) throw new BackendError('not-found', 'The link points to a folder outside of the share')
  const out = substitute.startsWith('\\') ? [] : names.slice(0, names.length - rest.length - 1)
  for (const part of substitute.split('\\')) {
    if (part === '' || part === '.') continue
    if (part !== '..') out.push(part)
    else if (out.pop() === undefined) throw new BackendError('not-found', 'The link points to a folder outside of the share')
  }
  return [server, share, ...out, ...rest]
}
