import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

export const python = resolve(process.platform === 'win32' ? '.venv-test/Scripts/python.exe' : '.venv-test/bin/python')
export const hasPython = existsSync(python)

/** Starts wsgidav, the independent WebDAV server that stores the files. `mounts` maps URL paths to folders. */
export async function startWsgidav(mounts: Record<string, string>): Promise<{ port: number; stop(): Promise<void> }> {
  const child = spawn(python, [fileURLToPath(new URL('wsgidav_server.py', import.meta.url)), JSON.stringify(mounts)], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true })
  const exited = new Promise<void>(done => child.once('exit', () => done()))
  // Picked by the server itself: a port that was free a moment ago may belong to somebody else by now.
  const port = await new Promise<number>((done, fail) => {
    createInterface({ input: child.stdout }).once('line', line => done(Number(line)))
    child.once('exit', code => fail(new Error(`wsgidav exited with ${code}`)))
  })
  return { port, async stop() { child.stdin.end(); await exited } }
}
