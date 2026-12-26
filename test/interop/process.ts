import { spawn } from 'node:child_process'
import { randomInt, randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import net from 'node:net'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ROOT, run } from './install.ts'

/** Everything the servers write is below this folder. */
export const DATA = join(ROOT, '.tmp', 'real-servers')
const RUNNING = join(DATA, 'running')
const SUPERVISOR = fileURLToPath(new URL('./supervisor.mjs', import.meta.url))

export interface Program {
  command: string
  args: string[]
  cwd?: string
  env?: Record<string, string>
  /** Ports that are open as soon as the server is ready. */
  ports: number[]
  /** A further check, once the ports are open. */
  ready?: () => Promise<boolean>
  /** Milliseconds until the server has to be ready. */
  patience?: number
}
/** A server process with its data folder. */
export interface Service {
  readonly folder: string
  readonly pid: number
  /** Ends the process like a crash and keeps the data. */
  kill(): Promise<void>
  start(): Promise<void>
  /** Ends the process and removes the data. */
  close(): Promise<void>
  output(): string
}

/** Creates an empty folder for the data of a server. */
export function dataFolder(name: string): string {
  const folder = join(DATA, `${name}-${randomUUID().slice(0, 8)}`)
  mkdirSync(folder, { recursive: true })
  return folder
}

/**
 * Free ports of the loopback interface, all different. They lie below the range from which systems take the ports of outgoing
 * connections: another program could get the port of a server while it is restarted.
 */
export async function freePorts(count: number): Promise<number[]> {
  const ports = new Set<number>()
  while (ports.size < count) {
    const port = randomInt(20_000, 32_000)
    const free = await new Promise<boolean>(done => {
      const server = net.createServer().once('error', () => done(false)).listen({ port, host: '127.0.0.1', exclusive: true }, () => server.close(() => done(true)))
    })
    if (free) ports.add(port)
  }
  return [...ports]
}

function accepts(port: number): Promise<boolean> {
  return new Promise(done => {
    const socket = net.connect({ host: '127.0.0.1', port })
    const end = (ok: boolean) => { socket.destroy(); done(ok) }
    socket.once('connect', () => end(true)).once('error', () => end(false)).setTimeout(1000, () => end(false))
  })
}
/** Addresses outside of the loopback interface on which `pid` or one of its child processes listens. */
export async function exposed(pid: number): Promise<string[]> {
  if (process.platform !== 'win32') return []
  const system = join(process.env.SystemRoot!, 'System32')
  const query = 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }'
  const [table, sockets] = await Promise.all([
    run(join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', query]),
    run(join(system, 'netstat.exe'), ['-ano']),
  ])
  const parents = table.trim().split(/\r?\n/).map(l => l.split(' ').map(Number) as [number, number])
  const family = new Set([pid])
  for (let size = 0; size !== family.size;) { size = family.size; for (const [child, parent] of parents) if (family.has(parent)) family.add(child) }
  return sockets.split(/\r?\n/).map(l => l.trim().split(/\s+/)).flatMap(fields => {
    const [protocol, local = '', remote = ''] = fields
    // Listening sockets have port 0 or `*` as remote side; the owner is the last field.
    if (!/^(TCP|UDP)$/.test(protocol ?? '') || !/:[0*]$/.test(remote) || !family.has(Number(fields.at(-1)))) return []
    return /^(127\.|\[::1\])/.test(local) ? [] : [`${protocol} ${local}`]
  })
}
const pause = (ms: number) => new Promise(done => setTimeout(done, ms))

