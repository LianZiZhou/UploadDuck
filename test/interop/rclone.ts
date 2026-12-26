import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCertificate } from './certificates.ts'
import { program } from './install.ts'
import { dataFolder, freePorts, launch } from './process.ts'
import type { Target } from './target.ts'

const PROTOCOLS = { ftp: 'ftp', ftps: 'ftp', sftp: 'sftp', dav: 'webdav', davs: 'webdav', s3: 's3' } as const

/** `rclone serve` with a folder on this computer. */
export async function startRclone(protocol: keyof typeof PROTOCOLS, options: string[] = []): Promise<Target> {
  const folder = dataFolder(`rclone-${protocol}`)
  const disk = join(folder, 'files')
  mkdirSync(disk)
  const [port] = await freePorts(1) as [number]
  const s3 = protocol === 's3', tls = protocol === 'ftps' || protocol === 'davs'
  const credentials = s3 ? { username: 'INVENTEDACCESSKEY', password: 'invented/secret+key' } : { username: 'duck', password: 'invented quack' }
  if (tls) {
    const { pem, key } = createCertificate('localhost')
    writeFileSync(join(folder, 'cert.pem'), pem)
    writeFileSync(join(folder, 'key.pem'), key)
  }
  const service = await launch(folder, {
    command: program('rclone'), ports: [port],
    args: [
      'serve', PROTOCOLS[protocol], disk, '--addr', `127.0.0.1:${port}`, '--config', join(folder, 'rclone.conf'), '--cache-dir', join(folder, 'cache'),
      // Without a cache for writes neither appending nor changing files works. Tests put files into the folder directly.
      '--vfs-cache-mode', 'writes', '--vfs-write-back', '0s', '--dir-cache-time', '0s', '--no-unicode-normalization',
      ...(s3 ? ['--auth-key', `${credentials.username},${credentials.password}`] : ['--user', credentials.username, '--pass', credentials.password]),
      ...(tls ? ['--cert', join(folder, 'cert.pem'), '--key', join(folder, 'key.pem')] : []), ...options,
    ],
  })
  return {
    // The passive ports of rclone listen on all interfaces. With active mode only the client listens.
    protocol, credentials, host: { port, ftpConnectMode: 'active' }, ...(protocol === 'ftps' && { options: { 'ftp.tls.implicit': 'true' } }), root: s3 ? '/uploadduck' : '/', ...(s3 ? { descriptor: { secure: false } } : { disk }),
    kill: service.kill, start: service.start, close: service.close,
  }
}
