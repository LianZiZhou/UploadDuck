import { spawn } from 'node:child_process'
import { appendFileSync, closeSync, createWriteStream, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs'
import { randomInt } from 'node:crypto'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { brittle } from './brittle.ts'
import type { Message, Order } from './client.ts'
import { installed } from './install.ts'
import { startOpenssh, opensshInstalled } from './openssh.ts'
import { DATA, dataFolder } from './process.ts'
import { startRclone } from './rclone.ts'
import { mib, Sample } from './sample.ts'
import { startSftpgo } from './sftpgo.ts'
import { startSmb } from './smb.ts'
import type { Target } from './target.ts'

/**
 * Uploads that are interrupted at a random position and continued, with a comparison of every byte. The gaps that made files
 * unusable once appeared in 1 of 30 rounds, so a few rounds prove little, and many take minutes. The tests only run with e.g.
 * `INTEROP_ROUNDS=stop:100,cut:70,kill:70,server:20,gap:20,sync:10`.
 * The rounds with an artificial gap show that one would be noticed.
 */
const KINDS = {
  stop: 'the user stops the transfer', cut: 'the connection breaks', kill: 'the program is killed', server: 'the server is killed',
  gap: 'the stored part has a gap near its end', sync: 'a synchronisation is stopped and repeated',
}
type Kind = keyof typeof KINDS
const wanted = new Map((process.env.INTEROP_ROUNDS ?? '').split(',').map(e => { const [kind, count] = e.split(':'); return [kind, Number(count)] }))
const pause = (ms: number) => new Promise(done => setTimeout(done, ms))

/** The program in `client.ts`. */
function program(order: Order) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./client.ts', import.meta.url)), JSON.stringify(order)], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true })
  const messages: Message[] = []
  let wake = () => {}
  createInterface(child.stdout).on('line', line => { messages.push(JSON.parse(line) as Message); wake() })
  const exited = new Promise<void>(done => child.once('exit', () => { done(); wake() }))
  child.stdin.on('error', () => undefined)
  return {
    /** The next message, or undefined when the program has ended. */
    async next(): Promise<Message | undefined> {
      while (!messages.length && child.exitCode === null && child.signalCode === null) await new Promise<void>(done => { wake = done })
      return messages.shift()
    },
    send: (command: string) => { child.stdin.write(command + '\n') },
    async kill() { child.kill('SIGKILL'); await exited },
    async quit() { child.stdin.write('quit\n'); await exited },
  }
}

/** Some servers have nothing in the folder until an upload is complete. */
const contents = (path: string): Buffer => existsSync(path) ? readFileSync(path) : Buffer.alloc(0)

/** What a server leaves behind that had handled the last requests in another order. */
function damage(path: string): void {
  const end = readFileSync(path).length, start = Math.max(0, end - randomInt(mib(1), mib(4) - 70_000))
  const handle = openSync(path, 'r+')
  writeSync(handle, Buffer.alloc(Math.min(end - start - 70_000, mib(1))), 0, undefined, start)
  closeSync(handle)
}
/** First difference inside of the stored part, which has to be a true beginning of the file. */
function gapIn(stored: Buffer, whole: Buffer): string | undefined {
  if (stored.equals(whole.subarray(0, stored.length))) return undefined
  let start = 0, end = stored.length
  while (stored[start] === whole[start]) start++
  while (end > start && stored[end - 1] === whole[end - 1]) end--
  return `${start}..${end}`
}

