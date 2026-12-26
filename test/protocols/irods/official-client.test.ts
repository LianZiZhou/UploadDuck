import { execFile, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import type { MockOptions } from './mock/server.ts'
import { MockIrods } from './mock/server.ts'

/**
 * The mock is only as good as its author's reading of the documentation. The official client, written by the makers of
 * iRODS, has to get along with it before it may judge our own session.
 */
const python = process.platform === 'win32' ? '.venv-test/Scripts/python.exe' : '.venv-test/bin/python'
const available = existsSync(python) && spawnSync(python, ['-c', 'import irods'], { stdio: 'ignore' }).status === 0
if (!available) console.warn('Skipping the test with the official iRODS client: python-irodsclient is not installed in .venv-test')

const certificate = 'test/protocols/irods/fixtures/cert.pem'
const tls = { cert: readFileSync(certificate, 'utf8'), key: readFileSync('test/protocols/irods/fixtures/key.pem', 'utf8') }

describe.skipIf(!available)('mock server with the official Python client', () => {
  let server: MockIrods | undefined
  afterEach(async () => { await server?.stop(); server = undefined })
  const run = async (options: MockOptions, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    server = await new MockIrods({ lenient: true, ...options }).start()
    const { stdout } = await promisify(execFile)(python, ['test/protocols/irods/official_client.py', JSON.stringify({ port: server.port, ...args })], { env: { ...process.env, PYTHONIOENCODING: 'utf-8' } })
    return JSON.parse(stdout.trim().split('\n').at(-1)!) as Record<string, unknown>
  }

  it.each(['5.0.2', '4.3.2', '4.2.11'])('completes the scenario with version %s', async version => {
    const result = await run({ version }, { scheme: 'native', password: 'secret' })
    const underscore = version.startsWith('4.2') ? ' ' : '_'
    expect(result).toMatchObject({
      version: version.split('.').map(Number), roundtrip: true, size: 1_280_000, owner: 'alice', range: true, mismatch: true, modified: 1_500_000_000,
      metadata: [['temperature', '20', 'C']], collection_metadata: [['kind', "it's & <odd>", null]],
      acl: [['alice', 'own', 'rodsuser'], ['bob', `read${underscore}object`, 'rodsuser']], collection_acl: [['alice', 'own'], ['bob', `modify${underscore}object`]],
      inheritance: true, collections: [expect.stringMatching(/\/z$/)], forbidden: true, missing: true, removed: true, wrong_password: true,
    })
    expect(result.checksum).toMatch(/^sha2:/)
    expect(result.chksum).toBe(result.checksum)
    expect(server!.violations).toEqual([])
    expect(server!.calls).toContain('REPLICA_CLOSE')
  }, 60_000)

  it.each([['4.3.2', 'pam_password'], ['4.2.11', 'pam']])('logs in with PAM over TLS on version %s', async (version, scheme) => {
    const result = await run({ version, tls, policy: 'CS_NEG_REQUIRE' }, { scheme, password: 'p;a=s\\s word', certificate, login_only: true })
    expect(result.home).toBe('/tempZone/home/alice')
    expect(server!.tokens.size).toBeGreaterThan(0)
    expect(server!.violations).toEqual([])
  }, 60_000)
})
