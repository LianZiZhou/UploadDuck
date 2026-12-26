import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { createServer, connect } from 'node:net'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'

export const python = resolve(process.platform === 'win32' ? '.venv-test/Scripts/python.exe' : '.venv-test/bin/python')
export const hasPython = existsSync(python)

async function freePort(): Promise<number> {
  const probe = createServer().listen(0, '127.0.0.1')
  await new Promise(r => probe.once('listening', r))
  const { port } = probe.address() as AddressInfo
  await new Promise(r => probe.close(r))
  return port
}

function reachable(port: number): Promise<boolean> {
  return new Promise(done => {
    const socket = connect(port, '127.0.0.1')
    socket.once('connect', () => { socket.destroy(); done(true) })
    socket.once('error', () => done(false))
  })
}

/** Starts wsgidav, the independent WebDAV server that stores the files. `mounts` maps URL paths to folders. */
export async function startWsgidav(work: string, mounts: Record<string, string>): Promise<{ port: number; stop(): Promise<void> }> {
  await mkdir(work, { recursive: true })
  const port = await freePort()
  const config = join(work, 'wsgidav.json')
  await writeFile(config, JSON.stringify({
    host: '127.0.0.1', port, server: 'cheroot', provider_mapping: mounts, simple_dc: { user_mapping: { '*': true } }, verbose: 1,
    property_manager: true, lock_storage: true, honor_mtime_header: true, dir_browser: { enable: false },
  }))
  const child = spawn(python, ['-m', 'wsgidav.server.server_cli', '--config', config], { stdio: 'ignore', windowsHide: true })
  const exited = new Promise<void>(r => child.once('exit', () => r()))
  for (let i = 0; !await reachable(port); i++) {
    if (i > 150 || child.exitCode !== null) { child.kill(); throw new Error('wsgidav did not start') }
    await new Promise(r => setTimeout(r, 100))
  }
  return { port, stop: async () => { child.kill(); await exited } }
}
