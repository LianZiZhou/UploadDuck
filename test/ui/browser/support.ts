import type { DuckBridge, EngineMethods, ShellMethods, WindowParams } from '../../../src/shared/api.ts'
import type { RemoteItem } from '../../../src/core/contracts/index.ts'
import { makeItem } from '../../../src/core/util/paths.ts'
import { createMockBridge } from '../../../src/ui/dev/mock.ts'
import type { MockBridge } from '../../../src/ui/dev/mock.ts'
import { createClipboard } from '../../../src/ui/windows/browser/clipboard.ts'
import { createController } from '../../../src/ui/windows/browser/controller.ts'
import { loadPrefs } from '../../../src/ui/windows/browser/prefs.ts'
import type { Ui } from '../../../src/ui/windows/browser/ui.ts'

// The mock bridge reads its parameters from the page address.
Object.assign(globalThis, { location: { search: '' }, document: { title: '' } })

export const HOME = '/home/webmaster/public_html'
export const dir = (path: string, attributes = {}): RemoteItem => makeItem(path, 'directory', attributes)
export const file = (path: string, size = 1, attributes = {}): RemoteItem => makeItem(path, 'file', { size, ...attributes })

export interface Call { method: string; args: unknown[] }
/** Mock bridge that also records every call. */
export function recordingBridge(overrides: { engine?: Partial<EngineMethods>; shell?: Partial<ShellMethods> } = {}): { duck: MockBridge; calls: Call[] } {
  const duck = createMockBridge(overrides)
  const calls: Call[] = []
  for (const client of [duck.engine, duck.shell] as { call: (...a: unknown[]) => Promise<unknown> }[]) {
    const original = client.call
    client.call = (method, ...args) => { calls.push({ method: method as string, args }); return original(method, ...args) }
  }
  return { duck, calls }
}

export type Answers = Partial<Ui>
/** Declines everything that a test does not answer. */
export function scriptedUi(answers: Answers = {}): Ui & { errors: unknown[]; asked: string[] } {
  const errors: unknown[] = [], asked: string[] = []
  const none = (name: string) => async () => { asked.push(name); return undefined }
  return {
    errors, asked,
    error: async e => { errors.push(e); return false }, message: async title => { asked.push(title) }, confirm: async q => { asked.push(q.title); return { ok: true, checked: false } },
    text: none('text'), newFolder: none('newFolder'), newVault: none('newVault'), upload: none('upload'), synchronize: none('synchronize'), download: none('download'), restoreDays: none('restoreDays'),
    share: none('share'), command: none('command'), connection: none('connection'), importBookmarks: none('importBookmarks'), toolbar: none('toolbar'), ...answers,
  }
}
export function memoryStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> {
  const map = new Map<string, string>()
  return { getItem: k => map.get(k) ?? null, setItem: (k, v) => { map.set(k, v) }, removeItem: k => { map.delete(k) } }
}

export async function testController(options: { engine?: Partial<EngineMethods>; shell?: Partial<ShellMethods>; answers?: Answers; prefs?: Record<string, string>; params?: WindowParams; id?: string; textFocused?: () => boolean } = {}) {
  const { duck, calls } = recordingBridge(options)
  for (const [k, v] of Object.entries(options.prefs ?? {})) await duck.engine.call('prefs.set', k, v)
  const ui = scriptedUi(options.answers)
  const prefs = await loadPrefs(duck.engine as DuckBridge['engine'], e => ui.errors.push(e))
  const edits: string[] = [], activated: string[] = []
  const controller = createController({
    id: options.id ?? 'mock', params: options.params ?? {}, duck, prefs, ui, info: await duck.shell.call('app.info'), clipboard: createClipboard(memoryStorage()),
    page: { textFocused: options.textFocused ?? (() => false), edit: a => { edits.push(a) } }, activateWindow: w => { activated.push(w) },
  })
  calls.length = 0
  const called = (method: string) => calls.filter(c => c.method === method).map(c => c.args)
  const select = (...names: string[]) => controller.session.select(new Set(controller.session.rows().filter(r => names.includes(r.item.name)).map(r => r.key)))
  const names = () => controller.session.rows().map(r => r.item.name)
  return { controller, session: controller.session, duck, calls, called, ui, prefs, edits, activated, select, names }
}
export const settle = (ms = 0) => new Promise(r => setTimeout(r, ms))
