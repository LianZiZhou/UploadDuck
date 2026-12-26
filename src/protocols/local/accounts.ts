import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { BackendError } from '../../core/errors.ts'

export type AccountKind = 'user' | 'group'

export interface AccountSource {
  /** Content of `/etc/passwd` or `/etc/group`. */
  file(kind: AccountKind): Promise<string>
  /** Asks the directory service (LDAP, Open Directory) for one name or id. */
  query(kind: AccountKind, key: string): Promise<string>
}

function command(file: string, args: string[]): Promise<string> {
  return new Promise(resolve => execFile(file, args, { timeout: 5000 }, (error, stdout) => resolve(error ? '' : stdout)))
}

const system: AccountSource = {
  file: kind => readFile(kind === 'user' ? '/etc/passwd' : '/etc/group', 'utf8').catch(() => ''),
  query: async (kind, key) => {
    if (process.platform !== 'darwin') return command('getent', [kind === 'user' ? 'passwd' : 'group', key])
    const id = kind === 'user' ? 'uid' : 'gid'
    const output = await command('dscacheutil', ['-q', kind, '-a', /^\d+$/.test(key) ? id : 'name', key])
    const field = (name: string) => new RegExp(`^${name}: (.+)$`, 'm').exec(output)?.[1]
    return field('name') ? `${field('name')}:*:${field(id)}` : ''
  },
}

/** Translates between numeric ids and names of users and groups on UNIX. Results are kept for the session. */
export class Accounts {
  readonly #source: AccountSource
  readonly #names = { user: new Map<number, string>(), group: new Map<number, string>() }
  readonly #loaded: Partial<Record<AccountKind, Promise<void>>> = {}

  constructor(source: AccountSource = system) { this.#source = source }

  /** Name of an id, or the number itself when it has none. */
  async name(kind: AccountKind, id: number): Promise<string> {
    await this.#load(kind)
    const names = this.#names[kind]
    if (!names.has(id)) {
      this.#add(kind, await this.#source.query(kind, String(id)))
      if (!names.has(id)) names.set(id, String(id))
    }
    return names.get(id)!
  }

  async id(kind: AccountKind, name: string): Promise<number> {
    if (/^\d+$/.test(name)) return Number(name)
    await this.#load(kind)
    const find = () => [...this.#names[kind]].find(([, n]) => n === name)?.[0]
    let id = find()
    if (id === undefined && /^[^-:\s][^:\s]*$/.test(name)) { this.#add(kind, await this.#source.query(kind, name)); id = find() }
    if (id === undefined) throw new BackendError('invalid-argument', kind === 'user' ? `There is no user named ${name}` : `There is no group named ${name}`)
    return id
  }

  #load(kind: AccountKind): Promise<void> {
    return this.#loaded[kind] ??= this.#source.file(kind).then(text => this.#add(kind, text))
  }

  /** Lines have the form `name:password:id:...`; the first name of an id wins. */
  #add(kind: AccountKind, text: string): void {
    for (const line of text.split('\n')) {
      const [name, , id] = line.split(':')
      if (name && !name.startsWith('#') && id && /^\d+$/.test(id) && !this.#names[kind].has(Number(id))) this.#names[kind].set(Number(id), name)
    }
  }
}
