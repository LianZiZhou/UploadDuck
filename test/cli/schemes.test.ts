import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, it } from 'vitest'
import { parseTarget } from '../../src/cli/targets.ts'
import { createAppPaths, createPreferences } from '../../src/core/preferences/index.ts'
import { createProfileRegistry } from '../../src/core/profiles/index.ts'

/** Those that targets.test.ts does not mention. */
it('knows the remaining schemes of the documentation', async () => {
  mkdirSync(resolve('.tmp/parity'), { recursive: true })
  const support = mkdtempSync(resolve('.tmp/parity/schemes-'))
  try {
    const paths = createAppPaths({ support }), preferences = createPreferences(paths, { env: {} }), profiles = createProfileRegistry({ paths, preferences })
    await profiles.load()
    for (const [url, protocol, port, path] of [
      ['ftp://h.test/a', 'ftp', 21, '/a'], ['irods://h.test/zone/home', 'irods', 1247, '/zone/home'], ['files.com://h.test/a', 'filescom', 443, '/a'],
    ] as const) {
      const target = parseTarget(url, { profiles, preferences, bookmarks: [] })
      expect(target.host, url).toMatchObject({ protocol, hostname: 'h.test', port })
      expect(target.path, url).toBe(path)
    }
  } finally { rmSync(support, { recursive: true, force: true }) }
})
