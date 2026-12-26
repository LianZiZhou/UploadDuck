import type { AppPaths } from '../core/contracts/index.ts'
import type { SerializedError } from '../core/errors.ts'
import type { WindowKind } from '../shared/api.ts'

/** `main` is the Electron main process itself: it uses the same methods and events as a window. */
export type ClientKind = WindowKind | 'main'

/** Posted by the main process on the engine's `parentPort`. */
export type EngineCommand =
  /** Transfers `[platformPort]`, on which the main process serves `PlatformMethods`. */
  | { type: 'init'; paths: AppPaths; version: string; locale?: string }
  /** Transfers `[port]`, on which the engine serves `EngineMethods`. The id of a browser window is its `BrowserId`. */
  | { type: 'connect-window'; windowId: string; kind: ClientKind }
  | { type: 'disconnect-window'; windowId: string }

export type EngineReply = { type: 'ready' } | { type: 'failed'; error: SerializedError }

/** `PlatformServices` as remote methods. A rejection of `encrypt` or `decrypt` means that no user key is available. */
export interface PlatformMethods {
  openExternal(url: string): Promise<void>
  notify(title: string, body: string, options?: { transferId?: string }): Promise<void>
  resolveSystemProxy(url: string): Promise<string>
  setProgress(fraction: number | undefined, activeTransfers: number): Promise<void>
  /** Rejects when the system cannot move the file to its trash; it is still there then. */
  trash(path: string): Promise<void>
  encrypt(plain: string): Promise<string>
  decrypt(cipher: string): Promise<string>
}
