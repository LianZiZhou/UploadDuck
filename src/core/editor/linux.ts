import { readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { posix as path } from 'node:path'
import mime from 'mime'
import type { EditorApp } from '../contracts/services.ts'
import { BackendError } from '../errors.ts'
import type { AppRegistry } from './apps.ts'
import { launch } from './process.ts'

type Env = Record<string, string | undefined>
type Groups = Map<string, Map<string, string>>
interface DesktopApp extends EditorApp { exec: string[]; types: Set<string> }

/** Desktop Entry syntax: `[Group]` headers and `key=value` lines. */
export function parseDesktopFile(text: string): Groups {
  const groups: Groups = new Map()
  let group: Map<string, string> | undefined
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const header = /^\[(.*)\]$/.exec(line)?.[1]
    if (header !== undefined) { group = groups.get(header) ?? new Map(); groups.set(header, group); continue }
    const i = line.indexOf('=')
    if (group && i > 0) { const key = line.slice(0, i).trim(); if (!group.has(key)) group.set(key, line.slice(i + 1).trim()) }
  }
  return groups
}

/** Splits an `Exec` value; double quotes group arguments and backslashes escape inside them. */
export function parseExec(value: string): string[] {
  const args: string[] = []
  for (const m of value.replace(/\\\\/g, '\\').matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)) args.push(m[2] ?? m[1]!.replace(/\\(.)/g, '$1'))
  return args
}

/** Replaces the field codes of an `Exec` value. */
export function execArguments(exec: string[], file: string): string[] {
  let used = false
  const args = exec.flatMap(arg => {
    if (/^%[fFuU]$/.test(arg)) { used = true; return [file] }
    if (/^%[a-zA-Z]$/.test(arg)) return []
    return [arg.replace(/%(.)/g, (_, code: string) => { if (code === '%') return '%'; if ('fFuU'.includes(code)) { used = true; return file } return '' })]
  })
  return used ? args : [...args, file]
}

function localized(entry: Map<string, string>, key: string, env: Env): string | undefined {
  const locale = (env.LC_ALL || env.LC_MESSAGES || env.LANG || '').replace(/[.@].*$/, '')
  return entry.get(`${key}[${locale}]`) ?? entry.get(`${key}[${locale.split('_')[0]}]`) ?? entry.get(key)
}

/** Media types whose applications can open the file, most specific first. */
export function mediaTypes(fileName: string): string[] {
  const type = mime.getType(fileName)
  if (!type) return ['text/plain']
  const textual = type.startsWith('text/') || /[/+](json|xml|javascript|yaml|toml|sql|x-sh|x-httpd-php)$/.test(type)
  return textual && type !== 'text/plain' ? [type, 'text/plain'] : [type]
}

/** Applications from `.desktop` files and the user's choices from `mimeapps.list`, as specified by freedesktop.org. */
export function linuxApps(env: Env = process.env, home = homedir(), start = launch): AppRegistry {
  const list = (value: string | undefined, fallback: string) => (value || fallback).split(':').filter(Boolean)
  const dataHome = env.XDG_DATA_HOME || path.join(home, '.local/share')
  const folders = [dataHome, ...list(env.XDG_DATA_DIRS, '/usr/local/share:/usr/share')].map(d => path.join(d, 'applications'))
  const configs = [env.XDG_CONFIG_HOME || path.join(home, '.config'), ...list(env.XDG_CONFIG_DIRS, '/etc/xdg'), ...folders].map(d => path.join(d, 'mimeapps.list'))

  async function applications(): Promise<Map<string, DesktopApp>> {
    const found = new Map<string, DesktopApp | undefined>()
    for (const folder of folders) {
      const names = (await readdir(folder, { recursive: true }).catch(() => [])).filter(n => n.endsWith('.desktop')).sort()
      for (const name of names) {
        const id = name.replace(/[\\/]/g, '-')
        if (found.has(id)) continue
        const entry = parseDesktopFile(await readFile(path.join(folder, name), 'utf8').catch(() => '')).get('Desktop Entry')
        const exec = parseExec(entry?.get('Exec') ?? '')
        const usable = entry && exec.length && entry.get('Hidden') !== 'true' && entry.get('Terminal') !== 'true' && (entry.get('Type') ?? 'Application') === 'Application'
        // An unusable entry in a folder of higher precedence still hides the others.
        found.set(id, usable ? { id, name: localized(entry, 'Name', env) ?? id, path: exec[0]!, exec, types: new Set((entry.get('MimeType') ?? '').split(';').filter(Boolean)) } : undefined)
      }
    }
    return new Map([...found].filter((e): e is [string, DesktopApp] => e[1] !== undefined))
  }

  return {
    async find(fileName) {
      const apps = await applications()
      const choices = await Promise.all(configs.map(async c => parseDesktopFile(await readFile(c, 'utf8').catch(() => ''))))
      const ids = (section: string, type: string) => choices.flatMap(c => (c.get(section)?.get(type) ?? '').split(';').filter(Boolean))
      const result = new Set<DesktopApp>()
      for (const type of mediaTypes(fileName)) {
        const removed = new Set(ids('Removed Associations', type))
        const registered = [...apps.values()].filter(a => a.types.has(type)).map(a => a.id)
        for (const id of [...ids('Default Applications', type), ...[...ids('Added Associations', type), ...registered].filter(i => !removed.has(i))]) {
          const app = apps.get(id)
          if (app) result.add(app)
        }
      }
      return [...result].map(({ id, name, path: program }) => ({ id, name, path: program }))
    },
    async open(app, file) {
      const exec = (await applications()).get(app.id)?.exec ?? [app.path]
      const [program, ...args] = execArguments(exec, file)
      if (!program) throw new BackendError('local-not-found', `Cannot open ${app.name}`)
      await start(program, args)
    },
  }
}
