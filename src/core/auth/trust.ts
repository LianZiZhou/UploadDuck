import { X509Certificate } from 'node:crypto'
import tls from 'node:tls'
import type { CertificateCallback, Logger } from '../contracts/context.ts'
import type { CertificateInfo } from '../../shared/api.ts'
import { locked } from '../preferences/files.ts'
import { readOptional, replaceFile } from './files.ts'
import type { Prompts } from './prompts.ts'
import { createSingleFlight } from './single-flight.ts'

/** Adds the certificate authorities of the operating system to the ones Node ships with, for all TLS connections of the process. */
export function trustSystemAuthorities(log: Logger): void {
  // Both functions are newer than the oldest supported Node version.
  if (typeof tls.getCACertificates !== 'function' || typeof tls.setDefaultCACertificates !== 'function') return log.warn('Certificate authorities of the system are not available in this runtime')
  try {
    const current = tls.getCACertificates('default')
    const all = [...new Set([...current, ...tls.getCACertificates('system')])]
    if (all.length > current.length) tls.setDefaultCACertificates(all)
  } catch (e) { log.warn('Cannot read the certificate authorities of the system', { error: e }) }
}

/** Accepted problems of one certificate of one host. */
interface Exception { host: string; sha256: string; problems: Problem[]; /** Where it was accepted. The certificate is good for all ports, as only the server has its key. */ port?: number; added: number }

/** User decisions about certificates that failed validation. Shared by all sessions; the prompts differ by window. */
export interface CertificateExceptions { decide(prompts: Prompts, hostname: string, chain: Uint8Array[], reason: string, port?: number): Promise<boolean> }

export function createCertificateExceptions(o: { file: string; log: Logger }): CertificateExceptions {
  /** Accepted until the application quits. */
  const session = new Map<string, Problem[]>()
  const flight = createSingleFlight()
  const keyOf = (host: string, sha256: string) => `${host} ${sha256}`

  const unreadable = (e: unknown): Exception[] => { o.log.warn('Cannot read certificate exceptions', { error: e }); return [] }
  /** A damaged file counts as empty. Rejects when the file cannot be read, so that saving does not erase what it holds. */
  async function load(): Promise<Exception[]> {
    const text = await readOptional(o.file) ?? '[]'
    try {
      const parsed: unknown = JSON.parse(text)
      return Array.isArray(parsed) ? parsed.filter((e): e is Exception => typeof e?.host === 'string' && typeof e.sha256 === 'string' && Array.isArray(e.problems)) : []
    } catch (e) { return unreadable(e) }
  }
  return {
    decide(prompts, hostname, chain, reason, port) {
      const leaf = chain[0]
      if (!leaf) return Promise.resolve(false)
      const host = hostname.toLowerCase().replace(/\.$/, '')
      const infos = chain.map(certificateInfo)
      const { sha256 } = infos[0]!
      const key = keyOf(host, sha256)
      const problems = findProblems(reason, hostname, chain)
      // Parallel connections meet the same certificate: ask once. The window withdraws the question when the connection is canceled.
      return flight(key, undefined, async () => {
        const saved = (await load().catch(unreadable)).filter(e => e.host === host)
        const same = saved.filter(e => e.sha256 === sha256)
        const known = [...session.get(key) ?? [], ...same.flatMap(e => e.problems)]
        // Whoever trusts a self-signed certificate has not agreed to use it after its expiry or revocation.
        if (problems.every(p => known.includes(p))) return true
        // Other services of the machine have certificates of their own.
        const changed = !same.length && saved.some(e => port === undefined || e.port === undefined || e.port === port)
        const text = [...changed ? [`${hostname} shows another certificate than the one you have accepted.`] : [], ...problems.map(p => describeProblem(p, hostname, reason))].join('\n')
        const { accept, always } = await prompts.ask({ kind: 'certificate', hostname, reason: text, chain: infos, changed })
        if (!accept) return false
        session.set(key, problems)
        if (always) {
          const replaced = (e: Exception) => e.host === host && (e.sha256 === sha256 || (port !== undefined && e.port === port))
          // The application and the command line client may save at the same time.
          await locked(o.file, async () => replaceFile(o.file, JSON.stringify([...(await load()).filter(e => !replaced(e)), { host, sha256, problems, ...(port !== undefined && { port }), added: Date.now() } satisfies Exception], undefined, 2)))
            .catch((e: unknown) => o.log.warn('Cannot save the certificate exception', { error: e }))
        }
        return true
      }, prompts)
    },
  }
}

