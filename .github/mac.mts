// Same process as client and server: the server destroys its socket while unread data is waiting.
import net from 'node:net'
const say = (...a: unknown[]) => console.log('@@', ...a)
for (let round = 0; round < 40; round++) {
  let accepted: net.Socket
  const server = net.createServer(s => { accepted = s; s.on('error', () => {}) ; let got = 0; s.on('data', d => { got += d.length; s.write(Buffer.alloc(30)); if (got > 1_000_000 + round * 50_000) { s.destroy() } }) })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as net.AddressInfo).port, from = Date.now(), c = net.connect(port, '127.0.0.1')
  const events: string[] = []; const note = (s: string) => events.push(`${s}@${Date.now() - from}`)
  c.on('data', () => {}).on('end', () => note('end')).on('error', e => note(String((e as { code?: string }).code))).on('close', () => note('close'))
  // A bounded amount in flight, like the window of SFTP: nothing more is written until answers arrive.
  for (let i = 0; i < 128; i++) c.write(Buffer.alloc(32_768))
  const timer = setInterval(() => { if (Date.now() - from > 3000 && !events.length) { say('round', round, 'port', port, 'silent, unsent', c.writableLength); events.push('silent') } }, 200)
  await new Promise<void>(r => c.once('close', () => r())); clearInterval(timer)
  if (Date.now() - from > 500) say('round', round, 'port', port, events.join(' '))
  server.close()
  if (events.includes('silent')) break
}
say('done')
