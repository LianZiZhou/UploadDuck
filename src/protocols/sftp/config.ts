import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { homedir, hostname as localHostname, userInfo } from 'node:os'
import { isAbsolute, join, parse, sep } from 'node:path'
import { BackendError } from '../../core/errors.ts'

/** Settings of `~/.ssh/config` for one host. Tokens, `~` and environment variables are expanded. */
export interface SshHostConfig {
  hostname: string
  port?: number
  user?: string
  identityFiles: string[]
  certificateFiles: string[]
  identitiesOnly: boolean
  /** Socket or pipe; `none` disables the agent. */
  identityAgent?: string
  /** Comma separated `[user@]host[:port]`; at most one of `proxyJump` and `proxyCommand` is set. */
  proxyJump?: string
  proxyCommand?: string
  preferredAuthentications?: string[]
  hostKeyAlias?: string
  compression: boolean
}
export interface ConfigOptions {
  /** Default `~/.ssh/config`. */
  file?: string
  /** User name of the bookmark, matched by `Match user` and used for `%r`. */
  user?: string
  port?: number
}

const MAX_INCLUDE_DEPTH = 16
/** Keywords that add up instead of keeping the first value. */
const CUMULATIVE = new Set(['identityfile', 'certificatefile'])

export const defaultConfigFile = (): string => join(homedir(), '.ssh', 'config')

export async function resolveHostConfig(alias: string, options: ConfigOptions = {}): Promise<SshHostConfig> {
  const values = new Map<string, string[]>()
  const first = (key: string) => values.get(key)?.[0]
  const matchesHost = (patterns: string[]) => matchList(patterns, (first('hostname') ?? alias).replaceAll('%h', alias))
  const user = () => options.user ?? first('user') ?? localUser()

  await walk(options.file ?? defaultConfigFile(), true, {
    host: patterns => matchList(patterns, alias),
    match: criteria => matchCriteria(criteria, { all: () => true, host: matchesHost, originalhost: p => matchList(p, alias), user: p => matchList(p, user()), localuser: p => matchList(p, localUser()) }),
    value: (key, args) => {
      if (args[0] === undefined) return
      if (CUMULATIVE.has(key)) values.set(key, [...values.get(key) ?? [], args[0]])
      // Whichever of the two comes first disables the other.
      else if (!values.has(key) && !(key === 'proxyjump' && values.has('proxycommand')) && !(key === 'proxycommand' && values.has('proxyjump'))) values.set(key, args)
    },
  })

  const hostname = expandTokens(first('hostname') ?? alias, { h: alias })
  const port = options.port ?? toPort(first('port'))
  const remoteUser = options.user ?? first('user')
  const jump = first('proxyjump')
  const command = first('proxycommand')
  const alternative = first('hostkeyalias')
  const tokens: Record<string, string> = {
    d: homedir(), h: hostname, i: String(userInfo().uid), k: alternative ?? alias, L: localHostname().split('.')[0]!, l: localHostname(), n: alias,
    p: String(port ?? 22), r: remoteUser ?? localUser(), u: localUser(), j: jump ?? '',
  }
  tokens.C = createHash('sha1').update(tokens.l! + tokens.h + tokens.p + tokens.r + tokens.j).digest('hex')
  const path = (value: string) => expandHome(expandEnvironment(expandTokens(value, tokens)))
  const paths = (key: string) => (values.get(key) ?? []).filter(v => v.toLowerCase() !== 'none').map(path)
  const agent = first('identityagent')
  const preferred = first('preferredauthentications')
  return {
    hostname,
    identityFiles: paths('identityfile'), certificateFiles: paths('certificatefile'),
    identitiesOnly: isYes(first('identitiesonly')), compression: isYes(first('compression')),
    ...(port !== undefined && { port }),
    ...(remoteUser !== undefined && { user: remoteUser }),
    ...(agent !== undefined && { identityAgent: agent === 'none' || agent === 'SSH_AUTH_SOCK' ? agent : path(/^\$\w/.test(agent) ? `\${${agent.slice(1)}}` : agent) }),
    ...(jump !== undefined && jump !== 'none' && { proxyJump: jump }),
    ...(command !== undefined && command !== 'none' && { proxyCommand: expandTokens(command, tokens, requireShellSafe) }),
    ...(preferred !== undefined && { preferredAuthentications: preferred.split(',').map(s => s.trim()).filter(Boolean) }),
    ...(alternative !== undefined && { hostKeyAlias: alternative }),
  }
}

/** Host names that can be connected to, in file order: patterns with wildcards and negations are left out. */
export async function listHostAliases(file = defaultConfigFile()): Promise<string[]> {
  const aliases = new Set<string>()
  await walk(file, true, {
    host: patterns => { for (const p of patterns) if (!/[*?!]/.test(p)) aliases.add(p); return true },
    match: () => true,
    value: () => {},
  })
  return [...aliases]
}

interface Visitor {
  host(patterns: string[]): boolean
  match(criteria: string[]): boolean
  /** Called for settings of blocks that apply. */
  value(keyword: string, args: string[]): void
}

