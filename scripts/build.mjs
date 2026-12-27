// Bundles every process. Flags: --watch, --run (start Electron), --dev (source maps, no minify), --ui-only, --out=<dir> (default dist),
// --metafile=<file> (what esbuild bundled, for scripts/licenses.mjs).
import { build, context } from 'esbuild'
import { spawn } from 'node:child_process'
import { cp, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'

const args = new Set(process.argv.slice(2))
const dev = args.has('--dev') || args.has('--run') || args.has('--watch')
const out = [...args].find(a => a.startsWith('--out='))?.slice(6) ?? 'dist'
const uiOnly = args.has('--ui-only')
const metafile = [...args].find(a => a.startsWith('--metafile='))?.slice(11)
const version = createRequire(import.meta.url)('../package.json').version
if (out === 'dist' || out.startsWith('.tmp/')) await rm(out, { recursive: true, force: true })
await mkdir(`${out}/ui`, { recursive: true })

const shared = {
  bundle: true, metafile: Boolean(metafile), sourcemap: dev ? 'linked' : false, minify: !dev, logLevel: 'warning',
  define: { __DEV__: String(dev), 'process.env.NODE_ENV': dev ? '"development"' : '"production"', __VERSION__: JSON.stringify(version) },
}
// import.meta.url does not exist in CommonJS output.
const node = {
  ...shared, platform: 'node', format: 'cjs', target: 'node22', outExtension: { '.js': '.cjs' }, outdir: out,
  external: ['electron', 'ssh2', '@napi-rs/keyring', 'electron-updater', 'fsevents'],
  define: { ...shared.define, 'import.meta.url': '__importMetaUrl' },
  banner: { js: "const __importMetaUrl = require('node:url').pathToFileURL(__filename).href;" },
}
const entry = (name, file) => existsSync(file) ? { [name]: file } : {}
const configs = [
  { ...node, entryPoints: { ...entry('main', 'src/main/index.ts'), ...entry('engine', 'src/engine/index.ts'), ...entry('cli', 'src/cli/index.ts') } },
  // Sandboxed preload scripts must be one CommonJS file without Node built-ins.
  { ...shared, platform: 'browser', format: 'cjs', target: 'chrome140', external: ['electron'], outExtension: { '.js': '.cjs' }, outdir: out, entryPoints: { ...entry('preload', 'src/preload/index.ts') } },
  { ...shared, platform: 'browser', format: 'iife', target: 'chrome140', outdir: `${out}/ui`, entryPoints: { index: 'src/ui/index.tsx' }, loader: { '.png': 'dataurl', '.svg': 'text', '.woff2': 'dataurl', '': 'text' }, jsx: 'automatic' },
].filter(c => Object.keys(c.entryPoints).length && (!uiOnly || 'index' in c.entryPoints))

async function assets() {
  await cp('src/ui/index.html', `${out}/ui/index.html`)
  if (existsSync('src/ui/assets')) await cp('src/ui/assets', `${out}/ui/assets`, { recursive: true })
  if (existsSync('src/locales')) await cp('src/locales', `${out}/locales`, { recursive: true })
  if (existsSync('resources')) await cp('resources', `${out}/resources`, { recursive: true })
  const locales = existsSync('src/locales') ? (await readdir('src/locales')).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)) : []
  await writeFile(`${out}/locales.json`, JSON.stringify(locales))
}

await assets()
if (args.has('--watch')) for (const c of configs) await (await context(c)).watch()
else {
  const results = await Promise.all(configs.map(c => build(c)))
  if (metafile) await writeFile(metafile, JSON.stringify(results.map(r => r.metafile)))
}
if (args.has('--run')) {
  const electron = createRequire(import.meta.url)('electron')
  const { ELECTRON_RUN_AS_NODE: _, ...env } = process.env
  spawn(electron, ['.', ...process.argv.slice(2).filter(a => !['--run', '--dev', '--watch', '--ui-only'].includes(a))], { stdio: 'inherit', env }).on('exit', c => process.exit(c ?? 0))
}
