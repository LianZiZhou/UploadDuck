import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { expect, test } from 'vitest'

const sh = ['C:/Program Files/Git/bin/sh.exe', '/bin/sh'].find(f => existsSync(f))

test.runIf(sh && process.platform !== 'darwin')('uduck finds the application, also through links, and passes its arguments on', () => {
  mkdirSync('.tmp/electron-main', { recursive: true })
  const root = mkdtempSync(resolve('.tmp/electron-main/launcher '))
  try {
    mkdirSync(join(root, 'resources', 'bin'), { recursive: true })
    copyFileSync('build/cli/uduck', join(root, 'resources', 'bin', 'uduck'))
    const application = join(root, 'uploadduck')
    writeFileSync(application, '#!/bin/sh\nprintf "%s\\n" "$ELECTRON_RUN_AS_NODE" "$@"\nexit 3\n')
    for (const f of [application, join(root, 'resources', 'bin', 'uduck')]) chmodSync(f, 0o755)
    const run = (script: string) => execFileSync(sh!, ['-c', `${script}; echo "exit $?"`], { cwd: join(root, 'resources'), encoding: 'utf8' }).trim().split('\n')
    const expected = [expect.stringMatching(/^1$/), expect.stringMatching(/launcher .*\/resources\/app\.asar\/dist\/cli\.cjs$/), 'a b', '$x', 'exit 3']
    expect(run("bin/uduck 'a b' '$x'")).toEqual(expected)
    if (process.platform !== 'win32') expect(run("ln -s bin/uduck one && ln -s \"$PWD/one\" bin/two && bin/two 'a b' '$x'")).toEqual(expected)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
