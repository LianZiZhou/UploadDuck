import { BackendError } from '../../../src/core/errors.ts'
import { connectBridge } from '../../../src/preload/client.ts'

// Page of the shell tests: the real bridge, and a record of everything that arrives.
const events: [string, unknown][] = []
async function start() {
  window.duck = connectBridge(window.duckNative!)
  const params = await window.duck.shell.call('window.params')
  // Subscribed late on purpose: earlier events must not get lost.
  setTimeout(() => {
    for (const e of ['window.state', 'command', 'open-host', 'window.params'] as const) window.duck.shell.on(e, p => {
      events.push([e, p])
      // For runs that no test is connected to.
      if (e === 'command') void window.duck.engine.call('browser.command', 'x', JSON.stringify(['note', p]), { path: '/', type: 'directory' })
    })
    for (const e of ['log', 'browser.closed', 'browser.state', 'engine.restarted'] as const) window.duck.engine.on(e, p => { events.push([e, p]) })
    document.body.dataset.ready = params.id
  }, 200)
}
/** Outcome of a call in a form that can leave the page. */
async function attempt(side: 'engine' | 'shell', method: string, ...args: unknown[]) {
  try { return { value: await (window.duck[side].call as (...a: unknown[]) => unknown)(method, ...args) } }
  catch (e) { return { error: e instanceof BackendError ? e.toJSON() : { foreign: String(e) } } }
}
Object.assign(window, { events, attempt })
void start()
