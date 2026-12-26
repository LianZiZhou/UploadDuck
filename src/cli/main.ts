import type { BackendErrorCode } from '../core/errors.ts'
import { BackendError, toBackendError } from '../core/errors.ts'
import { redactText } from '../core/logging/index.ts'
import { createAppPaths, createPreferences } from '../core/preferences/index.ts'
import { createProfileRegistry } from '../core/profiles/index.ts'
import { helpText, parseCommandLine, UsageError } from './arguments.ts'
import { commands } from './commands.ts'
import { createContext } from './context.ts'
import { printable } from './format.ts'
import type { Terminal } from './terminal.ts'

export interface Environment { env: Record<string, string | undefined>; terminal: Terminal; signal: AbortSignal }

/** Runs one command line and resolves with the exit code. */
export async function main(argv: string[], { env, terminal, signal }: Environment): Promise<number> {
  try {
    const invocation = parseCommandLine(argv)
    if (invocation.command === 'version') { await terminal.print(`uduck ${typeof __VERSION__ === 'string' ? __VERSION__ : 'dev'}`); return 0 }
    if (invocation.command === 'help') { await terminal.print(await help(env)); return 0 }
    const { command, args, options } = invocation
    const context = await createContext({ options, env, terminal, signal })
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

export function describeError(error: BackendError): string {
  const { title, message, path } = error
  const text = redactText(message === title || message.startsWith(title) ? message : `${title}: ${message}`)
  return path === undefined || text.includes(path) ? text : `${text} (${printable(path)})`
}

const CODES: Partial<Record<BackendErrorCode, number>> = {
  'connection-refused': 3, 'connection-timeout': 3, 'connection-lost': 3, 'resolve-failed': 3, 'proxy-failure': 3, 'ssl-failure': 3,
  'login-failure': 4, 'login-canceled': 4, 'expired-token': 4, 'host-key-rejected': 4, 'certificate-rejected': 4, 'vault-failure': 4,
  'not-found': 5, 'local-not-found': 5,
}
function exitCode(code: BackendErrorCode): number { return CODES[code] ?? 1 }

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
