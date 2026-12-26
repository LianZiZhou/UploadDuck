import { spawn } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'

const python = resolve('.venv-test', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
/** Shown by the skipped suite. */
export const missing = existsSync(python) ? undefined : 'needs .venv-test with wsgidav, cheroot and cryptography'

export interface ServerOptions {
  mount: string
  user: string
  password: string
  locks?: boolean
  /** Refuse uploads without `Content-Length`. */
  requireLength?: boolean
  /** Behave like a CTERA Portal. */
  ctera?: boolean
  /** Portal that only knows the version method of the current SDK. */
  snapshotsOnly?: boolean
  /** Portal that sends the login form elsewhere. */
  loginRedirect?: string
}
export interface LoggedRequest { method: string; path: string; headers: Record<string, string> }
export interface TestServer { port: number; requests: LoggedRequest[]; stop(): Promise<void> }

/** Starts wsgidav over TLS on a free local port. */
export async function startServer(options: ServerOptions): Promise<TestServer> {
  const work = resolve('.tmp/minor-clouds')
  mkdirSync(work, { recursive: true })
  const child = spawn(python, [resolve('test/protocols/freenet/server.py'), JSON.stringify({ ...options, work })], { stdio: ['pipe', 'pipe', 'inherit'] })
  const exited = new Promise<void>(done => child.once('close', () => done()))
  const requests: LoggedRequest[] = []
  const port = await new Promise<number>((started, failed) => {
    createInterface({ input: child.stdout }).on('line', line => {
      const event = JSON.parse(line) as LoggedRequest | { port: number }
      if ('port' in event) started(event.port)
      else requests.push(event)
    })
    child.once('error', failed)
    child.once('close', code => failed(new Error(`Test server ended with ${code}`)))
  })
  return { port, requests, stop: () => { child.stdin.end(); return exited } }
}
