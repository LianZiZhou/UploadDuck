import type { PromptQuestion, Prompts } from '../core/auth/prompts.ts'
import type { Credentials, ExistsAction, Logger, SyncAction, TransferPrompter, TransferPromptItem } from '../core/contracts/index.ts'
import { BackendError } from '../core/errors.ts'
import type { PromptAnswers } from '../shared/api.ts'
import { formatSize, printable } from './format.ts'
import type { Terminal } from './terminal.ts'

export interface PromptOptions {
  terminal: Terminal
  assumeYes: boolean
  /** Direction of a synchronization that is not asked for. */
  syncDefault: () => Exclude<SyncAction, 'cancel'>
  /** Delivers an address that the user copied from the browser. */
  onRedirect: (url: string) => boolean
}

/** Answers questions of sessions and transfers in the terminal. Without one, they end with an error that names the option to use. */
export function createPrompts(o: PromptOptions): Prompts {
  const { terminal, assumeYes } = o
  const unanswered = (message: string) => new BackendError('login-canceled', message)

  async function input(question: string, options: { secret?: boolean; signal?: AbortSignal | undefined } = {}): Promise<string> {
    const answer = await terminal.ask(question, options)
    if (answer === undefined) throw new BackendError('login-canceled')
    return answer
  }
  async function yes(question: string, signal?: AbortSignal): Promise<boolean> {
    return /^y(es)?$/i.test((await input(`${question} [y/N] `, { signal })).trim())
  }
  /** Repeats the question until one of the letters is entered. Enter alone is `preset`, normally the last one, which never changes anything. */
  async function choose<T extends string>(question: string, choices: [letter: string, label: string, value: T][], signal?: AbortSignal, preset = choices.at(-1)![0]): Promise<T> {
    const prompt = `${question}\n${choices.map(([letter, label]) => `  ${letter}  ${label}`).join('\n')}\nChoice [${preset}]: `
    for (;;) {
      const answer = (await input(prompt, { signal })).trim().toLowerCase() || preset
      const found = choices.find(([letter, , value]) => letter === answer || value === answer)
      if (found) return found[2]
    }
  }
  const askSave = async (wanted: boolean | undefined, what: string, signal?: AbortSignal) => wanted === true && (assumeYes || await yes(`Save the ${what}?`, signal))

  async function login({ host, prompt }: PromptQuestion<'login'>, signal?: AbortSignal): Promise<Credentials> {
    const { title, reason, fields } = prompt
    if (!terminal.interactive) {
      const hint = fields.password || fields.username ? ' Use --username, and UDUCK_PASSWORD or --password-stdin for the password.' : ''
      throw new BackendError('login-failure', `${reason.replace(/([^.!?])$/, '$1.')} There is no terminal to ask for the ${(fields.password?.label ?? fields.username?.label ?? 'login').toLowerCase()}.${hint}`, { title })
    }
    terminal.message(`${title}\n${reason}`)
    const answer: Credentials = {}
    const { username, password } = fields
    if (username?.choices) {
      const { choices } = username
      terminal.message(choices.map((c, i) => `${String(i + 1).padStart(3)}  ${c.label}`).join('\n'))
      while (answer.username === undefined) {
        const text = (await input(`${username.label} (number): `, { signal })).trim() || username.value || ''
        const found = choices.find(c => c.id === text) ?? choices[Number(text) - 1]
        if (found) answer.username = found.id
      }
    } else if (username && (host.username === undefined || username.value !== host.username)) {
      const text = (await input(`${username.label}${username.value ? ` [${username.value}]` : ''}: `, { signal })).trim() || username.value
      if (text) answer.username = text
      if (text === 'anonymous' && fields.anonymous) return { ...answer, anonymous: true }
    }
    if (password) answer.password = await input(`${password.label}: `, { secret: password.secret !== false, signal })
    // Files can only replace a password that was left empty.
    if (!answer.password) {
      const file = fields.identity ? 'identityFile' : fields.certificate ? 'clientCertificate' : undefined
      const path = file && (await input(file === 'identityFile' ? 'Private key file (optional): ' : 'Client certificate file (optional): ', { signal })).trim()
      if (file && path) answer[file] = path
    }
    if (await askSave(fields.save, password ? password.label.toLowerCase() : 'login', signal)) answer.save = true
    return answer
  }

  async function text(q: PromptQuestion<'text'>, signal?: AbortSignal): Promise<PromptAnswers['text']> {
    if (!terminal.interactive) throw unanswered(`${q.message}. There is no terminal to ask.`)
    for (;;) {
      const value = await input(`${q.title}\n${q.message}${q.value ? ` [${q.value}]` : ''}: `, { secret: q.secret === true, signal }) || q.value || ''
      if (!value && !q.optional) return null
      if (q.confirmSecret && value !== await input('Repeat: ', { secret: true, signal })) { terminal.message('The entries differ.'); continue }
      return { value, save: await askSave(q.save, q.secret ? 'passphrase' : 'entry', signal) }
    }
  }

  async function hostKey(q: PromptQuestion<'host-key'>, signal?: AbortSignal): Promise<PromptAnswers['host-key']> {
    const key = `The ${q.type} key of ${q.hostname}:${q.port} has the fingerprint ${q.fingerprint}`
    if (q.changed) {
      terminal.message(`WARNING: THE HOST KEY OF ${q.hostname} HAS CHANGED\nSomebody may be intercepting the connection, or the server was installed anew.\n${key}`)
      // Deliberately not covered by --assumeyes.
      if (!terminal.interactive) { terminal.message('The connection is refused. If the change is expected, remove the old key from the known hosts file.'); return { accept: false, always: false } }
      const accept = (await input('Type "replace" to trust the new key: ', { signal })).trim().toLowerCase() === 'replace'
      return { accept, always: accept }
    }
    terminal.message(`The authenticity of ${q.hostname} cannot be verified, because the server is unknown.\n${key}`)
    // Stored, so that a later change is noticed.
    if (assumeYes) return { accept: true, always: true }
    if (!terminal.interactive) { terminal.message('There is no terminal to ask. Use --assumeyes to trust unknown servers, or add the key to the known hosts file.'); return { accept: false, always: false } }
    const answer = await choose('Connect to this server?', [['y', 'Yes, and remember the key', 'always'], ['o', 'Yes, this time only', 'once'], ['n', 'No', 'no']], signal)
    return { accept: answer !== 'no', always: answer === 'always' }
  }

  async function certificate(q: PromptQuestion<'certificate'>, signal?: AbortSignal): Promise<PromptAnswers['certificate']> {
    const leaf = q.chain[0]
    const { changed = false } = q
    const day = (time: number) => new Date(time).toISOString().slice(0, 10)
    terminal.message([
      ...(changed ? [`WARNING: THE CERTIFICATE OF ${q.hostname} HAS CHANGED`, 'Another one was accepted for this server before. Somebody may be intercepting the connection, or the certificate was renewed.'] : [`The certificate of ${q.hostname} is not valid.`]), q.reason,
      ...(leaf ? [`  Subject: ${leaf.subject}`, `  Issuer:  ${leaf.issuer}`, `  Valid:   ${day(leaf.validFrom)} to ${day(leaf.validTo)}`, `  SHA-256: ${leaf.sha256}`] : []),
    ].join('\n'))
    if (changed) {
      // Deliberately not covered by --assumeyes.
      if (!terminal.interactive) { terminal.message('The connection is refused. If the change is expected, run the command in a terminal to accept the new certificate.'); return { accept: false, always: false } }
      const accept = (await input('Type "replace" to trust the new certificate: ', { signal })).trim().toLowerCase() === 'replace'
      return { accept, always: accept }
    }
    if (assumeYes) { terminal.message('Continuing because of --assumeyes. The server may not be the one it claims to be.'); return { accept: true, always: false } }
    if (!terminal.interactive) { terminal.message('There is no terminal to ask. Use --assumeyes to connect anyway.'); return { accept: false, always: false } }
    const answer = await choose('Connect to this server?', [['y', 'Yes, always accept this certificate', 'always'], ['o', 'Yes, this time only', 'once'], ['n', 'No', 'no']], signal)
    return { accept: answer !== 'no', always: answer === 'always' }
  }

  async function exists({ items }: PromptQuestion<'exists'>, signal?: AbortSignal): Promise<PromptAnswers['exists']> {
    if (assumeYes) return { action: 'overwrite', excluded: [] }
    terminal.message(describeExisting(items))
    if (!terminal.interactive) { terminal.message('There is no terminal to ask. Use --existing to choose what to do, for example --existing overwrite or --existing skip.'); return { action: 'cancel', excluded: [] } }
    return { excluded: [], action: await choose<ExistsAction>('What shall be done with existing files?', [
      ['o', 'Overwrite', 'overwrite'], ['r', 'Resume: append to smaller files', 'resume'], ['t', 'Rename the transferred file', 'rename'], ['e', 'Rename the existing file', 'rename-existing'],
      ['c', 'Compare: replace older files that differ', 'compare'], ['s', 'Skip', 'skip'], ['a', 'Cancel', 'cancel'],
    ], signal) }
  }

  async function sync({ items }: PromptQuestion<'sync'>, signal?: AbortSignal): Promise<PromptAnswers['sync']> {
    if (assumeYes) return { action: o.syncDefault(), excluded: [] }
    const changes = (action: Exclude<SyncAction, 'cancel'>) => items[action].filter(i => i.direction === 'up' || i.direction === 'down')
    terminal.message(`These files differ (> upload, < download):\n${listing(changes('mirror'), i => `${i.direction === 'up' ? '>' : '<'} ${printable(i.name)}${i.create ? ' (new)' : ''}`)}`)
    if (!terminal.interactive) { terminal.message('There is no terminal to ask. Use --existing upload, download or mirror to choose the direction.'); return { action: 'cancel', excluded: [] } }
    const label = (text: string, action: Exclude<SyncAction, 'cancel'>) => `${text} (${changes(action).length})`
    return { excluded: [], action: await choose<SyncAction>('How shall the folders be synchronized?', [
      ['u', label('Upload new and changed files', 'upload'), 'upload'], ['d', label('Download new and changed files', 'download'), 'download'],
      ['m', label('Mirror: transfer in both directions', 'mirror'), 'mirror'], ['a', 'Cancel', 'cancel'],
    ], signal) }
  }

  async function oauth(q: PromptQuestion<'oauth'>, signal?: AbortSignal): Promise<PromptAnswers['oauth']> {
    if (!terminal.interactive) throw unanswered(`Signing in to ${q.provider} needs a browser and a terminal. Sign in once interactively; the login is kept for later runs.`)
    terminal.message(`Sign in to ${q.provider} in the browser. If it does not open, visit this address:\n${q.url}`)
    const redirect = URL.parse(q.url)?.searchParams.get('redirect_uri') ?? ''
    if (redirect && !/^https?:/.test(redirect)) {
      // Only the desktop application receives addresses with its own scheme.
      while (!o.onRedirect((await input(`Afterwards, copy the address that starts with ${redirect.split(':')[0]}: from the browser to here: `, { signal })).trim()));
    }
    return new Promise((_, reject) => { signal?.addEventListener('abort', () => reject(new BackendError('canceled')), { once: true }) })
  }

  const answers: { [K in keyof PromptAnswers]: (q: PromptQuestion<K>, signal?: AbortSignal) => Promise<PromptAnswers[K]> } = {
    login, text, certificate, exists, sync, oauth, 'host-key': hostKey,
    async confirm(q, signal) {
      const text = `${q.title}: ${q.message}`
      // With a third answer, the first one is the safe choice, which does not need anybody.
      if (q.other !== undefined && !q.cautious && (assumeYes || !terminal.interactive)) { terminal.message(`${text} Chosen: ${q.ok}.`); return { ok: true } }
      if (assumeYes && !q.cautious) { terminal.message(`${text} Yes, because of --assumeyes.`); return { ok: true } }
      if (!terminal.interactive) {
        if (q.cautious) throw new BackendError('canceled', `${text} Only a person can decide this: run the command in a terminal.`)
        throw unanswered(`${text} There is no terminal to ask. Use --assumeyes to agree${q.suppressKey ? `, or set the preference ${q.suppressKey} to false` : ''}.`)
      }
      if (q.other === undefined) return { ok: await yes(`${q.title}\n${q.message}`, signal) }
      const answer = await choose(`${q.title}\n${q.message}`, [['1', q.ok, 'ok'], ['2', q.other, 'other'], ['3', q.cancel, 'cancel']], signal, q.cautious ? '3' : '1')
      return { ok: answer === 'ok', ...(answer === 'other' && { other: true }) }
    },
    'transfer-error': async () => 'continue',
  }
  return { ask: (question, signal) => answers[question.kind](question, signal) }
}

