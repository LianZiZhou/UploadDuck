import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Logger } from '../contracts/context.ts'
import { BackendError } from '../errors.ts'

export type RedirectParameters = Record<string, string>

/** One expected OAuth redirect. */
export interface RedirectReceiver {
  /** The configured URI with the real port. */
  readonly redirectUri: string
  /** Resolves with the query of the first redirect that carries `state` (any, when undefined). */
  wait(state: string | undefined, signal?: AbortSignal): Promise<RedirectParameters>
  close(): void
}

/** Receives redirects of the browser: on a loopback port, or as a custom scheme URL opened by the operating system. */
export interface RedirectBroker {
  expect(redirectUri: string): Promise<RedirectReceiver>
  /** Delivers a custom scheme URL. False when nobody waits for it. */
  handleCallback(url: string): boolean
}

interface Waiter { redirectUri: string; state: string | undefined; accept(parameters: RedirectParameters): void }

export function createRedirectBroker(log: Logger): RedirectBroker {
  /** Logins that wait for a custom scheme URL. */
  const waiters = new Set<Waiter>()

  return {
    async expect(redirectUri) {
      const url = URL.parse(redirectUri)
      if (!url) throw new BackendError('invalid-argument', 'The redirect URI of the connection profile is not valid')
      const loopback = url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
      return loopback ? listen(redirectUri, url, log) : customScheme(redirectUri, waiters)
    },
    handleCallback(text) {
      const url = URL.parse(text)
      if (!url) return false
      const parameters = Object.fromEntries(url.searchParams)
      const waiter = [...waiters].find(w => w.state === undefined ? sameTarget(url, w.redirectUri) : w.state === parameters.state)
      if (!waiter) { log.warn('Ignored an unexpected sign-in redirect', { scheme: url.protocol }); return false }
      waiter.accept(parameters)
      return true
    },
  }
}

function sameTarget(url: URL, redirectUri: string): boolean {
  const expected = new URL(redirectUri)
  return url.protocol === expected.protocol && url.host === expected.host && url.pathname === expected.pathname
}

/** A promise that ends with a redirect, an abort or `fail`. */
function createWait(): { wait(signal?: AbortSignal): Promise<RedirectParameters>; accept(p: RedirectParameters): void; fail(e: Error): void } {
  const { promise, resolve, reject } = Promise.withResolvers<RedirectParameters>()
  promise.catch(() => undefined)
  return {
    accept: resolve, fail: reject,
    wait(signal) {
      const onAbort = () => reject(new BackendError('canceled'))
      if (signal?.aborted) onAbort()
      signal?.addEventListener('abort', onAbort, { once: true })
      return promise.finally(() => signal?.removeEventListener('abort', onAbort))
    },
  }
}

function customScheme(redirectUri: string, waiters: Set<Waiter>): RedirectReceiver {
  const pending = createWait()
  const waiter: Waiter = { redirectUri, state: undefined, accept: pending.accept }
  return {
    redirectUri,
    wait(state, signal) { waiter.state = state; waiters.add(waiter); return pending.wait(signal) },
    close() { waiters.delete(waiter); pending.fail(new BackendError('canceled')) },
  }
}

/** RFC 8252, section 7.3: a web server on the loopback interface that serves one redirect. */
async function listen(redirectUri: string, url: URL, log: Logger): Promise<RedirectReceiver> {
  const pending = createWait()
  let expected: { state: string | undefined } | undefined
  const server = http.createServer((request, response) => {
    const target = URL.parse(request.url ?? '', 'http://localhost')
    // Browsers also ask for /favicon.ico.
    if (request.method !== 'GET' || target?.pathname !== url.pathname) return void response.writeHead(404, { connection: 'close' }).end()
    const parameters = Object.fromEntries(target.searchParams)
    if (!expected || target.search === '' || (expected.state !== undefined && parameters.state !== expected.state)) {
      log.warn('Ignored a sign-in redirect that does not belong to this login')
      return sendPage(response, 400, 'Sign-in failed', 'This sign-in request is unknown or has expired. Please try again in UploadDuck.')
    }
    expected = undefined
    response.once('close', () => pending.accept(parameters))
    if (parameters.error) sendPage(response, 200, 'Sign-in failed', parameters.error_description || parameters.error)
    else sendPage(response, 200, 'Sign-in complete', 'You can close this window and return to UploadDuck.')
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', (e: NodeJS.ErrnoException) => reject(new BackendError('local-io', e.code === 'EADDRINUSE' ? `Port ${url.port} is needed to sign in but is used by another application` : `Cannot wait for the browser: ${e.message}`, { cause: e })))
    server.listen(Number(url.port || 80), url.hostname === '[::1]' ? '::1' : '127.0.0.1', resolve)
  })
  const { port } = server.address() as AddressInfo
  return {
    // Providers compare the text, so only the port placeholder is replaced.
    redirectUri: redirectUri.replace(/^(http:\/\/[^/?#]*):0(?=[/?#]|$)/i, `$1:${port}`),
    wait(state, signal) { expected = { state }; return pending.wait(signal) },
    close() { server.close(); server.closeAllConnections(); pending.fail(new BackendError('canceled')) },
  }
}

function sendPage(response: http.ServerResponse, status: number, title: string, text: string): void {
  const escape = (s: string) => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
  response.writeHead(status, {
    'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', connection: 'close',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
  }).end(`<!doctype html><html lang="en"><title>UploadDuck</title><style>body{margin:0;height:100vh;display:grid;place-items:center;background:#008080;font:13px Tahoma,"MS Sans Serif",sans-serif}main{width:360px;background:silver;border:2px outset #fff}h1{margin:2px;padding:3px 6px;background:navy;color:#fff;font-size:13px}p{margin:20px 16px}</style><main><h1>${escape(title)}</h1><p>${escape(text)}</p></main></html>`)
}
