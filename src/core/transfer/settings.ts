import type { EncryptionSetting, Logger, OptionReader, WriteAttributes, SessionFeatures } from '../contracts/index.ts'

export interface Permissions { file: number | undefined; folder: number | undefined; /** Take over the mode of the source. */ preserve: boolean }
export interface Settings {
  /** Whether a file or folder found in a listing takes part in the transfer. */
  accept(name: string, folder: boolean): boolean
  /** Files that go first within their folder. */
  priority: RegExp | undefined
  /** Transfer files while folders are still being listed. */
  eager: boolean
  permissions: Permissions
  timestamps: boolean
  checksum: boolean
  renameFormat: string
  /** Always follow symbolic links instead of recreating those that point into the transferred folders. */
  followLinks: boolean
}

/** Unfinished downloads of this program. */
const PARTIAL = /\.duckpart(\.json(\.tmp)?)?$/

/** The whole name has to match. An invalid expression is ignored, since the user cannot be asked here. */
function pattern(source: string, log: Logger): RegExp | undefined {
  if (!source.trim()) return undefined
  try { return new RegExp(`^(?:${source})$`, 's') } catch (e) {
    log.warn('Invalid regular expression in the transfer filter', { pattern: source, error: String(e) })
    return undefined
  }
}

function octal(value: string): number | undefined { return /^[0-7]{3,4}$/.test(value.trim()) ? parseInt(value, 8) : undefined }

export function readSettings(o: OptionReader, direction: 'download' | 'upload', log: Logger): Settings {
  const key = `queue.${direction}.`
  const exclude = o.getBoolean(key + 'skip.enable', true) ? pattern(o.getString(key + 'skip.regex', ''), log) : undefined
  const include = pattern(o.getString(key + 'include.regex', ''), log)
  const change = o.getBoolean(key + 'permissions.change', true)
  const fixed = change && o.getBoolean(key + 'permissions.default', false)
  return {
    accept: (name, folder) => !PARTIAL.test(name) && !exclude?.test(name) && (folder || !include || include.test(name)),
    priority: pattern(o.getString(key + 'priority.regex', ''), log),
    eager: o.getBoolean(key + 'listing.parallel', direction === 'download'),
    permissions: {
      file: fixed ? octal(o.getString(key + 'permissions.file.default', '644')) : undefined,
      folder: fixed ? octal(o.getString(key + 'permissions.folder.default', '755')) : undefined,
      preserve: change && !fixed,
    },
    timestamps: o.getBoolean(key + 'timestamp.change', true),
    checksum: o.getBoolean(key + 'checksum.calculate', direction === 'download'),
    renameFormat: o.getString(key + 'file.rename.format', '{0} ({1}){2}'),
    followLinks: o.getBoolean(direction === 'download' ? 'path.symboliclink.resolve' : 'local.symboliclink.resolve', false),
  }
}

/** Access control, storage class, encryption and metadata that the preferences prescribe for new files of a protocol. */
export function defaultAttributes(o: OptionReader, protocol: string, features: SessionFeatures): WriteAttributes {
  const prefixes = protocol === 'swift' ? ['openstack', 'swift'] : [protocol]
  const value = (...names: string[]) => prefixes.flatMap(p => names.map(n => o.get(`${p}.${n}`)?.trim())).find(Boolean)
  const canned = features.acl && value('default.acl', 'acl.default')
  const storageClass = features.storageClass && value('default.storageclass', 'storageclass')
  const encryption = features.encryption && parseEncryption(value('default.encryption', 'encryption.algorithm'))
  const metadata = features.metadata && parseMetadata(value('metadata.default'))
  return {
    ...(canned && { acl: { entries: [], canned } }), ...(storageClass && { storageClass }),
    ...(encryption && { encryption }), ...(metadata && { metadata }),
  }
}

/** `AES256`, `aws:kms`, or an algorithm and a key: `aws:kms|arn:aws:kms:...`. */
function parseEncryption(value: string | undefined): EncryptionSetting | undefined {
  if (!value || value === 'none') return undefined
  const [algorithm = '', key] = value.split('|')
  return { algorithm, ...(key && { key }) }
}

/** `Cache-Control=max-age=60 author=me` */
function parseMetadata(value: string | undefined): Record<string, string> | undefined {
  const pairs = (value ?? '').split(/\s+/).map(p => p.split(/=(.*)/s)).filter(p => p[0] && p[1] !== undefined)
  return pairs.length ? Object.fromEntries(pairs.map(p => [p[0]!, p[1]!])) : undefined
}
