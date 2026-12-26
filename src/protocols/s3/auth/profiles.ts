import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { OptionReader } from '../../../core/contracts/context.ts'
import { toBackendError } from '../../../core/errors.ts'

/** Settings of `~/.aws/config` and `~/.aws/credentials`. Nested settings appear as `s3.addressing_style`. */
export interface AwsConfig { profiles: Map<string, Record<string, string>>; sessions: Map<string, Record<string, string>> }

/** Folder of the AWS CLI files. Environment variables are ignored on purpose: a desktop application does not inherit those of the user's shell. */
export function awsDirectory(options: OptionReader): string {
  const custom = options.getString('s3.aws.directory', '')
  return custom ? custom.replace(/^~(?=[\\/]|$)/, homedir()) : join(homedir(), '.aws')
}

/** Synchronous because login prompts decide without waiting whether a user name is a profile; both files are small. */
export function loadAwsConfig(directory: string): AwsConfig {
  const [config, credentials] = ['config', 'credentials'].map(name => {
    try { return parseIni(readFileSync(join(directory, name), 'utf8')) } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return new Map<string, Record<string, string>>()
      throw toBackendError(e, { fallback: 'local-io', path: join(directory, name) })
    }
  })
  const result: AwsConfig = { profiles: new Map(), sessions: new Map() }
  for (const [section, values] of config!) {
    const [, type, name] = /^(profile|sso-session)\s+(.+)$/.exec(section) ?? []
    if (type === 'sso-session') result.sessions.set(unquote(name!), values)
    // `[profile default]` wins over `[default]`; other sections (services, plugins) are no profiles.
    else if (type === 'profile') result.profiles.set(unquote(name!), values)
    else if (section === 'default' && !result.profiles.has('default')) result.profiles.set('default', values)
  }
  for (const [name, values] of credentials!) result.profiles.set(name, { ...result.profiles.get(name), ...values })
  return result
}

function unquote(name: string): string { return name.trim().replace(/^(["'])(.*)\1$/, '$2') }

type Settings = Record<string, string> | undefined
/** All settings that the credentials of a profile depend on: its own, and those of its portal and source profiles. */
export function profileSettings(config: AwsConfig, name: string): [name: string, profile: Settings, portal: Settings][] {
  const settings = new Map<string, [string, Settings, Settings]>()
  for (let next: string | undefined = name; next && !settings.has(next);) {
    const profile = config.profiles.get(next)
    settings.set(next, [next, profile, config.sessions.get(profile?.sso_session ?? '')])
    next = profile?.source_profile
  }
  return [...settings.values()]
}

export function parseIni(text: string): Map<string, Record<string, string>> {
  const sections = new Map<string, Record<string, string>>()
  let values: Record<string, string> | undefined
  let parent: string | undefined
  for (const line of text.replace(/^\ufeff/, '').split(/\r?\n/)) {
    if (/^\s*([#;]|$)/.test(line)) continue
    const section = /^\s*\[([^\]]+)\]/.exec(line)
    if (section) {
      const name = section[1]!.trim()
      values = sections.get(name) ?? {}
      sections.set(name, values)
      parent = undefined
      continue
    }
    const i = line.indexOf('=')
    if (!values || i < 0) continue
    const key = line.slice(0, i).trim().toLowerCase()
    // A comment inside a value needs leading white space; secrets may contain `#`.
    const value = line.slice(i + 1).replace(/\s[#;].*$/, '').trim()
    if (/^\s/.test(line) && parent) values[`${parent}.${key}`] = value
    else { parent = value === '' ? key : undefined; values[key] = value }
  }
  return sections
}
