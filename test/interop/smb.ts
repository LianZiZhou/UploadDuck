import { copyFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { program, run } from './install.ts'
import { dataFolder, environment, freePorts, launch } from './process.ts'
import type { Target } from './target.ts'

const credentials = { username: 'duck', password: 'invented quack' }

/** SMBLibrary, an SMB server in C#. It needs neither a driver nor port 445 and never sees Windows accounts. */
export async function startSmb(version: 2 | 3): Promise<Target> {
  const folder = dataFolder('smblibrary')
  const libraries = ['SMBLibrary.dll', 'SMBLibrary.Win32.dll']
  for (const name of libraries) copyFileSync(join(dirname(program('smblibrary')), name), join(folder, name))
  const command = join(folder, 'smbserver.exe')
  // The compiler is part of Windows.
  await run(join(process.env.SystemRoot!, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'), [
    '/nologo', `/out:${command}`, ...libraries.map(n => `/reference:${join(folder, n)}`), fileURLToPath(new URL('./smb-server.cs', import.meta.url)),
  ], { cwd: folder, env: environment(folder) })
  const [port] = await freePorts(1) as [number]
  const service = await launch(folder, { command, args: [String(port), join(folder, 'shares'), credentials.username, credentials.password, String(version)], ports: [port] })
  return {
    protocol: 'smb', credentials, host: { port }, root: '/share', disk: join(folder, 'shares', 'share'),
    kill: service.kill, start: service.start, close: service.close,
  }
}
