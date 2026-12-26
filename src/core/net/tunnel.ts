import type net from 'node:net'
import { BackendError, isCanceled, toBackendError } from '../errors.ts'
import { createInitiator, ticketStatus } from '../kerberos/index.ts'
import { parseChallenges } from './challenge.ts'
import type { Challenge } from './challenge.ts'
import type { ProxySettings } from './connector.ts'
import { basicAuth } from './http.ts'
import { ntlmAuthenticate, ntlmNegotiate, splitDomain } from './ntlm.ts'

export interface TunnelOptions {
  proxy: ProxySettings
  /** `host:port` of the target. */
  authority: string
  /** Opens a connection to the proxy. */
  dial: () => Promise<net.Socket>
  /** Milliseconds for each answer. */
  timeout: number
  signal?: AbortSignal | undefined
}
interface Answer { status: number; challenges: Challenge[]; /** Another request may follow on this connection. */ reusable: boolean; /** Data of the target after a success. */ rest: Buffer }

const MAX_ANSWER = 64 * 1024
/** A KDC that cannot be reached must not hold up the other ways to log in for long. */
const KDC_TIMEOUT = 5000
const CLOSED = 'The proxy closed the connection during the NTLM login'

/** Tunnel through an HTTP proxy with CONNECT (RFC 9110, section 9.3.6), logging in with Kerberos, NTLM or Basic when it is asked for. */
export async function openTunnel(o: TunnelOptions): Promise<net.Socket> {
  const { proxy, authority } = o
  // Between two requests nobody else listens, and an error without a listener would end the process.
  const ignore = () => {}
  const dial = async () => (await o.dial()).on('error', ignore)
  let socket = await dial()
  let reusable = true
  const send = async (authorization?: string): Promise<Answer> => {
    if (!reusable || socket.destroyed) { socket.destroy(); socket = await dial() }
    const answer = await exchange(socket, `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\nProxy-Connection: Keep-Alive\r\n${authorization ? `Proxy-Authorization: ${authorization}\r\n` : ''}\r\n`, o)
    reusable = answer.reusable
    return answer
  }
  /** Gives the connection up when the next request may take a while, as the proxy could close it meanwhile. */
  const hangUp = () => { socket.destroy() }
  try {
    // Asks without credentials first: only the answer tells whether they have to be sent in clear text.
    let answer = await send()
    if (answer.status === 407) {
      // Credentials are entered after the ticket was refused, or because the user prefers them.
      if (proxy.username === undefined && answer.challenges.some(c => c.scheme === 'negotiate')) answer = await useTicket(o, send, hangUp) ?? answer
      if (answer.status === 407) answer = await logIn(proxy, answer.challenges, send)
      if (answer.status === 407) throw new BackendError('login-failure', 'Proxy authentication failed', { status: 407 })
    }
    if (answer.status < 200 || answer.status > 299) throw new BackendError('proxy-failure', `Proxy refused the tunnel (${answer.status})`, { status: answer.status })
    if (answer.rest.length) socket.unshift(answer.rest)
    return socket.off('error', ignore)
  } catch (e) { socket.destroy(); throw e }
}

/** Logs in with the Kerberos ticket of the user. Undefined without a ticket for this proxy; then nothing was sent. */
async function useTicket({ proxy, timeout, signal }: TunnelOptions, send: (authorization: string) => Promise<Answer>, hangUp: () => void): Promise<Answer | undefined> {
  const service = `HTTP@${proxy.host}`
  const options = { spnego: true, timeout: Math.min(timeout, KDC_TIMEOUT), ...(signal && { signal }) }
  if (!(await ticketStatus(service, options)).usable) return undefined
  hangUp()
  const initiator = await createInitiator(service, options).catch((e: unknown) => { if (isCanceled(e)) throw e })
  if (!initiator) return undefined
  const answer = await send(`Negotiate ${initiator.step()!.toString('base64')}`)
  const token = answer.challenges.find(c => c.scheme === 'negotiate')?.token
  // Proves the identity of the proxy. Not all of them send it.
  if (answer.status !== 407 && token) initiator.step(Buffer.from(token, 'base64'))
  return answer
}

/** Prefers NTLM, because everybody on the way to the proxy can read a password sent with Basic. */
async function logIn(proxy: ProxySettings, offered: Challenge[], send: (authorization: string) => Promise<Answer>): Promise<Answer> {
  const offers = (scheme: string) => offered.some(c => c.scheme === scheme)
  const basic = offers('basic') || !offered.length
  const ntlm = offers('ntlm') ? 'NTLM' : offers('negotiate') ? 'Negotiate' : undefined
  if (!ntlm && !basic) throw unsupported(offered)
  const { username, password = '' } = proxy
  if (username === undefined) throw new BackendError('login-failure', 'Proxy authentication required', { status: 407 })
  if (ntlm) {
    const negotiate = ntlmNegotiate()
    const answer = await send(`${ntlm} ${negotiate.toString('base64')}`)
    if (answer.status !== 407) return answer
    const token = answer.challenges.find(c => c.scheme === ntlm.toLowerCase())?.token
    const message = token && ntlmAuthenticate({ ...splitDomain(username, ''), password, workstation: '', target: `HTTP/${proxy.host}` }, negotiate, Buffer.from(token, 'base64'))
    if (message) {
      // The login belongs to the connection.
      if (!answer.reusable) throw new BackendError('proxy-failure', CLOSED)
      return send(`${ntlm} ${message.toString('base64')}`).catch((e: unknown) => {
        // Not a reason to look for another proxy.
        throw toBackendError(e).code === 'connection-lost' ? new BackendError('proxy-failure', CLOSED, { cause: e }) : e
      })
    }
    // Kerberos only. Nothing was refused yet, so Basic is still possible.
    if (ntlm === 'NTLM' || !basic) throw unsupported(offered)
  }
  return send(basicAuth(username, password))
}

