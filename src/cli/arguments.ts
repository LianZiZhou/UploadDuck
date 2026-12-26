import { parseArgs } from 'node:util'

/** Wrong use of the command line: exit code 2 with a hint to `--help`. */
export class UsageError extends Error {}

export const COMMANDS = ['list', 'longlist', 'download', 'upload', 'synchronize', 'copy', 'move', 'delete', 'mkdir', 'touch', 'edit', 'purge'] as const
export type Command = typeof COMMANDS[number]

interface OptionInfo {
  short?: string
  /** Placeholder of the value; options without one are switches. */
  value?: string
  /** Used when the value, a number, is left out. */
  implied?: string
  text: string
}

const COMMAND_INFO: Record<Command, OptionInfo & { arguments: string }> = {
  list: { short: 'l', arguments: '<url>', text: 'List the files in a remote folder' },
  longlist: { short: 'L', arguments: '<url>', text: 'List with permissions, size and modification date' },
  download: { short: 'd', arguments: '<url> [<file or folder>]', text: 'Download to a file or folder, normally the current one. Supports the wildcards * and ?' },
  upload: { arguments: '<url> <file or folder>...', text: 'Upload files and folders' },
  synchronize: { arguments: '<url> <folder>', text: 'Synchronize a remote and a local folder' },
  copy: { short: 'c', arguments: '<url> <url>', text: 'Copy on one server or between two servers. The target includes the file name' },
  move: { arguments: '<url> <url>', text: 'Rename or move on one server. The target includes the file name' },
  delete: { short: 'D', arguments: '<url>', text: 'Delete a file, or a folder with its contents. Supports wildcards' },
  mkdir: { arguments: '<url>', text: 'Create a folder' },
  touch: { arguments: '<url>', text: 'Create an empty file' },
  edit: { arguments: '<url>', text: 'Edit a file with a local application and upload it after every save' },
  purge: { arguments: '<url>', text: 'Invalidate files in the content delivery network' },
}

const OPTION_INFO = {
  existing: { short: 'e', value: 'action', text: 'What to do with files that exist at the target, see below' },
  username: { short: 'u', value: 'name', text: 'User name or access key for URLs without one; "anonymous" for none' },
  password: { short: 'p', value: 'password', text: 'Password or secret key. Other users can see it in the process list' },
  'password-stdin': { text: 'Read the password from standard input' },
  identity: { short: 'i', value: 'file', text: 'Private key for SFTP, or client certificate' },
  profile: { value: 'file', text: 'Use a connection profile that is not installed' },
  vault: { value: 'path', text: 'Unlock the Cryptomator vault in this remote folder' },
  region: { value: 'region', text: 'Region of the storage service' },
  application: { value: 'path', text: 'Editor for --edit' },
  parallel: { value: 'connections', implied: '', text: 'Number of connections for transfers' },
  throttle: { value: 'bytes', text: 'Limit the bandwidth, in bytes per second' },
  retry: { short: 'r', value: 'count', implied: '1', text: 'Repeat requests that failed because of the network' },
  nokeychain: { text: 'Neither save passwords nor use saved ones' },
  assumeyes: { short: 'y', text: 'Answer questions with yes. Never accepts a changed host key or certificate' },
  quiet: { short: 'q', text: 'No progress messages' },
  verbose: { short: 'v', text: 'Print the protocol transcript' },
  debug: { text: 'Print what the program does; the variable logging=debug, info, warn or error sets another level' },
  version: { short: 'V', text: 'Print the version' },
  help: { short: 'h', text: 'Print this help' },
} satisfies Record<string, OptionInfo>

/** Actions for `--existing`, with the names the transfer engine uses. */
export const TRANSFER_ACTIONS = {
  overwrite: ['overwrite', 'Replace existing files. Those on this computer are not moved to the trash'],
  resume: ['resume', 'Append to existing files that are smaller, skip those of the same size'],
  rename: ['rename', 'Add a date to the name of the transferred file'],
  'rename-existing': ['rename-existing', 'Add a date to the name of the existing file'],
  compare: ['compare', 'Replace only files that are older and differ'],
  skip: ['skip', 'Keep existing files'],
  cancel: ['cancel', 'Transfer nothing if a file exists'],
} as const
export const SYNC_ACTIONS = {
  upload: ['upload', 'Upload new and changed files'],
  download: ['download', 'Download new and changed files'],
  mirror: ['mirror', 'Transfer in both directions, the newer file wins'],
  overwrite: ['default', 'The direction set in the preferences, normally upload'],
  cancel: ['cancel', 'Transfer nothing'],
} as const
const MOVE_ACTIONS = ['overwrite', 'skip', 'cancel']

