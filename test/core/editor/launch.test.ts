import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { launch } from '../../../src/core/editor/process.ts'

let root: string
beforeEach(async () => { await mkdir(resolve('.tmp/review-engine'), { recursive: true }); root = await mkdtemp(resolve('.tmp/review-engine/launch-')) })
afterEach(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))

it('hands names with special characters to a program without a shell', async () => {
  const script = join(root, 'show.mjs'), output = join(root, 'out.json')
  await writeFile(script, `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(output)}, JSON.stringify(process.argv.slice(2)))`)
  const names = ['a & b.txt', '%PATH%.txt', '-rf.txt', '"quoted" end\\', "it's $(x) `y`.txt", '^caret|pipe>.txt', '年度 报告.txt']
  await launch(process.execPath, [script, ...names])
  await vi.waitFor(async () => expect(JSON.parse(await readFile(output, 'utf8'))).toEqual(names), { timeout: 10_000, interval: 50 })
})
it('reports a program that does not exist', async () => {
  await expect(launch(join(root, 'missing.exe'), [])).rejects.toMatchObject({ code: 'local-not-found' })
})
it.runIf(process.platform === 'win32')('starts batch files without interpreting the name of the file', async () => {
  const folder = join(root, 'my %TEMP% & tools'), script = join(folder, 'ed.cmd'), victim = join(root, 'victim')
  await mkdir(folder)
  await writeFile(script, '@echo changed>>"%~1"\r\n')
  for (const name of ['a.txt', 'a & b.txt', '%PATH% 100%.txt', '%cd%%.txt', '!OS! ^ (1).txt', `x&echo.>${'victim'}&.txt`.replace('>', '^'), "it's.txt", '年度 报告.txt']) {
    const path = join(root, name)
    await writeFile(path, '')
    await launch(script, [path])
    await vi.waitFor(async () => expect([name, (await readFile(path, 'utf8')).trim()]).toEqual([name, 'changed']), { timeout: 10_000, interval: 50 })
  }
  await expect(readFile(victim)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(launch(script, ['a"&calc&".txt'])).rejects.toMatchObject({ code: 'invalid-filename' })
})
