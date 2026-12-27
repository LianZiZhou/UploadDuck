import type { Host } from '../core/contracts/index.ts'
import { win32 } from 'node:path'
import { BackendError } from '../core/errors.ts'
import { system32 } from '../core/preferences/files.ts'

export interface TerminalOptions {
  /** Preference `terminal.command.ssh`: a shell command with {0} to {4}, or the path of PuTTY on Windows. */
  command?: string
  /** Preference `terminal.bundle.identifier` (macOS). */
  bundle?: string
  /** Full path of an installed program. */
  find(name: string): string | undefined
  /** `$TERMINAL` (Linux). */
  preferred?: string
  /** Preference `terminal.openssh.enable`: false prefers PuTTY to the `ssh.exe` of Windows. */
  openssh?: boolean
  /** Home folder, where the documentation expects `putty.exe`. */
  home?: string
}
export interface TerminalCommand {
  file: string
  args: string[]
  /** Pass `args` unquoted (Windows). */
  verbatim?: boolean
  env?: Record<string, string>
  /** Private file to write first. Its path replaces `SCRIPT` in `args`. */
  script?: { extension: string; content: string }
}
export const SCRIPT = '\0script'

/** Linux terminals in order of preference with the option that introduces a command. */
const TERMINALS: [name: string, ...option: string[]][] = [
  ['x-terminal-emulator', '-e'], ['gnome-terminal', '--'], ['kgx', '--'], ['konsole', '-e'], ['xfce4-terminal', '-x'], ['mate-terminal', '-x'],
  ['alacritty', '-e'], ['kitty'], ['foot'], ['wezterm', 'start', '--'], ['xterm', '-e'],
]

/**
 * Command that opens an SSH shell in `directory`. Host, user and folder names come from servers and bookmark files, so they
 * only travel as separate arguments, quoted by the rules of the program that reads them, or through the environment.
 */
export function terminalCommand(platform: NodeJS.Platform, host: Host, directory: string, options: TerminalOptions): TerminalCommand {
  if (host.protocol !== 'sftp') throw new BackendError('unsupported', 'Only SFTP connections can be opened in a terminal')
  const { hostname, username = '', identityFile = '' } = host
  if (!hostname || /^-/.test(hostname) || /^-/.test(username) || /[\0-\x1f\x7f]/.test(hostname + username + identityFile + directory)) {
    throw new BackendError('invalid-argument', 'The server, user or folder name contains characters that cannot be passed to a terminal')
  }
  // Without `&&` the shell also opens when the folder is not accessible.
  const remote = `cd ${shellQuote(directory)}; exec "$SHELL" -l`
  const ssh = ['-t', '-p', String(host.port), ...(username ? ['-l', username] : []), ...(identityFile ? ['-i', identityFile] : []), '--', hostname, remote]
  const template = options.command?.trim()
  if (platform === 'win32') return windowsTerminal(host, remote, ssh, template, options)

  const custom = template && fillTemplate(template, [identityFile && ['-i', identityFile], username, hostname, String(host.port), directory])
  if (platform === 'darwin') {
    // Files with this extension open in the terminal application chosen by the user.
    const content = `#!/bin/sh\nrm -f -- "$0"\n${custom || 'exec ssh ' + ssh.map(shellQuote).join(' ')}\n`
    return { file: '/usr/bin/open', args: [...(options.bundle ? ['-b', options.bundle] : []), SCRIPT], script: { extension: '.command', content } }
  }
  // ssh itself fails with status 255; then its message stays visible until a key is pressed.
  const command = ['sh', '-c', `${custom || 'ssh "$@"'}; [ $? -ne 255 ] || read -r _`, 'ssh', ...(custom ? [] : ssh)]
  const known = options.preferred && TERMINALS.find(([name]) => name === options.preferred!.split('/').pop())
  for (const [name, ...option] of [...(options.preferred ? [[options.preferred, ...(known ? known.slice(1) : ['-e'])] as [string, ...string[]]] : []), ...TERMINALS]) {
    const file = options.find(name)
    if (file) return { file, args: [...option, ...command] }
  }
  throw new BackendError('local-not-found', 'No terminal application was found. Set the TERMINAL environment variable to the one you use.')
}

function windowsTerminal(host: Host, remote: string, ssh: string[], custom: string | undefined, options: TerminalOptions): TerminalCommand {
  const program = options.openssh === false ? undefined : options.find('ssh.exe')
  const putty = custom && /putty[^\\/]*\.exe$/i.test(custom) ? options.find(custom) : !program && options.home ? options.find(win32.join(options.home, 'putty.exe')) : undefined
  if (putty) {
    const args = ['-ssh', '-t', '-P', String(host.port), ...(host.username ? ['-l', host.username] : []), ...(host.identityFile ? ['-i', host.identityFile] : []), '-m', SCRIPT, host.hostname]
    return { file: putty, args, script: { extension: '.txt', content: remote } }
  }
  if (!program) throw new BackendError('local-not-found', 'The OpenSSH client is not installed. Add it in the Windows settings under optional features.')
  return {
    // With full paths, because Windows looks into the current folder first.
    file: system32('conhost.exe'), verbatim: true,
    // cmd.exe inserts !variables! after it has parsed the line, so their content is never interpreted.
    args: [`"${system32('cmd.exe')}" /d /v:on /c "title !DUCK_TITLE!&!DUCK_COMMAND!&if errorlevel 255 pause"`],
    // The program is always quoted: cmd.exe takes an inserted command without quotes for one long file name.
    env: { DUCK_TITLE: host.hostname, DUCK_COMMAND: [`"${program}"`, ...ssh.map(windowsQuote)].join(' ') },
  }
}

export function shellQuote(s: string): string { return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'` }

/** Quoting understood by the C runtime's argument parser. */
export function windowsQuote(s: string): string {
  if (s && !/[\s"]/.test(s)) return s
  return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`
}

/**
 * Fills {0}..{4} of a user-defined shell command. Values inside double quotes belong to a command for the remote shell, so
 * they are quoted for that shell first and then for the surrounding quotes. An empty value is left out.
 */
export function fillTemplate(template: string, values: (string | string[])[]): string {
  let quote = ''
  return template.replace(/\\.|['"]|\{(\d)\}/gs, (match, index?: string) => {
    if (index === undefined) {
      if (match === quote) quote = ''; else if (!quote && match.length === 1) quote = match
      return match
    }
    const value = [values[Number(index)] ?? []].flat().filter(Boolean).map(shellQuote).join(' ')
    if (quote === '"') return value.replace(/[\\"$`]/g, '\\$&')
    return quote ? value.replaceAll("'", `'\\''`) : value
  })
}
