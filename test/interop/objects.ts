import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Credentials } from '../../src/core/contracts/index.ts'
import { createCertificate } from './certificates.ts'
import { program } from './install.ts'
import { dataFolder, freePorts, launch } from './process.ts'
import type { Service } from './process.ts'
import type { Target } from './target.ts'

/** Object stores. Keys are invented; `regions: []` marks a store that is not Amazon. */
const credentials: Credentials = { username: 'INVENTEDACCESSKEY', password: 'invented/secret+key' }
const s3 = (port: number, service: Service, more: Partial<Target> = {}): Target => ({
  protocol: 's3', descriptor: { secure: false, regions: [], defaultHostname: '127.0.0.1' }, credentials, host: { port }, root: '/uploadduck',
  kill: service.kill, start: service.start, close: service.close, ...more,
})

export async function startRustfs(o: { tls?: boolean } = {}): Promise<Target> {
  const folder = dataFolder('rustfs')
  for (const name of ['data', 'tls']) mkdirSync(join(folder, name))
  const [port, console_] = await freePorts(2) as [number, number]
  if (o.tls) {
    const { pem, key } = createCertificate('localhost')
    writeFileSync(join(folder, 'tls', 'rustfs_cert.pem'), pem)
    writeFileSync(join(folder, 'tls', 'rustfs_key.pem'), key)
  }
  const service = await launch(folder, {
    command: program('rustfs'), ports: [port], env: { RUSTFS_SSE_S3_MASTER_KEY: Buffer.alloc(32, 'invented').toString('base64') },
    args: [
      'server', '--address', `127.0.0.1:${port}`, '--console-address', `127.0.0.1:${console_}`, '--access-key', credentials.username!, '--secret-key', credentials.password!, '--region', 'us-east-1',
      ...(o.tls ? ['--tls-path', join(folder, 'tls')] : []), join(folder, 'data'),
    ],
    // The port is open before the storage is.
    ready: async () => o.tls || (await fetch(`http://127.0.0.1:${port}/health/ready`)).ok,
  })
  return s3(port, service, o.tls ? { descriptor: { secure: true, regions: [], defaultHostname: '127.0.0.1' } } : {})
}

export async function startVersity(): Promise<Target> {
  const folder = dataFolder('versitygw')
  for (const name of ['data', 'versions', 'sidecar']) mkdirSync(join(folder, name))
  const [port] = await freePorts(1) as [number]
  const service = await launch(folder, {
    command: program('versitygw'), ports: [port],
    // NTFS has no extended attributes in the sense of the gateway, so they are kept in a second folder.
    args: ['--access', credentials.username!, '--secret', credentials.password!, '--region', 'us-east-1', '--port', `127.0.0.1:${port}`,
      // Otherwise every request costs a connection, and thousands of them all free ports of the computer.
      '--keep-alive', 'posix', '--sidecar', join(folder, 'sidecar'), '--versioning-dir', join(folder, 'versions'), join(folder, 'data')],
  })
  return s3(port, service)
}

export async function startSeaweed(): Promise<Target> {
  const folder = dataFolder('seaweedfs')
  mkdirSync(join(folder, 'data'))
  writeFileSync(join(folder, 's3.json'), JSON.stringify({ identities: [{ name: 'duck', credentials: [{ accessKey: credentials.username, secretKey: credentials.password }], actions: ['Admin', 'Read', 'Write', 'List', 'Tagging'] }] }))
  const ports = await freePorts(9)
  const [port, master, masterGrpc, volume, volumeGrpc, filer, filerGrpc, s3Grpc, publicPort] = ports as [number, number, number, number, number, number, number, number, number]
  const service = await launch(folder, {
    command: program('seaweedfs'), ports: [port, filer],
    args: [
      'server', `-dir=${join(folder, 'data')}`, '-ip=127.0.0.1', '-ip.bind=127.0.0.1', `-master.port=${master}`, `-master.port.grpc=${masterGrpc}`, `-volume.port=${volume}`, `-volume.port.grpc=${volumeGrpc}`, `-volume.port.public=${publicPort}`,
      '-filer', `-filer.port=${filer}`, `-filer.port.grpc=${filerGrpc}`, `-grpc.localSocketDir=${folder}`, '-s3', `-s3.port=${port}`, `-s3.port.grpc=${s3Grpc}`, `-s3.config=${join(folder, 's3.json')}`, 
      // Every bucket reserves several volumes; with too few of them the server answers with internal errors.
      '-volume.max=500', '-master.volumeSizeLimitMB=64', '-master.volumePreallocate=false',
    ],
    ready: async () => { const r = await fetch(`http://127.0.0.1:${master}/dir/assign`); return r.ok && 'fid' in (await r.json() as object) },
  })
  return s3(port, service)
}
