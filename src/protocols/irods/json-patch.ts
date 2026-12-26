import { BackendError } from '../../core/errors.ts'

type Container = Record<string, unknown> | unknown[]

/** RFC 6901 pointer to its reference tokens. */
function tokens(pointer: string): string[] {
  if (pointer === '') return []
  if (!pointer.startsWith('/')) throw invalid()
  return pointer.slice(1).split('/').map(t => t.replaceAll('~1', '/').replaceAll('~0', '~'))
}

function lookup(document: unknown, path: string[]): unknown {
  let value = document
  for (const token of path) {
    if (!isContainer(value) || !Object.hasOwn(value, token)) return undefined
    value = (value as Record<string, unknown>)[token]
  }
  return value
}

/** Text at `pointer`, or an empty string. */
export function pointerValue(document: unknown, pointer: string): string {
  const value = pointer ? lookup(document, tokens(pointer)) : undefined
  return value === undefined || value === null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value)
}

/** RFC 6902, except that `add` and `replace` without a value insert `answer`. */
export function applyPatch(document: unknown, patch: unknown[], answer: string): unknown {
  let result = structuredClone(document)
  for (const step of patch) {
    if (!step || typeof step !== 'object') throw invalid()
    const { op, path, from, value = answer } = step as { op?: unknown; path?: unknown; from?: unknown; value?: unknown }
    if (typeof path !== 'string') throw invalid()
    const source = () => { if (typeof from !== 'string') throw invalid(); return tokens(from) }
    if (op === 'add' || op === 'replace') result = put(result, tokens(path), value, op === 'add')
    else if (op === 'remove') result = remove(result, tokens(path))
    else if (op === 'copy' || op === 'move') {
      const moved = structuredClone(lookup(result, source()))
      if (moved === undefined) throw invalid()
      if (op === 'move') result = remove(result, source())
      result = put(result, tokens(path), moved, true)
    } else if (op !== 'test' || JSON.stringify(lookup(result, tokens(path))) !== JSON.stringify(value)) throw invalid()
  }
  return result
}

function put(document: unknown, path: string[], value: unknown, insert: boolean): unknown {
  const key = path.at(-1)
  if (key === undefined) return value
  const parent = container(document, path)
  if (Array.isArray(parent)) {
    const index = key === '-' ? parent.length : Number(key)
    if (!Number.isInteger(index) || index < 0 || index > parent.length) throw invalid()
    parent.splice(index, insert ? 0 : 1, value)
  } else Object.defineProperty(parent, key, { value, enumerable: true, configurable: true, writable: true })
  return document
}

function remove(document: unknown, path: string[]): unknown {
  const key = path.at(-1)
  if (key === undefined) return {}
  const parent = container(document, path)
  if (!Object.hasOwn(parent, key)) throw invalid()
  if (Array.isArray(parent)) parent.splice(Number(key), 1)
  else delete parent[key]
  return document
}

function container(document: unknown, path: string[]): Container {
  const parent = lookup(document, path.slice(0, -1))
  if (!isContainer(parent)) throw invalid()
  return parent
}

function isContainer(value: unknown): value is Container { return typeof value === 'object' && value !== null }
function invalid(): BackendError { return new BackendError('interoperability', 'The server sent an invalid authentication state') }
