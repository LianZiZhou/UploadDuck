import { describe, expect, test } from 'vitest'
import { COMMANDS } from '../../../src/shared/commands.ts'
import { builtinDescriptors } from '../../../src/protocols/index.ts'
import { badgeNames, iconNames, iconUri, rasterIcon } from '../../../src/ui/icons/index.tsx'
import { embossed, PALETTE } from '../../../src/ui/icons/raster.ts'

const painted = (r: { px: string[] }) => r.px.filter(c => c !== '.').length

describe('icon set', () => {
  test('covers all commands and the names used by the windows', () => {
    const needed = [...COMMANDS.flatMap(c => c.icon ?? []), ...('folder folder-open file file-text file-doc file-pdf file-image file-audio file-video file-archive file-code file-web file-exe symlink volume bucket computer server bookmark lock unlock key certificate arrow-up arrow-down plus info warning error question app copy resume reload remove cleanup open show list-view outline-view action general browser editor bandwidth connection profiles oauth language update advanced cryptomator ok waiting stopped running protocol/generic').split(' ')]
    expect(needed.filter(n => !iconNames.includes(n))).toEqual([])
  })
  test('has a drawing for every built-in protocol', () => {
    expect(builtinDescriptors.map(d => `protocol/${d.icon ?? d.id}`).filter(n => !iconNames.includes(n))).toEqual([])
  })
  test.each([16, 20, 24, 32, 48, 64])('draws everything at %i px inside the grid', size => {
    for (const name of iconNames) {
      const r = rasterIcon(name, size)
      expect(r.px, name).toHaveLength(size * size)
      expect(painted(r) / size ** 2, name).toBeGreaterThan(0.12)
      expect(r.px.every(c => c === '.' || c in PALETTE), name).toBe(true)
    }
  })
  test('badges change the picture and leave most of it visible', () => {
    const plain = rasterIcon('folder', 16)
    for (const badge of badgeNames) {
      const r = rasterIcon('folder', 16, badge)
      const changed = r.px.filter((c, i) => c !== plain.px[i]).length
      expect(changed, badge).toBeGreaterThan(12)
      expect(changed, badge).toBeLessThan(110)
    }
  })
  test('unknown names fall back', () => {
    expect(iconUri('no-such-icon', 16)).toBe(iconUri('file', 16))
    expect(iconUri('protocol/none', 16)).toBe(iconUri('protocol/generic', 16))
    expect(iconUri('constructor', 16)).toBe(iconUri('file', 16))
    expect(iconUri('folder', 16, 'toString')).toBe(iconUri('folder', 16, 'alias'))
  })
  test('the data URI covers exactly the painted pixels', () => {
    for (const name of ['app', 'folder', 'protocol/sftp']) {
      const svg = decodeURIComponent(iconUri(name, 32).slice('data:image/svg+xml,'.length))
      const area = [...svg.matchAll(/M\d+ \d+h(\d+)v1/g)].reduce((n, m) => n + Number(m[1]), 0)
      expect(area).toBe(painted(rasterIcon(name, 32)))
    }
  })
  test('disabled icons are engraved in two colours', () => {
    expect(new Set(embossed(rasterIcon('delete', 16)).px)).toEqual(new Set([undefined, '#808080', '#ffffff']))
  })
})
