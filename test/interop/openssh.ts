import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { available, opensshSftpServer, startServer } from '../protocols/sftp/server.ts'
import { dataFolder } from './process.ts'
import type { Target } from './target.ts'

export const opensshInstalled = available && opensshSftpServer !== undefined

/** Transport and login are those of asyncssh here; only the SFTP server is the one of OpenSSH. */
export async function startOpenssh(): Promise<Target> {
  const folder = dataFolder('openssh')
  const disk = join(folder, 'files')
  mkdirSync(disk)
  const credentials = { username: 'duck', password: 'invented quack' }
  const server = await startServer({ root: disk, password: credentials.password, sftpServer: opensshSftpServer })
  const base = '/' + disk.replaceAll('\\', '/').replace(/^([A-Za-z]):/, (_, d: string) => d.toLowerCase())
  return {
    protocol: 'sftp', credentials, disk, root: process.platform === 'win32' ? base : disk, host: { port: server.port },
    async close() { await server.stop(); rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }) },
  }
}
