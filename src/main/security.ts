import { app, protocol, session } from 'electron'
import type { IpcMainEvent, IpcMainInvokeEvent } from 'electron'
import { readFile } from 'node:fs/promises'
import { extname } from 'node:path'
import { pageFile } from './page-file.ts'

/** Pages come from `app://ui/`, printouts from `app://print/<id>`. A scheme of our own has no access to `file:` URLs. */
const SCHEME = 'app'
const ORIGIN = `${SCHEME}://ui`
export const PAGE = `${ORIGIN}/index.html`

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.map': 'application/json',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
}
/** Repeats the policy of index.html and adds what a meta element cannot express. */
const PAGE_POLICY = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
const PRINT_POLICY = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'"

const printouts = new Map<string, string>()

/** Makes `html` available to a print window until `release`. */
export function publishPrintout(html: string): { url: string; release(): void } {
  const id = crypto.randomUUID()
  printouts.set(id, html)
  return { url: `${SCHEME}://print/${id}`, release: () => { printouts.delete(id) } }
}

/** Before the `ready` event. */
export function prepareSecurity(): void {
  app.enableSandbox()
  protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { standard: true, secure: true, codeCache: true } }])
  app.on('web-contents-created', (_, contents) => {
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    contents.on('will-attach-webview', e => e.preventDefault())
    contents.on('will-redirect', e => e.preventDefault())
    contents.on('will-frame-navigate', e => e.preventDefault())
  })
}

/** After the `ready` event. */
export function secureSession(pages: string): void {
  const { defaultSession } = session
  // Edit controls read and write the clipboard; pages need nothing else.
  const allowed = (permission: string, url: string) => /^clipboard-(read|sanitized-write)$/.test(permission) && `${url}/`.startsWith(`${ORIGIN}/`)
  defaultSession.setPermissionRequestHandler((_, permission, callback, { requestingUrl }) => callback(allowed(permission, requestingUrl)))
  defaultSession.setPermissionCheckHandler((_, permission, origin) => allowed(permission, origin))
  defaultSession.setDevicePermissionHandler(() => false)
  defaultSession.setSpellCheckerEnabled(false)
  defaultSession.on('will-download', e => e.preventDefault())
  // Pages never load anything from the network; servers are only contacted by the engine.
  defaultSession.webRequest.onBeforeRequest(({ url }, callback) => callback({ cancel: !/^(app|devtools|data|blob):/.test(url) }))
  defaultSession.protocol.handle(SCHEME, async request => {
    const url = new URL(request.url)
    if (url.host === 'print') {
      const html = printouts.get(url.pathname.slice(1))
      return html === undefined ? notFound() : respond(html, '.html', PRINT_POLICY)
    }
    const file = url.host === 'ui' ? pageFile(pages, url.pathname) : undefined
    if (!file) return notFound()
    try { return respond(await readFile(file), extname(file), PAGE_POLICY) } catch { return notFound() }
  })
}

function respond(body: string | Buffer, extension: string, policy: string): Response {
  return new Response(typeof body === 'string' ? body : new Uint8Array(body), { headers: { 'content-type': TYPES[extension] ?? 'application/octet-stream', 'content-security-policy': policy, 'x-content-type-options': 'nosniff' } })
}
function notFound(): Response { return new Response(null, { status: 404 }) }

/** Messages count only when they come from the main frame of one of our own pages. */
export function trusted(e: IpcMainEvent | IpcMainInvokeEvent): boolean {
  const frame = e.senderFrame
  return frame !== null && frame === e.sender.mainFrame && frame.origin === ORIGIN
}