function unsupported(offered: Challenge[]): BackendError {
  const names = [...new Set(offered.map(c => c.scheme === 'negotiate' ? 'Kerberos' : c.scheme.toUpperCase()))].join(', ')
  return new BackendError('unsupported', `The proxy requires a login method that is not supported: ${names}`, { status: 407 })
}

/** Sends a request and reads the answer, including the body when the connection is needed again. */
function exchange(socket: net.Socket, request: string, { timeout, signal }: TunnelOptions): Promise<Answer> {
  return new Promise((resolve, reject) => {
    let data = Buffer.alloc(0)
    const finish = (settle: () => void) => {
      clearTimeout(timer)
      socket.off('readable', onReadable).off('error', onError).off('end', onEnd).off('close', onEnd)
      signal?.removeEventListener('abort', onAbort)
      settle()
    }
    const onError = (e: Error) => finish(() => reject(e))
    const onAbort = () => onError(new BackendError('canceled'))
    const examine = (ended: boolean) => {
      try {
        const answer = parseAnswer(data, ended)
        if (answer) finish(() => resolve(answer))
      } catch (e) { onError(e as Error) }
    }
    const onEnd = () => examine(true)
    // `readable` instead of `data`: the stream must be left neither flowing nor paused for its next owner.
    const onReadable = () => {
      const chunk = socket.read() as Buffer | null
      if (!chunk) return
      data = Buffer.concat([data, chunk])
      examine(false)
    }
    const timer = setTimeout(() => onError(new BackendError('proxy-failure', 'Timeout waiting for proxy response')), timeout)
    if (signal?.aborted) return onAbort()
    signal?.addEventListener('abort', onAbort, { once: true })
    socket.on('readable', onReadable).once('error', onError).once('end', onEnd).once('close', onEnd)
    socket.write(request)
  })
}

/** Undefined while the answer is incomplete. */
function parseAnswer(data: Buffer, ended: boolean): Answer | undefined {
  const end = data.indexOf('\r\n\r\n')
  if (end < 0) {
    if (ended) throw new BackendError('proxy-failure', 'Connection closed by proxy')
    if (data.length > MAX_ANSWER) throw new BackendError('proxy-failure', 'Invalid proxy response')
    return undefined
  }
  const [first = '', ...lines] = data.toString('latin1', 0, end).split('\r\n')
  const [, minor, code] = /^HTTP\/1\.([01]) (\d{3})/.exec(first) ?? []
  if (code === undefined) throw new BackendError('proxy-failure', 'Invalid proxy response')
  const status = Number(code)
  const values = (name: string) => lines.filter(l => l.toLowerCase().startsWith(name + ':')).map(l => l.slice(name.length + 1).trim())
  const rest = data.subarray(end + 4)
  const answer = { status, challenges: parseChallenges(values('proxy-authenticate')), reusable: false, rest }
  if (status !== 407) return answer
  const connection = [...values('connection'), ...values('proxy-connection')].join().toLowerCase()
  if (connection.includes('close') || (minor === '0' && !connection.includes('keep-alive'))) return answer
  const complete = isBodyComplete(rest, values('transfer-encoding').join(), values('content-length')[0])
  return complete === undefined && !ended ? undefined : { ...answer, reusable: complete === true }
}

/** False when only the end of the connection ends the body, or when it is too long to wait for. Undefined while data is missing. */
function isBodyComplete(body: Buffer, encoding: string, length: string | undefined): boolean | undefined {
  if (/chunked/i.test(encoding)) {
    if (body.length > MAX_ANSWER) return false
    for (let at = 0; ;) {
      const line = body.indexOf('\r\n', at)
      if (line < 0) return undefined
      const size = parseInt(body.toString('latin1', at, line), 16)
      if (!(size >= 0)) return false
      // The last chunk may be followed by trailers.
      if (size === 0) return body.indexOf('\r\n\r\n', line) === line || body.indexOf('\r\n\r\n', line + 2) > 0 || undefined
      at = line + 2 + size + 2
      if (at > body.length) return undefined
    }
  }
  if (length === undefined || !/^\d+$/.test(length) || Number(length) > MAX_ANSWER) return false
  return body.length >= Number(length) || undefined
}
