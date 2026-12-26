import { execFile, spawn } from 'node:child_process'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { join, win32 } from 'node:path'
import { promisify } from 'node:util'
import { createSingleFlight } from '../auth/single-flight.ts'
import { BackendError } from '../errors.ts'
import { system32 } from '../preferences/files.ts'
import { throwIfAborted } from '../util/async.ts'
import { readCacheFile } from './ccache.ts'
import type { CredentialCache } from './ccache.ts'
import type { Call, Environment } from './environment.ts'

/**
 * MIT Kerberos for Windows keeps tickets in the memory of a process that only its libraries can talk to. Its programs klist and
 * kcpytkt copy the login ticket to a private file, which is deleted as soon as it has been read.
 */
export interface MitOptions {
  /** Folder with the programs. Only the user may choose it, as they are run. */
  directory?: string
  /** Without `directory`, look in Program Files. */
  find: boolean
}

/** Milliseconds for each program. The first one may have to start the process that holds the tickets. */
const TIME_LIMIT = 10_000
const MAX_OUTPUT = 64 * 1024
/** Every login asks twice, and transfers open several connections at once. */
const REUSE_TIME = 10_000
const share = createSingleFlight()
let recent: { key: string; cache: CredentialCache; until: number } | undefined

/** Folder that has both programs. */
export async function findPrograms({ directory, find }: MitOptions, { platform, variables: v }: Environment): Promise<string | undefined> {
  if (platform !== 'win32') return undefined
  const folders = directory ? [directory] : find ? [v.ProgramW6432, v.ProgramFiles, v['ProgramFiles(x86)']].flatMap(p => p ? [win32.join(p, 'MIT\\Kerberos\\bin')] : []) : []
  for (const folder of new Set(folders)) {
    // Any other path would depend on the current folder or drive.
    if (!/^([a-z]:[\\/]|\\\\)/i.test(folder)) continue
    const files = await Promise.all(['klist.exe', 'kcpytkt.exe'].map(name => stat(win32.join(folder, name)).then(s => s.isFile(), () => false)))
    if (files.every(Boolean)) return folder
  }
  return undefined
}

/** Login ticket in the cache `name`, or in the default one. Undefined when there is none or the programs are missing. */
export async function copyTicket(options: MitOptions, call: Call, name?: string): Promise<CredentialCache | undefined> {
  const { environment, log, signal } = call
  const folder = await findPrograms(options, environment)
  if (!folder) return undefined
  const key = JSON.stringify([folder, name, environment.variables.KRB5CCNAME])
  if (recent?.key === key && recent.until > Date.now()) return recent.cache
  recent = undefined
  return share(key, signal, async abort => {
    const cache = await copy(folder, environment, abort, name).catch((e: unknown) => {
      throwIfAborted(abort)
      log.warn('Cannot copy the ticket of MIT Kerberos', { reason: (e as Error).message })
      return undefined
    })
    if (cache) recent = { key, cache, until: Date.now() + REUSE_TIME }
    return cache
  })
}

async function copy(folder: string, e: Environment, signal: AbortSignal, name?: string): Promise<CredentialCache | undefined> {
  const run = (program: string, args: string[]) => runProgram(folder, program, args, e, signal)
  const { output } = await run('klist.exe', name ? ['-c', name] : [])
  const source = /^Ticket cache: (.+?)\r?$/m.exec(output)?.[1]
  const [, user, realm] = /^Default principal: ((?:\\.|[^\\@\r\n])+)@(.+?)\r?$/m.exec(output) ?? []
  if (!source || !user || !realm) return undefined
  const temporary = await mkdtemp(join(e.temporary, 'uploadduck-'))
  try {
    const { username } = userInfo()
    const account = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${username}` : username
    await promisify(execFile)(system32('icacls.exe'), [temporary, '/inheritance:r', '/grant:r', `${account}:(OI)(CI)F`], { windowsHide: true, timeout: TIME_LIMIT })
    const file = join(temporary, 'ticket')
    // kcpytkt appends to an existing cache.
    await writeFile(file, emptyCache(user, realm), { flag: 'wx' })
    const { code } = await run('kcpytkt.exe', ['-c', source, `FILE:${file}`, `krbtgt/${realm}@${realm}`])
    if (code !== 0) throw new BackendError('local-io', `kcpytkt.exe ended with ${code}`)
    return await readCacheFile(file, source)
  } finally { await rm(temporary, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }) }
}

/** Header of a credential cache, version 4. The names are quoted like klist prints them. */
function emptyCache(user: string, realm: string): Buffer {
  const unquote = (text: string) => text.replace(/\\(.)/gsu, (_, c: string) => ({ n: '\n', t: '\t', b: '\b', 0: '\0' })[c] ?? c)
  const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b }
  const text = (value: string) => { const b = Buffer.from(unquote(value), 'utf8'); return Buffer.concat([u32(b.length), b]) }
  const parts = user.match(/(?:\\.|[^\\/])+/gsu) ?? []
  return Buffer.concat([Buffer.from([5, 4, 0, 0]), u32(1), u32(parts.length), text(realm), ...parts.map(text)])
}

/** Runs a program of MIT Kerberos by its full path, in its own folder and without a shell. Resolves only after it has ended. */
function runProgram(folder: string, program: string, args: string[], e: Environment, signal: AbortSignal): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new BackendError('canceled'))
    const child = spawn(win32.join(folder, program), args, { cwd: folder, env: e.variables, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    let failure: BackendError | undefined
    let output = Buffer.alloc(0)
    const stop = (reason: BackendError) => { failure ??= reason; child.kill() }
    const onAbort = () => stop(new BackendError('canceled'))
    const timer = setTimeout(() => stop(new BackendError('connection-timeout', `${program} does not end`)), TIME_LIMIT)
    const finish = (code: number | null, error = failure) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      if (error) reject(error); else resolve({ code, output: output.toString('utf8') })
    }
    signal.addEventListener('abort', onAbort, { once: true })
    child.stdout.on('data', (data: Buffer) => { if (output.length < MAX_OUTPUT) output = Buffer.concat([output, data]) })
    child.once('error', cause => finish(null, new BackendError('local-io', `${program} cannot be started`, { cause })))
    // The process that klist starts might keep the output open.
    child.once('exit', () => { setTimeout(() => child.stdout.destroy(), 500).unref() })
    child.once('close', code => finish(code))
  })
}
