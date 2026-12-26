import type { SessionContext } from '../../core/contracts/index.ts'
import { HttpClient } from '../../core/net/http.ts'
import type { HttpClientOptions, HttpRequest } from '../../core/net/http.ts'
import { runOnce } from '../../core/util/async.ts'
import type { RetryOptions } from '../../core/util/async.ts'
import { mapError } from './errors.ts'
import type { ApiError } from './errors.ts'
import type { EncryptedKey, PublicKeyContainer } from './crypto.ts'

/* Models of the DRACOON Core API v4, https://dracoon.team/api/. Only the members in use. */

export type NodeType = 'room' | 'folder' | 'file'
export interface NodePermissions {
  manage: boolean; read: boolean; create: boolean; change: boolean; delete: boolean
  manageDownloadShare: boolean; manageUploadShare: boolean
  readRecycleBin: boolean; restoreRecycleBin: boolean; deleteRecycleBin: boolean
}
export interface UserInfo { id: number; userName?: string; firstName?: string; lastName?: string; displayName?: string; email?: string }
export interface ApiNode {
  id: number
  type: NodeType
  name: string
  referenceId?: number
  parentId?: number
  /** `/` for data rooms at the top, otherwise `/Room/Folder/`. */
  parentPath?: string
  /** Dates of the original file; `createdAt` and `updatedAt` are those of the node. */
  timestampCreation?: string
  timestampModification?: string
  createdAt?: string
  updatedAt?: string
  createdBy?: UserInfo
  updatedBy?: UserInfo
  expireAt?: string
  /** MD5 of the stored content. */
  hash?: string
  mediaType?: string
  size?: number
  /** 1 public, 2 internal, 3 confidential, 4 strictly confidential. */
  classification?: number
  notes?: string
  permissions?: NodePermissions
  isEncrypted?: boolean
  quota?: number
  /** Changes with every modification of the node or of anything below it. */
  branchVersion?: number
}
export interface DeletedNode {
  id: number; parentId: number; parentPath: string; type: 'folder' | 'file'; name: string
  size?: number; isEncrypted?: boolean; expireAt?: string; createdAt?: string; updatedAt?: string; deletedAt?: string; classification?: number
}
export interface DeletedNodeSummary { parentId: number; parentPath: string; name: string; type: 'folder' | 'file'; cntVersions: number }
export interface Range { offset: number; limit: number; total: number }
export interface Page<T> { range: Range; items: T[] }
export interface Expiration { enableExpiration: boolean; expireAt?: string }
export interface UploadChannel { uploadId: string; token?: string }
export interface UploadStatus { status: 'transfer' | 'finishing' | 'done' | 'error'; node?: ApiNode; errorDetails?: ApiError }
export interface MissingKeys {
  range?: Range
  items?: { userId: number; fileId: number }[]
  users?: { id: number; publicKeyContainer: PublicKeyContainer }[]
  files?: { id: number; fileKeyContainer: EncryptedKey }[]
}
export interface Share { id: number; accessKey: string; expireAt?: string }
export interface Account { id: number; userName: string; firstName?: string; lastName?: string; email?: string }

/** Largest page of the API. */
export const PAGE_SIZE = 500

/** Tokens of downloads and uploads are part of the path. */
const PATH_TOKEN = /(\/(?:downloads|uploads)\/)(?=[^/?\s]{16,})[^/?\s]+/g

/** HTTP client that knows the errors of the API and keeps transfer tokens out of the log drawer. */
export function createClient(context: SessionContext, options: Omit<HttpClientOptions, 'context' | 'mapError'> = {}): HttpClient {
  const { login, hostKeys, trust, options: reader, connector, oauth, log, userAgent } = context
  const transcript: SessionContext['transcript'] = (kind, line) => context.transcript(kind, line.replace(PATH_TOKEN, '$1********'))
  return new HttpClient({ ...options, context: { login, hostKeys, trust, options: reader, connector, oauth, log, userAgent, transcript }, mapError })
}

/** Sends a change that must not simply be repeated. After a lost answer `done` finds out whether the server has executed it. */
export async function sendOnce(http: HttpClient, request: HttpRequest, done: () => Promise<boolean>): Promise<void> {
  await runOnce(() => http.send({ ...request, retries: 0 }).then(() => true), async () => await done() || undefined, retryOptions(http, request.signal))
}
export function retryOptions(http: HttpClient, signal?: AbortSignal): RetryOptions {
  return { retries: http.context.options.getNumber('connection.retry', 2), ...(signal && { signal }) }
}

/** All pages of a list. */
export async function* pages<T>(http: HttpClient, url: string, query: Record<string, string | number | undefined>, signal: AbortSignal | undefined, limit = PAGE_SIZE): AsyncGenerator<T[]> {
  for (let offset = 0; ;) {
    const page = await http.json<Page<T>>({ url, query: { ...query, offset, limit }, ...(signal && { signal }) })
    if (page.items.length) yield page.items
    offset += page.items.length
    if (!page.items.length || offset >= page.range.total) return
  }
}

/** Dates without time zone are UTC, as requested by the header `X-Sds-Date-Format`. */
export function parseDate(value: string | undefined): number | undefined {
  if (!value) return undefined
  const time = Date.parse(/(Z|[+-]\d\d:?\d\d)$/i.test(value) || !value.includes('T') ? value : value + 'Z')
  return Number.isNaN(time) ? undefined : time
}
export function formatDate(time: number): string { return new Date(time).toISOString() }