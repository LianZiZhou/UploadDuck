import { createHmac, randomBytes } from 'node:crypto'
import http from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { ntlmKey, ntlmv2Response } from '../../../src/core/net/ntlm.ts'
import { forward } from './servers.ts'

const utf16 = (s: string): Buffer => Buffer.from(s, 'utf16le')
const pair = (id: number, value: Buffer): Buffer => { const head = Buffer.alloc(4); head.writeUInt16LE(id); head.writeUInt16LE(value.length, 2); return Buffer.concat([head, value]) }

/** CHALLENGE_MESSAGE like the one of a Windows server; without a timestamp like that of older ones. */
export function ntlmChallenge(options: { timestamp?: boolean } = {}): Buffer {
  const target = utf16('CORP')
  const time = Buffer.alloc(8)
  time.writeBigUInt64LE((BigInt(Date.now()) + 11_644_473_600_000n) * 10_000n)
  const info = Buffer.concat([pair(2, target), pair(1, utf16('WEB01')), pair(4, utf16('corp.example')), pair(3, utf16('web01.corp.example')), ...(options.timestamp === false ? [] : [pair(7, time)]), pair(0, Buffer.alloc(0))])
  const head = Buffer.alloc(56)
  head.write('NTLMSSP\0', 'latin1')
  head.writeUInt32LE(2, 8)
  head.writeUInt16LE(target.length, 12); head.writeUInt16LE(target.length, 14); head.writeUInt32LE(56, 16)
  // Unicode, target, NTLM, always sign, domain, extended security, target info, version, 128, 56 bit
  head.writeUInt32LE(0xa2898205, 20)
  randomBytes(8).copy(head, 24)
  head.writeUInt16LE(info.length, 40); head.writeUInt16LE(info.length, 42); head.writeUInt32LE(56 + target.length, 44)
  Buffer.from([10, 0, 0, 0, 0, 0, 0, 15]).copy(head, 48)
  return Buffer.concat([head, target, info])
}

/** Checks an AUTHENTICATE_MESSAGE the way a domain controller does. Returns the user, or a reason for the refusal. */
export function verifyNtlm(users: Record<string, string>, negotiate: Buffer, challenge: Buffer, answer: Buffer): { user: string; domain: string; target?: string } | string {
  const field = (at: number) => { const o = answer.readUInt32LE(at + 4); return answer.subarray(o, o + answer.readUInt16LE(at)) }
  if (answer.toString('latin1', 0, 8) !== 'NTLMSSP\0' || answer.readUInt32LE(8) !== 3) return 'not an authenticate message'
  const [domain, user, response] = [field(28).toString('utf16le'), field(36).toString('utf16le'), field(20)]
  const password = users[user]
  if (password === undefined) return 'unknown user'
  const [proof, blob] = [response.subarray(0, 16), response.subarray(16)]
  if (blob[0] !== 1 || blob[1] !== 1) return 'not NTLMv2'
  const pairs = new Map<number, Buffer>()
  for (let at = 28; at + 4 <= blob.length && blob.readUInt16LE(at) !== 0; at += 4 + blob.readUInt16LE(at + 2)) pairs.set(blob.readUInt16LE(at), blob.subarray(at + 4, at + 4 + blob.readUInt16LE(at + 2)))
  const expected = ntlmv2Response(ntlmKey(user, domain, password), challenge.subarray(24, 32), blob.subarray(16, 24), blob.subarray(8, 16), blob.subarray(28, blob.length - 4))
  if (!expected.response.subarray(0, 16).equals(proof)) return 'wrong password'
  if ((pairs.get(6)?.readUInt32LE() ?? 0) & 2) {
    const cleared = Buffer.from(answer)
    cleared.fill(0, 72, 88)
    const code = createHmac('md5', expected.sessionKey).update(negotiate).update(challenge).update(cleared).digest()
    if (!code.equals(answer.subarray(72, 88))) return 'wrong integrity code'
  } else if (challenge.readUInt32LE(20) && pairs.has(7)) return 'integrity code missing'
  const target = pairs.get(9)?.toString('utf16le')
  return { user, domain, ...(target !== undefined && { target }) }
}

interface Connection { negotiate?: Buffer; challenge?: Buffer; user?: string }
export interface NtlmProxy { port: number; connections: number; handshakes: number; refused: string[]; users: Set<string>; stop(): Promise<void> }

/** Demands NTLM like IIS and passes authenticated requests on to another server. */
export async function startNtlmProxy(target: number, options: { scheme?: 'NTLM' | 'Negotiate'; users: Record<string, string>; everyRequest?: boolean; closeAfter?: number }): Promise<NtlmProxy> {
  const { scheme = 'NTLM', users, everyRequest, closeAfter } = options
  const connections = new WeakMap<Socket, Connection>()
  const state = { connections: 0, handshakes: 0, refused: [] as string[], users: new Set<string>() }
  let served = 0
  const handle = (req: IncomingMessage, res: ServerResponse, expects: boolean) => {
    const connection = connections.get(req.socket)!
    const deny = (token = '') => { req.resume(); res.writeHead(401, { 'www-authenticate': token ? `${scheme} ${token}` : scheme === 'NTLM' ? ['Negotiate', 'NTLM'] : 'Negotiate', 'content-length': 0 }).end() }
    const [given, token] = (req.headers.authorization ?? '').split(' ')
    if (token) {
      if (given !== scheme) return deny()
      const message = Buffer.from(token, 'base64')
      delete connection.user
      if (message.readUInt32LE(8) === 1) {
        connection.negotiate = message
        connection.challenge = ntlmChallenge()
        return deny(connection.challenge.toString('base64'))
      }
      const result = connection.challenge ? verifyNtlm(users, connection.negotiate!, connection.challenge, message) : 'no challenge on this connection'
      delete connection.challenge
      if (typeof result === 'string') { state.refused.push(result); return deny() }
      state.handshakes++
      state.users.add(`${result.domain}\\${result.user}`)
      connection.user = result.user
    }
    if (!connection.user) return deny()
    if (everyRequest) delete connection.user
    if (expects) res.writeContinue()
    delete req.headers.authorization
    forward(target, req, res, headers => ({ ...headers, connection: closeAfter !== undefined && ++served % closeAfter === 0 ? 'close' : 'keep-alive' }))
  }
  const server = http.createServer((req, res) => handle(req, res, false))
  server.on('checkContinue', (req: IncomingMessage, res: ServerResponse) => handle(req, res, true))
  server.on('connection', socket => { state.connections++; connections.set(socket, {}) })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  return Object.assign(state, { port: (server.address() as AddressInfo).port, stop: () => new Promise<void>(done => { server.closeAllConnections(); server.close(() => done()) }) })
}
