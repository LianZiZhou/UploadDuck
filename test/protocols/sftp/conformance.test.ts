import { describe } from 'vitest'
import { conformance } from '../../support/conformance.ts'
import { available, connect, opensshSftpServer, posixPath, posixShell, startServer, temporaryFolder } from './server.ts'

describe.skipIf(!available)('SFTP servers', () => {
  const asyncssh = temporaryFolder('asyncssh')
  let stop = async () => {}
  conformance('asyncssh', {
    async connect() {
      const server = await startServer({ root: asyncssh.path })
      stop = server.stop
      return (await connect(server.port)).session
    },
    async teardown() { await stop(); await asyncssh.remove() },
  })

  describe.skipIf(!opensshSftpServer || !posixShell)('OpenSSH', () => {
    const openssh = temporaryFolder('openssh')
    let end = async () => {}
    conformance('OpenSSH sftp-server', {
      root: posixPath(openssh.path),
      async connect() {
        const server = await startServer({ root: openssh.path, sftpServer: opensshSftpServer, shell: posixShell })
        end = server.stop
        const { session } = await connect(server.port)
        // The programs of Git for Windows do not store permissions.
        if (process.platform === 'win32') Object.defineProperty(session, 'features', { value: { ...session.features, permissions: undefined } })
        return session
      },
      async teardown() { await end(); await openssh.remove() },
    })
  })
})
