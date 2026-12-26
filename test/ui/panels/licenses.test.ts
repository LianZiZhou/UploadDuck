import { expect, test } from 'vitest'
import licenses from '../../../src/ui/windows/about/licenses.json' with { type: 'json' }

// The list is written and compared with the shipped packages by scripts/licenses.mjs.
test('the About window has a licence text for every package', () => {
  expect(licenses.packages.map(p => p.name)).toEqual(expect.arrayContaining(['electron', 'react', 'ssh2']))
  for (const p of licenses.packages) {
    expect([p.version, p.license].every(Boolean), p.name).toBe(true)
    expect(licenses.texts[p.text]?.length, p.name).toBeGreaterThan(200)
  }
})
