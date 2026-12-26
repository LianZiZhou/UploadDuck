import type { ListOptions, OpOptions, PathRef, RemoteItem, SessionFeatures } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { BaseSession } from '../../core/session/base.ts'
import { canChecksum, checksum } from './checksum.ts'
import { FtpConnection, raceAbort } from './connection.ts'
import { canChmod, canSetTimestamp, chmod, mkdir, move, read, remove, setTimestamp, sitePath, stat, symlink, write } from './files.ts'
import { listDirectory, readLines } from './list.ts'
import { isAnonymous, negotiate, openConnection, signIn } from './login.ts'
import { fileUrls } from './urls.ts'

/** Commands that would break the login, change the format of later transfers or need a file on our side. */
const RESERVED = /^(AUTH|CCC|PBSZ|PROT|USER|PASS|ACCT|REIN|MODE|STRU|RETR|STOR|STOU|APPE)$/

/**
 * FTP (RFC 959 and extensions) and FTPS (RFC 4217). Operations are serialised; a download occupies the session until
 * its stream has ended or was destroyed.
 */
export class FtpSession extends BaseSession {
  #connection: FtpConnection | undefined

  /** A plain connection may have been secured on request, and a secure login does not imply protected files. */
  get encrypted(): boolean { return this.#connection !== undefined && this.#connection.encrypted && this.#connection.protectData }

  protected async open(signal?: AbortSignal): Promise<void> {
    const c: FtpConnection = new FtpConnection(this.host, this.descriptor, this.context, () => { if (this.#connection === c) this.markDisconnected() })
    this.#connection = c
    const onAbort = () => c.destroy()
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      await raceAbort(this.#login(c, signal), signal)
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }

  async #login(c: FtpConnection, signal?: AbortSignal): Promise<void> {
    await openConnection(c, signal)
    let first = true
    await this.authenticate(
      { title: 'Login', fields: { username: { label: 'Username' }, password: { label: 'Password', secret: true }, anonymous: true, save: true } },
      credentials => isAnonymous(c, credentials) || (!!credentials.username && credentials.password !== undefined),
      async credentials => {
        const again = !first
        first = false
        // Servers may hang up after a failed login, possibly just while the next one is sent.
        if (!c.control.alive) await openConnection(c, signal)
        try {
          await signIn(c, credentials)
        } catch (e) {
          if (!again || !(e instanceof BackendError) || e.code !== 'connection-lost') throw e
          await openConnection(c, signal)
          await signIn(c, credentials)
        }
        Object.assign(credentials, c.certificate)
      })
    await negotiate(c)
  }

  protected async shutdown(): Promise<void> { await this.#connection?.close() }

  get #active(): FtpConnection {
    if (!this.#connection) throw new BackendError('connection-lost', 'Not connected')
    return this.#connection
  }

  async ping(signal?: AbortSignal): Promise<void> {
    const c = this.#active
    // A running operation keeps the connection alive as well.
    if (!c.busy) await c.run(signal, async () => { await c.expect('NOOP') })
  }

  get features(): SessionFeatures {
    const c = this.#active
    const { host, descriptor } = this
    const reading: SessionFeatures = {
      home: async () => ({ path: c.home, type: 'directory' }),
      list: (directory, o) => listInBackground(c, directory, o),
      stat: (ref, o) => c.run(o?.signal, () => stat(c, ref)),
      read: (file, o = {}) => c.hold(o.signal, release => read(c, file, o, release)),
      urls: async file => fileUrls(host, descriptor, c.home, file.path),
      ...(canChecksum(c) && { checksum: (file, algorithm, o) => c.run(o?.signal, () => checksum(c, file, algorithm)) }),
    }
    if (host.readOnly) return reading
    const { capabilities } = c
    const changeAccount = (command: 'CHOWN' | 'CHGRP') => async (item: PathRef, name: string, o?: OpOptions) => {
      if (/\s/.test(name)) throw new BackendError('invalid-argument', 'Names must not contain blanks')
      await c.run(o?.signal, () => c.expect(`SITE ${command} ${name}`, sitePath(c, item), { path: item.path }))
    }
    return {
      ...reading,
      write: async (file, source, o) => {
        // The source may fail before it is needed.
        source.on('error', () => { /* reported by the upload */ })
        try {
          return await c.run(o.signal, () => write(c, file, source, o))
        } catch (e) {
          source.destroy()
          throw e
        }
      },
      mkdir: (directory, o = {}) => c.run(o.signal, () => mkdir(c, directory, o)),
      move: { recursive: true, supported: () => true, run: (source, target, o) => c.run(o?.signal, () => move(c, source, target, o?.overwrite ?? false)) },
      delete: { recursive: capabilities.hasSite('RMDIR'), run: (items, o) => c.run(o?.signal, () => remove(c, items, o?.onDeleted)) },
      ...(canChmod(c) && {
        permissions: {
          set: (item, mode, o) => c.run(o?.signal, () => chmod(c, item, mode)),
          ...(capabilities.hasSite('CHOWN') && { setOwner: changeAccount('CHOWN') }),
          ...(capabilities.hasSite('CHGRP') && { setGroup: changeAccount('CHGRP') }),
        },
      }),
      ...(canSetTimestamp(c) && {
        timestamps: { set: async (item, { modified }, o) => { if (modified !== undefined) await c.run(o?.signal, () => setTimestamp(c, item, modified)) } },
      }),
      ...(capabilities.hasSite('SYMLINK') && { symlink: (link, target, o) => c.run(o?.signal, () => symlink(c, link, target)) }),
      command: (command, onOutput, o) => c.run(o?.signal, () => runCommand(c, command.trim(), onOutput, o?.cwd)),
    }
  }
}

/** Reads the whole listing regardless of the consumer, who may want to use the session before asking for the next chunk. */
async function* listInBackground(c: FtpConnection, directory: PathRef, o: ListOptions = {}): AsyncGenerator<RemoteItem[]> {
  const stop = new AbortController()
  const chunks: RemoteItem[][] = []
  let wake = () => { /* nobody waits yet */ }
  let done = false
  const task = c.run(o.signal ? AbortSignal.any([o.signal, stop.signal]) : stop.signal, () => listDirectory(c, directory, items => { chunks.push(items); wake() }))
    .finally(() => { done = true; wake() })
  task.catch(() => { /* thrown below */ })
  try {
    for (;;) {
      const chunk = chunks.shift()
      if (chunk) yield chunk
      else if (done) return await task
      else await new Promise<void>(resolve => { wake = resolve })
    }
  } finally {
    stop.abort()
  }
}

/** Sends a command as it is and passes on whatever the server replies, failures included. */
async function runCommand(c: FtpConnection, command: string, onOutput: (line: string) => void, cwd?: PathRef): Promise<void> {
  const verb = /^[A-Za-z]+/.exec(command)?.[0].toUpperCase() ?? ''
  if (!verb || RESERVED.test(verb)) throw new BackendError('unsupported', verb ? `${verb} cannot be sent as a command` : 'Enter an FTP command')
  if (cwd) await c.expect('CWD', c.path({ path: cwd.path, type: 'directory' }), { path: cwd.path, unavailable: 'not-found' })
  if (/^(LIST|NLST|MLSD)$/.test(verb)) {
    const transfer = await c.transfer(command)
    try {
      for await (const line of readLines(transfer, c.timeout)) onOutput(c.codec.decode(line).text)
    } catch (e) {
      throw await transfer.fail(e)
    }
    return transfer.finish()
  }
  const reply = await c.command(command, undefined, { timeout: 0 })
  c.forgetSettings()
  reply.lines.forEach(onOutput)
}