export function createCertificateCallback(exceptions: CertificateExceptions, prompts: Prompts): CertificateCallback {
  return { verify: (hostname, chain, reason, port?: number) => exceptions.decide(prompts, hostname, chain, reason, port) }
}

type Problem = 'untrusted' | 'expired' | 'not-yet-valid' | 'revoked' | 'name' | 'other'
/** OpenSSL verification errors and the host name check of Node. */
const REASONS: [RegExp, Problem][] = [
  [/HAS_EXPIRED|has expired/i, 'expired'], [/NOT_YET_VALID|not yet valid/i, 'not-yet-valid'], [/REVOKED|revoked/i, 'revoked'],
  [/SELF_SIGNED|self.signed|UNABLE_TO|unable to|CERT_CHAIN|INVALID_CA/i, 'untrusted'], [/altname|does not match|Host:/i, 'name'],
]

/** TLS stops at the first problem. The user has to know all of them before making an exception. */
function findProblems(reason: string, hostname: string, chain: Uint8Array[]): Problem[] {
  const c = new X509Certificate(chain[0]!)
  const first = REASONS.find(([pattern]) => pattern.test(reason))?.[1] ?? 'other'
  return [...new Set<Problem>([
    first,
    // Of an expired certificate from an unknown issuer OpenSSL only mentions the date.
    ...(first === 'expired' || first === 'not-yet-valid' ? isAuthority(chain.at(-1)!) ? [] : ['untrusted' as const] : []),
    ...(Date.parse(c.validTo) < Date.now() ? ['expired' as const] : []),
    ...(Date.parse(c.validFrom) > Date.now() ? ['not-yet-valid' as const] : []),
    ...(tls.checkServerIdentity(hostname, c.toLegacyObject()) ? ['name' as const] : []),
  ])]
}

function isAuthority(der: Uint8Array): boolean {
  const base64 = Buffer.from(der).toString('base64')
  return typeof tls.getCACertificates === 'function' && tls.getCACertificates('default').some(pem => pem.replace(/-----[^-]+-----|\s/g, '') === base64)
}

function describeProblem(problem: Problem, hostname: string, reason: string): string {
  switch (problem) {
    case 'untrusted': return `The certificate of ${hostname} is self-signed or was issued by an authority that is not trusted.`
    case 'expired': return `The certificate of ${hostname} has expired.`
    case 'not-yet-valid': return `The certificate of ${hostname} is not valid yet.`
    case 'revoked': return `The certificate of ${hostname} was revoked by its issuer.`
    case 'name': return `The certificate was issued for another name. You might be connecting to a server that is pretending to be ${hostname}.`
    case 'other': return reason
  }
}

export function certificateInfo(der: Uint8Array): CertificateInfo {
  const c = new X509Certificate(der)
  return {
    subject: nameOf(c.subject), issuer: nameOf(c.issuer), validFrom: Date.parse(c.validFrom), validTo: Date.parse(c.validTo),
    serialNumber: c.serialNumber, sha1: c.fingerprint, sha256: c.fingerprint256, altNames: altNamesOf(c.subjectAltName), pem: c.toString(),
  }
}

/** One attribute per line becomes `CN=example.com, O=Example`. */
function nameOf(name: string | undefined): string { return (name ?? '').split('\n').filter(Boolean).reverse().join(', ') }

/** Splits `DNS:a, IP Address:::1`; entries with special characters are JSON strings. */
function altNamesOf(text: string | undefined): string[] {
  return [...(text ?? '').matchAll(/(?:^|, )([A-Za-z ]+):("(?:[^"\\]|\\.)*"|[^,]*)/g)].map(([, , value = '']) => {
    if (!value.startsWith('"')) return value
    try { return String(JSON.parse(value)) } catch { return value }
  })
}
