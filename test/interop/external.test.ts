import { exec } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { ProtocolDescriptor } from '../../src/core/contracts/index.ts'
import { smbInterop } from '../protocols/smb/interop.ts'
import type { Extras } from '../protocols/smb/interop.ts'
import { interop } from './scenarios.ts'
import { descriptorOf, open, using } from './target.ts'
import type { Target } from './target.ts'

/**
 * The same tests against servers that somebody else has started. `INTEROP_TARGETS` names them, separated by spaces. Each has variables
 * `INTEROP_<NAME>_<VARIABLE>`, with the name in capitals and `_` for `-`:
 *
 * PROTOCOL (required), VENDOR   protocol identifier and vendor of the descriptor
 * HOST, PORT, USER, PASSWORD    default 127.0.0.1 and the port of the protocol
 * KEY, PASSPHRASE               private key file; a certificate lies next to it as `<key>-cert.pub`
 * PATH                          existing, writable, empty folder, or `/bucket`; default: the home of the session
 * REGION, CONTEXT, SECURE       region, path prefix, `true` or `false` for HTTP protocols
 * OPTIONS                       JSON object with hidden options
 * EXPECT                        JSON object with properties of the connected session, e.g. {"encrypted":true}
 * RESTART                       shell command that restarts the server
 * SKIP                          JSON array with titles of tests the server cannot pass
 * SMB_DFS_LINK, SMB_SNAPSHOTS   folders described in test/protocols/smb/interop.ts
 *
 * A target that cannot be used is a failure and never skipped.
 */
const names = (process.env.INTEROP_TARGETS ?? '').split(/\s+/).filter(Boolean)

function read(name: string): { target: Target; path: string | undefined; expected: Record<string, unknown>; skip: string[]; smb: Extras } {
  const prefix = `INTEROP_${name.toUpperCase().replaceAll('-', '_')}_`
  const get = (key: string): string | undefined => process.env[prefix + key] || undefined
  const json = <T>(key: string, fallback: T): T => {
    const text = get(key)
    try { return text ? JSON.parse(text) as T : fallback } catch (e) { throw new Error(`${prefix}${key} is not JSON: ${String(e)}`) }
  }
  const protocol = get('PROTOCOL')
  if (!protocol) throw new Error(`${prefix}PROTOCOL is missing`)
  const key = get('KEY'), certificate = key && `${key}-cert.pub`, secure = get('SECURE'), context = get('CONTEXT'), region = get('REGION'), restart = get('RESTART'), vendor = get('VENDOR')
  if (key && !existsSync(key)) throw new Error(`${prefix}KEY: ${key} does not exist`)
  const username = get('USER'), password = get('PASSWORD'), identityPassphrase = get('PASSPHRASE')
  const descriptor: Partial<ProtocolDescriptor> = {
    ...(secure && { secure: secure === 'true' }), ...(context && { context }),
    // Not the addresses of Amazon.
    ...(protocol === 's3' && { regions: [] }),
  }
  const target: Target = {
    protocol, ...(vendor && { vendor }), descriptor, root: '/', options: json('OPTIONS', {}),
    credentials: { ...(username && { username }), ...(password && { password }), ...(key && { identityFile: key }), ...(identityPassphrase && { identityPassphrase }) },
    host: { hostname: get('HOST') ?? '127.0.0.1', port: 0, ...(region && { region }), ...(key && { identityFile: key }) },
    close: async () => undefined,
  }
  target.host.port = Number(get('PORT') ?? descriptorOf(target).defaultPort)
  if (protocol === 'smb' && !get('PATH')) throw new Error(`${prefix}PATH is missing: the home of SMB is the list of shares`)
  if (certificate && existsSync(certificate) && !readFileSync(certificate, 'utf8').includes('-cert-v01@openssh.com')) throw new Error(`${certificate} is not a certificate`)
  if (restart) {
    target.kill = () => new Promise((done, fail) => { exec(restart, (e, _out, errors) => e ? fail(new Error(`${prefix}RESTART failed: ${errors || e.message}`)) : done()) })
    // The command has started it again; the sessions wait until it answers.
    target.start = async () => undefined
  }
  const dfsLink = get('SMB_DFS_LINK'), snapshots = get('SMB_SNAPSHOTS')
  return { target, path: get('PATH'), expected: json('EXPECT', {}), skip: json<string[]>('SKIP', []), smb: { ...(dfsLink && { dfsLink }), ...(snapshots && { snapshots }) } }
}

it.skipIf(!names.length)('knows every external server', () => {
  expect(names).not.toEqual([])
  for (const name of names) expect(() => read(name)).not.toThrow()
})
for (const name of names) {
  let given: ReturnType<typeof read>
  // The test above reports what is wrong.
  try { given = read(name) } catch { continue }
  const { target, path, expected, skip, smb } = given
  const start = async (): Promise<Target> => ({ ...target, root: path ?? await using(target, async session => (await session.features.home()).path) })
  interop(name, start, { skip, virtualFolders: descriptorOf(target).category === 'storage', ...(target.protocol === 's3' && { many: 1100 }) })
  describe(`${name} connection`, () => {
    if (target.protocol === 'smb') smbInterop(async () => (await open(target)).session, path!, smb)
    it('has the expected properties', async () => {
      await using(target, async session => { expect(Object.fromEntries(Object.keys(expected).map(k => [k, session[k as keyof typeof session]]))).toEqual(expected) })
    })
  })
}
