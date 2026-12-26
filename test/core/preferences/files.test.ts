import { execFileSync, fork, spawn } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { jsonFile, readSmallFile, writeFileAtomic } from '../../../src/core/preferences/files.ts'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'uduck-files-')) })
afterEach(() => rm(dir, { recursive: true, force: true, maxRetries: 10 }))
const windows = process.platform === 'win32'
const MODULE = pathToFileURL(join(import.meta.dirname, '../../../src/core/preferences/files.ts')).href

/** Keeps a file open so that nobody else can read or replace it, like a virus scanner does. Resolves when the file is locked. */
async function lockFile(path: string, milliseconds: number): Promise<() => void> {
  const powershell = join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe')
  const child = spawn(powershell, ['-NoProfile', '-Command', `$f = [IO.File]::Open('${path}', 'Open', 'Read', 'None'); 'locked'; Start-Sleep -Milliseconds ${milliseconds}; $f.Close()`], { stdio: ['ignore', 'pipe', 'inherit'] })
  await new Promise(done => child.stdout.once('data', done))
  return () => { child.kill() }
}
/** Runs code in another process. */
async function inChild(code: string, cwd = dir): Promise<void> {
  const script = join(dir, `child-${Math.random().toString(36).slice(2)}.mjs`)
  writeFileSync(script, `import { jsonFile, writeFileAtomic } from ${JSON.stringify(MODULE)}\n${code}`)
  const child = fork(script, [], { cwd, execArgv: [] })
  const status = await new Promise(done => child.once('exit', done))
  rmSync(script)
  expect(status).toBe(0)
}

