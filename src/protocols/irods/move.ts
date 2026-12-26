import { randomBytes } from 'node:crypto'
import type { ItemType, PathRef, RemoteItem } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { throwIfAborted } from '../../core/util/async.ts'
import { basename, dirname, isDescendant, joinPath } from '../../core/util/paths.ts'
import type { Catalog } from './catalog.ts'
import type { IrodsConnection } from './connection.ts'
import { hasStatus } from './errors.ts'
import { rename } from './objects.ts'

/** Codes for an item that has the new name already. */
const EXISTS = [-809000, -833000, -834000]
const isTaken = (e: unknown): boolean => EXISTS.some(code => hasStatus(e, code))

export interface MoveOptions {
  overwrite: boolean
  signal?: AbortSignal | undefined
  /** Removes the item that was replaced. */
  discard(item: PathRef): Promise<void>
}

/** The server never replaces a target, whatever flags it gets. */
export async function moveItem(connection: IrodsConnection, catalog: Catalog, source: PathRef, target: PathRef, { overwrite, signal, discard }: MoveOptions): Promise<void> {
  const { type } = source
  try {
    return await rename(connection, source.path, target.path, type, { signal })
  } catch (e) {
    if (!isTaken(e) || source.path === target.path) throw e
    const existing = await catalog.find({ path: target.path, type }, signal)
    // Neither a parent of the source nor something that only leads to other data can be replaced.
    if (existing && (!overwrite || isDescendant(source.path, target.path) || catalog.leadsElsewhere(existing))) throw e
    throwIfAborted(signal)
    // From here on the signal is ignored, because items have temporary names in between.
    if (!existing) return await relocate(connection, source.path, target.path, type)
    await replace(connection, source, existing, discard)
  }
}

/** Keeps the old target under another name until the new one is in its place. */
async function replace(connection: IrodsConnection, source: PathRef, existing: RemoteItem, discard: MoveOptions['discard']): Promise<void> {
  const { path, type } = existing
  const aside = joinPath(dirname(path), unused(path))
  await rename(connection, path, aside, type)
  try {
    await relocate(connection, source.path, path, source.type)
  } catch (e) {
    const error = toBackendError(e)
    await rename(connection, aside, path, type).catch(() => {
      throw new BackendError(error.code, `${error.message}\nThe previous version is now ${aside}`, { path, ...(error.status !== undefined && { status: error.status }), cause: e })
    })
    throw e
  }
  await discard({ path: aside, type })
}

/**
 * The server gives an item its new name in the old folder first, and then changes the folder. When the old folder has
 * another item of that name, it takes a detour with a name that is not in use.
 */
async function relocate(connection: IrodsConnection, from: string, to: string, type: ItemType): Promise<void> {
  const step = (a: string, b: string) => rename(connection, a, b, type)
  try {
    return await step(from, to)
  } catch (e) {
    if (!isTaken(e) || dirname(from) === dirname(to) || basename(from) === basename(to)) throw e
  }
  const name = unused(to), between = joinPath(dirname(to), name), back = joinPath(dirname(from), name)
  await step(from, between)
  try {
    await step(between, to)
  } catch (e) {
    await step(between, back).then(() => step(back, from)).catch(() => undefined)
    throw e
  }
}

function unused(path: string): string { return `${basename(path)}.${randomBytes(4).toString('hex')}` }
