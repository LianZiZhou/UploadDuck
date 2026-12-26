import { pathToFileURL } from 'node:url'
import type { Host, Logger } from '../core/contracts/index.ts'
import type { EngineMethods, EngineEvents, RpcClient } from '../shared/api.ts'
import type { OpenTarget } from './targets.ts'
import type { ShellWindow, WindowManager } from './windows.ts'

export interface OpenerOptions {
  engine: RpcClient<EngineMethods, EngineEvents>
  windows: WindowManager
  log: Logger
  onError(error: unknown): void
}

/** Handles URLs and files handed over by the operating system. */
export function createOpener({ engine, windows, log, onError }: OpenerOptions) {
  /** Most recent browser window with a connection. */
  async function connected(): Promise<ShellWindow | undefined> {
    for (const w of windows.list('browser')) if (await engine.call('browser.state', w.id).catch(() => undefined)) return w
    return undefined
  }

  /** Uses a browser window without a connection, else a new one. */
  async function connect(host: Host): Promise<void> {
    for (const w of windows.list('browser')) {
      if (w.claimed || await engine.call('browser.state', w.id)) continue
      w.claimed = true
      w.send('open-host', { host })
      w.win.focus()
      return
    }
    windows.open('browser', { host })
  }

  async function open(target: Exclude<OpenTarget, { kind: 'upload' }>): Promise<void> {
    switch (target.kind) {
      case 'url': return connect(await engine.call('host.parse', target.url))
      case 'oauth': return engine.call('oauth.callback', target.url)
      case 'bookmark': return connect(await engine.call('host.parse', pathToFileURL(target.path).href))
      case 'profile': {
        const { id, vendor } = await engine.call('profiles.install', target.path)
        windows.open('bookmark', { host: await engine.call('host.create', id, vendor) })
      }
    }
  }

  return {
    async open(targets: OpenTarget[]): Promise<void> {
      const uploads = targets.flatMap(x => x.kind === 'upload' ? [x.path] : [])
      if (uploads.length) {
        const w = await connected() ?? windows.list('browser')[0] ?? windows.open('browser')
        w.send('command', { command: 'file.upload', args: uploads })
        w.win.focus()
      }
      for (const target of targets) {
        if (target.kind === 'upload') continue
        // The address may contain a password or an authorization code.
        log.info('Opening a target of the system', { kind: target.kind })
        try { await open(target) } catch (e) { onError(e) }
      }
    },
  }
}