/** Servers see neither the profile folder nor the credentials of the user, and leave nothing outside of their folder. */
export function environment(folder: string, own: Record<string, string> = {}): Record<string, string> {
  const home = join(folder, 'home')
  mkdirSync(home, { recursive: true })
  const kept = ['SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS', 'ProgramFiles']
  const root = process.env.SystemRoot ?? 'C:\\Windows'
  return {
    ...Object.fromEntries(kept.flatMap(k => process.env[k] === undefined ? [] : [[k, process.env[k]!]])),
    PATH: process.platform === 'win32' ? `${root}\\System32;${root}` : process.env.PATH ?? '',
    ...Object.fromEntries(['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'ProgramData', 'ALLUSERSPROFILE', 'TEMP', 'TMP', 'TMPDIR'].map(k => [k, home])),
    ...own,
  }
}

/** Starts a program below the supervisor and waits until it is ready. One that listens outside of the loopback interface is stopped. */
export async function launch(folder: string, program: Program): Promise<Service> {
  await sweep()
  mkdirSync(RUNNING, { recursive: true })
  let process_: { ended: boolean; pid: number; end(keep: boolean): Promise<void> } | undefined
  let verified = false
  const output = () => { try { return readFileSync(join(folder, 'output.log'), 'utf8') } catch { return '' } }

  async function start(): Promise<void> {
    if (process_) throw new Error('The server is already running')
    const order = {
      command: program.command, args: program.args, cwd: program.cwd ?? folder, env: environment(folder, program.env), folder,
      record: join(RUNNING, `${randomUUID()}.json`),
    }
    const supervisor = spawn(process.execPath, [SUPERVISOR, JSON.stringify(order)], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true })
    const exited = new Promise<void>(done => supervisor.once('exit', () => done()))
    const state = { ended: false, pid: 0, async end(keep: boolean) { if (keep) supervisor.stdin.write('keep\n'); supervisor.stdin.end(); await exited } }
    supervisor.stdin.on('error', () => undefined)
    supervisor.stdout.on('data', d => { const s = String(d); state.pid = Number(/^started (\d+)/m.exec(s)?.[1] ?? state.pid); if (/^(exit|failed)/m.test(s)) state.ended = true })
    supervisor.once('exit', () => { state.ended = true })
    process_ = state
    const { ports, ready, patience = 60_000 } = program
    const check = async () => (await Promise.all(ports.map(accepts))).every(Boolean) && (!ready || await ready().catch(() => false))
    for (const end = Date.now() + patience; !await check(); await pause(50)) {
      if (!state.ended && Date.now() < end) continue
      const text = output().slice(-6000), problem = state.ended ? 'has ended' : `is not ready after ${patience / 1000} seconds`
      await close()
      throw new Error(`${basename(program.command)} ${problem}:\n${text}`)
    }
    if (verified) return
    const open = await exposed(state.pid)
    if (open.length) { await close(); throw new Error(`${basename(program.command)} is reachable from other computers: ${open.join(', ')}`) }
    verified = true
  }
  async function kill(): Promise<void> { const p = process_; process_ = undefined; await p?.end(true) }
  async function close(): Promise<void> {
    const p = process_
    process_ = undefined
    await p?.end(false)
    rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
  await start()
  return { folder, get pid() { return process_?.pid ?? 0 }, kill, start, close, output }
}

interface Record_ { supervisor: number; pid: number; command: string; folder: string }
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM' } }

/** Stops servers whose supervisor was killed, and with `all` those of running tests too. Returns their commands. */
export async function sweep(all = false): Promise<string[]> {
  const stopped: string[] = []
  let files: string[]
  try { files = readdirSync(RUNNING) } catch { return stopped }
  for (const name of files) {
    const path = join(RUNNING, name)
    let record: Record_
    try { record = JSON.parse(readFileSync(path, 'utf8')) as Record_ } catch { continue }
    if (alive(record.supervisor) && !all) continue
    // Process numbers are reused: only a process that still runs the same program is ours.
    if (alive(record.pid) && await runs(record)) {
      await run(join(process.env.SystemRoot!, 'System32', 'taskkill.exe'), ['/PID', String(record.pid), '/T', '/F']).catch(() => undefined)
      stopped.push(record.command)
    }
    if (record.folder.startsWith(DATA)) rmSync(record.folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
    rmSync(path, { force: true })
  }
  // Folders of test runs that were killed.
  if (all) for (const name of readdirSync(DATA)) if (/^[a-z0-9-]+-[0-9a-f]{8}$/.test(name)) rmSync(join(DATA, name), { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  return stopped
}
async function runs({ pid, command }: Record_): Promise<boolean> {
  const list = await run(join(process.env.SystemRoot!, 'System32', 'tasklist.exe'), ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH']).catch(() => '')
  return list.toLowerCase().startsWith(`"${basename(command).toLowerCase()}"`)
}
