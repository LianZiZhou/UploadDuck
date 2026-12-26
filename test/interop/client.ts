import { dirname, posix } from 'node:path'
import { createInterface } from 'node:readline'
import type { TransferSnapshot } from '../../src/core/contracts/index.ts'
import { transfers } from './queue.ts'
import type { Target } from './target.ts'

/**
 * One transfer with the queue in a process of its own, which a test can stop, cut off or kill. Commands on standard input:
 * `stop`, `resume`, `quit`. Prints one JSON object per line.
 */
export interface Order {
  target: Pick<Target, 'protocol' | 'credentials' | 'host' | 'root'> & Partial<Target>
  folder: string
  local: string
  remote: string
  /** Reports when so many bytes are transferred. */
  position: number
  /** Stops there without waiting for a command. */
  stop: boolean
  /** Synchronises the folders of `local` and `remote` in both directions instead of uploading the file. */
  mirror: boolean
  preferences: Record<string, string>
}
export type Message = { event: 'reached' | 'stopped' | 'ended'; state: TransferSnapshot['state']; transferred: number; error?: string }

const order = JSON.parse(process.argv[2]!) as Order
const say = (message: Message) => { process.stdout.write(JSON.stringify(message) + '\n') }
const client = await transfers({ ...order.target, close: async () => undefined }, order.preferences, order.folder)
const { queue } = client
const known = queue.list()[0]
const { id } = known ?? await client.add(order.mirror
  ? { kind: 'sync', sync: 'mirror', roots: [{ remote: { path: posix.dirname(order.remote), type: 'directory' }, local: dirname(order.local) }] }
  : { kind: 'upload', roots: [{ remote: { path: order.remote, type: 'file' }, local: order.local }] })
if (known) await queue.restart(id, 'resume')
const report = (event: Message['event'], { state, transferred, error }: TransferSnapshot) => { say({ event, state, transferred, ...(error && { error: `${error.code}: ${error.message}` }) }) }
const finish = () => { void queue.wait(id).then(s => { report('ended', s) }) }

if (!known) {
  const timer = setInterval(() => {
    const now = queue.list()[0]!
    if (now.transferred < order.position) return
    clearInterval(timer)
    report('reached', now)
    if (order.stop) void queue.stop(id).then(() => { report('stopped', queue.list()[0]!) })
  }, 1)
}
if (known || !order.stop) finish()
for await (const line of createInterface(process.stdin)) {
  if (line === 'resume') { await queue.restart(id, 'resume'); finish() }
  if (line === 'quit') break
}
await client.close()
process.exit(0)
