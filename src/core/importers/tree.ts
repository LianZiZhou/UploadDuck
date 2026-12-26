import { parsePlist, type PlistValue } from '../plist/index.ts'
import { createSite, NO_PROTOCOL, NO_SERVER, parseServer, pick, protocolByName, protocolByPort, toPort, type ImportedSite, type ImportProtocol, type Skip } from './site.ts'

/**
 * Several applications store their servers in an undocumented tree of dictionaries (property list, JSON, XML). This reader
 * finds every dictionary that names a server, whatever the exact spelling of its fields, and turns the names of the
 * surrounding folders into labels.
 */
export interface TreeOptions {
  /** Meaning of numeric protocol values. */
  protocols?: Record<string, ImportProtocol>
  /** Removed from the start of field names, in normalised form (lower case, letters and digits only). */
  prefix?: RegExp
  /** Protocol of entries that do not tell. */
  fallback?: ImportProtocol
  /** Folders and fields whose content is not a bookmark, e.g. the connection history. */
  ignore?: RegExp
  /** Learns about entries that look like a bookmark but cannot be used. */
  skip?: Skip
  /** Passwords are encrypted in most applications and therefore ignored unless this function accepts them. */
  password?(value: string): boolean
}

const FIELDS = {
  hostname: ['server', 'hostname', 'host', 'hname', 'serveraddress', 'servername', 'serverhost', 'address', 'servicepoint', 'endpoint', 'resturl'],
  url: ['url', 'urlstring', 'serverurl', 'bookmarkurl', 'location', 'connecturl'],
  port: ['port', 'portnumber', 'serverport'],
  username: ['username', 'user', 'login', 'loginname', 'un', 'uid', 'account', 'accountname', 'awskey', 'accesskey', 'accesskeyid', 'awsaccesskey'],
  nickname: ['nickname', 'name', 'title', 'displayname', 'label', 'volumename', 'drivename', 'mountname'],
  path: ['initialremotepath', 'remotepath', 'remotedir', 'remotedirectory', 'initialfolder', 'initialpath', 'initialdirectory', 'path', 'directory', 'folder', 'bucket'],
  localPath: ['initiallocalpath', 'localpath', 'localdir', 'localdirectory'],
  protocol: ['protocol', 'ptcl', 'protocolname', 'connectiontype', 'connectionprotocol', 'drivetype', 'servertype', 'type', 'kind', 'scheme'],
  webUrl: ['weburl', 'wurl', 'httpurl', 'rooturl'],
  comment: ['notes', 'note', 'comment', 'comments', 'comm'],
  identityFile: ['privatekey', 'privatekeyfile', 'keyfile', 'identityfile', 'privatekeypath'],
  region: ['region'],
  role: ['assumedrolearn', 'rolearn'],
  externalId: ['assumedroleexternalid'],
  password: ['awssecretkey', 'secretaccesskey', 'secretkey', 'password'],
}
type Field = keyof typeof FIELDS
export type Dictionary = Record<string, unknown>

function isDictionary(value: unknown): value is Dictionary {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Uint8Array) && !(value instanceof Date)
}

function reader(dict: Dictionary, options: TreeOptions): (field: Field) => string | undefined {
  const values = new Map<string, string>()
  for (const [name, value] of Object.entries(dict)) {
    let key = name.toLowerCase().replace(/[^a-z0-9]/g, '')
    if (options.prefix) key = key.replace(options.prefix, '') || key
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') values.set(key, String(value).trim())
  }
  return field => FIELDS[field].map(name => values.get(name)).find(value => value)
}

interface Position { labels: string[]; /** Name of the closest named dictionary around this one. */ title?: string | undefined; /** Protocol named by the field that holds this entry. */ hint?: ImportProtocol | undefined }

/** For servers without a known protocol. An unknown one must not become FTP, which would send the password unencrypted. */
function protocolByServer(hostname: string, port: number | undefined, known: boolean): ImportProtocol | undefined {
  // Virtual machines have names below the same domains.
  if (/(^|\.)s3([.-][\w.-]+)?\.amazonaws\.(com|com\.cn|eu)$/i.test(hostname)) return 's3'
  if (/^storage\.googleapis\.com$/i.test(hostname)) return 'googlestorage'
  return known || port === 22 || port === 990 ? protocolByPort(port) : undefined
}

