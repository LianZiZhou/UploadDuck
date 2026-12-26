import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { vi } from 'vitest'
import type { Credentials, Host } from '../../../src/core/contracts/index.ts'
import { descriptors } from '../../../src/protocols/sftp/descriptor.ts'
import { protocol } from '../../../src/protocols/sftp/index.ts'
import type { SftpSession } from '../../../src/protocols/sftp/session.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import type { TestContext, TestContextOptions } from '../../support/context.ts'

export const python = [resolve('.venv-test/Scripts/python.exe'), resolve('.venv-test/bin/python')].find(p => existsSync(p))
export const available = python !== undefined
if (!available) console.warn('SFTP server tests are skipped: .venv-test with asyncssh is missing')

const GIT = 'C:\\Program Files\\Git\\usr\\'
const firstExisting = (paths: string[]) => paths.find(p => existsSync(p))
/** The SFTP server of OpenSSH; Git for Windows contains it as well. */
export const opensshSftpServer = firstExisting(['/usr/lib/openssh/sftp-server', '/usr/libexec/openssh/sftp-server', '/usr/libexec/sftp-server', '/usr/lib/ssh/sftp-server', GIT + 'lib\\ssh\\sftp-server.exe'])
export const posixShell = firstExisting(['/bin/sh', GIT + 'bin\\sh.exe'])
export const sshKeygen = firstExisting(['/usr/bin/ssh-keygen', GIT + 'bin\\ssh-keygen.exe'])
/** As the programs of Git for Windows see it. */
export const posixPath = (path: string): string => process.platform === 'win32' ? path.replace(/^([A-Za-z]):/, (_, d: string) => '/' + d.toLowerCase()).replaceAll('\\', '/') : path
const environment = (tools: string | undefined) => ({
  PATH: [...tools ? [tools] : [], ...process.platform === 'win32' ? [GIT + 'bin'] : [], process.env.PATH].join(delimiter), ...(process.platform === 'win32' && { MSYS: 'winsymlinks:sys' }),
})

export interface ServerConfig {
  root: string
  /** Alternatives of authentication methods; all steps have to succeed. */
  steps?: string[][]
  password?: string
  expired?: string
  /** Authorised public keys and certificate authorities. */
  keys?: string[]
  ca?: string[]
  rounds?: { name?: string; instruction?: string; prompts: [string, boolean][]; answers: string[] }[]
  banner?: string
  hostKeys?: string[]
  sftp?: boolean
  sftpServer?: string | undefined
  /** Path of a shell, or `nologin`, `sftp-only`, `cmd`. */
  shell?: string | undefined
  /** Folder with additional programs for the shell. */
  tools?: string
  /** Character set of file names, for the server of asyncssh. */
  charset?: string
  /** Announced by asyncssh instead of its own; `copy-file` and `space-available` are implemented as well. */
  extensions?: string[]
  /** Reply of `space-available`: total and free bytes of the device, then of the user. */
  space?: number[]
  /** Bytes that one read returns at most. */
  longestRead?: number
  /** Names may consist of any bytes; those above 0x7f are stored as `=E4`. */
  raw?: boolean
  /** Added to every listing. One character per byte. */
  names?: string[]
  /** Seconds. */
  renameDelay?: number
  /** Offset at which one write fails. Those after it succeed. */
  failWrite?: number
  forward?: boolean
  /** Accepts the login service and asks for a password before the client has sent NEWKEYS. */
  hasty?: boolean
  /** Arguments of `asyncssh.create_server`. */
  options?: Record<string, unknown>
}
export type ServerEvent = { event: string } & Record<string, unknown>
export interface TestServer { port: number; events: ServerEvent[]; count(event: string): number; stop(): Promise<void> }

export async function startServer(config: ServerConfig): Promise<TestServer> {
  const child = spawn(python!, [resolve('test/protocols/sftp/server.py'), JSON.stringify({ ...config, env: { ...environment(config.tools), HOME: posixPath(config.root) } })], { stdio: ['pipe', 'pipe', 'pipe'] })
  const events: ServerEvent[] = []
  let errors = ''
  child.stderr.on('data', d => { errors += d })
  const exited = new Promise<void>(r => child.on('exit', () => r()))
  const port = await new Promise<number>((resolvePort, reject) => {
    child.on('exit', code => reject(new Error(`Test server ended with ${code}: ${errors}`)))
    createInterface(child.stdout).on('line', line => {
      const message = JSON.parse(line) as ServerEvent & { port?: number }
      if (message.event === undefined) resolvePort(message.port!)
      else events.push(message)
    })
  })
  return { port, events, count: event => events.filter(e => e.event === event).length, async stop() { child.stdin.end(); await exited } }
}

export function temporaryFolder(name: string): { path: string; remove(): Promise<void> } {
  mkdirSync('.tmp/sftp', { recursive: true })
  const path = mkdtempSync(resolve(`.tmp/sftp/${name}-`))
  // Programs that the server has started may still be about to end.
  return { path, remove: () => vi.waitFor(() => rmSync(path, { recursive: true, force: true }), { timeout: 20_000, interval: 250 }) }
}

/** Never reads the keys, agent and configuration of the user who runs the tests. */
export function sftpContext(options: TestContextOptions = {}): TestContext {
  return createTestContext({ ...options, options: { 'ssh.config.file': join(resolve('.tmp/sftp'), 'missing'), 'ssh.authentication.agent.enable': 'false', ...options.options } })
}
export const sftpSession = (port: number, context: TestContext, host: Partial<Host> = {}): SftpSession =>
  protocol.createSession(testHost(descriptors[0]!, { port, ...host }), descriptors[0]!, context) as SftpSession

export async function connect(port: number, credentials: Credentials = { username: 'user', password: 'secret' }, options: TestContextOptions = {}, host: Partial<Host> = {}): Promise<{ session: SftpSession; context: TestContext }> {
  const context = sftpContext({ credentials, ...options })
  const session = sftpSession(port, context, host)
  await session.connect()
  return { session, context }
}
