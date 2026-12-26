import net from 'node:net'

/** Forwards connections until `cut`, which resets them like a broken network. New connections work again. */
export async function brittle(port: number): Promise<{ port: number; cut(): void; close(): Promise<void> }> {
  const sockets = new Set<net.Socket>()
  const server = net.createServer(near => {
    const far = net.connect(port, '127.0.0.1')
    for (const [a, b] of [[near, far], [far, near]] as const) { sockets.add(a); a.pipe(b); a.on('error', () => b.destroy()); a.on('close', () => { sockets.delete(a); b.destroy() }) }
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  const cut = () => { for (const s of sockets) s.resetAndDestroy() }
  return { port: (server.address() as net.AddressInfo).port, cut, close: () => { cut(); return new Promise(done => server.close(() => done())) } }
}