export interface Options {
  existing?: string
  username?: string
  password?: string
  passwordStdin: boolean
  identity?: string
  profile?: string
  vault?: string
  region?: string
  application?: string
  /** 0 takes the number from the preferences. */
  parallel?: number
  throttle?: number
  retry?: number
  nokeychain: boolean
  assumeyes: boolean
  quiet: boolean
  verbose: boolean
  debug: boolean
}
export type Invocation = { command: Command; args: string[]; options: Options } | { command: 'help' } | { command: 'version' }

const INFO: Record<string, OptionInfo> = { ...COMMAND_INFO, ...OPTION_INFO }
const LONG = Object.keys(INFO)

/** Unambiguous abbreviations of long names are accepted: `--user` for `--username`. */
function longName(given: string): string {
  if (LONG.includes(given)) return given
  const matches = LONG.filter(n => n.startsWith(given))
  if (matches.length === 1) return matches[0]!
  throw new UsageError(matches.length ? `The option --${given} is ambiguous: ${matches.map(n => '--' + n).join(', ')}` : `Unknown option --${given}`)
}

/** Completes abbreviations, separates commands from their first argument and fills in values that may be left out. */
function normalize(argv: string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--') return [...out, ...argv.slice(i)]
    const [, dashes, given, inline] = /^(--?)([a-zA-Z][\w-]*)(?:=([\s\S]*))?$/.exec(arg) ?? []
    // `-existing` is written with one dash in many scripts; anything else after one dash are short options.
    const name = given === undefined ? undefined : dashes === '--' || LONG.includes(given) ? longName(given) : LONG.find(n => given.length === 1 && INFO[n]!.short === given)
    if (name === undefined) { out.push(arg); continue }
    const { value, implied } = INFO[name]!
    if (value === undefined) {
      if (inline !== undefined && !(name in COMMAND_INFO)) throw new UsageError(`The option --${name} takes no value`)
      out.push('--' + name, ...(inline !== undefined ? [inline] : []))
    } else if (inline !== undefined) out.push(`--${name}=${inline}`)
    else if (implied !== undefined) out.push(`--${name}=${/^\d+$/.test(argv[i + 1] ?? '') ? argv[++i] : implied}`)
    else out.push('--' + name)
  }
  return out
}

function integer(name: string, value: unknown, least: number): number | undefined {
  if (value === undefined) return undefined
  if (!/^\d{1,15}$/.test(String(value)) || Number(value) < least) throw new UsageError(`--${name} needs a whole number of at least ${least}`)
  return Number(value)
}

const COUNTS: Partial<Record<Command, [least: number, most: number]>> = { download: [1, 2], upload: [2, Infinity], synchronize: [2, 2], copy: [2, 2], move: [2, 2] }

