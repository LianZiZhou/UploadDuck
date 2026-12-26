import type { Quota } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { encodePath, normalizePath } from '../../core/util/paths.ts'
import { parseHref } from '../webdav/href.ts'
import type { DavHttp } from './dav.ts'

interface Drive {
  id?: string
  name?: string
  driveType?: string
  quota?: { used?: number; remaining?: number; total?: number }
  root?: { webDavUrl?: string }
}
interface DriveList { value?: Drive[]; '@odata.nextLink'?: string }

export interface Space {
  id: string
  name: string
  /** Decoded URL path of the DAV root. */
  root: string
  quota?: Quota
}
/** Storage spaces of the account as shown in the root folder. */
export interface Spaces { personal?: Space; shares?: Space; projects: Space[] }

export const PERSONAL = 'Personal'
export const PROJECTS = 'Spaces'
export const SHARES = 'Shares'

/** Lists the spaces with the LibreGraph API of Infinite Scale and OpenCloud. */
export async function loadSpaces(http: DavHttp, base: string, signal?: AbortSignal): Promise<Spaces> {
  const drives: Drive[] = []
  let url: string | undefined = `${encodePath(base)}/graph/v1.0/me/drives`
  for (let pages = 0; url; pages++) {
    if (pages === 1000) throw new BackendError('interoperability', 'The server sent an endless list of storage spaces')
    const page: DriveList = await (await http.request({ url, headers: { accept: 'application/json' }, ...(signal && { signal }) })).json<DriveList>()
    drives.push(...page.value ?? [])
    url = page['@odata.nextLink']
  }
  const of = (type: string) => drives.filter(d => d.driveType === type).flatMap(d => toSpace(d) ?? [])
  // Names are the only way to address a project space here, so later ones with the same name are left out.
  const projects = new Map<string, Space>()
  for (const space of of('project').sort((a, b) => a.id < b.id ? -1 : 1)) if (!projects.has(space.name)) projects.set(space.name, space)
  const personal = of('personal')[0]
  const shares = of('virtual')[0]
  return { ...(personal && { personal }), ...(shares && { shares }), projects: [...projects.values()] }
}

function toSpace(drive: Drive): Space | undefined {
  const { id, name, quota } = drive
  if (!id || !name || /\/|^\.{1,2}$/.test(name)) return undefined
  // The advertised URL names the public host; only its path is used so that requests stay on the configured server.
  const advertised = drive.root?.webDavUrl && URL.parse(drive.root.webDavUrl)?.pathname
  const root = advertised ? parseHref(advertised, new URL(drive.root!.webDavUrl!)).path : normalizePath(`/dav/spaces/${id}`)
  return {
    id, name, root,
    ...(quota?.used !== undefined && { quota: { used: quota.used, ...(quota.total && quota.remaining !== undefined && { available: quota.remaining }) } }),
  }
}

export type Location =
  /** Folder that only exists in this client: the root and the list of project spaces. */
  | { kind: 'virtual'; children: { name: string; space?: Space }[] }
  | { kind: 'space'; space: Space; rest: string }
  | { kind: 'missing' }

/** Locates a path below the virtual root. Everything outside the virtual folders belongs to the personal space. */
export function locate(spaces: Spaces, path: string): Location {
  const { personal, shares, projects } = spaces
  if (path === '/') {
    return { kind: 'virtual', children: [...personal ? [{ name: PERSONAL, space: personal }] : [], { name: PROJECTS }, ...shares ? [{ name: SHARES, space: shares }] : []] }
  }
  const [, first, second] = path.split('/')
  const below = (...names: string[]) => path.slice(names.reduce((n, s) => n + s.length + 1, 0)) || '/'
  if (first === PROJECTS) {
    if (second === undefined) return { kind: 'virtual', children: projects.map(space => ({ name: space.name, space })) }
    const space = projects.find(p => p.name === second)
    return space ? { kind: 'space', space, rest: below(PROJECTS, second) } : { kind: 'missing' }
  }
  if (first === SHARES) return shares ? { kind: 'space', space: shares, rest: below(SHARES) } : { kind: 'missing' }
  if (!personal) return { kind: 'missing' }
  return { kind: 'space', space: personal, rest: first === PERSONAL ? below(PERSONAL) : path }
}
