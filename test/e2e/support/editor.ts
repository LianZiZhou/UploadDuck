import { execFileSync } from 'node:child_process'
import { chmodSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { PYTHON, ROOT } from './folders.ts'
import type { Profile } from './profile.ts'

const SCRIPT = join(ROOT, 'test', 'e2e', 'support', 'editor.py')
/** pip creates the programs of packages the same way: a small executable with the script inside. */
const MAKER = `import sys
from pip._vendor.distlib.scripts import ScriptMaker
maker = ScriptMaker(sys.argv[1], sys.argv[2])
maker.executable, maker.variants = sys.argv[3], {''}
maker.make('editor.py')`

/** Creates a program that can be chosen as external editor and returns its path. */
export function createEditor(profile: Profile): string {
  const folder = profile.make('programs')
  if (process.platform === 'win32') {
    execFileSync(PYTHON, ['-c', MAKER, dirname(SCRIPT), folder, join(dirname(PYTHON), 'pythonw.exe')], { env: profile.env, windowsHide: true })
    return join(folder, 'editor.exe')
  }
  const file = join(folder, 'editor')
  writeFileSync(file, readFileSync(SCRIPT, 'utf8').replace(/^#!.*/, `#!${PYTHON}`))
  chmodSync(file, 0o755)
  return file
}
