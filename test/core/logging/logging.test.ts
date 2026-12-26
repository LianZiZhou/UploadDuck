import fs from 'node:fs/promises'
import path from 'node:path'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { BackendError } from '../../../src/core/errors.ts'
import { createFileLogger, createLogger, parseLogLevel, redactText } from '../../../src/core/logging/index.ts'

const root = path.resolve(`.tmp/session-services/logging-${process.pid}`)
let directory: string, run = 0
beforeEach(() => { directory = path.join(root, String(run++)) })
afterAll(() => fs.rm(root, { recursive: true, force: true }))

describe('createLogger', () => {
  it('filters by level, which can change at any time', () => {
    const lines: string[] = []
    const log = createLogger({ level: 'warn', write: l => lines.push(l) })
    log.info('no'); log.warn('yes'); log.level = 'debug'; log.debug('now')
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatch(/^\d{4}-\d\d-\d\dT\S+Z WARN  yes$/)
    expect(parseLogLevel(' DEBUG ')).toBe('debug')
    expect(parseLogLevel('verbose')).toBe('info')
  })
  it('masks secrets in data, errors and text', () => {
    const lines: string[] = []
    const log = createLogger({ level: 'debug', write: l => lines.push(l) })
    log.info('Open https://joe:hunter2@example.com/?access_token=hunter2&x=1', {
      password: 'hunter2', nested: { refreshToken: 'hunter2', Authorization: 'hunter2', list: ['Bearer hunter2hunter2'] },
      error: new BackendError('login-failure', 'client_secret=hunter2 rejected', { cause: new Error('{"id_token":"hunter2"}') }), key: '/bucket/file', count: 3n, data: Buffer.from('hunter2'),
    })
    log.debug('PASS hunter2\r\nnext')
    log.debug('-----BEGIN OPENSSH PRIVATE KEY-----\nhunter2\n-----END OPENSSH PRIVATE KEY----- end')
    expect(lines.join('\n')).not.toContain('hunter2')
    expect(lines).toHaveLength(3)
    expect(lines[0]).toContain('"code":"login-failure"')
    expect(lines[0]).toContain('/bucket/file')
    expect(lines[0]).toContain('x=1')
    expect(lines[2]).toContain(' end')
  })
  it.each([
    'ftp://joe:hun@ter2/x@example.com/a', 'GET /v1/a/b?temp_url_sig=hunter2&temp_url_expires=1', '{"SecretAccessKey":"hunter2","code_verifier":"hunter2"}',
    'body {\\"access_token\\":\\"hunter2\\"}', '<SecretAccessKey>hunter2</SecretAccessKey><SessionToken>hunter2</SessionToken>',
    'Authorization: AWS AKID:hunter2hunter2=', 'Authorization: SharedKey account:hunter2+hunter2=', 'client_assertion=hunter2', 'apikey=hunter2&api_key=hunter2',
    'x-auth-token: hunter2', 'Set-Cookie: session=hunter2; Path=/',
  ])('masks the secret in %s', text => { expect(redactText(text)).not.toMatch(/hun|ter2/) })
  it('does not let a server write control characters', () => {
    const lines: string[] = []
    createLogger({ write: l => lines.push(l) }).info('a\x1b[2Jb\x00c\r\nd\u2028e', { reason: '\x1b[2J' })
    expect(lines[0]).not.toMatch(/[\x00-\x1f\x7f\u2028]/)
  })
  it('survives cycles', () => {
    const lines: string[] = []
    const loop: Record<string, unknown> = {}
    loop.self = loop
    createLogger({ write: l => lines.push(l) }).info('x', loop)
    expect(lines).toHaveLength(1)
  })
  it('leaves ordinary text alone', () => {
    for (const text of ['GET /a?b=c&versionId=3', 'https://example.com:8080/x@y', 'Token expired']) expect(redactText(text)).toBe(text)
  })
})

describe('createFileLogger', () => {
  it('rotates by size and keeps a limited number of files', async () => {
    const log = createFileLogger({ directory, name: 'app', maxSize: 300, maxFiles: 2 })
    for (let i = 0; i < 20; i++) { log.info(`line ${i} ${'x'.repeat(60)}`); await log.flush() }
    await log.close()
    log.info('after close')
    expect((await fs.readdir(directory)).sort()).toEqual(['app.1.log', 'app.2.log', 'app.log'])
    const text = await fs.readFile(log.file, 'utf8')
    expect(text).toContain('line 19 ')
    expect(text).not.toContain('after close')
    expect(await fs.readFile(path.join(directory, 'app.1.log'), 'utf8')).toContain('line 17 ')
    for (const f of await fs.readdir(directory)) expect((await fs.stat(path.join(directory, f))).size).toBeLessThanOrEqual(300)
  })
  it('appends to an existing file and keeps the order of a burst', async () => {
    const first = createFileLogger({ directory })
    for (let i = 0; i < 500; i++) first.info(`n${i};`)
    await first.close()
    const second = createFileLogger({ directory })
    second.error('last')
    await second.close()
    const lines = (await fs.readFile(second.file, 'utf8')).trim().split('\n')
    expect(lines).toHaveLength(501)
    expect(lines[499]).toContain('n499;')
  })
  it('does not throw when the folder cannot be created', async () => {
    await fs.mkdir(root, { recursive: true })
    await fs.writeFile(directory, 'a file')
    const log = createFileLogger({ directory })
    log.error('lost')
    await expect(log.close()).resolves.toBeUndefined()
  })
})