describe('writeFileAtomic', () => {
  it('replaces a file that others are reading', async () => {
    const path = join(dir, 'sub', 'file')
    await writeFileAtomic(path, 'x'.repeat(100_000))
    let bad = 0
    let done = false
    const reader = (async () => { while (!done) { try { const size = readFileSync(path).length; if (size !== 100_000) bad++ } catch { /* busy */ } await new Promise(r => setTimeout(r, 2)) } })()
    for (let i = 0; i < 30; i++) await writeFileAtomic(path, String(i % 10).repeat(100_000))
    done = true
    await reader
    expect(bad).toBe(0)
    expect(readdirSync(join(dir, 'sub'))).toEqual(['file'])
  })
  it('restricts private files to the user', async () => {
    const path = join(dir, 'secret')
    await writeFileAtomic(path, 'x', { private: true })
    if (!windows) return expect(statSync(path).mode & 0o777).toBe(0o600)
    const acl = execFileSync('icacls.exe', [path], { encoding: 'utf8' }).split(/\r?\n/).filter(line => /:\(/.test(line))
    expect(acl).toHaveLength(1)
    expect(acl[0]).toMatch(/:\(F\)$/)
    expect(readFileSync(path, 'utf8')).toBe('x')
  })
  it.runIf(windows)('does not start a program of the current folder', async () => {
    // Any other program will do: it does not understand the arguments and fails.
    copyFileSync(join(process.env.SystemRoot!, 'System32/whoami.exe'), join(dir, 'icacls.exe'))
    await inChild(`await writeFileAtomic(${JSON.stringify(join(dir, 'secret'))}, 'x', { private: true })`)
    expect(readFileSync(join(dir, 'secret'), 'utf8')).toBe('x')
  })
  it('respects write protection without a long wait', async () => {
    const path = join(dir, 'file')
    writeFileSync(path, 'old')
    chmodSync(path, 0o444)
    const start = Date.now()
    await expect(writeFileAtomic(path, 'new')).rejects.toMatchObject({ code: 'local-access-denied', path })
    expect(Date.now() - start).toBeLessThan(1000)
    expect(readFileSync(path, 'utf8')).toBe('old')
    expect(readdirSync(dir)).toEqual(['file'])
    chmodSync(path, 0o666)
  })
  it.skipIf(windows)('keeps the permissions of a file and creates private folders', async () => {
    const path = join(dir, 'a', 'file')
    await writeFileAtomic(path, 'x')
    expect(statSync(join(dir, 'a')).mode & 0o777).toBe(0o700)
    chmodSync(path, 0o600)
    await writeFileAtomic(path, 'y')
    expect(statSync(path).mode & 0o777).toBe(0o600)
  })
})

describe('readSmallFile', () => {
  it('reads complete files only', async () => {
    const path = join(dir, 'file')
    writeFileSync(path, '12345')
    expect((await readSmallFile(path, 5)).toString()).toBe('12345')
    await expect(readSmallFile(path, 4)).rejects.toMatchObject({ code: 'invalid-argument', path })
    await expect(readSmallFile(dir)).rejects.toMatchObject({ code: 'invalid-argument' })
    await expect(readSmallFile(join(dir, 'missing'))).rejects.toMatchObject({ code: 'local-not-found' })
  })
  it.runIf(windows)('waits for a file in use', async () => {
    const path = join(dir, 'file')
    writeFileSync(path, 'x')
    const unlock = await lockFile(path, 200)
    try { expect((await readSmallFile(path)).toString()).toBe('x') } finally { unlock() }
  })
})

describe('jsonFile', () => {
  const path = () => join(dir, 'data.json')
  const content = () => JSON.parse(readFileSync(path(), 'utf8')) as Record<string, string>

  it.runIf(windows)('never replaces a file that it cannot read', async () => {
    writeFileSync(path(), '{"password":"precious"}')
    const unlock = await lockFile(path(), 20_000)
    try {
      const file = jsonFile<Record<string, string>>(path())
      await expect(file.read()).rejects.toMatchObject({ name: 'BackendError', code: 'local-io' })
      await expect(file.update(current => ({ ...current, a: '1' }))).rejects.toMatchObject({ code: 'local-io' })
    } finally { unlock() }
    await expect.poll(() => { try { return content() } catch { return undefined } }).toEqual({ password: 'precious' })
    expect(readdirSync(dir)).toEqual(['data.json'])
  })
  it('reports a folder in its place instead of an empty file', async () => {
    mkdirSync(path())
    await expect(jsonFile(path()).read()).rejects.toMatchObject({ name: 'BackendError' })
  })
  it('keeps every damaged version', async () => {
    const file = jsonFile<Record<string, string>>(path())
    for (const damaged of ['{"first":', '{"second":', '\0\0\0']) {
      writeFileSync(path(), damaged)
      expect(await file.read()).toBeUndefined()
      await file.update(current => ({ ...current, x: '1' }))
      expect(content()).toEqual({ x: '1' })
    }
    writeFileSync(path(), '')
    await file.update(current => ({ ...current, x: '1' }))
    expect(readdirSync(dir).filter(n => n !== 'data.json').map(n => readFileSync(join(dir, n), 'utf8')).sort()).toEqual(['\0\0\0', '{"first":', '{"second":'])
  })
  it.runIf(windows)('keeps secrets of a damaged file private', async () => {
    await writeFileAtomic(path(), '{"secret":', { private: true })
    await jsonFile<Record<string, string>>(path(), { private: true }).update(() => ({ a: '1' }))
    const copy = readdirSync(dir).find(n => n !== 'data.json')!
    expect(execFileSync('icacls.exe', [join(dir, copy)], { encoding: 'utf8' }).split(/\r?\n/).filter(line => /:\(/.test(line))).toHaveLength(1)
  })
  it('loses no change of several processes', async () => {
    const change = (name: string) => `const file = jsonFile(${JSON.stringify(path())}); for (let i = 0; i < 40; i++) await file.update(current => ({ ...current, ['${name}' + i]: 'x' }))`
    await Promise.all(['a', 'b', 'c'].map(name => inChild(change(name))))
    expect(Object.keys(content())).toHaveLength(120)
    expect(readdirSync(dir)).toEqual(['data.json'])
  }, 60_000)
  it('takes over the lock of a process that ended', async () => {
    writeFileSync(path() + '.lock', '')
    const old = new Date(Date.now() - 60_000)
    utimesSync(path() + '.lock', old, old)
    const start = Date.now()
    await jsonFile<Record<string, string>>(path()).update(() => ({ a: '1' }))
    expect(Date.now() - start).toBeLessThan(2000)
    expect(existsSync(path() + '.lock')).toBe(false)
  })
})