const SHOWN = 10
function listing(items: TransferPromptItem[], describe: (item: TransferPromptItem) => string): string {
  return [...items.slice(0, SHOWN).map(i => `  ${describe(i)}`), ...(items.length > SHOWN ? [`  and ${items.length - SHOWN} more`] : [])].join('\n')
}
function describeExisting(items: TransferPromptItem[]): string {
  const found = items.filter(i => !i.create && !i.folder)
  return `${found.length === 1 ? 'This file already exists' : 'These files already exist'} at the target:\n${listing(found, describeConflict)}`
}
/** What a synchronization leaves as it is. All of them are listed, because nothing else tells about them. */
export function describeUnresolved(items: TransferPromptItem[]): string {
  // Identifiers are paths that begin with the number of the folder.
  return `Not synchronized:\n${items.map(i => `  ${printable(i.id.slice(i.id.indexOf('/') + 1) || i.name)}: ${i.warning}`).join('\n')}`
}
function describeConflict({ name, local, remote, warning }: TransferPromptItem): string {
  const sizes = local?.size !== undefined && remote?.size !== undefined ? ` (local ${formatSize(local.size)}, remote ${formatSize(remote.size)})` : ''
  return printable(name) + sizes + (warning ? `: ${warning}` : '')
}

/** Answers the first question for a passphrase with the one from the environment. */
export function createVaultPrompts(prompts: Prompts, terminal: Terminal, passphrase: string | undefined): Prompts {
  let unused = passphrase
  return {
    async ask<K extends keyof PromptAnswers>(question: PromptQuestion<K>, signal?: AbortSignal): Promise<PromptAnswers[K]> {
      if (question.kind !== 'text') return prompts.ask(question, signal)
      if (unused !== undefined) {
        const value = unused
        unused = undefined
        return { value, save: false } as PromptAnswers[K]
      }
      if (!terminal.interactive) throw new BackendError('vault-failure', `${(question as unknown as PromptQuestion<'text'>).message}. There is no terminal to ask: set the environment variable UDUCK_VAULT_PASSPHRASE.`)
      return prompts.ask(question, signal)
    },
  }
}
/**
 * Questions of transfers. A failed file never stops the others; its error is printed when it happens.
 * `cancelExisting`: the user has decided already that nothing is transferred when a file exists.
 */
export function createTransferPrompter({ prompts, terminal, log, cancelExisting }: { prompts: Prompts; terminal: Terminal; log: Logger; cancelExisting: boolean }): TransferPrompter {
  return {
    async exists(transfer, items) {
      if (!cancelExisting) return prompts.ask({ kind: 'exists', transfer, items })
      terminal.message(describeExisting(items))
      return { action: 'cancel', excluded: [] }
    },
    sync: (transfer, describe) => prompts.ask({ kind: 'sync', transfer, items: { download: describe('download'), upload: describe('upload'), mirror: describe('mirror') } }),
    async failed(_transfer, file, error) {
      log.warn('A file was not transferred', { file, reason: error.message })
      terminal.message(`${printable(file)}: ${error.message}`)
      return 'continue'
    },
  }
}
