import { connect } from 'node:net'
import { redactText } from '../core/logging/index.ts'
import { main } from './main.ts'
import { createTerminal } from './terminal.ts'

// Set by the start script of the packaged application; an editor based on Electron would not start with it.
delete process.env.ELECTRON_RUN_AS_NODE
// uduck is often run in folders with downloaded files, where Windows would look for programs first.
if (process.platform === 'win32') process.env.NoDefaultCurrentDirectoryInExePath = '1'
const env = { ...process.env }
// An editor or browser that uduck starts must not inherit the passwords.
for (const name of Object.keys(env)) if (/^UDUCK_/i.test(name)) delete process.env[name]
// Hides a password on the command line from process lists. On Windows this would change the title of the console instead.
if (process.platform !== 'win32') process.title = 'uduck'

const controller = new AbortController()
let code: number | undefined

/** The first request ends connections and keeps partial files, the second one does not wait for anything. */
function interrupt(exitCode: number): void {
  if (controller.signal.aborted) process.exit(exitCode)
  code = exitCode
  controller.abort()
}
process.on('SIGINT', () => interrupt(130))
process.on('SIGTERM', () => interrupt(143))
process.on('SIGHUP', () => interrupt(129))
if (process.platform === 'win32') process.on('SIGBREAK', () => interrupt(130))
// Electron does not deliver Ctrl+C on Windows. The launcher sends a byte for every one, see build/cli/uduck.cs.
if (env.UDUCK_CONTROL) connect(env.UDUCK_CONTROL).on('data', bytes => { for (const _ of bytes) interrupt(130) }).on('error', () => undefined).unref()

const terminal = createTerminal({ signal: controller.signal, onInterrupt: () => interrupt(130) })
process.stdout.on('error', (e: NodeJS.ErrnoException) => {
  // The reader of a pipe, such as `head`, has seen enough. Anything else means that results are missing, for example on a full disk.
  if (!['EPIPE', 'EOF', 'ECONNRESET'].includes(e.code ?? '')) terminal.message(`The output cannot be written: ${e.message}`)
  if (!controller.signal.aborted) interrupt(1)
})
process.stderr.on('error', () => undefined)
// Node.js would print the properties of the error, which may be secret, and the line of the source, which is the whole program.
process.on('uncaughtException', e => {
  if (code === undefined) terminal.message(`Unexpected error: ${redactText(e instanceof Error ? e.stack ?? e.message : String(e))}`)
  code = 1
  controller.abort()
  // What has failed may never end.
  setTimeout(() => process.exit(1), 2000).unref()
})

// Node.js also ends when nothing is left to wait for. That must not look like success.
process.exitCode = 1

async function start(): Promise<void> {
  const result = await main(process.argv.slice(2), { env, terminal, signal: controller.signal })
  await terminal.flush()
  process.exit(code ?? result)
}
void start()
