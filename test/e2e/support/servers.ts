import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { createCertificate } from '../../interop/certificates.ts'
import { PYTHON, ROOT } from './folders.ts'
import type { Profile } from './profile.ts'

export const hasServers = existsSync(PYTHON)

/** A server program with a folder of files. */
export interface Server {
  readonly port: number
  /** Folder that clients see as `/`. */
  readonly root: string
  /** Ends the process at once, which resets all connections. */
  cut(): Promise<void>
  /** Starts the same server on the same port again, optionally with another configuration. */
  again(change?: Record<string, unknown>): Promise<void>
  /** SFTP only: bytes of file contents since the start of the process. */
  traffic(): Promise<{ read: number; written: number }>
}
export interface Servers {
  /** asyncssh. User `duck`. `rate` limits bytes per second. */
  sftp(options: { password: string; rate?: number }): Promise<Server>
  /** pyftpdlib with explicit TLS and a self-signed certificate. User `duck`, password `quack`. */
  ftps(): Promise<Server>
  /** wsgidav behind TLS with a self-signed certificate. User `tester`, password `s3cret:pass`. */
  webdav(): Promise<Server>
  /** moto behind a gate that verifies signatures. */
  s3(): Promise<Server>
  close(): void
}
export const S3_KEY = 'AKIAIOSFODNN7EXAMPLE'
export const S3_SECRET = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'

export function createServers(profile: Profile): Servers {
  const running = new Set<ChildProcess>()
  let count = 0
  const stopAll = () => { for (const child of running) child.kill('SIGKILL') }
  process.once('exit', stopAll)

  /** Runs a script that prints its port in the first line. */
  function run(script: string, args: string[]): Promise<{ child: ChildProcess; port: number }> {
    if (!hasServers) throw new Error('.venv-test with the packages of test/requirements.txt is missing')
    const child = spawn(PYTHON, [join(ROOT, 'test', script), ...args], { cwd: profile.folder, env: { ...profile.env, PYTHONDONTWRITEBYTECODE: '1' }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    running.add(child)
    let errors = ''
    child.stderr.on('data', d => { errors += d })
    return new Promise((done, fail) => {
      child.once('error', fail)
      child.once('exit', code => { running.delete(child); fail(new Error(`${script} ended with ${code}: ${errors}`)) })
      createInterface(child.stdout).once('line', line => done({ child, port: Number(/\d+/.exec(line)?.[0]) }))
    })
  }
  async function serve(script: string, root: string, args: (port: number, change: Record<string, unknown>) => string[]): Promise<Server> {
    let now = await run(script, args(0, {}))
    const { port } = now
    return {
      port, root,
      cut: () => new Promise(done => { now.child.once('exit', () => done()); now.child.kill('SIGKILL') }),
      async again(change = {}) { now = await run(script, args(port, change)) },
      traffic: () => new Promise(done => {
        createInterface(now.child.stdout!).once('line', line => done(JSON.parse(line) as { read: number; written: number }))
        now.child.stdin!.write('\n')
      }),
    }
  }
  const folder = (name: string) => profile.make(`servers/${name}-${++count}`)

  return {
    sftp(options) {
      const root = folder('sftp')
      return serve('e2e/support/sftp.py', root, (port, change) => [JSON.stringify({ hostKey: `${root}.key`, ...options, ...change, root, port })])
    },
    ftps() {
      const root = folder('ftps')
      return serve('protocols/ftp/server.py', root, () => [JSON.stringify({ root, tls: 'explicit', tlsRequired: true })])
    },
    webdav() {
      const root = folder('webdav')
      const { pem, key } = createCertificate('localhost')
      writeFileSync(`${root}.pem`, pem)
      writeFileSync(`${root}.key`, key)
      return serve('protocols/webdav/wsgidav_server.py', root, () => [root, 'basic', `tls=${root}.pem|${root}.key`])
    },
    s3() { return serve('protocols/s3/server.py', folder('s3'), () => []) },
    close() { process.off('exit', stopAll); stopAll() },
  }
}