/** Page for interaction tests: one dialog or window with the mock bridge, and helpers to operate it (global `ui`). */
import { createRoot } from 'react-dom/client'
import { useState } from 'react'
import '../../../src/ui/kit/kit.css'
import type { Credentials, Host } from '../../../src/core/contracts/index.ts'
import type { WindowParams } from '../../../src/shared/api.ts'
import { createMockBridge } from '../../../src/ui/dev/mock.ts'
import { DialogHost, WindowFrame } from '../../../src/ui/kit/index.ts'
import { BookmarkWindow } from '../../../src/ui/windows/bookmark/index.tsx'
import { ConnectionDialog } from '../../../src/ui/windows/bookmark/ConnectionDialog.tsx'
import { InfoWindow } from '../../../src/ui/windows/info/index.tsx'
import { usePrompts } from '../../../src/ui/windows/shared/prompts.tsx'
import { ShareDialog } from '../../../src/ui/windows/browser/dialogs/ShareDialog.tsx'
import { makeItem } from '../../../src/core/util/paths.ts'
import { NewFolderDialog } from '../../../src/ui/windows/browser/dialogs/NewFolderDialog.tsx'
import { DEFAULTS } from '../../../src/shared/defaults.ts'
import { setCatalogue } from '../../../src/shared/i18n.ts'

const bridge = createMockBridge()
const calls: unknown[][] = []
for (const client of [bridge.engine, bridge.shell] as { call: (...args: unknown[]) => Promise<unknown> }[]) {
  const original = client.call
  client.call = async (...args) => {
    calls.push(structuredClone(args))
    const replacement = ui.handlers[args[0] as string]
    return replacement ? structuredClone(await replacement(...args.slice(1))) : original(...args)
  }
}
window.duck = bridge

function Prompts() {
  usePrompts()
  return <WindowFrame caption="Prompts"><DialogHost /></WindowFrame>
}
function Connection({ host }: { host?: Host }) {
  const [result, setResult] = useState<{ host?: Host; credentials?: Credentials }>()
  return (
    <WindowFrame caption="Connection">
      {result ? <pre id="result">{JSON.stringify(result)}</pre> : <ConnectionDialog host={host} onClose={() => setResult({})} onConnect={(h, credentials) => setResult({ host: h, credentials })} />}
      <DialogHost />
    </WindowFrame>
  )
}

function Vault({ save }: { save?: boolean }) {
  const directory = { path: '/docs', type: 'directory' as const }
  return (
    <WindowFrame caption="Vault">
      <NewFolderDialog vault directory={directory} volume={false} regions={[]} exists={() => false} save={save} onCreate={answer => { calls.push(['created', answer]) }} onClose={() => { calls.push(['closed']) }} />
      <DialogHost />
    </WindowFrame>
  )
}

function Share({ search, maxDays }: { search: boolean; maxDays?: number }) {
  const { engine, shell } = window.duck
  const item = makeItem('/docs/report.pdf', 'file')
  return (
    <WindowFrame caption="Share">
      <ShareDialog item={item} direction="download" password search={search} {...(maxDays !== undefined && { maxDays })} recipients={async query => {
        // This is asked at once, before a test had the chance to prepare its answer.
        while (query === undefined && !ui.handlers['files.shareRecipients']) await wait(20)
        return engine.call('files.shareRecipients', 'mock', item, query)
      }}
        create={options => engine.call('files.share', 'mock', item, { direction: 'download', ...options })} copy={url => void shell.call('clipboard.writeText', url)} open={url => void shell.call('shell.openExternal', url)} onClose={() => { calls.push(['closed']) }} />
      <DialogHost />
    </WindowFrame>
  )
}

