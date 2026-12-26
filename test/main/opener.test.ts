import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterAll, expect, test } from 'vitest'
import { createOpener } from '../../src/main/opener.ts'
import type { OpenerOptions } from '../../src/main/opener.ts'
import { argumentTargets, urlTarget } from '../../src/main/targets.ts'

mkdirSync('.tmp/parity', { recursive: true })
const dir = mkdtempSync(resolve('.tmp/parity/opener-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

function setup() {
  const calls: unknown[][] = [], opened: unknown[][] = [], errors: unknown[] = []
  const answers: Record<string, unknown> = { 'profiles.install': { id: 's3', vendor: 'corp' }, 'host.create': { uuid: 'new', protocol: 's3', vendor: 'corp', hostname: '', port: 443 } }
  const opener = createOpener({
    engine: { call: async (...args: unknown[]) => { calls.push(args); return answers[args[0] as string] } } as unknown as OpenerOptions['engine'],
    windows: { list: () => [], open: (...args: unknown[]) => { opened.push(args) } } as unknown as OpenerOptions['windows'],
    log: { debug() {}, info() {}, warn() {}, error() {} }, onError: e => { errors.push(e) },
  })
  return { opener, calls, opened, errors }
}

test('a connection profile is installed and a new bookmark for it is shown', async () => {
  const path = join(dir, 'Corp.cyberduckprofile')
  writeFileSync(path, '')
  const { opener, calls, opened, errors } = setup()
  await opener.open(argumentTargets([path], dir, new Set()))
  expect(errors).toEqual([])
  expect(calls).toEqual([['profiles.install', path], ['host.create', 's3', 'corp']])
  expect(opened).toEqual([['bookmark', { host: expect.objectContaining({ uuid: 'new' }) }]])
})

test('the reverse notation of a Google client id leads to the login that waits for it', async () => {
  const scheme = 'com.googleusercontent.apps.123-abc', url = `${scheme}:oauth?code=1&state=2`
  expect(urlTarget(url, new Set([scheme]))).toEqual({ kind: 'oauth', url })
  const { opener, calls } = setup()
  await opener.open([urlTarget(url, new Set([scheme]))])
  expect(calls).toEqual([['oauth.callback', url]])
})
