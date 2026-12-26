import { BackendError, httpStatusToCode } from '../../core/errors.ts'
import type { BackendErrorCode, BackendErrorOptions } from '../../core/errors.ts'
import type { HttpResponse } from '../../core/net/http.ts'
import { parseXml, textOf } from '../../core/net/xml.ts'
import type { DavResource } from './multistatus.ts'

/** Precondition elements of RFC 4918 and RFC 4331 that say more than the status. */
const CONDITIONS: Record<string, [BackendErrorCode, string]> = {
  'lock-token-submitted': ['locked', 'The file is locked by another user'],
  'no-conflicting-lock': ['locked', 'The file is locked by another user'],
  'quota-not-exceeded': ['quota-exceeded', 'The storage quota is exceeded'],
  'sufficient-disk-space': ['quota-exceeded', 'The server is out of disk space'],
  'cannot-modify-protected-property': ['access-denied', 'The property cannot be changed'],
}

const STATUS: Record<number, [BackendErrorCode, string]> = {
  409: ['conflict', 'The parent folder does not exist or the change conflicts with the state of the server'],
  411: ['unsupported', 'The server only accepts uploads of known size'],
  412: ['conflict', 'The target already exists'],
  413: ['unsupported', 'The file is larger than the server accepts'],
  423: ['locked', 'The file is locked'],
  507: ['quota-exceeded', 'The server is out of disk space'],
}

/** Reason given in the body: DAV error condition, SabreDAV message, or the SharePoint header. */
function details(response: HttpResponse, body: Buffer): { condition?: string; text?: string } {
  const sharepoint = response.header('x-msdavext_error')
  if (sharepoint) {
    const text = sharepoint.replace(/^\s*\d+\s*;\s*/, '').trim()
    try { return { text: decodeURIComponent(text) } } catch { return { text } }
  }
  if (!body.length || !/^\s*(?:<\?xml|<(?:\w+:)?error\b)/i.test(body.toString('latin1', 0, 200))) return {}
  try {
    const root = parseXml(body)
    if (root.name !== 'error') return {}
    const text = textOf(root, 'message')?.trim()
    const condition = root.children.find(c => c.name in CONDITIONS)?.name
    return { ...(text && { text }), ...(condition && { condition }) }
  } catch { return {} }
}

/** Maps an error response. Undefined leaves throttling to the HTTP client, which knows `Retry-After`. */
export function davError(response: HttpResponse, body: Buffer, options: BackendErrorOptions = {}): BackendError | undefined {
  const { status, statusText } = response
  if ((status === 429 || status === 503) && response.header('retry-after')) return undefined
  // nginx reports a missing client certificate after the handshake, with its own status 496 or a plain 400.
  if (status === 496 || (status === 400 && /no required ssl certificate/i.test(body.toString('latin1')))) return new BackendError('ssl-failure', 'The server requires a client certificate', { status: 496 })
  const { condition, text } = details(response, body)
  const [code, message] = (condition && CONDITIONS[condition]) || STATUS[status] || [httpStatusToCode(status), undefined]
  return new BackendError(code, text ?? message ?? (`${statusText} (${status})`).trim(), { ...options, status })
}

/** Error for a member of a multistatus answer. */
export function memberError(status: number, path: string, options: BackendErrorOptions = {}): BackendError {
  const [code, message] = STATUS[status] ?? [status === 401 ? 'access-denied' : httpStatusToCode(status), undefined]
  return new BackendError(code, `${message ?? 'The server could not process an item'}: ${path}`, { ...options, status })
}

/** Fails when the multistatus answer to MOVE, COPY, DELETE or PROPPATCH reports a member that was not processed. */
export async function checkMembers(chunks: AsyncIterable<DavResource[]> | DavResource[][], options: BackendErrorOptions = {}): Promise<void> {
  let failed: { status: number; path: string } | undefined
  for await (const resources of chunks) {
    // 424 only repeats the failure of another member.
    for (const { status, path } of resources) if (status !== undefined && status >= 400 && (!failed || failed.status === 424)) failed = { status, path }
  }
  if (failed) throw memberError(failed.status, failed.path, options)
}
