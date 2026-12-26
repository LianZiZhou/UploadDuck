import { BackendError } from '../../core/errors.ts'
import type { BackendErrorCode } from '../../core/errors.ts'

export interface Reply {
  code: number
  /** Complete lines as received. */
  lines: string[]
  /** Text without reply codes. */
  text: string
  /** Some line was not in the expected character set. */
  guessed: boolean
}

/** A directory listing may arrive as one reply (STAT). */
const MAX_REPLY = 64 * 1024 * 1024

/** Assembles replies, including multi-line ones (RFC 959, section 4.2). */
export class ReplyParser {
  #code = ''
  #lines: string[] = []
  #size = 0
  #guessed = false

  /** A multi-line reply is incomplete. */
  get pending(): boolean { return this.#code !== '' }

  /** Returns the reply completed by `line`, undefined while it is incomplete, or null for a line outside of any reply. */
  push(line: string, guessed = false): Reply | null | undefined {
    if (!this.#code) {
      const m = /^([1-6]\d\d)([- ]|$)/.exec(line)
      if (!m) return null
      if (m[2] !== '-') return toReply(m[1]!, [line], guessed)
      this.#code = m[1]!
      this.#lines = []
      this.#size = 0
      this.#guessed = false
    }
    this.#lines.push(line)
    this.#size += line.length
    this.#guessed ||= guessed
    if (this.#size > MAX_REPLY) throw new BackendError('interoperability', 'The reply of the server is too long')
    if (!line.startsWith(this.#code) || (line.length > 3 && line[3] !== ' ')) return undefined
    const reply = toReply(this.#code, this.#lines, this.#guessed)
    this.#code = ''
    return reply
  }
}

function toReply(code: string, lines: string[], guessed: boolean): Reply {
  return { code: Number(code), lines, text: lines.map(l => stripCode(l, code).trim()).filter(Boolean).join('\n'), guessed }
}

function stripCode(line: string, code: string): string {
  return line.startsWith(code) && /^[- ]?$/.test(line.charAt(3)) ? line.slice(4) : line
}

/** Lines between the first and the last one. Some servers repeat the code on each of them. */
export function replyBody(reply: Reply): string[] {
  return reply.lines.slice(1, -1).map(l => stripCode(l, String(reply.code)))
}

const PATTERNS: [RegExp, BackendErrorCode][] = [
  [/no such|not found|cannot find|can't find|(does not|doesn't|not) exist/i, 'not-found'],
  [/already exist|(file|directory|folder) exists|not empty/i, 'conflict'],
  [/quota|no space|disk full|insufficient (disk|storage|space)/i, 'quota-exceeded'],
  [/in use|being used|locked|busy/i, 'locked'],
  [/permission|denied|not permitted|privilege|not allowed|read[- ]only|forbidden|prohibited/i, 'access-denied'],
]

function errorCode(code: number, text: string, unavailable: BackendErrorCode): BackendErrorCode {
  switch (code) {
    case 421: return 'connection-lost'
    case 452: case 552: return 'quota-exceeded'
    case 500: case 502: case 504: return 'unsupported'
    case 521: case 522: case 533: case 534: case 535: case 536: case 537: return 'ssl-failure'
  }
  const known = PATTERNS.find(([pattern]) => pattern.test(text))
  if (known) return known[1]
  switch (code) {
    case 501: case 554: return 'invalid-argument'
    case 530: case 532: case 553: return 'access-denied'
    // 551 stands for pages of TENEX files, which nobody has; goftp servers send it for missing files.
    case 550: case 551: return unavailable
    default: return code >= 400 && code < 500 ? 'retriable' : 'interoperability'
  }
}

export interface ReplyErrorOptions {
  path?: string
  /** Meaning of a 550 reply without a recognisable text. */
  unavailable?: BackendErrorCode
}

export function replyError(reply: Reply, o: ReplyErrorOptions = {}): BackendError {
  // A file may be called `denied.txt`.
  const text = o.path && o.path !== '/' ? reply.text.replaceAll(o.path, '') : reply.text
  return new BackendError(errorCode(reply.code, text, o.unavailable ?? 'access-denied'), reply.text || `The server replied with code ${reply.code}`, {
    status: reply.code, ...(o.path !== undefined && { path: o.path }),
  })
}

export function isPositive(reply: Reply): boolean { return reply.code >= 200 && reply.code < 300 }

/** The command itself is unknown or not implemented, as opposed to having failed. */
export function isUnsupported(reply: Reply): boolean { return reply.code === 500 || reply.code === 502 || reply.code === 504 }
