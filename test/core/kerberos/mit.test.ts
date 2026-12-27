import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { systemEnvironment } from '../../../src/core/kerberos/environment.ts'
import { ticketStatus } from '../../../src/core/kerberos/index.ts'
import type { KerberosOptions } from '../../../src/core/kerberos/index.ts'
import { findPrograms } from '../../../src/core/kerberos/mit.ts'
import { cacheFile, newKey } from './kdc.ts'
import type { CacheEntry } from './kdc.ts'
import { buildMitPrograms, canBuild } from './mit-programs.ts'
import type { MitPrograms } from './mit-programs.ts'
import { temporaryFolder } from './peer.ts'

const entry = (user = 'duck', o: Partial<CacheEntry> = {}): CacheEntry => ({
  client: { type: 1, realm: 'QUACK.TEST', name: [user] }, server: { type: 2, realm: 'QUACK.TEST', name: ['krbtgt', 'QUACK.TEST'] }, key: newKey(18), endTime: Math.floor(Date.now() / 1000) + 3600, ticket: Buffer.from('ticket'), ...o,
})

it('ignores the programs of MIT Kerberos for Windows on other systems', async () => {
  for (const platform of ['linux', 'darwin'] as const) expect(await findPrograms({ directory: 'C:\\', find: true }, { ...systemEnvironment(), platform })).toBeUndefined()
})

