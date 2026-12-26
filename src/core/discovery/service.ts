import type { Host } from '../contracts/host.ts'
import { stableUuid } from '../importers/uuid.ts'
import { normalizePath } from '../util/paths.ts'

/** DNS-SD service types and the protocol that opens them. */
export const SERVICE_TYPES: Record<string, string> = {
  ftp: 'ftp', 'sftp-ssh': 'sftp', ssh: 'sftp', webdav: 'dav', webdavs: 'davs', smb: 'smb',
}

/** What an announcement says. All of it comes from any device in the network and must not be trusted. */
export interface Announcement {
  type: string
  /** `<instance>._<type>._tcp.local` */
  fqdn: string
  /** Target of the SRV record. */
  target: string
  port: number
  txt: Record<string, unknown>
}

const CONTROL = /[\x00-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g

/** Keys are not case sensitive. The password (`p`) is deliberately not read: anyone in the network could have sent it. */
function txtValue(txt: Record<string, unknown>, name: string): string | undefined {
  const value = Object.entries(txt).find(([key]) => key.toLowerCase() === name)?.[1]
  return typeof value === 'string' && value !== '' && value.length <= 255 && value.search(CONTROL) < 0 ? value : undefined
}

function initialPath(value: string | undefined): string | undefined {
  if (value === undefined || value.startsWith('~')) return value
  const path = normalizePath(value)
  return path === '/' ? undefined : path
}

/** Name of the service instance. It may contain dots, unlike the types that follow. */
function instanceName(fqdn: string): string {
  return fqdn.replace(/\._[^.]+\._(tcp|udp)\..*$/i, '').replace(CONTROL, '').trim()
}

/** Stable for the lifetime of a service, also when its server or port changes. */
export function serviceId(type: string, fqdn: string): string { return stableUuid(`${type} ${fqdn.toLowerCase()}`) }

/** Bookmark of an announced service, or undefined when the announcement is unusable. */
export function toHost({ type, fqdn, target, port, txt }: Announcement): Host | undefined {
  const protocol = SERVICE_TYPES[type]
  const hostname = target.replace(/\.$/, '')
  if (!protocol || hostname.length > 253 || !/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(hostname)) return undefined
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined
  const nickname = instanceName(fqdn)
  const username = txtValue(txt, 'u')
  const path = initialPath(txtValue(txt, 'path'))
  return {
    uuid: serviceId(type, fqdn), protocol, hostname, port,
    ...(nickname && { nickname }),
    ...(username === 'anonymous' ? { anonymous: true } : username && { username }),
    ...(path && { defaultPath: path }),
  }
}
