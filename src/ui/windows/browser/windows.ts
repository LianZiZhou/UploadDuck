import { createStore } from './store.ts'

export interface WindowEntry { id: string; title: string }
type Message = { type: 'here'; id: string; title: string } | { type: 'who' } | { type: 'gone'; id: string } | { type: 'focus'; id: string }
/** Browser windows find each other over a broadcast channel; the list fills the Window menu. */
export type WindowList = ReturnType<typeof createWindowList>
export function createWindowList(id: string, focus: () => void, channel = new BroadcastChannel('uploadduck.windows')) {
  const store = createStore<{ windows: WindowEntry[] }>({ windows: [{ id, title: '' }] })
  const put = (entry: WindowEntry) => {
    const { windows } = store.get()
    store.set({ windows: windows.some(w => w.id === entry.id) ? windows.map(w => w.id === entry.id ? entry : w) : [...windows, entry] })
  }
  const send = (m: Message) => channel.postMessage(m)
  const announce = () => { const me = store.get().windows.find(w => w.id === id)!; send({ type: 'here', id, title: me.title }) }
  channel.onmessage = ({ data }: MessageEvent<Message>) => {
    if (data.type === 'here') put({ id: data.id, title: data.title })
    else if (data.type === 'who') announce()
    else if (data.type === 'gone') store.set({ windows: store.get().windows.filter(w => w.id !== data.id) })
    else if (data.id === id) focus()
  }
  send({ type: 'who' })
  return {
    store,
    setTitle(title: string) { put({ id, title }); announce() },
    activate(target: string) { if (target === id) focus(); else send({ type: 'focus', id: target }) },
    close() { send({ type: 'gone', id }); channel.close() },
  }
}
