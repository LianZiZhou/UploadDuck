import { createHmac } from 'node:crypto'

/** Service version sent with every request and signed into every SAS. */
export const API_VERSION = '2023-11-03'

export type Authorization =
  | { kind: 'key'; account: string; key: Buffer }
  | { kind: 'sas'; sas: SasToken }
  | { kind: 'token'; account: string; token(): Promise<string>; refresh(): Promise<void> }
  | { kind: 'anonymous' }

export interface SignableRequest { method: string; url: URL; headers: Record<string, string | string[]> }

const SIGNED_HEADERS = ['content-encoding', 'content-language', 'content-length', 'content-md5', 'content-type', 'date', 'if-modified-since', 'if-match', 'if-none-match', 'if-unmodified-since', 'range']

/** The service sorts like .NET does for en-US: an underscore, which only metadata names contain, comes before digits. */
const sortKey = (name: string): string => name.replaceAll('_', ' ')

/** Canonical form of a request for Shared Key authorization of the Blob and Data Lake services (2015-02-21 and later). */
export function stringToSign(request: SignableRequest, account: string): string {
  const headers = new Map(Object.entries(request.headers).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v.join(',') : v]))
  const standard = SIGNED_HEADERS.map(name => {
    if (name === 'date' && headers.has('x-ms-date')) return ''
    const value = headers.get(name) ?? ''
    return name === 'content-length' && value === '0' ? '' : value
  })
  const extended = [...headers].filter(([name]) => name.startsWith('x-ms-'))
    .sort(([a], [b]) => sortKey(a) < sortKey(b) ? -1 : 1)
    .map(([name, value]) => `${name}:${value.trim()}\n`)
  const query = new Map<string, string[]>()
  for (const [name, value] of request.url.searchParams) {
    const key = name.toLowerCase()
    query.set(key, [...query.get(key) ?? [], value])
  }
  const parameters = [...query].sort(([a], [b]) => a < b ? -1 : 1).map(([name, values]) => `\n${name}:${values.sort().join(',')}`)
  return [request.method.toUpperCase(), ...standard, ''].join('\n') + extended.join('') + `/${account}${request.url.pathname}${parameters.join('')}`
}

export function hmac(key: Uint8Array, text: string): string { return createHmac('sha256', key).update(text, 'utf8').digest('base64') }

export function sharedKey(request: SignableRequest, account: string, key: Uint8Array): string {
  return `SharedKey ${account}:${hmac(key, stringToSign(request, account))}`
}

export interface SasToken {
  /** Query string without `?`, exactly as issued. */
  query: string
  /** Granted permissions, or undefined when they come from a stored access policy. */
  permissions?: string
  /** Account SAS: resource types out of `s`, `c`, `o`. Undefined for a service or user delegation SAS. */
  resourceTypes?: string
  /** Service SAS: `c` container, `d` directory, `b` blob. */
  resource?: string
  /** Epoch ms. */
  expires?: number
}

/** Accepts a token with or without `?` and complete SAS URLs. Returns undefined for anything else, such as an account key. */
export function parseSas(text: string): SasToken | undefined {
  const query = text.trim().replace(/^[^?]*\?/, '').replace(/^&|&$/g, '')
  const fields = new URLSearchParams(query)
  if (!fields.get('sig') || !fields.get('sv')) return undefined
  const permissions = fields.get('sp'), types = fields.get('srt'), resource = fields.get('sr'), expires = Date.parse(fields.get('se') ?? '')
  return {
    query,
    ...(permissions !== null && { permissions }), ...(types !== null && { resourceTypes: types }),
    ...(resource !== null && { resource }), ...(Number.isFinite(expires) && { expires }),
  }
}

export interface SasRequest {
  account: string
  container: string
  /** Blob name, or undefined for the whole container. */
  key?: string
  /** Addresses a version or snapshot: `versionid=...` or `snapshot=...`. */
  revision?: { parameter: 'versionid' | 'snapshot'; value: string }
  /** In the order `racwdxltmeop`. */
  permissions: string
  /** Epoch ms. */
  expires: number
  /** Reject plain HTTP. */
  https: boolean
}

export interface UserDelegationKey { oid: string; tid: string; start: string; expiry: string; service: string; version: string; value: string }

/** ISO 8601 with seconds, the precision that SAS fields accept. */
export function sasTime(ms: number): string { return new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z') }

function sasFields(o: SasRequest) {
  return {
    sp: o.permissions, st: '', se: sasTime(o.expires),
    resource: `/blob/${o.account}/${o.container}${o.key === undefined ? '' : '/' + o.key}`,
    sip: '', spr: o.https ? 'https' : 'https,http', sv: API_VERSION,
    sr: o.key === undefined ? 'c' : o.revision ? (o.revision.parameter === 'snapshot' ? 'bs' : 'bv') : 'b',
    snapshot: o.revision?.value ?? '',
  }
}

function sasQuery(o: SasRequest, fields: Record<string, string>, signature: string): string {
  const all = { ...fields, sig: signature, ...(o.revision && { [o.revision.parameter]: o.revision.value }) }
  return Object.entries(all).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')
}

/** Trailing string-to-sign fields that are never set: encryption scope, rscc, rscd, rsce, rscl, rsct. */
const UNUSED = ['', '', '', '', '', '']

/** Service SAS signed with the account key (format of version 2020-12-06 and later). Returns the query string. */
export function serviceSas(key: Uint8Array, o: SasRequest): string {
  const f = sasFields(o)
  const signature = hmac(key, [f.sp, f.st, f.se, f.resource, '', f.sip, f.spr, f.sv, f.sr, f.snapshot, ...UNUSED].join('\n'))
  return sasQuery(o, { sv: f.sv, spr: f.spr, se: f.se, sr: f.sr, sp: f.sp }, signature)
}

/** User delegation SAS (format of versions 2020-12-06 up to 2025-05-05). Returns the query string. */
export function delegationSas(key: UserDelegationKey, o: SasRequest): string {
  const f = sasFields(o)
  const signature = hmac(Buffer.from(key.value, 'base64'), [
    f.sp, f.st, f.se, f.resource, key.oid, key.tid, key.start, key.expiry, key.service, key.version, '', '', '',
    f.sip, f.spr, f.sv, f.sr, f.snapshot, ...UNUSED,
  ].join('\n'))
  return sasQuery(o, {
    sv: f.sv, spr: f.spr, se: f.se, sr: f.sr, sp: f.sp,
    skoid: key.oid, sktid: key.tid, skt: key.start, ske: key.expiry, sks: key.service, skv: key.version,
  }, signature)
}
