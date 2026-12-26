import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BackendError } from '../errors.ts'
import { system32 } from '../preferences/files.ts'
import { decodeText } from './text.ts'

/** Registry key. Names of values and sub keys are lower case because the registry ignores case; `name` keeps the spelling. */
export interface RegistryKey { name: string; values: Map<string, string | number>; keys: Map<string, RegistryKey> }

const HIVES: Record<string, string> = { HKCU: 'HKEY_CURRENT_USER', HKLM: 'HKEY_LOCAL_MACHINE' }
export function isRegistryPath(path: string): boolean { return /^(HKEY_[A-Z_]+|HKCU|HKLM)\\/i.test(path) }

function segments(path: string): string[] {
  const [hive = '', ...rest] = path.split('\\')
  return [HIVES[hive.toUpperCase()] ?? hive, ...rest]
}

export function findKey(root: RegistryKey | undefined, path: string): RegistryKey | undefined {
  let key = root
  for (const name of segments(path)) key = key?.keys.get(name.toLowerCase())
  return key
}

function unescape(text: string): string { return text.replace(/\\([\\"])/g, '$1') }

function parseValue(text: string): string | number | undefined {
  if (text.startsWith('"')) return unescape(text.slice(1, text.lastIndexOf('"')))
  const dword = /^dword:([0-9a-f]{1,8})$/i.exec(text)
  if (dword) return parseInt(dword[1]!, 16)
  // REG_EXPAND_SZ is exported as UTF-16 bytes.
  const expand = /^hex\(2\):([0-9a-f,]*)$/i.exec(text)
  if (expand) return Buffer.from(expand[1]!.replaceAll(',', ''), 'hex').toString('utf16le').replace(/\0+$/, '')
  return undefined
}

/** Parses a registration file (`regedit` or `reg export`). The result is a virtual root above the hives. */
export function parseRegistryExport(text: string): RegistryKey {
  if (!/^\s*(Windows Registry Editor Version|REGEDIT4)/.test(text)) throw new BackendError('interoperability', 'Not a registry export')
  const root: RegistryKey = { name: '', values: new Map(), keys: new Map() }
  let key: RegistryKey | undefined
  for (const line of text.replace(/\\\r?\n\s*/g, '').split(/\r?\n/)) {
    const section = /^\[(-?)(.+)\]\s*$/.exec(line)
    if (section) {
      key = section[1] ? undefined : root
      if (key) for (const name of segments(section[2]!)) {
        const next: RegistryKey = key.keys.get(name.toLowerCase()) ?? { name, values: new Map(), keys: new Map() }
        key.keys.set(name.toLowerCase(), next)
        key = next
      }
      continue
    }
    const entry = /^"((?:[^"\\]|\\.)*)"=(.*?)\s*$/.exec(line)
    const value = entry && parseValue(entry[2]!)
    if (key && entry && value !== null && value !== undefined) key.values.set(unescape(entry[1]!).toLowerCase(), value)
  }
  return root
}

function reg(...args: string[]): Promise<boolean> {
  return new Promise(resolve => { execFile(system32('reg.exe'), args, { windowsHide: true, timeout: 15_000 }, error => resolve(!error)) })
}

/** Reads from the registry of this machine. `reg export` is used because the console output of `reg query` loses characters outside the OEM code page. */
export async function queryRegistry(path: string): Promise<RegistryKey | undefined> {
  const directory = await mkdtemp(join(tmpdir(), 'uploadduck-import-'))
  try {
    const file = join(directory, 'export.reg')
    if (!await reg('export', path, file, '/y')) return undefined
    return findKey(parseRegistryExport(decodeText(await readFile(file))), path)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}
