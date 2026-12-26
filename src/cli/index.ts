import { main } from './main.ts'
import { createTerminal } from './terminal.ts'

// Set by the start script of the packaged application; an editor based on Electron would not start with it.
delete process.env.ELECTRON_RUN_AS_NODE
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

const terminal = createTerminal({ signal: controller.signal, onInterrupt: () => interrupt(130) })
// The reader of a pipe, such as `head`, has seen enough.
process.stdout.on('error', () => interrupt(1))
process.stderr.on('error', () => undefined)

async function start(): Promise<void> {
  const result = await main(process.argv.slice(2), { env: process.env, terminal, signal: controller.signal })
  await terminal.flush()
  process.exit(code ?? result)
}
void start()