export function parseCommandLine(argv: string[]): Invocation {
  let parsed
  try {
    parsed = parseArgs({
      args: normalize(argv), allowPositionals: true, strict: true,
      options: Object.fromEntries(Object.entries(INFO).map(([name, o]) => [name, { type: o.value === undefined ? 'boolean' as const : 'string' as const, ...(o.short && { short: o.short }) }])),
    })
  } catch (e) {
    if (e instanceof UsageError) throw e
    throw new UsageError((e as Error).message)
  }
  const values = parsed.values as Record<string, string | boolean | undefined>
  const { positionals: args } = parsed
  if (values.help) return { command: 'help' }
  if (values.version) return { command: 'version' }

  // `--list -L` is a long listing.
  const [command, second] = COMMANDS.filter(c => values[c] && !(c === 'list' && values.longlist))
  if (!command) throw new UsageError('Choose a command such as --list, --download or --upload')
  if (second) throw new UsageError(`--${command} and --${second} cannot be combined`)
  const [least, most] = COUNTS[command] ?? [1, 1]
  if (args.length < least) throw new UsageError(`Missing argument: uduck --${command} ${COMMAND_INFO[command].arguments}`)
  if (args.length > most) throw new UsageError(`Too many arguments: uduck --${command} ${COMMAND_INFO[command].arguments}. Put quotes around names with spaces`)

  const text = (name: string) => values[name] as string | undefined
  // Also written `rename existing` and `renameexisting`.
  const existing = text('existing')?.toLowerCase().replace(/^rename[ _]?existing$/, 'rename-existing')
  if (existing !== undefined) {
    const allowed = command === 'synchronize' ? Object.keys(SYNC_ACTIONS) : command === 'move' ? MOVE_ACTIONS : Object.keys(TRANSFER_ACTIONS)
    if (!allowed.includes(existing)) throw new UsageError(`Unknown action "${existing}" for --${command}. Choose one of: ${allowed.join(', ')}`)
  }
  if (values.password !== undefined && values['password-stdin']) throw new UsageError('--password and --password-stdin cannot be combined')
  const parallel = values.parallel === '' ? 0 : integer('parallel', values.parallel, 1), throttle = integer('throttle', values.throttle, 1), retry = integer('retry', values.retry, 0)
  const given = (name: 'username' | 'password' | 'identity' | 'profile' | 'vault' | 'region' | 'application') => values[name] === undefined ? {} : { [name]: values[name] as string }
  return {
    command, args,
    options: {
      ...given('username'), ...given('password'), ...given('identity'), ...given('profile'), ...given('vault'), ...given('region'), ...given('application'),
      ...(existing !== undefined && { existing }), ...(parallel !== undefined && { parallel }), ...(throttle !== undefined && { throttle }), ...(retry !== undefined && { retry }),
      passwordStdin: values['password-stdin'] === true, nokeychain: values.nokeychain === true,
      assumeyes: values.assumeyes === true, quiet: values.quiet === true, verbose: values.verbose === true, debug: values.debug === true,
    },
  }
}

function table(rows: [string, string][]): string[] {
  const width = Math.max(...rows.map(([name]) => name.length)) + 2
  return rows.map(([name, text]) => `  ${name.padEnd(width)}${text}`)
}
function optionRows(options: Record<string, OptionInfo & { arguments?: string }>): string[] {
  return table(Object.entries(options).map(([name, o]) => {
    const value = o.arguments ?? (o.value === undefined ? '' : o.implied === undefined ? `<${o.value}>` : `[<${o.value}>]`)
    return [`${o.short ? `-${o.short}, ` : '    '}--${name} ${value}`.trimEnd(), o.text]
  }))
}

/** `protocols` are pairs of URL form and description. */
export function helpText(protocols: [string, string][], supportFolder: string): string {
  return [
    'Usage: uduck [options...]', '',
    'Commands', ...optionRows(COMMAND_INFO), '',
    'Options', ...optionRows(OPTION_INFO), '',
    'Actions for --existing', ...table(Object.entries(TRANSFER_ACTIONS).map(([name, [, text]]) => [name, text])), '',
    'Actions for --existing with --synchronize', ...table(Object.entries(SYNC_ACTIONS).map(([name, [, text]]) => [name, text])), '',
    'URLs', ...table(protocols), '',
    '  A path that ends with / is a folder, /~/ is the home folder of the user on the server.',
    '  Quote names with spaces. Write %2A and %3F for a * or ? that is part of a name.',
    '  A source folder that ends with / stands for its contents, without / for the folder itself.', '',
    'Passwords are taken from the URL, --password, --password-stdin, or these environment variables, which other users cannot see:',
    ...table([
      ['UDUCK_PASSWORD', 'Password of the server'], ['UDUCK_TARGET_PASSWORD', 'Password of the second server of --copy'],
      ['UDUCK_PASSPHRASE', 'Passphrase of the private key'], ['UDUCK_VAULT_PASSPHRASE', 'Passphrase of the vault'],
    ]), '',
    'Every preference can be set for one run with an environment variable of its name:',
    '  env "s3.acl.default=public-read" uduck --upload s3:/bucket/ file', '',
    'Exit codes',
    ...table(EXIT_CODES.map(([code, text]) => [String(code), text])), '',
    `Preferences, bookmarks and connection profiles are shared with UploadDuck: ${supportFolder}`,
    '',
  ].join('\n')
}

const EXIT_CODES: [number, string][] = [
  [0, 'Everything succeeded'], [1, 'Something failed, or files were not transferred'], [2, 'Wrong arguments'], [3, 'The server cannot be reached'],
  [4, 'The login failed, or the server is not trusted'], [5, 'A file or folder does not exist'], [130, 'Interrupted with Ctrl+C'], [143, 'Terminated'],
]
