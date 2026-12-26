import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { AppPaths, Host, PreferenceStore, SessionPool, TransferQueue, TransferRequest, TransferSnapshot } from '../../src/core/contracts/index.ts'
import { createSessionPool } from '../../src/core/session/pool.ts'
import { createTransferQueue } from '../../src/core/transfer/index.ts'
import { layeredOptions } from '../../src/core/util/options.ts'
import { loadProtocol } from '../../src/protocols/index.ts'
import { DEFAULTS } from '../../src/shared/defaults.ts'
import { testHost } from '../support/context.ts'
import { dataFolder } from './process.ts'
import { create, descriptorOf } from './target.ts'
import type { Target } from './target.ts'

export interface Transfers {
  /** Folder for local files. */
  folder: string
  host: Host
  queue: TransferQueue
  /** Messages of the log, for failed tests. */
  log: string[]
  add(request: Omit<TransferRequest, 'host'>): Promise<TransferSnapshot>
  /** Resolves when `bytes` were transferred; fails when the transfer ends before. */
  reached(id: string, bytes: number): Promise<void>
  close(): Promise<void>
}

function preferencesOf(values: Record<string, string>): PreferenceStore {
  const reader = layeredOptions(values, DEFAULTS)
  return {
    ...reader, all: () => ({ ...values }), set: async () => undefined, flush: async () => undefined, onChange: () => () => undefined,
    forHost: (host, descriptor) => layeredOptions(host.custom, descriptor.properties, reader.get),
  }
}

/**
 * The transfer queue of the application with the real session pool, connected to `target`. With a `folder` of an earlier queue it
 * continues like the program after a restart, and leaves the folder to the caller.
 */
export async function transfers(target: Target, preferences: Record<string, string> = {}, given?: string): Promise<Transfers> {
  const folder = given ?? dataFolder('transfers')
  const under = (name: string) => { const path = join(folder, name); mkdirSync(path, { recursive: true }); return path }
  const paths: AppPaths = {
    support: folder, bookmarks: under('bookmarks'), history: under('history'), profiles: under('profiles'), sessions: under('sessions'),
    transfers: under('transfers'), logs: under('logs'), temp: under('temp'), downloads: under('downloads'),
  }
  const module = await loadProtocol(target.protocol)
  const descriptor = descriptorOf(target)
  const { username } = target.credentials
  const host = testHost(descriptor, { ...(target.vendor && { vendor: target.vendor }), ...(username !== undefined && { username }), ...target.host })
  const store = preferencesOf({ 'connection.retry.delay': '1', ...target.options, ...preferences })
  const log: string[] = []
  const write = (level: string) => (message: string, data?: Record<string, unknown>) => { log.push(`${level} ${message} ${data ? JSON.stringify(data) : ''}`) }
  const logger = { debug: write('debug'), info: write('info'), warn: write('warn'), error: write('error') }
  const pool = async (): Promise<SessionPool> => createSessionPool({ host, descriptor, size: 4, preferences: store, log: logger, factory: async () => (await create(target)).session })
  const queue = createTransferQueue({
    pool, preferences: store, paths, log: logger, resumeSupported: () => module.resumeUpload,
    versioning: { enabled: () => false, save: async () => undefined, list: async () => [], revert: async () => undefined },
    prompter: { exists: async () => ({ action: 'resume', excluded: [] }), sync: async () => ({ action: 'mirror', excluded: [] }), failed: async () => 'continue' },
  })
  if (given) await queue.load()
  return {
    folder, host, queue, log,
    add: request => queue.add({ host, ...request }),
    async reached(id, bytes) {
      for (;;) {
        const { transferred, state, error } = queue.list().find(t => t.id === id)!
        if (transferred >= bytes) return
        if (state === 'complete' || state === 'failed' || state === 'stopped') throw new Error(`The transfer ended early: ${state} ${error?.message ?? ''}`)
        await new Promise(done => setTimeout(done, 5))
      }
    },
    async close() { await queue.close(); if (!given) rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }) },
  }
}
