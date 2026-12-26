import { execFile } from 'node:child_process'
import { stat } from 'node:fs/promises'

/** Output of a system tool, or undefined when it failed. Never rejects. */
function run(file: string, args: string[], env: NodeJS.ProcessEnv, options: { signal?: AbortSignal | undefined; verbatim?: boolean } = {}): Promise<Buffer | undefined> {
  return new Promise(resolve => {
    execFile(file, args, {
      encoding: 'buffer', windowsHide: true, timeout: 10_000, maxBuffer: 256 * 1024 * 1024, windowsVerbatimArguments: options.verbatim ?? false,
      // Without `SystemDrive` Windows writes its caches into a folder `%SystemDrive%` in the current one.
      env: { SystemRoot: process.env.SystemRoot, SystemDrive: process.env.SystemDrive, windir: process.env.windir, ...env }, ...(options.signal && { signal: options.signal }),
    }, (error, stdout) => resolve(error ? undefined : stdout))
  })
}

const system32 = (name: string) => `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\${name}`

/**
 * Lines of `dir`, which knows what Node does not expose. `/u` prints UTF-16, and delayed expansion inserts the path after
 * the command line was parsed, so no character in it is special.
 */
async function dir(path: string, switches: string, signal?: AbortSignal): Promise<string[] | undefined> {
  const output = await run(system32('cmd.exe'), ['/d', '/u', '/v:on', '/c', `dir ${switches} "!UD_PATH!"`], { UD_PATH: path }, { signal, verbatim: true })
  return output?.toString('utf16le').split('\r\n').filter(Boolean)
}

/** Names of the hidden entries of a folder. */
export async function hiddenNames(directory: string, signal?: AbortSignal): Promise<Set<string>> {
  return new Set(await dir(directory, '/b /a:h', signal))
}

/** Names of the alternate data streams of a file. When they cannot be listed, the one that matters most is assumed. */
export async function streamNames(path: string, signal?: AbortSignal): Promise<string[]> {
  const lines = await dir(path, '/r /a', signal)
  return lines?.flatMap(line => /:([^:]+):\$DATA$/.exec(line)?.[1] ?? []) ?? ['Zone.Identifier']
}

/** Assigned drive letters. `fsutil` reads them without touching the drives, which may be empty or disconnected. */
export async function drives(): Promise<string[]> {
  const output = await run(system32('fsutil.exe'), ['fsinfo', 'drives'], {})
  const letters = output?.toString('latin1').match(/[A-Z]:(?=\\)/g)
  if (letters) return letters
  const all = Array.from({ length: 26 }, (_, i) => String.fromCharCode(65 + i) + ':')
  const present = await Promise.all(all.map(drive => stat(drive + '\\').then(() => true, () => false)))
  return all.filter((_, i) => present[i])
}

const formats = new Map<string, Promise<string>>()

/** File system of a drive, e.g. `NTFS`; empty when unknown. The other tools that tell it need administrator rights. */
export function fileSystem(path: string): Promise<string> {
  const drive = /^[a-z]:/i.exec(path)?.[0].toUpperCase()
  if (!drive) return Promise.resolve('')
  let format = formats.get(drive)
  if (!format) {
    const script = '[IO.DriveInfo]::new($env:UD_DRIVE).DriveFormat'
    format = run(system32('WindowsPowerShell\\v1.0\\powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', script], { UD_DRIVE: drive })
      .then(output => output?.toString('latin1').trim() ?? '')
    formats.set(drive, format)
  }
  return format
}
