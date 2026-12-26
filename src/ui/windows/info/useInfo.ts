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
  /** Runs changes one after the other, reports failures and reads the data again after the last one. */
  run(change: () => Promise<unknown>): Promise<boolean>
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
    run(change) {
      const state = work.current
      state.pending++
      state.request++ // Answers that were read before this change are outdated.
      setRunning(state.pending)
      return state.chain = state.chain.then(change).then(() => true, error => {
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

/** Local copy of a server value: edits stay until the server reports something else or `epoch` changes. */
export function useEdited<T>(source: T, epoch: number): [value: T, set: (value: T) => void] {
  const key = `${epoch}/${JSON.stringify(source)}`
  const [edited, setEdited] = useState<{ key: string; value: T }>()
  return [edited?.key === key ? edited.value : source, value => setEdited({ key, value })]
}
