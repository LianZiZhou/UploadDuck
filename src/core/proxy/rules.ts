import net from 'node:net'
import type { ProxySettings } from '../net/connector.ts'

export interface Target { host: string; port: number }

const DEFAULT_PORTS: Record<ProxySettings['kind'], number> = { http: 80, https: 443, socks4: 1080, socks5: 1080 }
const PAC_KINDS: Record<string, ProxySettings['kind']> = { PROXY: 'http', HTTP: 'http', HTTPS: 'https', SOCKS: 'socks4', SOCKS4: 'socks4', SOCKS5: 'socks5' }
const URL_KINDS: Record<string, ProxySettings['kind']> = { http: 'http', https: 'https', socks: 'socks5', socks4: 'socks4', socks4a: 'socks4', socks5: 'socks5', socks5h: 'socks5' }

/** Result of a PAC script such as `PROXY a:8080; SOCKS5 b; DIRECT`, in order of preference. Unknown entries are skipped. */
export function parsePac(result: string): (ProxySettings | 'direct')[] {
  return result.split(';').flatMap((entry): (ProxySettings | 'direct')[] => {
    const [type = '', address] = entry.trim().split(/\s+/)
    if (type.toUpperCase() === 'DIRECT') return ['direct']
    const kind = PAC_KINDS[type.toUpperCase()]
    const server = kind && address ? parseAddress(address, DEFAULT_PORTS[kind]) : undefined
    return kind && server ? [{ kind, ...server }] : []
  })
}

/** Proxy URL of a preference or environment variable; `host:port` alone means an HTTP proxy. */
export function parseProxyUrl(value: string): ProxySettings | undefined {
  const [, scheme = 'http', userinfo, address = ''] = /^(?:([a-z][a-z0-9+.-]*):\/\/)?(?:(.*)@)?([^/?#]*)/i.exec(value.trim()) ?? []
  const kind = URL_KINDS[scheme.toLowerCase()]
  const server = kind && parseAddress(address, DEFAULT_PORTS[kind])
  if (!kind || !server) return undefined
  const [username, password] = userinfo === undefined ? [] : [userinfo.split(':', 1)[0]!, userinfo.includes(':') ? userinfo.slice(userinfo.indexOf(':') + 1) : undefined]
  return { kind, ...server, ...(username && { username: decode(username) }), ...(password !== undefined && { password: decode(password) }) }
}

function decode(text: string): string { try { return decodeURIComponent(text) } catch { return text } }

function parseAddress(address: string, defaultPort: number): Target | undefined {
  const [, v6, name, port] = /^(?:\[([0-9a-f:.]+)\]|([^:\s[\]]+))(?::(\d{1,5}))?$/i.exec(address) ?? []
  const host = v6 ?? name
  return host && Number(port ?? 1) <= 65535 && port !== '0' ? { host, port: port ? Number(port) : defaultPort } : undefined
}

const LOOPBACK = blockList(['127.0.0.0/8', '::1/128'])
export function isLoopback(host: string): boolean {
  const h = normalize(host)
  return h === 'localhost' || h.endsWith('.localhost') || inList(LOOPBACK, h)
}

/**
 * Whether the target is exempt from the proxy. Rules: `*` (everything), `<local>` (names without a dot), `example.com` and
 * `.example.com` (with all subdomains), wildcards (`*.example.com`, `10.1.*`), addresses, CIDR blocks; all but CIDR with an
 * optional `:port`. Names are not resolved, so address rules apply to targets given as addresses only.
 */
export function isBypassed(target: Target, rules: string[]): boolean {
  const host = normalize(target.host)
  return rules.some(rule => matches(rule.trim().toLowerCase(), host, target.port))
}

function matches(rule: string, host: string, port: number): boolean {
  if (rule === '') return false
  if (rule === '*') return true
  if (rule === '<local>') return !host.includes('.') && !net.isIP(host)
  if (/^[0-9a-f:.]+\/\d{1,3}$/.test(rule)) return net.isIP(host) !== 0 && inList(blockList([rule]), host)
  let pattern = rule.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/\/$/, '')
  if (!net.isIPv6(pattern)) {
    const [, name, only] = /^(\[[^\]]*\]|[^:]*)(?::(\d+))?$/.exec(pattern) ?? []
    if (name === undefined || (only !== undefined && Number(only) !== port)) return false
    pattern = name
  }
  pattern = normalize(pattern)
  if (net.isIP(pattern)) return pattern === host || inList(blockList([`${pattern}/${net.isIPv6(pattern) ? 128 : 32}`]), host)
  if (pattern.includes('*')) return new RegExp('^' + pattern.split('*').map(p => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$').test(host)
  const domain = pattern.replace(/^\./, '')
  return domain !== '' && (host === domain || host.endsWith('.' + domain))
}

function normalize(host: string): string { return host.toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '').replace(/\.$/, '') }

function blockList(blocks: string[]): net.BlockList {
  const list = new net.BlockList()
  for (const block of blocks) {
    const [address = '', prefix] = block.split('/')
    const v6 = net.isIPv6(address)
    if (net.isIP(address) && Number(prefix) <= (v6 ? 128 : 32)) list.addSubnet(address, Number(prefix), v6 ? 'ipv6' : 'ipv4')
  }
  return list
}
function inList(list: net.BlockList, host: string): boolean {
  const kind = net.isIP(host)
  return kind !== 0 && list.check(host, kind === 6 ? 'ipv6' : 'ipv4')
}

/** Decision of the usual variables; `undefined` when none is set for this kind of connection. Lower case names win, as in curl. */
export function environmentProxy(target: Target, env: Record<string, string | undefined>): ProxySettings | 'direct' | 'invalid' | undefined {
  const read = (name: string) => env[name] || env[name.toUpperCase()] || undefined
  const scheme = target.port === 80 ? 'http' : target.port === 21 ? 'ftp' : 'https'
  const url = read(`${scheme}_proxy`) ?? read('all_proxy') ?? (scheme === 'ftp' ? read('https_proxy') : undefined)
  if (!url) return undefined
  return isBypassed(target, (read('no_proxy') ?? '').split(/[\s,;]+/)) ? 'direct' : parseProxyUrl(url) ?? 'invalid'
}
