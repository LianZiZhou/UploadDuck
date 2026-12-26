import { readFile } from 'node:fs/promises'
import tls from 'node:tls'
import { BackendError, toBackendError } from '../../core/errors.ts'

/** Reads a PKCS#12 client certificate. Rejects with `login-failure` when the passphrase does not fit. */
export async function loadCertificate(path: string, passphrase?: string): Promise<{ pfx: Uint8Array; passphrase?: string }> {
  const pfx = await readFile(path).catch(e => { throw toBackendError(e, { path, fallback: 'local-not-found' }) })
  const certificate = { pfx, ...(passphrase !== undefined && { passphrase }) }
  try {
    tls.createSecureContext(certificate)
  } catch (e) {
    if (/mac|pass|decrypt/i.test(String((e as Error).message))) throw new BackendError('login-failure', 'The passphrase of the client certificate is missing or wrong', { path, cause: e })
    throw new BackendError('invalid-argument', 'The client certificate cannot be read. Choose a PKCS#12 file (.p12 or .pfx).', { path, cause: e })
  }
  return certificate
}

/** Whether the server refused the connection because it wants a client certificate. */
export function certificateRequired(e: BackendError): boolean {
  return e.code === 'ssl-failure' && (e.status === 496 || /certificate.required|handshake.failure|bad.certificate/i.test(`${e.status} ${e.message}`))
}
