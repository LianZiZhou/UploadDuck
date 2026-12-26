import { readFile } from 'node:fs/promises'
import net from 'node:net'
import { createSecureContext } from 'node:tls'
import type { Credentials, TlsOptions } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { throwIfAborted } from '../../core/util/async.ts'
import type { FtpConnection } from './connection.ts'
import { fromNative, parsePwd } from './dialect.ts'
import { WANTED_FACTS } from './listing/mlsx.ts'
import { askOnce } from './memory.ts'
import { isPositive, isUnsupported, replyError } from './reply.ts'
import type { Reply } from './reply.ts'

const IMPLICIT_PORT = 990

/** Opens the connection up to the point where credentials can be sent. FTPS is encrypted by then, or this fails. */
export async function openConnection(c: FtpConnection, signal?: AbortSignal): Promise<void> {
  const secure = c.descriptor.secure
  if (secure) c.tls = await clientCertificate(c)
  throwIfAborted(signal)
  await c.open(secure && c.context.options.getBoolean('ftp.tls.implicit', c.host.port === IMPLICIT_PORT), signal)
  // `120 Service ready in nnn minutes` precedes the greeting.
  const greeting = await c.control.reply(true)
  if (!isPositive(greeting)) throw busyError(greeting) ?? replyError(greeting)
  if (secure && !c.encrypted) await startTls(c)
  c.capabilities.addFeatures(await c.command('FEAT'))
}

/** `530 Sorry, the maximum number of clients (10) are already connected` is no reason to ask for another password. */
function busyError(reply: Reply): BackendError | undefined {
  return /too many|maximum|connection limit|try again later/i.test(reply.text) ? new BackendError('retriable', reply.text, { status: reply.code }) : undefined
}

async function startTls(c: FtpConnection): Promise<void> {
  let reply = await c.command('AUTH TLS')
  if (reply.code >= 400) reply = await c.command('AUTH SSL')
  if (reply.code >= 400) throw new BackendError('ssl-failure', `The server does not support secure connections: ${reply.text}`, { status: reply.code })
  await c.control.secure(c.context.connector, c.host.hostname, c.tls)
  c.encrypted = true
}

/** Loads the PKCS#12 file of the bookmark and asks for its passphrase when necessary. */
async function clientCertificate(c: FtpConnection): Promise<TlsOptions> {
  const { login } = c.context
  const stored = await login.stored(c.host, c.descriptor)
  const path = stored.clientCertificate ?? c.host.clientCertificate
  if (!path) return {}
  const pfx = await readFile(path).catch(e => { throw toBackendError(e, { path }) })
  let passphrase = stored.clientCertificatePassphrase ?? ''
  for (;;) {
    try {
      createSecureContext({ pfx, passphrase })
      return { pfx, passphrase }
    } catch (e) {
      const { message } = toBackendError(e)
      if (!/mac verify|password|decrypt/i.test(message)) throw new BackendError('ssl-failure', `The client certificate cannot be used: ${message}`, { path, cause: e })
      const answer = await login.prompt(c.host, c.descriptor, {
        title: 'Certificate Passphrase', reason: `Enter the passphrase for the client certificate ${path}.`, fields: { password: { label: 'Passphrase', secret: true } },
      })
      passphrase = answer.clientCertificatePassphrase ?? answer.password ?? ''
    }
  }
}

/** Passwords only travel unencrypted when the user agrees. A server that can do better is offered to be used securely instead. */
async function protectLogin(c: FtpConnection): Promise<void> {
  const { login, options } = c.context
  const { hostname } = c.host
  if (c.capabilities.tls) {
    const secure = await askOnce(c.memory, 'switch', () => login.confirm('Unsecured FTP connection',
      `The server ${hostname} supports encrypted connections. Do you want to switch to FTP-SSL?`,
      { ok: 'Change', cancel: 'Continue', suppressKey: `connection.unsecure.switch.${hostname}` }))
    if (!secure) return
    try {
      await startTls(c)
    } catch (e) {
      c.memory.answers.delete('switch')
      throw e
    }
  } else if (options.getBoolean('connection.unsecure.warning', true)) {
    const agreed = await askOnce(c.memory, 'unsecure', () => login.confirm('Unsecured FTP connection',
      `The server ${hostname} does not support encrypted connections. Your password will be sent in plaintext. Please contact your web hosting service provider for assistance.`,
      { ok: 'Continue', cancel: 'Disconnect', suppressKey: `connection.unsecure.${hostname}` }))
    if (agreed) return
    c.memory.answers.delete('unsecure')
    throw new BackendError('login-canceled')
  }
}

