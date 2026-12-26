/**
 * Loaded before every test file: no test reaches another computer. The host name of some services is fixed, so a forgotten stand-in
 * would send its invented login to the real server. Names that never exist (RFC 2606, RFC 6761) and documentation addresses stay
 * possible, for tests of failures.
 */
import net from 'node:net'

const HARMLESS = /^(localhost|.*\.(localhost|invalid|test|example)|(.*\.)?example\.(com|net|org))\.?$/i
const nowhere = new net.BlockList()
nowhere.addSubnet('127.0.0.0', 8)
for (const network of ['192.0.2.0', '198.51.100.0', '203.0.113.0']) nowhere.addSubnet(network, 24)
nowhere.addAddress('0.0.0.0')
nowhere.addAddress('::1', 'ipv6')
nowhere.addAddress('::', 'ipv6')
nowhere.addSubnet('2001:db8::', 32, 'ipv6')

export function allowed(host: string): boolean {
  const name = host.replace(/^\[|\]$/g, '').replace(/%.*$/, '')
  const family = net.isIP(name)
  return family ? nowhere.check(name, family === 6 ? 'ipv6' : 'ipv4') : HARMLESS.test(name)
}

const connect = net.Socket.prototype.connect as (this: net.Socket, ...args: unknown[]) => net.Socket
net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
  // Node.js passes its own normalised arguments as an array: [options, callback].
  const [first, second] = Array.isArray(args[0]) ? args[0] as unknown[] : args
  const host = typeof first === 'object' && first !== null ? (first as net.TcpNetConnectOpts).host : typeof first === 'number' && typeof second === 'string' ? second : undefined
  if (host === undefined || allowed(host)) return connect.apply(this, args)
  process.nextTick(() => this.destroy(Object.assign(new Error(`Tests must not connect to ${host} (test/support/offline.ts)`), { code: 'ENETUNREACH' })))
  return this
} as typeof net.Socket.prototype.connect
