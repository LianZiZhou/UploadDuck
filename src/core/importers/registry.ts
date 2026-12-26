import { execFile } from 'node:child_process'
import { BackendError } from '../errors.ts'
import { system32 } from '../preferences/files.ts'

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

/** Finds or creates a key below the virtual root. */
function openKey(root: RegistryKey, path: string): RegistryKey {
  let key = root
  for (const name of segments(path)) {
    const next: RegistryKey = key.keys.get(name.toLowerCase()) ?? { name, values: new Map(), keys: new Map() }
    key.keys.set(name.toLowerCase(), next)
    key = next
  }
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
    if (section) { key = section[1] ? undefined : openKey(root, section[2]!); continue }
    const entry = /^"((?:[^"\\]|\\.)*)"=(.*?)\s*$/.exec(line)
    const value = entry && parseValue(entry[2]!)
    if (key && entry && value !== null && value !== undefined) key.values.set(unescape(entry[1]!).toLowerCase(), value)
  }
  return root
}

/** One line for every key (`K <path>`), text (`S <name> <data>`) and number (`N <name> <data>`), in Base64 because names and texts may contain anything. */
const SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$root = 'Registry::' + $env:UD_KEY
if (!(Test-Path -LiteralPath $root)) { exit 3 }
$out = New-Object Text.StringBuilder
function Encode([string]$text) { [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($text)) }
function Walk($key) {
  [void]$out.AppendLine('K ' + (Encode $key.Name))
  foreach ($name in $key.GetValueNames()) {
    $value = $key.GetValue($name, $null, 'DoNotExpandEnvironmentNames')
    if ($value -is [string]) { [void]$out.AppendLine('S ' + (Encode $name) + ' ' + (Encode $value)) }
    elseif ($value -is [int]) { [void]$out.AppendLine('N ' + (Encode $name) + ' ' + $value) }
  }
  foreach ($name in $key.GetSubKeyNames()) { $child = $key.OpenSubKey($name); try { Walk $child } finally { $child.Close() } }
}
Walk (Get-Item -LiteralPath $root)
[Console]::Out.Write($out.ToString())
`
const MISSING = 3

function parseDump(text: string): RegistryKey {
  const root: RegistryKey = { name: '', values: new Map(), keys: new Map() }
  const decode = (value = '') => Buffer.from(value, 'base64').toString('utf16le')
  let key = root
  for (const line of text.split(/\r?\n/)) {
    const [kind, name, data] = line.split(' ')
    if (kind === 'K') key = openKey(root, decode(name))
    else if (kind === 'S') key.values.set(decode(name).toLowerCase(), decode(data))
    // Windows hands out signed numbers.
    else if (kind === 'N') key.values.set(decode(name).toLowerCase(), Number(data) >>> 0)
  }
  return root
}

/**
 * Reads from the registry of this machine; undefined when the key does not exist. The settings of other programs hold
 * passwords, so nothing may be written to the disk: that rules out `reg export`, which always creates a temporary file.
 * `reg query` needs seconds for a few hundred values.
 */
export function queryRegistry(path: string): Promise<RegistryKey | undefined> {
  const args = ['-NoProfile', '-NonInteractive', '-Command', SCRIPT]
  const env = { ...process.env, UD_KEY: segments(path).join('\\') }
  return new Promise((resolve, reject) => {
    execFile(system32('WindowsPowerShell\\v1.0\\powershell.exe'), args, { env, windowsHide: true, timeout: 30_000, maxBuffer: 256 * 1024 * 1024 }, (error, stdout) => {
      if (!error) resolve(findKey(parseDump(stdout), path))
      else if (error.code === MISSING) resolve(undefined)
      // The error itself quotes the script.
      else reject(new BackendError('local-io', 'The settings in the Windows registry cannot be read', { path }))
    })
  })
}
