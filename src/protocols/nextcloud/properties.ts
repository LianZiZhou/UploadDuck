import type { Checksum, ChecksumAlgorithm, ItemAttributes } from '../../core/contracts/index.ts'
import type { XmlNode } from '../../core/net/xml.ts'
import { childrenOf } from '../../core/net/xml.ts'
import type { Flavor } from './endpoint.ts'

export const OC = 'http://owncloud.org/ns'
export const NC = 'http://nextcloud.org/ns'

/** Strongest first. */
const ALGORITHMS: [name: string, algorithm: ChecksumAlgorithm][] = [['SHA256', 'sha256'], ['SHA1', 'sha1'], ['MD5', 'md5'], ['ADLER32', 'adler32']]

/** `oc:checksums`: one `ALGORITHM:hex` per element (Nextcloud) or several separated by spaces (ownCloud). */
export function parseChecksums(node: XmlNode | undefined): Checksum[] {
  const values = new Map(childrenOf(node, 'checksum').flatMap(c => c.text.split(/\s+/)).filter(Boolean).map(v => {
    const i = v.indexOf(':')
    return [v.slice(0, i).toUpperCase(), v.slice(i + 1).toLowerCase()]
  }))
  return ALGORITHMS.flatMap(([name, algorithm]) => {
    const hash = values.get(name)
    return hash && /^[0-9a-f]+$/.test(hash) ? [{ algorithm, hash }] : []
  })
}

/** Value of the `OC-Checksum` header, or undefined when the server cannot verify or store the algorithm. */
export function checksumHeader(checksum: Checksum | undefined, supported: string[] | undefined): string | undefined {
  const name = ALGORITHMS.find(([, algorithm]) => algorithm === checksum?.algorithm)?.[0]
  if (!name || (supported?.length && !supported.some(s => s.toUpperCase() === name))) return undefined
  return `${name}:${checksum!.hash}`
}

/**
 * Letters of `oc:permissions`: W updates a file, C and K create files and folders inside a folder. Only Nextcloud
 * marks readable items (G); Infinite Scale marks files that may be viewed but not downloaded (X).
 */
export function accessOf(permissions: string | undefined, folder: boolean, flavor: Flavor): Pick<ItemAttributes, 'readable' | 'writable'> {
  if (!permissions) return {}
  return {
    readable: flavor === 'nextcloud' ? permissions.includes('G') : !(flavor === 'ocis' && permissions.includes('X')),
    writable: folder ? /[CK]/.test(permissions) : permissions.includes('W'),
  }
}

/** File id from the `OC-FileId` header. Nextcloud and ownCloud Server send it zero-padded and followed by the instance id. */
export function fileIdOf(header: string | undefined): string | undefined {
  if (!header) return undefined
  const padded = /^(\d{8,})oc[a-z0-9]+$/.exec(header)
  return padded ? padded[1]!.replace(/^0+(?=\d)/, '') : header
}

/** Unix time in seconds as used by `X-OC-MTime` and the `lastmodified` property. */
export function unixTime(ms: number): string { return String(Math.floor(ms / 1000)) }
