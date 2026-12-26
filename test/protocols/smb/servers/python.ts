import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sleep } from '../../../../src/core/util/async.ts'

const root = new URL('../../../../', import.meta.url)
const python = ['.venv-test/Scripts/python.exe', '.venv-test/bin/python'].map(p => fileURLToPath(new URL(p, root))).find(existsSync)
const temp = fileURLToPath(new URL('.tmp/smb', root))

/** Why the servers cannot run here, or undefined. */
export const unavailable: string | undefined = !python ? '.venv-test is missing'
  : spawnSync(python, ['-c', 'import impacket.smbserver, smbprotocol, spnego, win32file'], { stdio: 'ignore' }).status !== 0 ? 'impacket, smbprotocol or pywin32 is not installed in .venv-test' : undefined

export interface PythonProcess {
  process: ChildProcess
  /** For the files of the script; removed when it ends for whatever reason. */
  folder: string
  line(): Promise<string>
  /** Asks the script to end by closing its input. */
  stop(): Promise<void>
  errors(): string
}

/** Starts a script of this folder; its output is read line by line. */
export function startPython(script: string, args: (folder: string) => string[]): PythonProcess {
  mkdirSync(temp, { recursive: true })
  const folder = mkdtempSync(join(temp, 'run-'))
  const child = spawn(python!, [fileURLToPath(new URL(script, import.meta.url)), ...args(folder)], { stdio: 'pipe', env: { ...process.env, PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1', TMP: folder, TEMP: folder } })
  const lines: string[] = []
  const waiting: { resolve: (line: string) => void; reject: (e: Error) => void }[] = []
  let rest = '', errors = '', ended = false
  child.stdin.on('error', () => undefined)
  child.stdout.setEncoding('utf8').on('data', (text: string) => {
    const parts = (rest + text).split(/\r?\n/)
    rest = parts.pop()!
    for (const line of parts) { const w = waiting.shift(); if (w) w.resolve(line); else lines.push(line) }
  })
  child.stderr.setEncoding('utf8').on('data', (text: string) => { errors = (errors + text).slice(-20_000) })
  child.on('exit', () => {
    ended = true
    for (const w of waiting.splice(0)) w.reject(new Error(`${script} ended: ${errors}`))
    // Windows releases the files of a process a little later.
    rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  })
  return {
    process: child, folder,
    errors: () => errors,
    line: () => new Promise((resolve, reject) => {
      const line = lines.shift()
      if (line !== undefined) resolve(line)
      else if (ended) reject(new Error(`${script} ended: ${errors}`))
      else waiting.push({ resolve, reject })
    }),
    async stop() {
      if (ended) return
      const exit = once(child, 'exit')
      child.stdin.end()
      await Promise.race([exit, sleep(3000)])
      child.kill()
      await exit
    },
  }
}
