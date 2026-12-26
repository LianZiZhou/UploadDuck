import { useEffect, useRef, useState } from 'react'
import type { Host, ProtocolDescriptor } from '../../../core/contracts/index.ts'
import type { EngineMethods } from '../../../shared/api.ts'
import { showError } from '../shared/errors.ts'
import { findDescriptor, MORE_PROTOCOLS, protocolKey } from '../shared/protocols.ts'
import { blankHost, applyUrl, isPastedUrl, isPlainHostname, isUrl, patchHost, splitPassword, switchProtocol } from './draft.ts'

export interface HostDraft {
  host: Host | undefined
  descriptor: ProtocolDescriptor | undefined
  protocols: ProtocolDescriptor[]
  /** Text of the server field; differs from `host.hostname` while a URL is typed. */
  server: string
  password: string
  /** The user has entered something. */
  touched: boolean
  /** Fields that were filled in from the configuration of other programs. */
  suggested: ReadonlySet<SuggestedField>
  change(change: Parameters<typeof patchHost>[1]): void
  replace(host: Host): void
  setServer(text: string): void
  /** Fills empty fields with what other programs know about the server. */
  suggest(): Promise<void>
  /** Applies a URL in the server field. Resolves with the current host. */
  settle(): Promise<Host | undefined>
  setPassword(password: string): void
  selectProtocol(key: string): void
}

export type SuggestedField = 'username' | 'port' | 'identityFile'
const NONE: ReadonlySet<SuggestedField> = new Set()

/** State behind the connection dialog and the bookmark window. Without `initial` a host of the default protocol is created. */
export function useHostDraft(initial: Host | undefined, options: { create: boolean }): HostDraft {
  const { engine, shell } = window.duck
  const [protocols, setProtocols] = useState<ProtocolDescriptor[]>([])
  const [host, setHost] = useState(initial)
  const [server, setServerText] = useState(initial?.hostname ?? '')
  const [password, setPassword] = useState('')
  const [touched, setTouched] = useState(false)
  const [suggested, setSuggested] = useState(NONE)
  // Answers of the engine are applied to the latest state, not to the one that was rendered when the call started.
  const latest = useRef(initial)
  const serverText = useRef(server)
  const marks = useRef(NONE)
  const known = useRef(protocols)
  /** Preference `connection.login.name`. */
  const loginName = useRef('')

  const showServer = (text: string) => { serverText.current = text; setServerText(text) }
  const replace = (next: Host) => {
    if (next.hostname !== latest.current?.hostname) showServer(next.hostname)
    latest.current = next
    setHost(next)
  }
  const mark = (fields: ReadonlySet<SuggestedField>) => { marks.current = fields; setSuggested(fields) }
  const change: HostDraft['change'] = c => {
    setTouched(true)
    // What the user has edited is not a suggestion any more.
    if ([...marks.current].some(f => f in c)) mark(new Set([...marks.current].filter(f => !(f in c))))
    if (latest.current) replace(patchHost(latest.current, c))
  }

  useEffect(() => {
    const load = () => { engine.call('protocols.list').then(list => { known.current = list; setProtocols(list) }, showError) }
    load()
    return engine.on('protocols.changed', load)
  }, [])
  useEffect(() => {
    void (async () => {
      try {
        const prefs = await engine.call('prefs.all')
        loginName.current = prefs['connection.login.name'] ?? ''
        if (latest.current || !options.create) return
        const created = await engine.call('host.create', prefs['connection.protocol.default'] || 'ftp')
        if (!latest.current) replace(created)
      } catch (e) { void showError(e) }
    })()
  }, [])

  /** Without values that were only suggested: they belong to the server that was entered before. */
  function own(h: Host, d: ProtocolDescriptor): Host {
    const has = (f: SuggestedField) => marks.current.has(f)
    return patchHost(h, { ...(has('username') && { username: undefined }), ...(has('identityFile') && { identityFile: undefined }), ...(has('port') && { port: d.defaultPort }) })
  }
  async function suggest(): Promise<void> {
    const asked = latest.current
    const descriptor = asked && findDescriptor(known.current, asked)
    if (!asked?.hostname || !descriptor) return
    const found = await engine.call('host.suggest', own(asked, descriptor)).catch((): Awaited<ReturnType<EngineMethods['host.suggest']>> => ({}))
    const current = latest.current
    if (!current || current.hostname !== asked.hostname || current.protocol !== asked.protocol || current.vendor !== asked.vendor) return
    const base = own(current, descriptor)
    const next = {
      ...(found.username && descriptor.usernameConfigurable && !base.username && !base.anonymous && { username: found.username }),
      ...(found.port && descriptor.portConfigurable && base.port === descriptor.defaultPort && found.port !== base.port && { port: found.port }),
      ...(found.identityFile && descriptor.identityConfigurable && !base.identityFile && { identityFile: found.identityFile }),
    }
    const fields = Object.keys(next) as SuggestedField[]
    if (!fields.length && !marks.current.size) return
    replace(patchHost(base, next))
    mark(new Set(fields))
  }

  async function parse(text: string) {
    const { url, password: secret } = splitPassword(text.trim())
    if (secret !== undefined) setPassword(secret)
    try {
      const parsed = await engine.call('host.parse', url)
      const all = known.current.length ? known.current : await engine.call('protocols.list')
      const target = findDescriptor(all, parsed)
      const blank = await engine.call('host.create', parsed.protocol, parsed.vendor)
      const current = latest.current
      const descriptor = current && findDescriptor(all, current)
      if (!current || !descriptor) return
      setTouched(true)
      const next = applyUrl(current, descriptor, url, parsed, target, blank)
      replace(next)
      showServer(next.hostname)
    } catch (e) { void showError(e) }
  }

  return {
    host, protocols, server, password, touched, suggested, change, replace, setPassword, suggest,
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
      const to = known.current.find(d => protocolKey(d) === key)
      if (!to) return
      const current = latest.current
      if (!current) return
      const from = findDescriptor(known.current, current)
      replace(switchProtocol(from ? own(current, from) : current, from, to, blankHost(to, loginName.current)))
      mark(NONE)
      void suggest()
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
