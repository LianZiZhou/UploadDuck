import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { expect, it } from 'vitest'

/** Builds the UI and operates the window in an invisible Electron page. */
it.skipIf(!existsSync('node_modules/electron/dist'))('works in the page: drag and drop, keyboard, search, rename, quick connect', () => {
  const out = '.tmp/ui-browser/test'
  mkdirSync(out, { recursive: true })
  const node = (...args: string[]) => spawnSync(process.execPath, args, { encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } })
  const build = node('scripts/build.mjs', '--dev', '--ui-only', `--out=${out}`)
  expect(build.status, build.stderr).toBe(0)
  const run = node('scripts/ui-shot.mjs', '--ui', `${out}/ui`, '--out', `${out}/page.png`, '--run', 'test/ui/browser/page.js')
  expect(run.status, run.stderr).toBe(0)
  expect(JSON.parse(run.stdout.trim().split('\n').at(-1)!)).toEqual([])
  expect(run.stderr).not.toMatch(/^\[error\]/m)
}, 90_000)
