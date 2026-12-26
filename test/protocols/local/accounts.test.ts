import { describe, expect, it } from 'vitest'
import { Accounts } from '../../../src/protocols/local/accounts.ts'

describe('Accounts', () => {
  const setup = () => {
    const queries: string[] = []
    const accounts = new Accounts({
      file: async kind => kind === 'user' ? '# comment\nroot:x:0:0:root:/root:/bin/sh\ntoor:x:0:0::/root:/bin/sh\nme:x:1000:1000::/home/me:/bin/sh\n' : 'wheel:x:0:me\nstaff:x:20:\n',
      query: async (kind, key) => { queries.push(`${kind} ${key}`); return key === '5000' || key === 'ldap' ? 'ldap:*:5000:5000::/:/bin/sh\n' : '' },
    })
    return { accounts, queries }
  }
  it('translates ids from the system files', async () => {
    const { accounts, queries } = setup()
    expect(await accounts.name('user', 0)).toBe('root')
    expect(await accounts.name('group', 0)).toBe('wheel')
    expect(await accounts.id('user', 'me')).toBe(1000)
    expect(await accounts.id('group', '77')).toBe(77)
    expect(queries).toEqual([])
  })
  it('asks the directory service once for other ids', async () => {
    const { accounts, queries } = setup()
    for (let i = 0; i < 2; i++) { expect(await accounts.name('user', 5000)).toBe('ldap'); expect(await accounts.name('user', 4711)).toBe('4711') }
    expect(queries).toEqual(['user 5000', 'user 4711'])
    expect(await setup().accounts.id('user', 'ldap')).toBe(5000)
  })
  it('rejects unknown names and does not pass options to tools', async () => {
    const { accounts, queries } = setup()
    for (const name of ['nobody-here', '--help', '']) await expect(accounts.id('user', name)).rejects.toMatchObject({ code: 'invalid-argument' })
    expect(queries).toEqual(['user nobody-here'])
    await expect(accounts.id('user', 'nobody-here')).rejects.toThrow('There is no user named nobody-here')
    await expect(accounts.id('group', 'nobody-here')).rejects.toThrow('There is no group named nobody-here')
  })
})