export function isAnonymous(c: FtpConnection, credentials: Credentials): boolean {
  return credentials.anonymous ?? (credentials.username === undefined ? c.host.anonymous === true : credentials.username === 'anonymous')
}

export async function signIn(c: FtpConnection, credentials: Credentials): Promise<void> {
  const anonymous = isAnonymous(c, credentials)
  if (!c.encrypted && !anonymous) await protectLogin(c)
  // Selects the virtual server (RFC 7151).
  if (c.capabilities.has('HOST') && !net.isIP(c.host.hostname)) await c.command(`HOST ${c.host.hostname}`)
  let reply = await c.command('USER', c.text(anonymous ? 'anonymous' : credentials.username ?? ''))
  if (reply.code === 331 || reply.code === 336) {
    const password = anonymous ? c.context.options.getString('ftp.anonymous.email', 'anonymous@') : credentials.password ?? ''
    reply = await c.command('PASS', c.text(password), { shown: '********' })
  }
  if (reply.code === 332) {
    const answer = await c.context.login.prompt(c.host, c.descriptor, { title: 'Account', reason: reply.text, fields: { password: { label: 'Account', secret: true } } })
    reply = await c.command('ACCT', c.text(answer.password ?? ''), { shown: '********' })
  }
  if (isPositive(reply)) return
  // Asking for another password does not help when the server insists on TLS.
  const insecure = !c.encrypted && /\b(TLS|SSL|AUTH|encrypt\w*|secure)\b/i.test(reply.text)
  throw busyError(reply) ?? new BackendError(insecure ? 'ssl-failure' : 'login-failure', reply.text, { status: reply.code })
}

/** Settings of a fresh login. Apart from the protection of data connections all of them are optional. */
export async function negotiate(c: FtpConnection): Promise<void> {
  const { options, userAgent, log } = c.context
  if (c.encrypted) await protectData(c)
  const system = await c.command('SYST')
  if (isPositive(system)) c.system = system.text
  const { capabilities } = c
  // Many servers announce more after the login.
  capabilities.addFeatures(await c.command('FEAT'))
  capabilities.addSiteHelp(await c.command('SITE HELP'))
  // Some servers only talk UTF-8 to clients that introduced themselves.
  if (capabilities.has('CLNT')) await c.command(`CLNT ${userAgent}`)
  if (capabilities.has('UTF8')) await c.command(`OPTS UTF8 ${c.codec.utf8 ? 'ON' : 'OFF'}`)
  await selectFacts(c)
  // Paths like /QSYS.LIB/... instead of LIBRARY/FILE.MEMBER.
  if (/OS\/400/i.test(c.system)) await c.command('SITE NAMEFMT 1')
  for (const command of options.getString('ftp.command.send', '').split(/[;\r\n]+/).map(s => s.trim()).filter(Boolean)) {
    const reply = await c.command(command)
    if (reply.code >= 400) log.warn('Login command failed', { command, reply: reply.text })
  }
  const directory = await c.command('PWD')
  if (isPositive(directory)) ({ dialect: c.dialect, path: c.home } = fromNative(parsePwd(directory.text)))
}

async function protectData(c: FtpConnection): Promise<void> {
  const { options } = c.context
  if (options.getString('ftp.tls.datachannel', 'P').toUpperCase() === 'C') return
  await c.command('PBSZ 0')
  const reply = await c.command('PROT P')
  if (isPositive(reply)) { c.protectData = true; return }
  if (options.getBoolean('ftp.tls.datachannel.failOnError', true)) {
    throw new BackendError('ssl-failure', `The server does not encrypt data connections: ${reply.text}`, { status: reply.code })
  }
  if (!isUnsupported(reply)) await c.command('PROT C')
}

/** `MLST type*;size*;modify*;UNIX.mode;` marks the facts that are sent by default. */
async function selectFacts(c: FtpConnection): Promise<void> {
  const offered = c.capabilities.parameters('MLST').split(';').map(f => f.trim()).filter(Boolean)
  const wanted = offered.filter(f => WANTED_FACTS.includes(f.replace('*', '').toLowerCase()))
  if (wanted.some(f => !f.endsWith('*'))) await c.command(`OPTS MLST ${wanted.map(f => f.replace('*', '')).join(';')};`)
}