/** The bookmark, the reason why an entry is none, or undefined for other data. */
function siteOf(dict: Dictionary, { labels, title, hint }: Position, options: TreeOptions): ImportedSite | string | undefined {
  const get = reader(dict, options)
  const type = get('protocol')
  const url = [get('url'), get('hostname')].find(value => /^[a-z][\w+.-]*:\/\//i.test(value ?? ''))
  const server = parseServer(url ?? get('hostname') ?? '')
  const port = toPort(get('port')) ?? server?.port
  const byType = type === undefined ? undefined : pick(options.protocols ?? {}, type) ?? protocolByName(type)
  // A web address without a protocol field is a web bookmark, not a server.
  const byScheme = /^https?$/.test(server?.scheme ?? '') && !byType ? options.fallback : protocolByName(server?.scheme)
  let protocol = byType ?? byScheme
  if (protocol === 'dav' && server?.scheme === 'https') protocol = 'davs'
  if (!protocol && !server?.scheme) protocol = hint ?? options.fallback ?? (server && protocolByServer(server.hostname, port, type === undefined))
  const username = get('username')
  const nickname = get('nickname')
  const secret = get('password')
  // Without a server only services with a well-known address are meaningful, and only when an account is given.
  if (!protocol) return server && (nickname || type) ? NO_PROTOCOL : undefined
  if (!server && !username) return byType && nickname ? NO_SERVER : undefined
  const externalId = get('externalId')
  return createSite({
    protocol, port,
    username: username ?? server?.username,
    hostname: server?.hostname,
    password: server?.password ?? (secret && options.password?.(secret) ? secret : undefined),
    nickname: nickname ?? title,
    labels: nickname && title ? [...labels, title] : labels,
    defaultPath: get('path') ?? server?.path,
    downloadFolder: get('localPath'), webUrl: get('webUrl'), comment: get('comment'),
    identityFile: get('identityFile'), region: get('region'), role: get('role'),
    custom: externalId ? { 's3.assumerole.externalid': externalId } : undefined,
  }) ?? NO_SERVER
}

export function collectSites(tree: unknown, options: TreeOptions = {}): ImportedSite[] {
  const sites: ImportedSite[] = []
  const seen = new Set<unknown>()
  const visit = (node: unknown, position: Position): void => {
    if (node instanceof Uint8Array) {
      // Archived objects are often embedded as data.
      if (Buffer.from(node.subarray(0, 6)).toString('latin1') === 'bplist') visit(unarchive(parsePlist(node)), position)
      return
    }
    if (typeof node !== 'object' || node === null || seen.has(node)) return
    seen.add(node)
    if (Array.isArray(node)) { for (const child of node) visit(child, position); return }
    if (!isDictionary(node)) return
    const site = siteOf(node, position, options)
    if (typeof site === 'object') { sites.push(site); return }
    const before = sites.length
    const { labels, title } = position
    const name = reader(node, options)('nickname')
    if (name && options.ignore?.test(name)) return
    const outer = name && title ? [...labels, title] : labels
    for (const [key, child] of Object.entries(node)) {
      if (options.ignore?.test(key)) continue
      const hint = protocolByName(key) ?? position.hint
      // A list holds the members of a folder, a nested dictionary the details of an entry.
      if (Array.isArray(child)) visit(child, { labels: name ? [...outer, name] : title ? [...labels, title] : labels, hint })
      else visit(child, { labels: outer, title: name ?? title, hint })
    }
    if (site && sites.length === before) options.skip?.(name ?? title ?? reader(node, options)('hostname'), site)
  }
  visit(tree, { labels: [] })
  return sites
}

/** Resolves the object references of an `NSKeyedArchiver` property list into plain dictionaries and arrays. */
export function unarchive(plist: PlistValue): unknown {
  if (!isDictionary(plist) || !Array.isArray(plist['$objects'])) return plist
  const objects: unknown[] = plist['$objects']
  const resolved = new Map<number, unknown>()
  const resolve = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(resolve)
    if (!isDictionary(value)) return value === '$null' ? undefined : value
    const reference = value['CF$UID']
    if (typeof reference === 'number') {
      if (resolved.has(reference)) return resolved.get(reference)
      const target = objects[reference]
      if (!isDictionary(target)) return resolve(target)
      if (typeof target['NS.string'] === 'string') return target['NS.string']
      const list = target['NS.objects']
      const keys = target['NS.keys']
      // Registered before its members are resolved because archives may contain cycles.
      const result: unknown[] | Dictionary = Array.isArray(list) && !Array.isArray(keys) ? [] : {}
      resolved.set(reference, result)
      if (Array.isArray(result)) result.push(...(list as unknown[]).map(resolve))
      else if (Array.isArray(list) && Array.isArray(keys)) keys.forEach((key, i) => { result[String(resolve(key))] = resolve(list[i]) })
      else for (const [name, member] of Object.entries(target)) if (name !== '$class') result[name] = resolve(member)
      return result
    }
    return Object.fromEntries(Object.entries(value).map(([name, member]) => [name, resolve(member)]))
  }
  return resolve(plist['$top'])
}
