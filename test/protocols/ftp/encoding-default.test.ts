import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { folder, listAll } from '../../support/conformance.ts'
import { hasPython, startServer } from './pyftpd.ts'
import { connect } from './support.ts'

it.skipIf(!hasPython)('uses the character set of the preferences unless the bookmark has its own', async () => {
  const server = await startServer({ encoding: 'latin1' })
  try {
    await writeFile(join(server.root, 'ümlaut.txt'), 'x')
    const sent = async (host: { encoding?: string }) => {
      const { session } = await connect('ftp', { port: server.port, ...host }, { options: { 'ftp.encoding.default': 'ISO-8859-1' } })
      const names = (await listAll(session, folder('/'))).map(i => i.name)
      await session.features.mkdir!(folder(`/é-${host.encoding ?? 'default'}`))
      await session.close()
      return names
    }
    expect(await sent({})).toEqual(['ümlaut.txt'])
    await sent({ encoding: 'UTF-8' })
    // As the server, which takes every byte for one character, has stored them.
    const { session } = await connect('ftp', { port: server.port, encoding: 'ISO-8859-1' })
    expect((await listAll(session, folder('/'))).map(i => i.name).sort()).toEqual(['é-default', 'Ã©-UTF-8', 'ümlaut.txt'].sort())
    await session.close()
  } finally { await server.stop() }
})
