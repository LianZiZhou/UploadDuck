import { build } from 'esbuild'
import { spawn } from 'node:child_process'
import { cp, mkdir, rm, writeFile } from 'node:fs/promises'
import type { Ui } from './harness.tsx'

declare global { var ui: Ui }

// Test files run in parallel processes.
const OUT = `.tmp/ui-dialogs/test-${process.env.VITEST_POOL_ID ?? 0}`
const SHOTS = '.tmp/ui-dialogs/shots'

export async function buildHarness(): Promise<void> {
  await mkdir(`${OUT}/ui`, { recursive: true })
  await cp('src/ui/index.html', `${OUT}/ui/index.html`)
  await build({
    entryPoints: { index: 'test/ui/dialogs/harness.tsx' }, outdir: `${OUT}/ui`, bundle: true, platform: 'browser', format: 'iife', target: 'chrome140', jsx: 'automatic', logLevel: 'silent',
    loader: { '.png': 'dataurl', '.svg': 'text', '.woff2': 'dataurl' }, define: { __DEV__: 'true', __VERSION__: '"0"', 'process.env.NODE_ENV': '"development"' },
  })
}

let counter = 0
/** Opens a page in Electron, runs `script` in it and returns its result. A screenshot is left in `.tmp/ui-dialogs/shots/<name>.png`. */
export async function onPage<T>(kind: string, name: string, script: () => Promise<T>, options: { params?: unknown; size?: string } = {}): Promise<T> {
  const file = `${OUT}/run-${process.pid}-${counter++}.js`
  await writeFile(file, `(${script.toString()})()`)
  const args = ['scripts/ui-shot.mjs', '--ui', `${OUT}/ui`, '--kind', kind, '--run', file, '--out', `${SHOTS}/${name}.png`, '--size', options.size ?? '480x560', ...(options.params ? ['--params', JSON.stringify(options.params)] : [])]
  const child = spawn(process.execPath, args, { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', d => { stdout += d })
  child.stderr.on('data', d => { stderr += d })
  const code = await new Promise(resolve => child.on('close', resolve))
  await rm(file)
  if (code !== 0 || /Uncaught|\[error\]/.test(stderr)) throw new Error(`${name}: ${stderr}`)
  const lines = stdout.trim().split('\n')
  return JSON.parse(lines[lines.length - 1]!) as T
}
