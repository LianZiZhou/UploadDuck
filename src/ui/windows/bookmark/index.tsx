import { useEffect, useRef, useState } from 'react'
import type { Host } from '../../../core/contracts/index.ts'
import type { WindowParams } from '../../../shared/api.ts'
import { t } from '../../../shared/i18n.ts'
import { DialogHost, WindowFrame } from '../../kit/index.ts'
import { showError } from '../shared/errors.ts'
import { protocolIcon } from '../shared/protocols.ts'
import { HostForm } from './HostForm.tsx'
import { createSaver, type Saver } from './saver.ts'
import { useHostDraft } from './useHostDraft.ts'

const closeWindow = () => { window.duck.shell.call('window.control', 'close').catch(() => {}) }

/** Edits the bookmark `params.bookmarkUuid`; `params.host` is stored as a new bookmark first. Changes are saved while typing. */
export function BookmarkWindow({ params }: { id: string; params: WindowParams }) {
  const [host, setHost] = useState<Host>()
  useEffect(() => {
    void (async () => {
      const { engine } = window.duck
      try {
        const existing = (await engine.call('bookmarks.list', 'bookmarks')).find(h => h.uuid === (params.bookmarkUuid ?? params.host?.uuid))
        setHost(existing ?? await engine.call('bookmarks.save', params.host ?? await engine.call('host.create', (await engine.call('prefs.all'))['connection.protocol.default'] || 'ftp')))
      } catch (e) { await showError(e); closeWindow() }
    })()
  }, [])
  if (!host) return <WindowFrame caption={t('Bookmark')} icon="bookmark-edit" onClose={closeWindow}><DialogHost /></WindowFrame>
  return <Editor initial={host} />
}

function Editor({ initial }: { initial: Host }) {
  const { engine, shell } = window.duck
  const draft = useHostDraft(initial, { create: false })
  const saver = useRef<Saver<Host>>(null)
  saver.current ??= createSaver<Host>(host => engine.call('bookmarks.save', host), showError)
  const stored = useRef(initial)
  const storedPassword = useRef('')
  const content = useRef<HTMLDivElement>(null)
  const { host, descriptor, password } = draft
  const current = useRef(draft)
  current.current = draft

  async function commitPassword() {
    const value = current.current.password
    if (value === storedPassword.current) return
    storedPassword.current = value
    await engine.call('bookmarks.setPassword', initial.uuid, value || undefined).catch(showError)
  }
  async function close() {
    await Promise.all([saver.current!.flush(), commitPassword()])
    closeWindow()
  }

  useEffect(() => {
    if (!host || host === stored.current) return
    stored.current = host
    saver.current!.schedule(host)
  }, [host])
  useEffect(() => {
    const refresh = async ({ source }: { source: string }) => {
      if (source !== 'bookmarks') return
      const all = await engine.call('bookmarks.list', 'bookmarks').catch(() => undefined)
      // While own changes are on their way the list still holds older values.
      if (!all || saver.current!.busy) return
      const changed = all.find(h => h.uuid === initial.uuid)
      if (!changed) closeWindow()
      else if (!sameHost(changed, stored.current)) { stored.current = changed; current.current.replace(changed) }
    }
    const flush = () => { void saver.current!.flush(); void commitPassword() }
    const off = engine.on('bookmarks.changed', e => void refresh(e))
    window.addEventListener('beforeunload', flush)
    return () => { off(); window.removeEventListener('beforeunload', flush); flush() }
  }, [])
  // The window is as high as its content, also after unfolding the options. The form is empty until the protocols are known.
  const ready = descriptor !== undefined
  useEffect(() => {
    const element = content.current
    if (!element || !ready) return
    const observer = new ResizeObserver(() => {
      const frame = window.innerHeight - element.parentElement!.clientHeight
      const height = Math.min(Math.ceil(element.offsetHeight + frame), window.screen.availHeight)
      if (Math.abs(height - window.innerHeight) > 1) shell.call('window.setBounds', { height }).catch(() => {})
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [ready])

  const caption = t('Bookmark - {0}', host?.nickname || host?.hostname || t('New'))
  return (
    <WindowFrame caption={caption} icon={descriptor ? protocolIcon(descriptor) : 'bookmark-edit'} resizable={false} onClose={() => void close()}>
      <div style={{ flex: '1 1 0', minHeight: 0, height: '100%', overflowY: 'auto' }}>
        <div ref={content} style={{ padding: 10 }}>
          <HostForm draft={draft} nickname passwordHint={password ? undefined : t('Enter to save or replace the password')} onPasswordCommit={() => void commitPassword()} />
        </div>
      </div>
      <DialogHost />
    </WindowFrame>
  )
}

function sameHost(a: Host, b: Host): boolean {
  const text = (h: Host) => JSON.stringify(Object.entries(h).filter(([k, v]) => v !== undefined && k !== 'lastAccessed').sort(([x], [y]) => x < y ? -1 : 1))
  return text(a) === text(b)
}
