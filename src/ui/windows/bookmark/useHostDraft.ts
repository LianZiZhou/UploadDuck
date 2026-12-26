import { useEffect, useRef, useState } from 'react'
import type { Host, ProtocolDescriptor } from '../../../core/contracts/index.ts'
import { showError } from '../shared/errors.ts'
import { findDescriptor, MORE_PROTOCOLS, protocolKey } from '../shared/protocols.ts'
import { applyUrl, isPastedUrl, isPlainHostname, isUrl, patchHost, splitPassword, switchProtocol } from './draft.ts'

export interface HostDraft {
  host: Host | undefined
  descriptor: ProtocolDescriptor | undefined
  protocols: ProtocolDescriptor[]
  /** Text of the server field; differs from `host.hostname` while a URL is typed. */
  server: string
  password: string
  change(change: Parameters<typeof patchHost>[1]): void
  replace(host: Host): void
  setServer(text: string): void
  /** Applies a URL in the server field. Resolves with the current host. */
  settle(): Promise<Host | undefined>
  setPassword(password: string): void
  selectProtocol(key: string): void
}

/** State behind the connection dialog and the bookmark window. Without `initial` a host of the default protocol is created. */
export function useHostDraft(initial: Host | undefined, options: { create: boolean }): HostDraft {
  const { engine, shell } = window.duck
  const [protocols, setProtocols] = useState<ProtocolDescriptor[]>([])
  const [host, setHost] = useState(initial)
  const [server, setServerText] = useState(initial?.hostname ?? '')
  const [password, setPassword] = useState('')
  // Answers of the engine are applied to the latest state, not to the one that was rendered when the call started.
  const latest = useRef(initial)
  const serverText = useRef(server)

  const showServer = (text: string) => { serverText.current = text; setServerText(text) }
  const replace = (next: Host) => {
    if (next.hostname !== latest.current?.hostname) showServer(next.hostname)
    latest.current = next
    setHost(next)
  }
  const change: HostDraft['change'] = c => { if (latest.current) replace(patchHost(latest.current, c)) }

  useEffect(() => {
    const load = () => { engine.call('protocols.list').then(setProtocols, showError) }
    load()
    return engine.on('protocols.changed', load)
  }, [])
  useEffect(() => {
    if (latest.current || !options.create) return
    void (async () => {
      try {
        const prefs = await engine.call('prefs.all')
        const created = await engine.call('host.create', prefs['connection.protocol.default'] || 'ftp')
        if (!latest.current) replace(created)
      } catch (e) { void showError(e) }
    })()
  }, [])

  async function parse(text: string) {
    const { url, password: secret } = splitPassword(text.trim())
    if (secret !== undefined) setPassword(secret)
    try {
      const parsed = await engine.call('host.parse', url)
      const known = protocols.length ? protocols : await engine.call('protocols.list')
      const target = findDescriptor(known, parsed)
      const blank = await engine.call('host.create', parsed.protocol, parsed.vendor)
      const current = latest.current
      const descriptor = current && findDescriptor(known, current)
      if (!current || !descriptor) return
      const next = applyUrl(current, descriptor, url, parsed, target, blank)
      replace(next)
      showServer(next.hostname)
    } catch (e) { void showError(e) }
  }

  return {
    host, protocols, server, password, change, replace, setPassword,
    descriptor: host && findDescriptor(protocols, host),
    setServer(text) {
      const before = serverText.current
      showServer(text)
      if (isPastedUrl(before, text)) void parse(text)
      else if (isPlainHostname(text)) change({ hostname: text })
    },
    async settle() {
      if (serverText.current !== latest.current?.hostname && isUrl(serverText.current)) await parse(serverText.current)
      return latest.current
    },
    selectProtocol(key) {
      if (key === MORE_PROTOCOLS) { shell.call('window.open', 'preferences', { tab: 'profiles' }).catch(showError); return }
      const to = protocols.find(d => protocolKey(d) === key)
      if (!to) return
      engine.call('host.create', to.id, to.vendor).then(blank => {
        const current = latest.current
        if (current) replace(switchProtocol(current, findDescriptor(protocols, current), to, blank))
      }).catch(showError)
    },
  }
}

export interface Reachability { state: 'unknown' | 'reachable' | 'unreachable'; reason?: string }

/** Checks the server shortly after the last change of its address. */
export function useReachability(host: Host | undefined, descriptor: ProtocolDescriptor | undefined): Reachability {
  const [result, setResult] = useState<Reachability>({ state: 'unknown' })
  useEffect(() => {
    setResult({ state: 'unknown' })
    if (!host?.hostname || !descriptor || descriptor.category === 'local') return
    let stale = false
    const timer = setTimeout(() => {
      window.duck.engine.call('host.reachable', host).then(
        r => { if (!stale) setResult({ state: r.reachable ? 'reachable' : 'unreachable', ...(r.reason && { reason: r.reason }) }) },
        () => {}, // The check is a hint; connecting reports the real error.
      )
    }, 600)
    return () => { stale = true; clearTimeout(timer) }
  }, [host?.hostname, host?.port, host?.protocol, host?.vendor, descriptor?.id])
  return result
}

export function useHostUrl(host: Host | undefined): string {
  const [url, setUrl] = useState('')
  useEffect(() => {
    if (!host?.hostname) { setUrl(''); return }
    let stale = false
    window.duck.engine.call('host.url', host).then(u => { if (!stale) setUrl(u) }, () => { if (!stale) setUrl('') })
    return () => { stale = true }
  }, [host])
  return url
}
