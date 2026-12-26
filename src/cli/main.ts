import { toBackendError } from '../core/errors.ts'
import { createAppPaths, createPreferences } from '../core/preferences/index.ts'
import { createProfileRegistry } from '../core/profiles/index.ts'
import { helpText, parseCommandLine, UsageError } from './arguments.ts'
import { commands } from './commands.ts'
import { createContext } from './context.ts'
import type { Environment } from './context.ts'
import { describeError, exitCode } from './errors.ts'

/** Runs one command line and resolves with the exit code. */
export async function main(argv: string[], environment: Environment): Promise<number> {
  const { env, terminal, signal } = environment
  try {
    const invocation = parseCommandLine(argv)
    if (invocation.command === 'version') { await terminal.print(`uduck ${typeof __VERSION__ === 'string' ? __VERSION__ : 'dev'}`); return 0 }
    if (invocation.command === 'help') { await terminal.print(await help(env)); return 0 }
    const { command, args, options } = invocation
    const context = await createContext(options, environment)
    try { await commands[command](context, args) } finally {
      terminal.status(undefined)
      await context.close()
    }
    return signal.aborted ? 130 : 0
  } catch (e) {
    if (signal.aborted) return 130
    if (e instanceof UsageError) { terminal.message(`${e.message}\nTry uduck --help`); return 2 }
    const error = toBackendError(e)
    terminal.message(describeError(error))
    return exitCode(error.code)
  }
}

async function help(env: Record<string, string | undefined>): Promise<string> {
  const paths = createAppPaths({ env })
  const profiles = createProfileRegistry({ paths, preferences: createPreferences(paths, { env }) })
  await profiles.load()
  const protocols = profiles.descriptors().map((d): [string, string] => {
    const scheme = (d.vendor && profiles.forScheme(d.vendor.toLowerCase())[0]?.vendor === d.vendor ? d.vendor.toLowerCase() : d.schemes[0]) ?? d.id
    const path = d.volumesAtRoot && d.category === 'storage' ? '<container>/<key>' : '<path>'
    return [d.defaultHostname ? `${scheme}:/${path}` : `${scheme}://<hostname>/${path}`, d.description]
  })
  return helpText(protocols, paths.support)
}
