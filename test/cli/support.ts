import { build } from 'esbuild'
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'

export const python = [resolve('.venv-test/Scripts/python.exe'), resolve('.venv-test/bin/python')].find(p => existsSync(p))
if (!python) console.warn('Skipping tests of uduck against real servers: .venv-test is missing')

const base = resolve('.tmp/cli')

/** Bundles the program like scripts/build.mjs, which additionally needs the whole user interface to compile. */
export async function bundle(): Promise<string> {
  const outfile = join(base, `bundle-${process.pid}`, 'cli.cjs')
  await build({
    entryPoints: ['src/cli/index.ts'], outfile, bundle: true, minify: true, platform: 'node', format: 'cjs', target: 'node22', logLevel: 'error', external: ['electron', 'ssh2', '@napi-rs/keyring', 'fsevents'],
    define: { 'import.meta.url': '__importMetaUrl', __VERSION__: '"1.2.3"' }, banner: { js: "const __importMetaUrl = require('node:url').pathToFileURL(__filename).href;" },
  })
  return outfile
}

export interface Result { code: number | null; stdout: string; stderr: string }
export interface RunOptions { env?: Record<string, string>; input?: string; cwd?: string }

/** A user of the computer with folders of its own: the real profile, keys and passwords are out of reach. */
export interface Home {
  path: string
  cli: string
  env: Record<string, string>
  /** Path of a file in the working folder, which is created with this content. */
  file(name: string, content?: string | Buffer): string
  read(name: string): string
  run(args: string[], options?: RunOptions): Promise<Result>
  start(args: string[], options?: RunOptions): { child: ChildProcess; result: Promise<Result> }
  remove(): void
}

export function createHome(cli: string): Home {
  mkdirSync(base, { recursive: true })
  const path = mkdtempSync(join(base, 'home-'))
  const work = join(path, 'work')
  for (const folder of ['work', 'temp', '.ssh', 'support']) mkdirSync(join(path, folder))
  // The agent of the user is reached by a fixed name on Windows.
  writeFileSync(join(path, '.ssh', 'config'), 'Host *\n  IdentityAgent none\n')
  const temp = join(path, 'temp')
  const env: Record<string, string> = {
    ...Object.fromEntries(['PATH', 'Path', 'SystemRoot', 'ComSpec', 'PATHEXT', 'SystemDrive', 'windir'].flatMap(k => process.env[k] === undefined ? [] : [[k, process.env[k]!]])),
    ...(process.versions.electron && { ELECTRON_RUN_AS_NODE: '1' }),
    HOME: path, USERPROFILE: path, APPDATA: join(path, 'appdata'), LOCALAPPDATA: join(path, 'localappdata'), TEMP: temp, TMP: temp, TMPDIR: temp,
    XDG_CONFIG_HOME: join(path, 'config'), XDG_CACHE_HOME: join(path, 'cache'), XDG_STATE_HOME: join(path, 'state'),
    UPLOADDUCK_HOME: join(path, 'support'), UPLOADDUCK_CONNECTION_LOGIN_KEYCHAIN: 'false', UPLOADDUCK_CONNECTION_PROXY_ENABLE: 'false',
  }
  const start: Home['start'] = (args, o = {}) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd: o.cwd ?? work, env: { ...env, ...o.env }, stdio: 'pipe', windowsHide: true })
    const output = { stdout: '', stderr: '' }
    child.stdout.setEncoding('utf8').on('data', d => { output.stdout += d })
    child.stderr.setEncoding('utf8').on('data', d => { output.stderr += d })
    child.stdin.on('error', () => undefined)
    child.stdin.end(o.input ?? '')
    return { child, result: new Promise((done, fail) => { child.on('error', fail); child.on('close', code => done({ code, ...output })) }) }
  }
  return {
    path, cli, env, start,
    file(name, content) {
      const target = join(work, name)
      if (content !== undefined) { mkdirSync(dirname(target), { recursive: true }); writeFileSync(target, content) }
      return target
    },
    read: name => readFileSync(join(work, name), 'utf8'),
    run: (args, o) => start(args, o).result,
    remove: () => rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
  }
}

export interface Dialogue { output: string; code: number; /** Pattern that never appeared. */ missing: string | null }
/** Runs uduck in a terminal. Every step waits for a pattern in the output and then types the text. The console of Windows omits spaces at the end. */
export async function converse(home: Home, args: string[], steps: [pattern: string, input: string][], options: RunOptions & { timeout?: number } = {}): Promise<Dialogue> {
  const { TERM: _, ...env } = { ...home.env, ...options.env }
  const config = { command: [process.execPath, home.cli, ...args], cwd: options.cwd ?? home.file('.'), steps, timeout: options.timeout ?? 15 }
  const child = spawn(python!, [resolve('test/cli/terminal.py'), JSON.stringify(config)], { env: { ...env, TERM: 'xterm-256color', PYTHONUTF8: '1' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  let output = '', errors = ''
  child.stdout.setEncoding('utf8').on('data', d => { output += d })
  child.stderr.on('data', d => { errors += d })
  await new Promise(done => child.on('close', done))
  if (!output) throw new Error(`The pseudo terminal failed: ${errors}`)
  return JSON.parse(output) as Dialogue
}

export interface PythonServer { port: number; root: string; lines: string[]; stop(): Promise<void> }

/** Starts a test server with an empty folder. `args` gets the folder; `port` reads the port from a line of output. */
async function startPython(args: (root: string) => string[], port: (line: string) => number | undefined, stream: 'stdout' | 'stderr' = 'stdout'): Promise<PythonServer> {
  mkdirSync(base, { recursive: true })
  const root = mkdtempSync(join(base, 'server-'))
  const child = spawn(python!, args(root), { stdio: 'pipe', windowsHide: true, env: { ...process.env, AWS_ACCESS_KEY_ID: 'test', AWS_SECRET_ACCESS_KEY: 'test', PYTHONUNBUFFERED: '1' } })
  const exited = new Promise<void>(done => child.once('exit', () => done()))
  const lines: string[] = []
  let errors = ''
  child.stderr.on('data', d => { errors += d })
  const found = await new Promise<number>((done, fail) => {
    createInterface(child[stream]).on('line', line => { lines.push(line); const n = port(line); if (n) done(n) })
    child.once('exit', code => fail(new Error(`The test server ended with ${code}: ${errors}`)))
  })
  return { port: found, root, lines, async stop() { child.kill(); await exited; rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } }
}

/** asyncssh; user `user`, password `secret` unless configured otherwise. */
export const startSftp = (config: Record<string, unknown> = {}) => startPython(root => [resolve('test/protocols/sftp/server.py'), JSON.stringify({ root, ...config })], line => (JSON.parse(line) as { port?: number }).port)
/** pyftpdlib; user `duck`, password `quack`. */
export const startFtp = (config: Record<string, unknown> = {}) => startPython(root => [resolve('test/protocols/ftp/server.py'), JSON.stringify({ root, ...config })], Number)
/** wsgidav; user `tester`, password `s3cret:pass`. */
export const startWebdav = () => startPython(root => [resolve('test/protocols/webdav/wsgidav_server.py'), root, 'basic'], Number)
/** moto; accepts every access key. */
export const startS3 = () => startPython(() => ['-m', 'moto.server', '-H', '127.0.0.1', '-p', '0'], line => Number(/Running on http:\/\/127\.0\.0\.1:(\d+)/.exec(line)?.[1]) || undefined, 'stderr')
