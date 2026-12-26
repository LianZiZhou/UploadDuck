import type { Duplex } from 'node:stream'
import { readdir } from 'node:fs/promises'
import { userInfo } from 'node:os'
import ssh2 from 'ssh2'
import { BackendError } from '../../core/errors.ts'
import { plainAlgorithm } from './keys.ts'
import { string, uint32, uint8, WireReader } from './wire.ts'

/** Client of the ssh-agent protocol (draft-ietf-sshm-ssh-agent). Unlike the one of ssh2 it passes on certificates and security keys. */
export interface AgentKey {
  /** Public key or certificate. */
  blob: Buffer
  comment: string
  /** Resolves with the complete signature blob. The agent may ask the user first, so there is no timeout. */
  sign(data: Buffer, algorithm: string, signal?: AbortSignal): Promise<Buffer>
}

const REQUEST_IDENTITIES = 11, IDENTITIES_ANSWER = 12, SIGN_REQUEST = 13, SIGN_RESPONSE = 14
const SHA2_FLAGS: Record<string, number> = { 'rsa-sha2-256': 2, 'rsa-sha2-512': 4 }
/** Limit of OpenSSH. */
const MAX_REPLY = 256 * 1024
const OPENSSH_PIPE = '\\\\.\\pipe\\openssh-ssh-agent'

/** Keys of all agents that can be reached. `identityAgent` is the directive of `ssh_config`. */
export async function agentKeys(identityAgent: string | undefined, signal?: AbortSignal): Promise<AgentKey[]> {
  const keys: AgentKey[] = []
  for (const path of await agentPaths(identityAgent)) {
    const reply = await exchange(path, uint8(REQUEST_IDENTITIES), signal).catch(e => {
      if (signal?.aborted) throw e
      return undefined // not running
    })
    if (reply?.[0] !== IDENTITIES_ANSWER) continue
    const reader = new WireReader(reply.subarray(1))
    for (let n = reader.uint32(); n > 0; n--) {
      const blob = reader.string()
      const comment = reader.text()
      if (keys.some(k => k.blob.equals(blob))) continue
      keys.push({ blob, comment, async sign(data, algorithm, abort) {
        const answer = await exchange(path, Buffer.concat([uint8(SIGN_REQUEST), string(blob), string(data), uint32(SHA2_FLAGS[plainAlgorithm(algorithm)] ?? 0)]), abort)
        if (answer[0] !== SIGN_RESPONSE) throw new BackendError('access-denied', `The SSH agent refused to sign with the key ${comment}`)
        return new WireReader(answer.subarray(1)).string()
      } })
    }
  }
  return keys
}

async function agentPaths(identityAgent: string | undefined): Promise<string[]> {
  if (identityAgent === 'none') return []
  if (identityAgent !== undefined && identityAgent !== 'SSH_AUTH_SOCK') return [identityAgent]
  const paths = process.env.SSH_AUTH_SOCK ? [process.env.SSH_AUTH_SOCK] : []
  if (process.platform !== 'win32' || identityAgent !== undefined) return paths
  // Pageant 0.75 and later listens on `pageant.<user>.<hash>`; the hash cannot be computed without the Windows API.
  const pipes = await readdir('\\\\.\\pipe\\').catch(() => [])
  const prefix = `pageant.${userInfo().username}.`.toLowerCase()
  return [...new Set([...paths, OPENSSH_PIPE, ...pipes.filter(p => p.toLowerCase().startsWith(prefix)).map(p => '\\\\.\\pipe\\' + p)])]
}

/** Sends one message on a new connection. ssh2 opens the stream, as it knows the socket emulation of Cygwin and MSYS. */
function exchange(path: string, message: Buffer, signal?: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new BackendError('canceled'))
    let stream: Duplex | undefined
    const finish = (error: Error | undefined, reply?: Buffer) => {
      signal?.removeEventListener('abort', onAbort)
      stream?.destroy()
      if (reply) resolve(reply)
      else reject(error ?? new BackendError('connection-lost', 'The SSH agent closed the connection'))
    }
    const onAbort = () => finish(new BackendError('canceled'))
    signal?.addEventListener('abort', onAbort, { once: true })
    const agent = ssh2.createAgent(path) as InstanceType<typeof ssh2.OpenSSHAgent>
    agent.getStream((error, connected) => {
      stream = connected as unknown as Duplex | undefined
      if (error || !stream) return finish(error ?? undefined)
      if (signal?.aborted) return void stream.destroy()
      let received = Buffer.alloc(0)
      stream.on('data', (chunk: Buffer) => {
        received = Buffer.concat([received, chunk])
        const length = received.length < 4 ? undefined : received.readUInt32BE()
        if (length !== undefined && length > MAX_REPLY) finish(new BackendError('interoperability', 'The SSH agent sent an invalid answer'))
        else if (length !== undefined && received.length >= 4 + length) finish(undefined, received.subarray(4, 4 + length))
      })
      stream.on('close', () => finish(undefined))
      stream.write(string(message))
    })
  })
}
