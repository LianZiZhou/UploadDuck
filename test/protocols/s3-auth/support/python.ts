import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { resolve } from 'node:path'

const windows = process.platform === 'win32'
export const PYTHON = resolve('.venv-test', windows ? 'Scripts/python.exe' : 'bin/python')
export const hasPython = existsSync(PYTHON)
if (!hasPython) console.warn('Skipped: .venv-test with moto and botocore is missing')

/** boto3 and moto must not read the AWS configuration of the user. */
const isolated = { ...process.env, AWS_CONFIG_FILE: resolve('.tmp/s3-auth/none'), AWS_SHARED_CREDENTIALS_FILE: resolve('.tmp/s3-auth/none') }

/** Runs a script and parses its JSON output. */
export function python<T>(script: string, args: string[] = [], env: Record<string, string> = {}): T {
  const r = spawnSync(PYTHON, ['-c', script, ...args], { encoding: 'utf8', env: { ...isolated, ...env }, windowsHide: true })
  if (r.status !== 0) throw new Error(r.stderr || String(r.error))
  return JSON.parse(r.stdout) as T
}

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const s = createServer().once('error', fail).listen(0, '127.0.0.1', () => { const { port } = s.address() as AddressInfo; s.close(() => done(port)) })
  })
}

export interface Moto { url: string; stop(): Promise<void>; reset(): Promise<void>; /** From now on only signed and permitted requests are answered. */ enforce(): Promise<void> }

export async function startMoto(): Promise<Moto> {
  const port = await freePort()
  const child = spawn(PYTHON, ['-m', 'moto.server', '-H', '127.0.0.1', '-p', String(port)], { stdio: 'ignore', windowsHide: true, env: isolated })
  const url = `http://127.0.0.1:${port}`
  const exited = new Promise<void>(done => child.once('exit', () => done()))
  for (let i = 0; ; i++) {
    if (await fetch(url + '/moto-api/data.json').then(r => r.ok, () => false)) break
    if (i > 150 || child.exitCode !== null) { child.kill(); throw new Error('moto did not start') }
    await new Promise(r => setTimeout(r, 200))
  }
  const post = async (path: string, body?: string) => { const r = await fetch(url + path, { method: 'POST', ...(body && { body }) }); if (!r.ok) throw new Error(`${path}: ${r.status}`) }
  return {
    url, stop: async () => { child.kill(); await exited },
    reset: async () => { await post('/moto-api/reset-auth', 'inf'); await post('/moto-api/reset') },
    enforce: () => post('/moto-api/reset-auth', '0'),
  }
}