describe.skipIf(!canBuild)('tickets in the memory of MIT Kerberos for Windows', { timeout: 30_000 }, () => {
  const folder = temporaryFolder()
  const temporary = join(folder, 'temp')
  let programs: MitPrograms
  let logins = 0
  /** Another name of the default cache each time, so that nothing is remembered from the test before. */
  const options = (o: { variables?: Record<string, string>; mit?: Partial<KerberosOptions['mit']>; signal?: AbortSignal } = {}): KerberosOptions => ({
    mit: { directory: programs.folder, find: true, ...o.mit }, ...(o.signal && { signal: o.signal }),
    environment: { temporary, username: 'tester', variables: { SystemRoot: process.env.SystemRoot, KRB5_CONFIG: join(folder, 'none'), USERPROFILE: folder, KRB5CCNAME: `API:${logins++}`, ...o.variables } },
  })
  const status = (o: KerberosOptions) => ticketStatus('host@files.quack.test', o)
  const usable = { usable: true, user: 'duck@QUACK.TEST' }

  beforeAll(() => {
    mkdirSync(temporary)
    programs = buildMitPrograms(join(folder, 'Kerberos with spaces'))
  })
  beforeEach(() => {
    programs.mode()
    programs.set(entry())
    programs.calls()
  })
  afterAll(() => rm(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }))

  it('copies the login ticket to a private file and deletes it', async () => {
    expect(await status(options({ variables: { KRB5CCNAME: '' } }))).toEqual(usable)
    const [klist, kcpytkt, ...more] = programs.calls()
    expect(more).toEqual([])
    expect(klist).toEqual(['klist', programs.folder, ''])
    expect(kcpytkt).toEqual(['kcpytkt', programs.folder, expect.any(String), '-c', 'API:Initial default ccache', expect.stringContaining(`FILE:${temporary}`), 'krbtgt/QUACK.TEST@QUACK.TEST'])
    // Nothing inherited, and full access for one account only. `LA` is the first administrator, as whom GitHub runs tests.
    expect(kcpytkt![2]).toMatch(/^D:P(AI)?\(A;OICI;FA;;;(S-1-5-21-[\d-]+|LA)\)$/)
    expect(readdirSync(temporary)).toEqual([])
  })
  it('asks once for logins at the same time or shortly after each other, but again for a new ticket', async () => {
    const o = options()
    expect(await Promise.all(Array.from({ length: 5 }, () => status(o)))).toEqual(Array(5).fill(usable))
    expect(await status(o)).toEqual(usable)
    expect(programs.calls()).toHaveLength(2)
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 11_000 })
    try {
      programs.set(entry('goose'))
      expect((await status(o)).user).toBe('goose@QUACK.TEST')
    } finally { vi.useRealTimers() }
    // That there is no ticket is not remembered.
    programs.set()
    const other = options()
    expect((await status(other)).usable).toBe(false)
    programs.set(entry())
    expect(await status(other)).toEqual(usable)
  })
  it('names the selected cache', async () => {
    expect(await status(options({ variables: { KRB5CCNAME: 'API:my cache' } }))).toEqual(usable)
    expect(programs.calls()[0]!.slice(3)).toEqual(['-c', 'API:my cache'])
    expect(await status({ ...options(), cache: 'MSLSA:' })).toEqual(usable)
    expect(programs.calls()[0]!.slice(3)).toEqual(['-c', 'MSLSA:'])
  })
  it('understands quoted names', async () => {
    programs.set(entry('duck', { client: { type: 1, realm: 'QUACK.TEST', name: ['a/b@c', 'admin', 'é'] } }))
    const listing = 'Ticket cache: API:x\nDefault principal: a\\/b\\@c/admin/é@QUACK.TEST\n'
    writeFileSync(join(programs.folder, 'listing'), listing)
    expect(await status(options())).toEqual({ usable: true, user: 'a/b@c/admin/é@QUACK.TEST' })
  })
  it('prefers files that the user has selected', async () => {
    writeFileSync(join(folder, 'file'), cacheFile(entry('goose').client, [entry('goose')]))
    expect((await status({ ...options(), cache: join(folder, 'file') })).user).toBe('goose@QUACK.TEST')
    expect((await status(options({ variables: { KRB5CCNAME: join(folder, 'file') } }))).user).toBe('goose@QUACK.TEST')
    expect(programs.calls()).toEqual([])
  })
  it('takes the default file when MIT Kerberos has no ticket', async () => {
    programs.set()
    writeFileSync(join(folder, 'krb5cc_tester'), cacheFile(entry('goose').client, [entry('goose')]))
    expect((await status(options({ variables: { KRB5CCNAME: '' } }))).user).toBe('goose@QUACK.TEST')
    await rm(join(folder, 'krb5cc_tester'))
  })

  it.each(['klist fails', 'kcpytkt fails'])('goes on without a ticket when %s', async mode => {
    programs.mode(mode)
    expect(await status(options())).toEqual({ usable: false, reason: expect.stringContaining('is not supported') as string })
    expect(readdirSync(temporary)).toEqual([])
  })
  it('does not wait for a process that klist leaves behind', async () => {
    programs.mode('klist leaves a server')
    const before = Date.now()
    expect(await status(options())).toEqual(usable)
    expect(Date.now() - before).toBeLessThan(4000)
  })
  it.each(['klist', 'kcpytkt'])('ends %s when the login is cancelled, and deletes the file', async program => {
    programs.mode(`${program} hangs`)
    const abort = new AbortController()
    const before = Date.now()
    const pending = status(options({ signal: abort.signal }))
    await vi.waitFor(() => expect(readdirSync(programs.folder)).toContain('calls'), { timeout: 5000 })
    if (program === 'kcpytkt') await vi.waitFor(() => expect(readdirSync(temporary)).toHaveLength(1), { timeout: 5000 })
    abort.abort()
    expect((await pending).usable).toBe(false)
    expect(Date.now() - before).toBeLessThan(6000)
    await vi.waitFor(() => expect(readdirSync(temporary)).toEqual([]), { timeout: 5000 })
  })
  it('ends a program that takes too long', async () => {
    programs.mode('kcpytkt hangs')
    const before = Date.now()
    expect((await status(options())).usable).toBe(false)
    expect(Date.now() - before).toBeGreaterThan(9000)
    expect(readdirSync(temporary)).toEqual([])
  })

  it('finds the programs in Program Files only when wanted, and never by a relative path', async () => {
    const files = join(folder, 'Program Files')
    const installed = join(files, 'MIT', 'Kerberos', 'bin')
    const environment = (variables: Record<string, string>) => ({ ...systemEnvironment(), platform: 'win32' as const, variables })
    const all = { ProgramW6432: join(folder, 'missing'), ProgramFiles: join(folder, 'missing'), 'ProgramFiles(x86)': files }
    expect(await findPrograms({ find: true }, environment(all))).toBeUndefined()
    mkdirSync(installed, { recursive: true })
    writeFileSync(join(installed, 'klist.exe'), '')
    // One of them is not enough.
    expect(await findPrograms({ find: true }, environment(all))).toBeUndefined()
    writeFileSync(join(installed, 'kcpytkt.exe'), '')
    expect(await findPrograms({ find: true }, environment(all))).toBe(installed)
    expect(await findPrograms({ find: false }, environment(all))).toBeUndefined()
    // A selected folder is the only one.
    expect(await findPrograms({ directory: join(folder, 'missing'), find: true }, environment(all))).toBeUndefined()
    const drive = process.cwd().slice(0, 2)
    const relative = installed.slice(process.cwd().length + 1)
    for (const directory of [relative, `.\\${relative}`, installed.slice(2), `${drive}${relative}`]) expect(await findPrograms({ directory, find: true }, environment(all))).toBeUndefined()
  })
  it('starts nothing unless asked to', async () => {
    expect((await status({ ...options(), mit: undefined } as unknown as KerberosOptions)).usable).toBe(false)
    expect((await status(options({ mit: { directory: join(folder, 'missing') } }))).usable).toBe(false)
    expect(programs.calls()).toEqual([])
  })
})
