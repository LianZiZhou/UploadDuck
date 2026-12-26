import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import dgram from 'node:dgram'
import net from 'node:net'
import { delimiter, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import type { Environment } from '../../../src/core/kerberos/index.ts'
import { kerby } from './kerby.ts'

const executable = process.platform === 'win32' ? 'java.exe' : 'java'
const homes = [process.env.JAVA_HOME && join(process.env.JAVA_HOME, 'bin'), ...(process.env.PATH ?? '').split(delimiter), 'C:\\Program Files\\Zulu\\zulu-21\\bin']
export const java = homes.filter(h => !!h).map(h => join(h as string, executable)).find(p => existsSync(p))
export const peerInstalled = java !== undefined && kerby !== undefined
if (!java) console.warn('Java is missing: tests with a real Kerberos server and service are skipped')
else if (!kerby) console.warn('Apache Kerby is missing: run `node test/core/kerberos/kerby.ts`. Tests with a real Kerberos server are skipped')

/** Folder of one test file; nothing is read or written elsewhere. */
export function temporaryFolder(): string {
  const base = resolve('.tmp/kerberos')
  mkdirSync(base, { recursive: true })
  return mkdtempSync(join(base, 'run-'))
}

/** Environment of the client under test: neither the tickets nor the configuration of the user are visible. */
export function testEnvironment(folder: string, config: string[], variables: Record<string, string> = {}): Partial<Environment> {
  const file = join(folder, `krb5-${configs++}.conf`)
  writeFileSync(file, config.join('\n'))
  return { variables: { KRB5_CONFIG: file, KRB5CCNAME: join(folder, 'cache'), ...variables }, temporary: folder, username: 'tester' }
}
let configs = 0

/** Free for TCP and UDP. */
export async function freePort(): Promise<number> {
  for (;;) {
    const server = net.createServer().listen(0, '127.0.0.1')
    await new Promise(done => server.once('listening', done))
    const { port } = server.address() as net.AddressInfo
    const socket = dgram.createSocket('udp4')
    const free = await new Promise<boolean>(done => socket.once('error', () => done(false)).bind(port, '127.0.0.1', () => done(true)))
    socket.close()
    await new Promise(done => server.close(done))
    if (free) return port
  }
}

export interface Peer {
  /** Runs a command of `Peer.java` and returns the words of the answer. */
  run(...command: string[]): Promise<string[]>
  close(): Promise<void>
}

export async function startPeer(folder: string, properties: readonly string[] = []): Promise<Peer> {
  const child = spawn(java!, [
    '-XX:-UsePerfData', '-Dfile.encoding=UTF-8', `-Djava.io.tmpdir=${folder}`, `-Duser.home=${folder}`, `-Djava.security.krb5.conf=${join(folder, 'none.conf')}`, ...properties,
    '-cp', kerby!, fileOf('Peer.java'),
  ], { cwd: folder, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  const waiting: { resolve(words: string[]): void; reject(e: Error): void }[] = []
  let errors = ''
  child.stderr.on('data', d => { errors += d })
  createInterface(child.stdout).on('line', line => {
    const answer = /^peer: (ok|error) (.*)$/.exec(line)
    if (answer?.[1] === 'ok') waiting.shift()?.resolve(answer[2]!.split(' '))
    else if (answer) waiting.shift()?.reject(new Error(answer[2]))
  })
  const ended = new Promise<void>(done => child.once('close', () => { for (const w of waiting) w.reject(new Error(`Java ended: ${errors.slice(-3000)}`)); done() }))
  return {
    run: (...command) => new Promise((resolve, reject) => { waiting.push({ resolve, reject }); child.stdin.write(`${command.join(' ')}\n`) }),
    async close() {
      child.stdin.end()
      const timer = setTimeout(() => child.kill(), 5000)
      await ended
      clearTimeout(timer)
    },
  }
}
const fileOf = (name: string) => resolve('test/core/kerberos', name)
