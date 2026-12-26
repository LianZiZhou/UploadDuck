import type { MessagePortMain } from 'electron'
import type { PortLike } from '../shared/rpc.ts'

export function mainPort(port: MessagePortMain): PortLike {
  return {
    post: m => port.postMessage(m),
    onMessage: l => { port.on('message', e => l(e.data)); port.start() },
    onClose: l => { port.on('close', l) },
  }
}
