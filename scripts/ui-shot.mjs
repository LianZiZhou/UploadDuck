// Screenshot of one UI window with mock data, no engine needed. Build first: node scripts/build.mjs --dev
// node scripts/ui-shot.mjs --kind browser --out .tmp/browser.png [--size 900x600] [--params '{...}'] [--run file.js] [--wait 300] [--ui dist/ui]
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
const { ELECTRON_RUN_AS_NODE: _, ...env } = process.env
// Without it Windows writes its caches into a folder `%SystemDrive%` in the current one.
if (process.platform === 'win32') env.SystemDrive ??= (env.SystemRoot ?? 'C:\\Windows').slice(0, 2)
// Own profile: several screenshots at a time would fight over the shared cache.
mkdirSync('.tmp', { recursive: true })
const profile = mkdtempSync('.tmp/shot-')
const r = spawnSync(createRequire(import.meta.url)('electron'), ['scripts/ui-shot-main.mjs', ...process.argv.slice(2), '--profile', resolve(profile)], { stdio: 'inherit', env, timeout: 60_000 })
rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
process.exit(r.status ?? 1)
