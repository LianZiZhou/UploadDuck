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
  const [passwordExists, setPasswordExists] = useState<boolean>()
  const [refused, setRefused] = useState(false)
  /** Password that waits until the bookmark is saved. */
  const unsent = useRef('')
  const content = useRef<HTMLDivElement>(null)
  const { host, descriptor } = draft
  const current = useRef(draft)
  current.current = draft

  const lookUp = () => engine.call('bookmarks.hasPassword', initial.uuid).then(exists => { setPasswordExists(exists); return exists }, () => undefined)
  /** Moves what was typed to the credential store. It does not stay in this window. */
  async function commitPassword() {
    const value = current.current.password
    if (!value) return
    unsent.current = value
    current.current.setPassword('')
    // The entry is named after the server and the user, so these have to be saved first.
    await saver.current!.flush()
    // A newer one, or the closing window, has taken care of it.
    if (unsent.current !== value) return
    unsent.current = ''
    try {
      await engine.call('bookmarks.setPassword', initial.uuid, value)
      setRefused(await lookUp() === false)
    } catch (e) { void showError(e) }
  }
  async function forgetPassword() {
    try { await engine.call('bookmarks.setPassword', initial.uuid, undefined) } catch (e) { void showError(e) }
    setRefused(false)
    await lookUp()
  }
  async function close() {
    await commitPassword()
    await saver.current!.flush()
    closeWindow()
  }

  useEffect(() => {
    if (!host || host === stored.current) return
    stored.current = host
    saver.current!.schedule(host)
  }, [host])
  // Another server or user has a password of its own.
  useEffect(() => {
    const timer = setTimeout(() => { void saver.current!.flush().then(lookUp) }, 500)
    return () => clearTimeout(timer)
  }, [host?.protocol, host?.hostname, host?.port, host?.username, host?.anonymous])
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
    // There is no time to wait for an answer any more. The engine handles the calls in this order.
    const leave = () => {
      saver.current!.leave()
      const password = current.current.password || unsent.current
      unsent.current = ''
      if (password) engine.call('bookmarks.setPassword', initial.uuid, password).catch(() => {})
    }
    const off = engine.on('bookmarks.changed', e => void refresh(e))
    window.addEventListener('beforeunload', leave)
    return () => { off(); window.removeEventListener('beforeunload', leave); leave() }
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
          <HostForm draft={draft} nickname stored={{ exists: passwordExists, refused, commit: () => void commitPassword(), forget: () => void forgetPassword() }} />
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
