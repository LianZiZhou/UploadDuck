import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'

const python = [resolve('.venv-test/Scripts/python.exe'), resolve('.venv-test/bin/python')].find(existsSync)
export const hasPython = python !== undefined
if (!hasPython) console.warn('Skipping FTP server tests: .venv-test with pyftpdlib is missing')

export interface ServerOptions {
  tls?: 'none' | 'explicit' | 'implicit'
  tlsMax?: '1.2'
  tlsRequired?: boolean
  /** Refuse data connections without TLS session resumption. */
  requireReuse?: boolean
  /** Commands the server does not know. */
  disable?: string[]
  encoding?: string
  /** Address announced by PASV. */
  masquerade?: string
  /** Bytes per second. */
  throttle?: number
  /** Idle seconds. */
  timeout?: number
  maxLoginAttempts?: number
  address?: string
  /** Require a client certificate; it is written to this file with the passphrase `quack`. */
  clientCertificate?: string
}
export interface TestServer {
  port: number
  /** Local folder with the files of the server. */
  root: string
  stop(): Promise<void>
}

/** Runs pyftpdlib with an empty root folder. User `duck`, password `quack`. */
export async function startServer(options: ServerOptions = {}): Promise<TestServer> {
  await mkdir('.tmp/ftp', { recursive: true })
  const root = await mkdtemp(resolve('.tmp/ftp/root-'))
  const child = spawn(python!, ['-W', 'ignore', join('test/protocols/ftp/server.py'), JSON.stringify({ root, ...options })], { stdio: ['ignore', 'pipe', 'pipe'] })
  const errors: string[] = []
  createInterface({ input: child.stderr }).on('line', line => { errors.push(line); if (errors.length > 100) errors.shift() })
  const port = await new Promise<number>((resolvePort, reject) => {
    createInterface({ input: child.stdout }).once('line', line => resolvePort(Number(line)))
    child.once('exit', code => reject(new Error(`pyftpdlib exited with ${code}: ${errors.join('\n')}`)))
  }).catch(async e => { await rm(root, { recursive: true, force: true }); throw e })
  return {
    port, root,
    async stop() {
      const exited = new Promise(done => child.once('exit', done))
      child.kill()
      await exited
      await rm(root, { recursive: true, force: true, maxRetries: 5 })
    },
  }
}
