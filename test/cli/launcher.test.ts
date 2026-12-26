import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bundle, converse, createHome, install, python, startSftp } from './support.ts'

/** Shows what arrives instead of transferring anything. */
const PROBE = `const [what, value] = process.argv.slice(2)
if (what === 'exit') process.exit(Number(value))
else if (what === 'input') process.stdin.pipe(process.stdout)
else if (what === 'wait') { require('node:fs').writeFileSync(value, String(process.pid)); setInterval(() => {}, 1000) }
else console.log(JSON.stringify(process.argv.slice(2)))`

/** Copies of Node.js are large. Those of Electron are links to the program that runs this test, which Windows does not delete. */
const remove = (folder: string) => { if (!process.versions.electron) rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) }

describe.runIf(process.platform === 'win32')('uduck.exe', () => {
  const folder = resolve(`.tmp/cli/launcher-${process.pid}`)
  let program: string
  beforeAll(() => {
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'probe.cjs'), PROBE)
    program = install(join(folder, 'probe.cjs'))
  })
  afterAll(() => remove(folder))
  const run = (args: string[], input = '') => { const { status, stdout } = spawnSync(program, args, { input, encoding: 'utf8' }); return { status, stdout } }

  it('passes arguments on unchanged', () => {
    const args = ['a b', 'c"d', 'e\\', 'f\\"g h\\', '', 'x&y|z>w<v^u%PATH%!', '日本 é', '*']
    expect(JSON.parse(run(args).stdout)).toEqual(args)
  })

  it('runs no commands that are part of an argument in PowerShell or a batch file', () => {
    const script = join(folder, 'try.ps1'), batch = join(folder, 'try.cmd')
    const args = ['--password', 'p&hostname|x>y^z', '%USERNAME%', 'sftp://h/a%20b&echo']
    writeFileSync(script, `\ufeff& '${program}' ${args.map(a => `'${a}'`).join(' ')}\r\nexit $LASTEXITCODE\r\n`)
    const powershell = join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    expect(JSON.parse(spawnSync(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], { encoding: 'utf8' }).stdout)).toEqual(args)
    writeFileSync(batch, `@"${program}" "a&b" "100%%"\r\n@"${program}" exit 5\r\n`)
    const result = spawnSync(process.env.ComSpec!, ['/d', '/c', batch], { encoding: 'utf8' })
    expect(JSON.parse(result.stdout)).toEqual(['a&b', '100%'])
    expect(result.status).toBe(5)
  })

  it('passes exit codes and standard input on', () => {
    for (const code of [0, 1, 130]) expect(run(['exit', String(code)]).status).toBe(code)
    expect(run(['input'], 'secret\n')).toEqual({ status: 0, stdout: 'secret\n' })
  })

  it('does not leave the transfer behind when it is killed', async () => {
    const file = join(folder, 'pid'), launcher = spawn(program, ['wait', file])
    await expect.poll(() => existsSync(file) && readFileSync(file, 'utf8'), { timeout: 10_000 }).toBeTruthy()
    launcher.kill()
    const alive = () => { try { return process.kill(Number(readFileSync(file, 'utf8')), 0) } catch { return false } }
    await expect.poll(alive, { timeout: 5000 }).toBe(false)
  })

  describe.skipIf(!python)('with Ctrl+C', () => {
    let cli: string, server: Awaited<ReturnType<typeof startSftp>>
    beforeAll(async () => { [cli, server] = await Promise.all([bundle(), startSftp()]) })
    afterAll(async () => { await server?.stop(); if (cli) remove(dirname(cli)) })

    it('lets a transfer end properly', async () => {
      const home = createHome(cli), url = `sftp://user@127.0.0.1:${server.port}/big.bin`
      try {
        writeFileSync(join(server.root, 'big.bin'), Buffer.alloc(8 * 1024 * 1024, 'x'))
        const args = ['--download', url, './', '-y', '--throttle', '1500000']
        const { code, missing } = await converse(home, args, [['[2-9]\\d% +\\d\\.\\d MB', '\x03']], { env: { UDUCK_PASSWORD: 'secret' }, launcher: true })
        expect({ code, missing }).toEqual({ code: 130, missing: null })
        expect(existsSync(home.file('big.bin'))).toBe(false)
        expect(readFileSync(home.file('big.bin.duckpart')).length).toBeGreaterThan(1024 * 1024)
      } finally { home.remove() }
    })
  })
})
