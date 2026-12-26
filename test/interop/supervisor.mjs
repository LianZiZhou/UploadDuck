// Runs one server for a test process. When that process ends for whatever reason, its end of the pipe closes; the server is then
// stopped and its data removed. Plain JavaScript, because Electron runs it too.
import { spawn, spawnSync } from 'node:child_process'
import { openSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const { command, args, cwd, env, folder, record } = JSON.parse(process.argv[2])
const log = openSync(join(folder, 'output.log'), 'a')
const child = spawn(command, args, { cwd, env, stdio: ['ignore', log, log], windowsHide: true })
/** The server will be started again with the same data. */
let keep = false
let running = true, stopping = false

function finish() {
  rmSync(record, { force: true })
  if (!keep) try { rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }) } catch { /* removed by the next sweep */ }
  process.exit(0)
}
function stop() {
  if (stopping) return
  stopping = true
  if (!running) return finish()
  // Some servers have worker processes, which would survive the end of the main process.
  if (process.platform === 'win32') spawnSync(join(process.env.SystemRoot, 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
  else child.kill('SIGKILL')
}
function ended(message) {
  running = false
  process.stdout.write(message + '\n')
  if (stopping) finish()
}

child.once('spawn', () => {
  writeFileSync(record, JSON.stringify({ supervisor: process.pid, pid: child.pid, command, folder }))
  process.stdout.write(`started ${child.pid}\n`)
})
child.once('error', e => ended(`failed ${e.message}`))
child.once('exit', code => ended(`exit ${code}`))
process.stdout.on('error', () => {})
process.stdin.on('data', d => { if (String(d).includes('keep')) keep = true })
for (const event of ['end', 'close', 'error']) process.stdin.on(event, stop)
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, stop)
