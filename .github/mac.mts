import net from 'node:net'
const say = (...a: unknown[]) => console.log('@@', ...a)
for (let round = 0; round < 60; round++) {
  const server = net.createServer(s => { s.on('error', () => {}); let got = 0; s.on('data', d => { got += d.length; s.write(Buffer.alloc(30)); if (got > 1_000_000 + round * 50_000) s.destroy() }) })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as net.AddressInfo).port, from = Date.now(), c = net.connect(port, '127.0.0.1')
  const events: string[] = []; const note = (s: string) => events.push(`${s}@${Date.now() - from}`)
  c.on('data', () => {}).on('end', () => note('end')).on('error', e => note(String((e as { code?: string }).code))).on('close', () => note('close'))
  for (let i = 0; i < 128; i++) c.write(Buffer.alloc(32_768))
  const ended = await Promise.race([new Promise(r => c.once('close', () => r(true))), new Promise(r => setTimeout(r, 40_000, false))])
  if (Date.now() - from > 500) { say('round', round, 'port', port, 'ended', ended, events.join(' '), 'unsent', c.writableLength); process.exit(0) }
  server.close()
}
say('no silence')