async function walk(file: string, active: boolean, visitor: Visitor, parents: string[] = []): Promise<void> {
  // OpenSSH gives up as well. Going on would read files that include each other an exponential number of times.
  if (parents.includes(file) || parents.length > MAX_INCLUDE_DEPTH) throw new BackendError('invalid-argument', `The SSH configuration file ${file} includes itself`)
  const text = await readFile(file, 'utf8').catch(() => '')
  let applies = active
  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const [, keyword, rest] = /^([A-Za-z]\w*)(?:\s*=\s*|\s+)(.*)$/.exec(line.trim()) ?? []
    if (keyword === undefined || rest === undefined) continue
    const key = keyword.toLowerCase()
    // The command is passed to the shell as written.
    const args = key === 'proxycommand' ? [rest] : splitArguments(rest)
    // Blocks of a file included from a block that does not apply never apply.
    if (key === 'host') applies = active && visitor.host(args)
    else if (key === 'match') applies = active && visitor.match(args)
    else if (key !== 'include') { if (applies) visitor.value(key, args) }
    else {
      for (const pattern of args) {
        const path = expandHome(expandEnvironment(pattern))
        for (const match of await expandGlob(isAbsolute(path) ? path : join(homedir(), '.ssh', path))) await walk(match, applies, visitor, [...parents, file])
      }
    }
  }
}

/** Splits like OpenSSH: quotes, backslash before quotes, backslashes and spaces, `#` starts a comment. */
export function splitArguments(text: string): string[] {
  const args: string[] = []
  let current: string | undefined
  let quote = ''
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    const next = text[i + 1]
    if (!quote && /\s/.test(c)) { if (current !== undefined) args.push(current); current = undefined; continue }
    if (!quote && c === '#' && current === undefined) break
    current ??= ''
    if (c === '\\' && next !== undefined && (`'"\\`.includes(next) || (!quote && next === ' '))) { current += next; i++ }
    else if (quote ? c === quote : c === '"' || c === "'") quote = quote ? '' : c
    else current += c
  }
  if (current !== undefined) args.push(current)
  return args
}

function matchCriteria(args: string[], tests: Record<string, (patterns: string[]) => boolean>): boolean {
  let result = args.length > 0
  for (let i = 0; i < args.length; i++) {
    const [, negated, name, inline] = /^(!?)(\w+)(?:=(.*))?$/.exec(args[i]!) ?? []
    const criterion = (name ?? '').toLowerCase()
    const test = tests[criterion]
    // `canonical` and `final` belong to a second pass that is not made; `exec` would run commands. Such blocks never apply.
    if (!test) return false
    const value = criterion === 'all' ? '' : inline ?? args[++i] ?? ''
    if (test(value.split(',')) === (negated === '!')) result = false
  }
  return result
}

/** At least one pattern matches and no negated one does. */
function matchList(patterns: string[], value: string): boolean {
  let matched = false
  for (const pattern of patterns) {
    if (pattern.startsWith('!')) { if (matchPattern(pattern.slice(1), value)) return false }
    else if (matchPattern(pattern, value)) matched = true
  }
  return matched
}
const matchPattern = (pattern: string, value: string): boolean =>
  new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i').test(value)

async function expandGlob(path: string): Promise<string[]> {
  const { root } = parse(path)
  let found = [root]
  for (const segment of path.slice(root.length).split(sep === '\\' ? /[\\/]+/ : /\/+/)) {
    const next: string[] = []
    for (const base of found) {
      if (!/[*?]/.test(segment)) { next.push(join(base, segment)); continue }
      const names = await readdir(base).catch(() => [])
      next.push(...names.filter(n => matchPattern(segment, n) && (segment.startsWith('.') || !n.startsWith('.'))).sort().map(n => join(base, n)))
    }
    found = next
  }
  return found
}

const expandTokens = (value: string, tokens: Record<string, string>, check?: (token: string, value: string) => void): string => value.replace(/%([%a-zA-Z])/g, (all, t: string) => {
  if (t === '%') return '%'
  if (tokens[t] !== undefined) check?.(t, tokens[t])
  return tokens[t] ?? all
})
/** Server and user name may come from a link; they must not be able to add commands. */
function requireShellSafe(token: string, value: string): void {
  if ('hnkr'.includes(token) && !/^(?!-)[\p{L}\p{N}_.:@+-]*$/u.test(value)) throw new BackendError('invalid-argument', `The name ${value} cannot be used with ProxyCommand`)
}
const expandEnvironment = (value: string): string => value.replace(/\$\{(\w+)\}/g, (_, name: string) => process.env[name] ?? '')
export const expandHome = (path: string): string => /^~(?=$|[\\/])/.test(path) ? join(homedir(), path.slice(1)) : path
const localUser = (): string => userInfo().username
const isYes = (value: string | undefined): boolean => /^(yes|true)$/i.test(value ?? '')
const toPort = (value: string | undefined): number | undefined => value !== undefined && /^\d+$/.test(value) ? Number(value) : undefined
