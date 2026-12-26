import { stat } from 'node:fs/promises'
import type { Host, OptionReader, ProtocolDescriptor } from '../core/contracts/index.ts'
import { awsDirectory, loadAwsConfig } from '../protocols/s3/auth/profiles.ts'
import { resolveHostConfig } from '../protocols/sftp/config.ts'
import type { EngineMethods } from '../shared/api.ts'

type Suggestion = Awaited<ReturnType<EngineMethods['host.suggest']>>

/** Completes empty fields of a bookmark from the configuration files of command line clients. Never returns secrets. */
export async function suggest(host: Host, descriptor: ProtocolDescriptor, options: OptionReader): Promise<Suggestion> {
  if (host.protocol === 'sftp' && host.hostname) return suggestSsh(host, descriptor, options)
  // The key of an Amazon account means nothing to other providers.
  if (host.protocol === 's3' && !host.username && /(^|\.)amazonaws\.com(\.cn)?$/i.test(host.hostname || descriptor.defaultHostname || '')) {
    const { profiles } = loadAwsConfig(awsDirectory(options))
    const key = (profiles.get(host.nickname ?? '') ?? profiles.get('default'))?.aws_access_key_id
    return key ? { username: key } : {}
  }
  return {}
}

async function suggestSsh(host: Host, descriptor: ProtocolDescriptor, options: OptionReader): Promise<Suggestion> {
  const file = options.getString('ssh.config.file', '')
  const port = host.port && host.port !== descriptor.defaultPort ? host.port : undefined
  // Only what the user has entered: the file can have other settings for it.
  const config = await resolveHostConfig(host.hostname, { ...(file && { file }), ...(host.username && { user: host.username }), ...(port !== undefined && { port }) })
  let identityFile: string | undefined
  if (!host.identityFile) for (const path of config.identityFiles) if (!identityFile && await stat(path).then(s => s.isFile(), () => false)) identityFile = path
  return {
    ...(!host.username && config.user !== undefined && { username: config.user }),
    ...(port === undefined && config.port !== undefined && config.port !== host.port && { port: config.port }),
    ...(identityFile !== undefined && { identityFile }),
  }
}
