import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { cacheFile } from './kdc.ts'
import type { CacheEntry } from './kdc.ts'
import { formatPrincipal } from '../../../src/core/kerberos/messages.ts'

/** The compiler is part of Windows. */
const compiler = join(process.env.SystemRoot ?? '', 'Microsoft.NET/Framework64/v4.0.30319/csc.exe')
export const canBuild = process.platform === 'win32' && existsSync(compiler)
if (process.platform === 'win32' && !canBuild) console.warn('The C# compiler of Windows is missing: tests with stand-ins for the programs of MIT Kerberos are skipped')

export interface MitPrograms {
  folder: string
  /** Puts a ticket into the memory of the pretended MIT Kerberos, or removes it. */
  set(entry?: CacheEntry, name?: string): void
  mode(text?: string): void
  /** Program, current folder, permissions of the folder of the copy, and arguments of each start since the last call. */
  calls(): string[][]
}
/** Builds stand-ins for klist.exe and kcpytkt.exe. */
export function buildMitPrograms(folder: string): MitPrograms {
  mkdirSync(folder, { recursive: true })
  const at = (name: string) => join(folder, name)
  execFileSync(compiler, ['/nologo', `/out:${at('klist.exe')}`, resolve('test/core/kerberos/mit-programs.cs')], { stdio: 'pipe', windowsHide: true })
  for (const name of ['kcpytkt.exe', 'server.exe']) copyFileSync(at('klist.exe'), at(name))
  return {
    folder,
    set(entry, name = 'API:Initial default ccache') {
      if (!entry) return rmSync(at('listing'), { force: true })
      const user = formatPrincipal(entry.client)
      writeFileSync(at('listing'), `Ticket cache: ${name}\r\nDefault principal: ${user}\r\n\r\nValid starting     Expires            Service principal\r\n12/26/26 08:00:00  12/26/26 18:00:00  ${formatPrincipal(entry.server)}\r\n`)
      writeFileSync(at('ticket'), cacheFile(entry.client, [entry]).subarray(cacheFile(entry.client, []).length))
    },
    mode: text => writeFileSync(at('mode'), text ?? ''),
    calls() {
      const text = existsSync(at('calls')) ? readFileSync(at('calls'), 'utf8') : ''
      rmSync(at('calls'), { force: true })
      return text.split('\n').filter(Boolean).map(l => l.split('|'))
    },
  }
}