function interruptions(name: string, start: () => Promise<Target>, seconds = 3): void {
  describe(name, () => {
    let target: Target
    beforeAll(async () => { target = await start() }, 60_000)
    afterAll(async () => { await target?.close() })

    /** Undefined when the upload was over before it could be interrupted. */
    async function round(kind: Kind, number: number): Promise<{ gap: string | undefined; stored: number; problem: string | undefined } | undefined> {
      const folder = dataFolder('client'), size = mib(48) + randomInt(100_000)
      const proxy = kind === 'cut' ? await brittle(target.host.port) : undefined
      const { disk = '', kill: _kill, start: _start, close: _close, ...plain } = target
      // Both folders of a synchronisation contain nothing else.
      const base = `${kind} ${number}`, file = 'source.bin', native = join(disk, base, file), local = join(folder, 'local', file)
      for (const path of [native, local]) mkdirSync(dirname(path), { recursive: true })
      const order: Order = {
        target: { ...plain, host: { ...target.host, ...(proxy && { port: proxy.port }) } }, folder, local, remote: `${target.root === '/' ? '' : target.root}/${base}/${file}`,
        position: randomInt(mib(2), mib(kind === 'server' ? 30 : 40)), stop: kind === 'stop' || kind === 'sync', mirror: kind === 'sync', 
        // It takes half a second to end a server; the upload has to last longer.
        preferences: { 'connection.retry': kind === 'server' ? '8' : '0', ...(kind === 'server' && { 'queue.upload.bandwidth.bytes': String(mib(16)) }) },
      }
      await pipeline(new Sample(size, `${name} ${base}`).open(), createWriteStream(local))
      const whole = readFileSync(local)
      let client = program(order), down = false
      try {
        const reached = await client.next()
        if (reached?.event !== 'reached') return undefined
        if (kind === 'cut') proxy!.cut()
        if (kind === 'kill' || kind === 'gap') await client.kill()
        if (kind === 'server') { await target.kill!(); down = true }
        const interrupted = order.stop || kind === 'cut' ? await client.next() : undefined
        if (interrupted?.state === 'complete') return undefined
        // The server may still be busy with what it had received.
        await pause(300)
        if (kind === 'gap') damage(native)
        const stored = contents(native)
        if (stored.length >= size) return undefined
        const gap = gapIn(stored, whole)
        if (kind === 'server') { await target.start!(); down = false } else if (kind === 'kill' || kind === 'gap') client = program(order)
        else client.send('resume')
        const ended = await client.next()
        await pause(200)
        const final = contents(native)
        const problem = ended?.state !== 'complete' ? `the transfer ended with ${ended?.state} ${ended?.error}` : final.equals(whole) ? undefined : `REPORTED AS COMPLETE, but wrong at ${gapIn(final, whole) ?? `size ${final.length} of ${size}`}`
        // The interrupted file on the server is the newer one, and must not replace the original.
        return { gap, stored: stored.length, problem: problem ?? (readFileSync(local).equals(whole) ? undefined : 'THE LOCAL FILE WAS CHANGED') }
      } finally {
        await client.quit()
        if (down) await target.start!()
        await proxy?.close()
        for (const path of [folder, dirname(native)]) rmSync(path, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
      }
    }

    for (const [kind, title] of Object.entries(KINDS) as [Kind, string][]) {
      const count = wanted.get(kind) ?? 0
      it.skipIf(!count)(`continues without damage when ${title}`, async t => {
        if (kind === 'server' && !target.kill) return t.skip()
        const problems: string[] = []
        let done = 0, gaps = 0, missed = 0
        while (done < count) {
          const result = await round(kind, done + missed)
          if (!result) { expect(++missed, 'uploads that ended before the interruption').toBeLessThan(count + 10); continue }
          done++
          if (result.gap) gaps++
          if (result.problem) problems.push(`${kind} ${done}: stored ${result.stored}, gap ${result.gap ?? 'none'}: ${result.problem}`)
        }
        if (process.env.INTEROP_ROUNDS) appendFileSync(join(DATA, 'interruptions.log'), [`${new Date().toISOString()} ${name}, ${kind}: ${done} rounds, ${gaps} with a gap in the stored part, ${problems.length} failed, ${missed} ended before the interruption`, ...problems.map(p => `    ${p}`)].join('\n') + '\n')
        expect(problems).toEqual([])
      }, 60_000 + count * (kind === 'server' ? seconds + 6 : seconds) * 1000)
    }
  })
}

const duck = { username: 'duck', password: 'invented quack' }
describe.skipIf(!installed('sftpgo'))('SFTPGo', () => {
  interruptions('SFTPGo SFTP', async () => { const server = await startSftpgo(); return server.target('sftp', duck, await server.addUser(duck)) })
})
describe.skipIf(!installed('rclone'))('rclone', () => { interruptions('rclone SFTP', () => startRclone('sftp')) })
describe.skipIf(!opensshInstalled)('sftp-server of OpenSSH', () => { interruptions('OpenSSH sftp-server', startOpenssh, 20) })
describe.skipIf(!installed('smblibrary'))('SMBLibrary', () => { interruptions('SMBLibrary SMB 3.0', () => startSmb(3)) })
