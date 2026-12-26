import type { ItemType } from '../../../core/contracts/index.ts'
import { parseTimestamp } from './time.ts'
import { attributes } from './types.ts'
import type { ListEntry } from './types.ts'

/** Facts worth asking for with `OPTS MLST`. */
export const WANTED_FACTS = ['type', 'size', 'modify', 'create', 'perm', 'unix.mode', 'unix.owner', 'unix.group', 'unix.uid', 'unix.gid', 'unix.ownername', 'unix.groupname']

/** One line of MLSD or MLST (RFC 3659). `self` marks the entries for the listed folder and its parent. Undefined when it is not in this format. */
export function parseFacts(line: string): (ListEntry & { self: boolean }) | undefined {
  // Facts end with a semicolon. Link targets among them may contain blanks.
  const blank = line.startsWith(' ') ? 0 : line.indexOf('; ') + 1
  const head = line.slice(0, blank)
  if (!line.startsWith(' ') && !/^([^=;]+=[^;]*;)+$/.test(head)) return undefined
  const facts = new Map(head.split(';').filter(Boolean).map(f => {
    const at = f.indexOf('=')
    return [f.slice(0, at).toLowerCase(), f.slice(at + 1)] as const
  }))
  const kind = facts.get('type') ?? 'file'
  const link = /^OS\.unix=s(?:ym)?link(?::(.*))?$/i.exec(kind)
  const folder = /^[cp]?dir$/i.test(kind)
  const type: ItemType = link ? 'symlink' : folder ? 'directory' : 'file'
  const path = line.slice(blank + 1)
  const mode = /^(?:0o)?([0-7]+)$/.exec(facts.get('unix.mode') ?? '')?.[1]
  const size = facts.get('size')
  const perm = facts.get('perm')?.toLowerCase()
  return {
    name: path.slice(path.lastIndexOf('/') + 1), type, self: /^[cp]dir$/i.test(kind), ...(link?.[1] && { linkTarget: link[1] }),
    attributes: attributes({
      size: type === 'file' && size && /^\d+$/.test(size) ? Number(size) : undefined,
      modified: parseTimestamp(facts.get('modify') ?? ''), created: parseTimestamp(facts.get('create') ?? ''),
      mode: mode ? parseInt(mode, 8) & 0o7777 : undefined,
      owner: facts.get('unix.ownername') ?? facts.get('unix.owner') ?? facts.get('unix.uid'),
      group: facts.get('unix.groupname') ?? facts.get('unix.group') ?? facts.get('unix.gid'),
      readable: perm === undefined || link ? undefined : folder ? /[el]/.test(perm) : perm.includes('r'),
      writable: perm === undefined || link ? undefined : folder ? /[cm]/.test(perm) : /[aw]/.test(perm),
    }),
  }
}
