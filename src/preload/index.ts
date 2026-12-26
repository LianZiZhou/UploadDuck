import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { EngineNews, NativeBridge, ShellReply } from './client.ts'

// Runs sandboxed in the isolated world. The page only gets these four functions and the translated messages.
const native: NativeBridge = {
  invoke: (method, args) => ipcRenderer.invoke('shell', method, args) as Promise<ShellReply>,
  onEvent: listener => { ipcRenderer.on('shell-event', (_, event: string, payload: unknown) => listener(event, payload)) },
  connectEngine: () => ipcRenderer.send('engine-connect'),
  pathForFile: file => webUtils.getPathForFile(file),
}
ipcRenderer.on('engine', (e, news: EngineNews) => window.postMessage({ duckEngine: news }, location.origin, e.ports))

contextBridge.exposeInMainWorld('duckNative', native)
// Synchronous, because the page needs its language before the first paint.
const messages = ipcRenderer.sendSync('messages') as Record<string, string> | null
if (messages) contextBridge.exposeInMainWorld('duckMessages', messages)
