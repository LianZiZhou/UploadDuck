import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCertificate } from './certificates.ts'
import { program, ROOT } from './install.ts'
import { dataFolder, freePorts, launch } from './process.ts'
import type { Target } from './target.ts'

/** fake-gcs-server imitates the JSON API of Google Cloud Storage. It accepts every token. */
export async function startGcs(): Promise<Target> {
  const folder = dataFolder('fake-gcs-server')
  const [port] = await freePorts(1) as [number]
  const { pem, key } = createCertificate('localhost')
  writeFileSync(join(folder, 'cert.pem'), pem)
  writeFileSync(join(folder, 'key.pem'), key)
  const service = await launch(folder, {
    command: program('fake-gcs-server'), ports: [port],
    args: [
      '-scheme', 'https', '-host', '127.0.0.1', '-port', String(port), '-cert-location', join(folder, 'cert.pem'), '-private-key-location', join(folder, 'key.pem'),
      // Stored as files, folder placeholders are lost on Windows. In memory nothing survives a restart, so there is no such test.
      '-backend', 'memory', '-external-url', `https://127.0.0.1:${port}`, '-public-host', `127.0.0.1:${port}`, '-log-level', 'warn',
    ],
  })
  return {
    protocol: 'googlestorage', credentials: { username: 'invented-project' }, host: { port }, root: '/uploadduck', close: service.close,
  }
}

const AZURITE = join(ROOT, '.tools', 'azurite', 'node_modules', 'azurite')
export const azuriteInstalled = existsSync(join(AZURITE, 'package.json'))

/** Azurite of Microsoft with its data on the disk, so that it can be restarted. */
export async function startAzurite(): Promise<Target> {
  const folder = dataFolder('azurite')
  const [port] = await freePorts(1) as [number]
  const service = await launch(folder, {
    command: process.execPath, ports: [port], env: { ELECTRON_RUN_AS_NODE: '1' },
    args: [join(AZURITE, 'dist', 'src', 'blob', 'main.js'), '--blobHost', '127.0.0.1', '--blobPort', String(port), '--location', join(folder, 'data'), '--silent', '--disableTelemetry'],
  })
  return {
    protocol: 'azure', vendor: 'azurite', root: '/uploadduck', host: { port },
    // Published by Microsoft for the emulator.
    credentials: { username: 'devstoreaccount1', password: 'Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==' },
    // It saves its index every five seconds.
    settled: () => new Promise(done => setTimeout(done, 6000)), kill: service.kill, start: service.start, close: service.close,
  }
}
