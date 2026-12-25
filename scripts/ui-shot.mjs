// Screenshot of one UI window with mock data, no engine needed. Build first: node scripts/build.mjs --dev
// node scripts/ui-shot.mjs --kind browser --out .tmp/browser.png [--size 900x600] [--params '{...}'] [--run file.js] [--wait 300] [--ui dist/ui]
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
const { ELECTRON_RUN_AS_NODE: _, ...env } = process.env
const r = spawnSync(createRequire(import.meta.url)('electron'), ['scripts/ui-shot-main.mjs', ...process.argv.slice(2)], { stdio: 'inherit', env, timeout: 60_000 })
process.exit(r.status ?? 1)
