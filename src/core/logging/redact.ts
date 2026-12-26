const MASK = '********'
/** Names of fields whose value is a secret. */
const SECRET_NAME = /pass(word|phrase|wd)?$|secret|token|authorization|cookie|signature|credential|private.?key|api.?key|access.?key|verifier|^(auth|pin|otp)$/i

const PATTERNS: [RegExp, string][] = [
  // user:password@ in URLs
  [/([a-z][a-z0-9+.-]*:\/\/[^\s/:@?#]*):[^\s/@?#]*@/gi, `$1:${MASK}@`],
  [/\b(Bearer|Basic|Negotiate|NTLM)\s+[A-Za-z0-9+/_=.~-]{8,}/gi, `$1 ${MASK}`],
  // query strings and form bodies
  [/([?&;\s]|^)([\w.-]*(?:signature|token|secret|password|passphrase|credential|verifier)|sig|code|auth|assertion)=[^&\s"']+/gi, `$1$2=${MASK}`],
  // JSON bodies
  [/("[\w.-]*(?:signature|token|secret|password|passphrase|credential|assertion)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi, `$1"${MASK}"`],
  [/-----BEGIN ([A-Z ]*PRIVATE KEY)-----[\s\S]*?(-----END \1-----|$)/g, `[$1 ${MASK}]`],
  // FTP
  [/^(PASS|ACCT)\s.+$/gim, `$1 ${MASK}`],
]

export function redactText(text: string): string {
  return PATTERNS.reduce((t, [pattern, replacement]) => t.replace(pattern, replacement), text)
}

/** Copy of log data that is safe to write: secrets masked, errors flattened, long and deep values cut. */
export function redactData(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return redactText(value.length > 8192 ? value.slice(0, 8192) + '…' : value)
  if (typeof value === 'bigint') return String(value)
  if (typeof value !== 'object' || value === null) return value
  if (ArrayBuffer.isView(value)) return `[${value.byteLength} bytes]`
  if (depth >= 5) return '…'
  if (value instanceof Error) {
    const { name, message, code, status, cause } = value as Error & { code?: unknown; status?: unknown }
    return redactData({ name, message, ...(code !== undefined && { code }), ...(status !== undefined && { status }), ...(cause !== undefined && { cause }) }, depth + 1)
  }
  if (value instanceof Date || value instanceof URL) return redactText(value instanceof Date ? value.toISOString() : value.href)
  if (Array.isArray(value)) return value.slice(0, 100).map(v => redactData(v, depth + 1))
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, SECRET_NAME.test(k) && v !== undefined && v !== null && typeof v !== 'boolean' ? MASK : redactData(v, depth + 1)]))
}
