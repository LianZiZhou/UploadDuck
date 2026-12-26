import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { CATALOG } from './catalog.ts'
import type { Package, PackageName } from './catalog.ts'

export const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const folderOf = (name: PackageName) => join(ROOT, '.tools', name)
/** Written last, so that an interrupted installation does not count. */
const marker = (name: PackageName) => join(folderOf(name), `.verified-${CATALOG[name].version}`)

export const installed = (name: PackageName): boolean => existsSync(marker(name)) && existsSync(join(folderOf(name), CATALOG[name].file))
/** Absolute path of the main file of an installed package. */
export const program = (name: PackageName): string => join(folderOf(name), CATALOG[name].file)

/** Downloads, verifies and unpacks a package below `.tools`. Nothing outside of that folder is touched. */
export async function install(name: PackageName, log: (line: string) => void = () => {}): Promise<void> {
  if (installed(name)) return log(`${name} ${CATALOG[name].version} is already installed`)
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('The packages are builds for Windows on x64')
  const item: Package = CATALOG[name]
  const folder = folderOf(name)
  // The folder may hold an older version. It is named by the catalog, never by input.
  await rm(folder, { recursive: true, force: true })
  await mkdir(folder, { recursive: true })
  const archive = join(folder, 'download.part')
  log(`${name} ${item.version}: ${item.url}`)
  const response = await fetch(item.url, { headers: { 'user-agent': 'UploadDuck interoperability tests' } })
  if (!response.ok || !response.body) throw new Error(`${item.url} answered ${response.status}`)
  await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream), createWriteStream(archive))
  const hash = createHash(item.checksum.length === 128 ? 'sha512' : 'sha256')
  await pipeline(createReadStream(archive), hash)
  const found = hash.digest('hex')
  if (found !== item.checksum) {
    await rm(folder, { recursive: true, force: true })
    throw new Error(`${name}: checksum is ${found}, expected ${item.checksum} (${item.published})`)
  }
  if (item.single) await rename(archive, join(folder, item.file))
  else {
    // bsdtar of Windows reads zip and tar.gz.
    await run(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', archive, '-C', folder])
    await rm(archive)
  }
  if (!existsSync(program(name))) throw new Error(`${name}: ${item.file} is missing in the archive`)
  await writeFile(marker(name), `${item.url}\n${item.checksum}\n`)
  log(`${name}: verified and unpacked to ${resolve(folder)}`)
}

export function run(command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Promise<string> {
  return new Promise((done, fail) => {
    const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let output = ''
    child.stdout.on('data', d => { output += d })
    child.stderr.on('data', d => { output += d })
    child.once('error', fail)
    child.once('close', code => code === 0 ? done(output) : fail(new Error(`${command} ended with ${code}: ${output.slice(-4000)}`)))
  })
}
