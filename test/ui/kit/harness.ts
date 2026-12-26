/** Builds the gallery and drives it in a hidden Electron window with real input events. */
import { spawn } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'

export async function buildGallery(out: string): Promise<string> {
  await mkdir(out, { recursive: true })
  await build({ entryPoints: { gallery: join(import.meta.dirname, 'gallery.tsx') }, outdir: out, bundle: true, platform: 'browser', format: 'iife', target: 'chrome140', jsx: 'automatic', logLevel: 'warning', define: { __DEV__: 'true', __VERSION__: '"test"', 'process.env.NODE_ENV': '"development"' } })
  const page = join(out, 'gallery.html')
  await writeFile(page, `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:"><link rel="stylesheet" href="gallery.css"><div id="root"></div><script src="gallery.js"></script>`)
  return page
}

export interface Shot { page: string; query?: string; size?: string; scale?: number; out?: string; script?: string }
/** Runs `script` (see `harness-main.mjs` for its helpers) and returns its result. */
export async function runPage({ page, query = '', size = '760x560', scale = 1, out, script }: Shot): Promise<unknown> {
  const { ELECTRON_RUN_AS_NODE: _, ...env } = process.env
  const electron = createRequire(import.meta.url)('electron') as unknown as string
  const child = spawn(electron, [resolve(import.meta.dirname, 'harness-main.mjs'), JSON.stringify({ page: resolve(page), query, size, scale, out, script })], { env: { ...env, ELECTRON_DISABLE_SECURITY_WARNINGS: '1' }, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', d => { stdout += d })
  child.stderr.on('data', d => { stderr += d })
  const timer = setTimeout(() => child.kill(), 60_000)
  const code = await new Promise(r => child.on('close', r))
  clearTimeout(timer)
  const line = stdout.split('\n').find(l => l.startsWith('RESULT '))
  if (code !== 0 || !line) throw new Error(`Gallery failed (${code}): ${stderr}\n${stdout}`)
  return JSON.parse(line.slice(7))
}
