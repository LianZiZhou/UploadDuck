import { execFile, spawn } from 'node:child_process'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import type { PlatformServices } from '../core/contracts/index.ts'
import { BackendError, toBackendError } from '../core/errors.ts'
import { isBypassed } from '../core/proxy/index.ts'

/** Windows looks for programs in the current folder first, which may hold downloaded files. */
export function systemProgram(name: string, root = process.env.SystemRoot): string {
  return join(root && isAbsolute(root) ? root : 'C:\\Windows', 'System32', name)
}

/** The value of a variable such as `$EDITOR` may contain arguments; a path with spaces has to be quoted. */
export function splitCommand(text: string): string[] {
  return [...text.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map(m => m[1] ?? m[2] ?? m[3]!)
}

const run = async (file: string, args: string[]) => (await promisify(execFile)(file, args, { windowsHide: true, timeout: 10_000 })).stdout

/** Services of the operating system without Electron. `interactive`: somebody can use a browser, which `$BROWSER` may choose. */
export function createPlatform({ interactive, env }: { interactive: boolean; env: Record<string, string | undefined> }): PlatformServices {
  let settings: Promise<ProxyRules> | undefined
  return {
    async openExternal(url) {
      if (!interactive) throw new BackendError('unsupported', 'There is nobody to use the browser')
      if (!/^https?:\/\//i.test(url)) throw new BackendError('invalid-argument', 'Only web pages are opened')
      const chosen = splitCommand(env.BROWSER ?? '')
      const [file, ...args] = [...(chosen.length ? chosen : process.platform === 'win32' ? [systemProgram('rundll32.exe'), 'url.dll,FileProtocolHandler'] : [process.platform === 'darwin' ? '/usr/bin/open' : 'xdg-open']), url]
      await new Promise<void>((resolve, reject) => {
        const child = spawn(file!, args, { detached: true, stdio: 'ignore' })
        child.once('error', e => reject(toBackendError(e)))
        child.once('spawn', () => { child.unref(); resolve() })
      })
    },
    notify: () => undefined,
    setProgress: () => undefined,
    async resolveSystemProxy(url) {
      settings ??= readSystemProxy()
      return proxyFor(await settings, new URL(url))
    },
  }
}

/** Proxy servers as `host:port` by scheme of the connection. */
export interface ProxyRules { http?: string; https?: string; socks?: string; bypass: string[] }

async function readSystemProxy(): Promise<ProxyRules> {
  if (process.platform === 'win32') return parseInternetSettings(await run(systemProgram('reg.exe'), ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings']))
  if (process.platform === 'darwin') return parseScutil(await run('/usr/sbin/scutil', ['--proxy']))
  // Elsewhere the environment variables are the convention.
  return { bypass: [] }
}

export function proxyFor(rules: ProxyRules, url: URL): string {
  const secure = url.protocol === 'https:'
  if (isBypassed({ host: url.hostname, port: Number(url.port) || (secure ? 443 : 80) }, rules.bypass)) return 'DIRECT'
  const server = secure ? rules.https : rules.http
  return server ? `PROXY ${server}` : rules.socks ? `SOCKS5 ${rules.socks}` : 'DIRECT'
}

/** Output of `reg query`; the server is `host:port` for everything, or a list such as `http=a:80;https=b:81;socks=c:1080`. */
export function parseInternetSettings(output: string): ProxyRules {
  const value = (name: string) => new RegExp(`^\\s+${name}\\s+REG_\\w+\\s+(.*?)\\s*$`, 'm').exec(output)?.[1]
  const server = value('ProxyServer')
  if (Number(value('ProxyEnable') ?? 0) !== 1 || !server) return { bypass: [] }
  const bypass = (value('ProxyOverride') ?? '').split(/[;\s]+/).filter(Boolean)
  const plain = (address: string) => address.replace(/^[a-z]+:\/\//i, '').replace(/\/$/, '')
  if (!server.includes('=')) return { http: plain(server), https: plain(server), bypass }
  const entries = server.split(';').map(e => e.split('=')).filter(e => ['http', 'https', 'socks'].includes(e[0]!.trim().toLowerCase()) && e[1])
  return { ...Object.fromEntries(entries.map(([k, v]) => [k!.trim().toLowerCase(), plain(v!.trim())])), bypass }
}

/** Output of `scutil --proxy`. */
export function parseScutil(output: string): ProxyRules {
  const value = (name: string) => new RegExp(`^\\s*${name} : (.*?)\\s*$`, 'm').exec(output)?.[1]
  const server = (kind: string) => value(kind + 'Enable') === '1' && value(kind + 'Proxy') ? `${value(kind + 'Proxy')}:${value(kind + 'Port') ?? (kind === 'SOCKS' ? 1080 : 80)}` : undefined
  const exceptions = /ExceptionsList : <array> \{([\s\S]*?)\}/.exec(output)?.[1] ?? ''
  const http = server('HTTP'), https = server('HTTPS'), socks = server('SOCKS')
  return {
    ...(http && { http }), ...(https && { https }), ...(socks && { socks }),
    bypass: [...[...exceptions.matchAll(/^\s*\d+ : (.*?)\s*$/gm)].map(m => m[1]!), ...(value('ExcludeSimpleHostnames') === '1' ? ['<local>'] : [])],
  }
}
