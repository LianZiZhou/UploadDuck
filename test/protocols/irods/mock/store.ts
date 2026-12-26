import { createHash } from 'node:crypto'

/** Token values of the `access_type` namespace. */
export const ACCESS: Record<string, number> = {
  null: 1000, read_metadata: 1040, read_object: 1050, create_metadata: 1070, modify_metadata: 1080, delete_metadata: 1090, create_object: 1110, modify_object: 1120, delete_object: 1130, own: 1200,
}
export const RESOURCES = ['demoResc', 'otherResc', 'replResc']

export interface User { id: number; name: string; zone: string; type: 'rodsuser' | 'rodsadmin' | 'rodsgroup'; password?: string; pam?: string; members?: number[] }
export interface Avu { id: number; attribute: string; value: string; units: string }
interface Entity { id: number; owner: User; created: number; modified: number; acl: Map<number, number>; avus: Avu[] }
/** `type` and `target` belong to links (`linkPoint`) and mount points (`mountPoint`). */
export interface Collection extends Entity { path: string; inherit: boolean; type?: string; target?: string }
/**
 * Status: 0 stale, 1 good, 2 intermediate, 3 read-locked, 4 write-locked. `before` is the status to restore. `size` is what
 * the catalog says, `stored` what is in the vault; `content` may be larger than both.
 */
export interface Replica { number: number; resource: string; status: number; before?: number; checksum: string; modified: number; created: number; content: Buffer; size: number; stored: number; token?: string }
export interface DataObject extends Entity { collection: string; name: string; replicas: Replica[] }

export const now = (): number => Math.floor(Date.now() / 1000)
export const parentOf = (path: string): string => path.slice(0, path.lastIndexOf('/')) || '/'
export const nameOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1)
const join = (parent: string, name: string): string => parent === '/' ? `/${name}` : `${parent}/${name}`

/** Signals an iRODS status code. */
export class Status extends Error {
  readonly code: number
  constructor(code: number, message = '') { super(message || String(code)); this.code = code }
}

/** In-memory catalog and vault of one zone. */
export class Store {
  readonly zone: string
  readonly users: User[] = []
  readonly collections = new Map<string, Collection>()
  readonly objects = new Map<string, DataObject>()
  #id = 10000

  constructor(zone: string) {
    this.zone = zone
    const admin = this.addUser('rods', { type: 'rodsadmin', password: 'rods' })
    const everyone = this.addUser('public', { type: 'rodsgroup', members: [] })
    for (const path of ['/', `/${zone}`, `/${zone}/home`, `/${zone}/home/public`, `/${zone}/trash`, `/${zone}/trash/home`]) {
      const c = this.addCollection(path, admin)
      c.acl.set(everyone.id, ACCESS.read_object!)
    }
  }

  addUser(name: string, options: Partial<User>): User {
    const user: User = { id: this.nextId(), name, zone: this.zone, type: 'rodsuser', ...options }
    this.users.push(user)
    if (user.type === 'rodsuser') {
      this.users.find(u => u.name === 'public')!.members!.push(user.id)
      const local = user.zone === this.zone ? name : `${name}#${user.zone}`
      this.addCollection(`/${this.zone}/home/${local}`, user)
      this.addCollection(`/${this.zone}/trash/home/${local}`, user)
    }
    return user
  }

  nextId(): number { return ++this.#id }

  addCollection(path: string, owner: User): Collection {
    const parent = this.collections.get(parentOf(path))
    const c: Collection = { id: this.nextId(), path, owner, created: now(), modified: now(), inherit: parent?.inherit ?? false, acl: this.#inherited(parent, owner), avus: [] }
    this.collections.set(path, c)
    return c
  }

  addObject(path: string, owner: User): DataObject {
    const parent = this.collections.get(parentOf(path))
    const o: DataObject = { id: this.nextId(), collection: parentOf(path), name: nameOf(path), owner, created: now(), modified: now(), acl: this.#inherited(parent, owner), avus: [], replicas: [] }
    this.objects.set(path, o)
    return o
  }

  #inherited(parent: Collection | undefined, owner: User): Map<number, number> {
    return new Map([...(parent?.inherit ? parent.acl : []), [owner.id, ACCESS.own!]])
  }

  /** Highest level of the user, directly or through a group. */
  level(entity: Entity, user: User): number {
    if (user.type === 'rodsadmin') return ACCESS.own!
    return Math.max(ACCESS.null!, ...[...entity.acl].filter(([id]) => id === user.id || this.users.find(u => u.id === id)?.members?.includes(user.id)).map(([, level]) => level))
  }

  require(entity: Entity, user: User, level: string): void { if (this.level(entity, user) < ACCESS[level]!) throw new Status(-818000) }

  below(path: string): { collections: Collection[]; objects: [string, DataObject][] } {
    const inside = (p: string) => p.startsWith(join(path, ''))
    return { collections: [...this.collections.values()].filter(c => inside(c.path)), objects: [...this.objects].filter(([p]) => inside(p)) }
  }

  /** Moves a collection with its contents, or an object. */
  move(source: string, target: string): void {
    const object = this.objects.get(source)
    if (object) {
      this.objects.delete(source)
      this.objects.set(target, Object.assign(object, { collection: parentOf(target), name: nameOf(target) }))
      return
    }
    const { collections, objects } = this.below(source)
    for (const c of [this.collections.get(source)!, ...collections]) {
      this.collections.delete(c.path)
      c.path = target + c.path.slice(source.length)
      this.collections.set(c.path, c)
    }
    for (const [path, o] of objects) {
      this.objects.delete(path)
      this.objects.set(target + path.slice(source.length), Object.assign(o, { collection: target + o.collection.slice(source.length) }))
    }
  }

  exists(path: string): number | undefined { return this.objects.has(path) ? -834000 : this.collections.has(path) ? -833000 : undefined }

  toTrash(path: string, user: User): void {
    const inHome = path.startsWith(`/${this.zone}/home/`) ? path.slice(`/${this.zone}/home/`.length) : `${user.name}/${path.slice(`/${this.zone}/`.length)}`
    let target = `/${this.zone}/trash/home/${inHome}`
    const missing: string[] = []
    for (let p = parentOf(target); !this.collections.has(p); p = parentOf(p)) missing.unshift(p)
    for (const p of missing) this.addCollection(p, user)
    while (this.exists(target)) target += `.${this.nextId()}`
    this.move(path, target)
  }
}

/** Checksum in catalog notation, in the scheme of `like`. */
export function checksumOf(content: Buffer, like = 'sha2:'): string {
  if (like.startsWith('sha2:')) return 'sha2:' + createHash('sha256').update(content).digest('base64')
  if (like.startsWith('sha512:')) return 'sha512:' + createHash('sha512').update(content).digest('base64')
  if (like.startsWith('sha1:')) return 'sha1:' + createHash('sha1').update(content).digest('base64')
  if (/^[0-9a-f]{32}$/.test(like)) return createHash('md5').update(content).digest('hex')
  throw new Status(-380000)
}
