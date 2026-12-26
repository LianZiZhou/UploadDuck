import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { ProtocolDescriptor } from '../../../../src/core/contracts/index.ts'
import { defineProtocol } from '../../../../src/core/session/descriptor.ts'
import { awsDescriptors } from '../../../../src/protocols/s3/auth/descriptors.ts'
import { createTestContext, testHost } from '../../../support/context.ts'
import type { TestContextOptions } from '../../../support/context.ts'
import type { AuthMode } from '../../../../src/protocols/s3/auth/types.ts'

/** A private stand-in for `~/.aws`; the folder of the user is never touched. */
export function awsFolder(files: { config?: string; credentials?: string } = {}): { path: string; remove(): void } {
  const base = resolve('.tmp/s3-auth/tests')
  mkdirSync(base, { recursive: true })
  const home = mkdtempSync(join(base, 'home-'))
  const path = join(home, '.aws')
  mkdirSync(path)
  for (const [name, content] of Object.entries(files)) writeFileSync(join(path, name), content)
  return { path, remove: () => rmSync(home, { recursive: true, force: true }) }
}

export const S3: ProtocolDescriptor = defineProtocol({
  id: 's3', name: 'S3', description: 'Amazon S3', schemes: ['s3'], category: 'storage', secure: true, defaultPort: 443, defaultHostname: 's3.amazonaws.com', anonymousConfigurable: true,
})
export const variant = (mode: AuthMode): ProtocolDescriptor => awsDescriptors(S3).find(d => d.authorization === mode)!

export function authEnv(directory: string, options: TestContextOptions = {}, descriptor = S3) {
  const context = createTestContext({ ...options, options: { 's3.aws.directory': directory, ...options.options } })
  // Every environment is a different bookmark, so that credentials are not shared between tests.
  const host = testHost(descriptor, { uuid: crypto.randomUUID(), hostname: 's3.amazonaws.com' })
  return { context, host, descriptor }
}
