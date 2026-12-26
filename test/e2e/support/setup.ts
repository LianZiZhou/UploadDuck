import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, relative, resolve } from 'node:path'
import { APP, ROOT, WORK } from './folders.ts'

const DAY = 86_400_000

/** Builds the application and puts a stand-in for the credential store of the system next to it. */
export default function setup(): void {
  mkdirSync(WORK, { recursive: true })
  const finished = process.env.UPLOADDUCK_E2E_APP && resolve(ROOT, process.env.UPLOADDUCK_E2E_APP)
  if (!finished) execFileSync(process.execPath, ['scripts/build.mjs', `--out=${relative(ROOT, APP).replaceAll('\\', '/')}`], { cwd: ROOT, stdio: 'inherit' })
  else if (finished !== APP) { rmSync(APP, { recursive: true, force: true }); cpSync(finished, APP, { recursive: true }) }
  const { name, productName, version } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as Record<string, string>
  writeFileSync(join(APP, 'package.json'), JSON.stringify({ name, productName, version, main: 'main.cjs' }))
  const keyring = join(APP, 'node_modules', '@napi-rs', 'keyring')
  mkdirSync(keyring, { recursive: true })
  cpSync(join(ROOT, 'test', 'e2e', 'support', 'keyring.cjs'), join(keyring, 'index.js'))
  writeFileSync(join(keyring, 'package.json'), JSON.stringify({ name: '@napi-rs/keyring', main: 'index.js' }))
  if (createRequire(join(APP, 'engine.cjs')).resolve('@napi-rs/keyring') !== join(keyring, 'index.js')) throw new Error('The application would use the credential store of the user')
  // Profiles of failed tests are kept for a while. Newer ones may belong to tests that run at the same time.
  const runs = join(WORK, 'runs')
  mkdirSync(runs, { recursive: true })
  for (const name of readdirSync(runs)) if (Date.now() - statSync(join(runs, name)).birthtimeMs > DAY) rmSync(join(runs, name), { recursive: true, force: true })
}