const wait = (ms = 60) => new Promise(r => setTimeout(r, ms))
const visible = <T extends HTMLElement>(selector: string) => [...document.querySelectorAll<T>(selector)].filter(e => e.offsetParent !== null || e.getClientRects().length > 0)
const clean = (text: string | null) => (text ?? '').replace(/\s+/g, ' ').trim()
/** Control in the field whose label starts with `label`. */
function control(label: string): HTMLElement {
  const field = visible('[data-field]').find(f => clean(f.textContent).startsWith(label))
  const found = field?.parentElement?.querySelector<HTMLElement>('input, textarea, [role=combobox], button')
  if (!found) throw new Error(`No field ${label}`)
  return found
}
const ui = {
  calls, wait,
  /** Translations for what is rendered from now on. */
  translate: (messages: Record<string, string>) => { setCatalogue('de', messages) },
  /** Replacements for handlers of the mock bridge. */
  handlers: {} as Record<string, (...args: any[]) => unknown>,
  called: (method: string) => calls.filter(c => c[0] === method).map(c => c.slice(1)),
  text: () => clean(document.body.innerText),
  labels: () => visible('[data-field]').map(f => clean(f.textContent)).filter(Boolean),
  tabs: () => visible('[role=tab]').map(e => clean(e.textContent)),
  value: (label: string) => { const c = control(label); return c instanceof HTMLInputElement || c instanceof HTMLTextAreaElement ? c.value : clean(c.textContent) },
  async type(label: string, value: string, options: { commit?: boolean; enter?: boolean } = {}) {
    const input = control(label) as HTMLInputElement
    // A hidden window has no focus, so that Chromium sends no focus events.
    input.focus()
    if (!document.hasFocus()) input.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
    const prototype = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await wait()
    if (options.enter) input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    if (options.commit !== false && !options.enter) await ui.leave(input)
    await wait()
  },
  async leave(input: HTMLElement) {
    input.blur()
    if (!document.hasFocus()) input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
    await wait()
  },
  async press(label: string) {
    const button = visible<HTMLElement>('button, [role=menuitem], [role=tab]').find(b => clean(b.textContent) === label || b.getAttribute('aria-label') === label)
    if (!button) throw new Error(`No button ${label} in: ${visible('button').map(b => clean(b.textContent)).join(' | ')}`)
    // Menus only react to a release after the pointer has moved.
    for (const clientX of [0, 10]) button.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX }))
    button.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
    button.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
    button.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0 }))
    button.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }))
    if (button.isConnected) button.click()
    await wait()
  },
  enabled(label: string) { return visible<HTMLButtonElement>('button').some(b => clean(b.textContent) === label && !b.disabled) },
  box: (label: string) => {
    const found = visible('label').find(l => clean(l.textContent) === label)?.querySelector('input')
    if (!found) throw new Error(`No check box ${label}`)
    return found
  },
  async check(label: string) { ui.box(label).click(); await wait() },
  async key(key: string, target: Element = document.activeElement ?? document.body) { target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); await wait() },
  async prompt(request: { id: string; kind: string; [key: string]: unknown }) { bridge.engine.emit('prompt', request as never); await wait(120) },
  emit: bridge.engine.emit, emitShell: bridge.shell.emit,
}
export type Ui = typeof ui
Object.assign(window, { ui })

const query = new URLSearchParams(location.search)
const params = JSON.parse(query.get('params') ?? '{}') as WindowParams
document.documentElement.dataset.platform = 'win32'
const pages: Record<string, () => React.ReactNode> = {
  prompts: () => <Prompts />,
  connection: () => <Connection host={params.host} />,
  bookmark: () => <BookmarkWindow id="mock" params={params} />,
  info: () => <InfoWindow id="mock" params={params} />,
  share: () => <Share search={params.tab === 'search'} {...(params.tab?.startsWith('days-') && { maxDays: Number(params.tab.slice(5)) })} />,
  vault: () => <Vault {...(params.tab && { save: params.tab === 'save' })} />,
}
// The credential store is switched off.
if (params.tab === 'no-store') ui.handlers['prefs.all'] = async () => ({ ...DEFAULTS, 'connection.login.keychain': 'false' })
createRoot(document.getElementById('root')!).render(pages[query.get('kind')!]!())
