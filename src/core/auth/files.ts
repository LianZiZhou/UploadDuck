import { randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { sleep } from '../util/async.ts'

/** Undefined when the file does not exist. */
export async function readOptional(file: string, encoding: BufferEncoding = 'utf8'): Promise<string | undefined> {
  try { return await fs.readFile(file, encoding) } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw e
  }
}

/** Replaces a private file so that readers never see half of it. Links are kept: the target is replaced. */
export async function replaceFile(file: string, content: string, encoding: BufferEncoding = 'utf8'): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const target = await fs.realpath(file).catch(() => file)
  const mode = (await fs.stat(target).catch(() => undefined))?.mode
  const temporary = `${target}.${randomBytes(4).toString('hex')}.tmp`
  try {
    await fs.writeFile(temporary, content, { encoding, mode: mode === undefined ? 0o600 : mode & 0o777, flush: true })
    for (let attempt = 1; ; attempt++) {
      try { return await fs.rename(temporary, target) } catch (e) {
        // Windows does not replace a file that another program has open, such as ssh or a virus scanner.
        if (attempt === 15 || !['EPERM', 'EACCES', 'EBUSY'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e
        await sleep(10 * attempt)
      }
    }
  } catch (e) {
    await fs.rm(temporary, { force: true }).catch(() => undefined)
    throw e
  }
}
