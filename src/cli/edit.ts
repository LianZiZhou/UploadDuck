import { spawn } from 'node:child_process'
import { basename, join } from 'node:path'
import type { EditorApp, RemoteItem } from '../core/contracts/index.ts'
import { createEditorService } from '../core/editor/index.ts'
import type { AppRegistry } from '../core/editor/index.ts'
import { BackendError, toBackendError } from '../core/errors.ts'
import type { Context } from './context.ts'
import { printable } from './format.ts'
import { splitCommand } from './platform.ts'
import type { Server } from './server.ts'

/** Programs that end sooner have passed the file on to a running instance. */
const HANDED_OVER_MS = 3000

/** Opens a file in an editor and uploads it after every save, until the editor is closed. */
export async function edit(context: Context, server: Server, item: RemoteItem): Promise<void> {
  const { options, env, terminal, prompts, signal, paths, preferences, versioning } = context
  const temp = join(paths.temp, 'edit')
  const command = options.application !== undefined ? [options.application] : splitCommand(env.VISUAL || env.EDITOR || '')
  if (!command.length && !terminal.interactive) throw new BackendError('unsupported', 'Without a terminal, --application has to name the editor')
  let ended: Promise<void> | undefined
  const failures: BackendError[] = []
  let uploads = 0
  // An editor may use the terminal itself, therefore messages and questions wait until it has ended.
  const afterwards: string[] = []
  const say = (text: string) => { if (ended) afterwards.push(text); else terminal.message(text) }
  const service = createEditorService({
    temp, preferences, versioning, ...(command.length && { apps: programRegistry(command, end => { ended = end.finally(() => { ended = undefined }) }) }),
    onRecovered: path => terminal.message(`An earlier run could not upload its changes. They are kept in ${path}`),
  })
  try {
    const opened = await service.edit(server.pool, item, {
      signal, ...(command.length && { editor: command[0]! }),
      onUploaded: () => { uploads++; failures.length = 0; if (!options.quiet) say(`Uploaded ${printable(item.name)}`) },
      onError: e => { const error = toBackendError(e); failures.push(error); say(`${printable(item.name)} was not uploaded: ${error.message}`) },
      async onConflict(file) {
        await ended
        const message = `${printable(file.name)} was changed on the server since it was opened. Do you want to replace it with your version?`
        return (await prompts.ask({ kind: 'confirm', title: 'File has changed', message, ok: 'Replace', cancel: 'Cancel' }, signal)).ok
      },
    }).catch((e: unknown) => { throw command.length && toBackendError(e).code === 'local-not-found' ? new BackendError('local-not-found', 'The editor cannot be started', { path: command[0]!, cause: e }) : e })
    terminal.status(undefined)
    const started = Date.now()
    if (ended) await untilAborted(ended, signal)
    for (const text of afterwards.splice(0)) terminal.message(text)
    if (terminal.interactive && !signal.aborted && Date.now() - started < HANDED_OVER_MS && !uploads) {
      await terminal.ask(`${printable(item.name)} is open. Every save is uploaded. Press Enter when you are done: `, { signal }).catch(() => undefined)
    }
    // Uploads what was saved last.
    await opened.close()
    for (const text of afterwards.splice(0)) terminal.message(text)
    if (failures.length) throw new BackendError(failures.at(-1)!.code, `The changes were not uploaded. They are kept in ${opened.localPath}`)
    if (signal.aborted) throw new BackendError('canceled')
  } finally { await service.closeAll() }
}

/** The chosen program, started so that its end can be noticed. */
function programRegistry([path, ...args]: string[], started: (ended: Promise<void>) => void): AppRegistry {
  const app: EditorApp = { id: path!, name: basename(path!), path: path! }
  return {
    find: async () => [app],
    open: (_, file) => new Promise((resolve, reject) => {
      // `open` starts applications of macOS and waits for them.
      const [program, ...rest] = process.platform === 'darwin' && /\.app\/?$/.test(path!) ? ['/usr/bin/open', '-W', '-n', '-a', path!, file] : [path!, ...args, file]
      const child = spawn(program!, rest, { stdio: 'inherit' })
      child.once('error', e => reject(toBackendError(e, { path: path! })))
      child.once('spawn', () => { started(new Promise(done => { child.once('exit', () => done()) })); resolve() })
    }),
  }
}

function untilAborted(promise: Promise<void>, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const done = () => { signal.removeEventListener('abort', done); resolve() }
    if (signal.aborted) return resolve()
    signal.addEventListener('abort', done, { once: true })
    void promise.then(done)
  })
}
