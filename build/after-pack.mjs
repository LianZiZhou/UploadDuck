// Hook of electron-builder: completes and checks the packed application before it is signed.
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { compile } from './cli/launcher.mjs'

/** Names of electron-builder for the processors. */
const ARCHITECTURES = { 1: 'x64', 3: 'arm64' }

export default async function afterPack({ electronPlatformName, appOutDir, arch, packager }) {
  const resources = electronPlatformName === 'darwin' ? join(appOutDir, `${packager.appInfo.productFilename}.app`, 'Contents', 'Resources') : join(appOutDir, 'resources')
  // electron-builder leaves a missing package out without a word, and no password could be saved.
  const wanted = `keyring-${electronPlatformName}-${ARCHITECTURES[arch]}`, packed = join(resources, 'app.asar.unpacked', 'node_modules', '@napi-rs')
  if (!existsSync(packed) || !readdirSync(packed).some(name => name.startsWith(wanted))) throw new Error(`@napi-rs/${wanted} is not installed. electron-builder.yml explains how to add it.`)

  if (electronPlatformName !== 'win32') return
  const launcher = join(resources, 'bin', 'uduck.exe')
  compile(launcher)
  // electron-builder itself only signs the programs next to the application.
  await packager.signIf(launcher)
}
