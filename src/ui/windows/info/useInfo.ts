import { useEffect, useRef, useState } from 'react'
import type { PathRef } from '../../../core/contracts/index.ts'
import { dirname } from '../../../core/util/paths.ts'
import type { InfoData, InfoTab } from '../../../shared/api.ts'
import { showError } from '../shared/errors.ts'

export interface Info {
  /** Data of the current tab and selection; undefined while it is loaded for the first time. */
  data: InfoData | undefined
  error: unknown
  loading: boolean
  /** A change is being written. */
  busy: boolean
  /** Grows after a failed change: edited values have to be replaced by those of the server. */
  epoch: number
  reload(): void
  /**
   * Runs changes one after the other, reports failures and reads the data again after the last one. In a `closing` window the
   * change is sent at once: the answers it would have to wait for do not arrive anymore.
   */
  run(change: () => Promise<unknown>, closing?: boolean): Promise<boolean>
}

export function selectionKey(items: PathRef[]): string { return items.map(i => `${i.path}\n${i.fileId ?? ''}\n${i.versionId ?? ''}`).join('\n\n') }

export function useInfo(browserId: string | undefined, items: PathRef[], tab: InfoTab): Info {
  const { engine } = window.duck
  const key = `${browserId}\n${tab}\n${selectionKey(items)}`
  const [result, setResult] = useState<{ key: string; data?: InfoData; error?: unknown }>()
  const [loading, setLoading] = useState(false)
  const [running, setRunning] = useState(0)
  const [epoch, setEpoch] = useState(0)
  const work = useRef({ request: 0, pending: 0, chain: Promise.resolve(true) })
  const target = useRef({ key, items })
  target.current = { key, items }

  const load = () => {
    const { key: wanted, items: refs } = target.current
    const request = ++work.current.request
    if (browserId === undefined || !refs.length) { setLoading(false); return }
    setLoading(true)
    const finish = (r: { data?: InfoData; error?: unknown }) => {
      if (request !== work.current.request) return
      setLoading(false)
      setResult({ key: wanted, ...r })
    }
    engine.call('info.read', browserId, refs, tab).then(data => finish({ data }), error => finish({ error }))
  }
  useEffect(load, [key])
  useEffect(() => engine.on('browser.reload', ({ browser, directories }) => {
    // Own changes are followed by a reload anyway.
    if (browser === browserId && !work.current.pending && target.current.items.some(i => directories.includes(dirname(i.path)) || directories.includes(i.path))) load()
  }), [key])

  const fresh = result?.key === key ? result : undefined
  return {
    data: fresh?.data, error: fresh?.error, loading, busy: running > 0, epoch, reload: load,
    run(change, closing = false) {
      const state = work.current
      state.pending++
      state.request++ // Answers that were read before this change are outdated.
      setRunning(state.pending)
      return state.chain = (closing ? change() : state.chain.then(change)).then(() => true, error => {
        void showError(error)
        setEpoch(n => n + 1)
        return false
      }).then(ok => {
        setRunning(--state.pending)
        if (!state.pending) load()
        return ok
      })
    },
  }
}

/** Key of an entry that the server does not know yet. */
const NEW = '\0new'
/**
 * List of which one entry is edited. The entry is remembered by its key instead of its position, and what is typed is kept
 * apart from the list: while the user is typing, the answer to an earlier change can bring another order or other values.
 */
export function useEntries<T extends object>(source: T[], epoch: number, keyOf: (entry: T) => string) {
  const [list, setList] = useEdited(source, epoch)
  const [key, setKey] = useState(source[0] && keyOf(source[0]))
  const [draft, setDraft] = useState<T>()
  const at = list.findIndex(e => keyOf(e) === key)
  const position = draft && at < 0 ? list.length : at
  const place = (entry: T) => at < 0 ? [...list, entry] : list.with(at, entry)
  const pick = (entry: T | undefined) => { setKey(entry && keyOf(entry)); setDraft(undefined) }
  return {
    /** What is shown, with the edited entry at its place. */
    entries: draft ? place(draft) : list,
    position, draft, entry: draft ?? list[at],
    select(index: number) { pick(list[index]) },
    edit(change: Partial<T>) { setDraft({ ...(draft ?? list[at])!, ...change }) },
    /** Starts an entry that is not complete yet. */
    start(entry: T) { setKey(NEW); setDraft(entry) },
    add(entry: T): T[] { const next = [...list, entry]; setList(next); pick(entry); return next },
    /** Takes the edited entry over into the list and returns that. */
    apply(entry: T): T[] { const next = place(entry); setList(next); pick(entry); return next },
    /** Undefined when the entry only existed here. */
    remove(): T[] | undefined {
      const next = list.filter((_, i) => i !== at)
      pick(next[Math.max(0, position - 1)])
      if (at < 0) return undefined
      setList(next)
      return next
    },
  }
}

/** Local copy of a server value: edits stay until the server reports something else or `epoch` changes. */
export function useEdited<T>(source: T, epoch: number): [value: T, set: (value: T) => void] {
  const key = `${epoch}/${JSON.stringify(source)}`
  const [edited, setEdited] = useState<{ key: string; value: T }>()
  return [edited?.key === key ? edited.value : source, value => setEdited({ key, value })]
}
