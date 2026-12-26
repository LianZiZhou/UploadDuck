import net from 'node:net'
import { expect, it } from 'vitest'
import { allowed } from './offline.ts'

it('keeps tests away from other computers', async () => {
  expect(['127.0.0.1', '::1', '[::1]', 'localhost', 'nowhere.invalid', 'files.example.net', '192.0.2.1', '2001:db8::5'].filter(h => !allowed(h))).toEqual([])
  expect(['api.backblazeb2.com', 'dracoon.team', '8.8.8.8', '192.168.1.10', '10.0.0.1', 'example.com.evil.net', '2606:4700::1111', 'fe80::1%eth0'].filter(allowed)).toEqual([])
  const failed = (start: () => net.Socket) => new Promise<Error>(done => start().once('error', done).once('connect', () => done(new Error('connected'))))
  for (const start of [() => net.connect(443, 'dracoon.team'), () => net.connect({ port: 443, host: 'dracoon.team' }), () => new net.Socket().connect(443, 'dracoon.team')]) expect((await failed(start)).message).toMatch(/must not connect to dracoon\.team/)
  await expect(fetch('https://dracoon.team/')).rejects.toMatchObject({ cause: { message: expect.stringContaining('must not connect') as string } })
})
