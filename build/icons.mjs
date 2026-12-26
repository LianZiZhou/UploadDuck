// Writes the icons of the application, its files and the task bar badges in every format that is needed: node build/icons.mjs
// The duck is the one of the user interface (src/ui/icons), so that captions, task bar and installers show the same.
import { build } from 'esbuild'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'

const root = join(import.meta.dirname, '..')
const COLOURS = { black: '#000000', white: '#ffffff', silver: '#c0c0c0', grey: '#808080', olive: '#c08000', teal: '#008080', red: '#ff0000' }

const { outputFiles } = await build({
  stdin: { contents: "export { rasterIcon } from './src/ui/icons/index.tsx'; export { PALETTE } from './src/ui/icons/raster.ts'", resolveDir: root },
  bundle: true, write: false, format: 'esm', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'error',
})
const { rasterIcon, PALETTE } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`)

// ---- drawing. A picture is { size, pixels: colour or undefined }; shapes use a 32 x 32 grid.
const ellipse = (cx, cy, rx, ry) => (x, y) => ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1
const polygon = (...p) => (x, y) => {
  let inside = false
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    const [xi, yi] = p[i], [xj, yj] = p[j]
    if (yi > y !== yj > y && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside
  }
  return inside
}
function draw(size, shapes) {
  const pixels = Array.from({ length: size * size }, (_, i) => {
    const x = (i % size + 0.5) * 32 / size, y = (Math.floor(i / size) + 0.5) * 32 / size
    return COLOURS[shapes.findLast(([, covers]) => covers(x, y))?.[0]]
  })
  return { size, pixels }
}
/** Black contour around everything, one pixel wide at every size. */
function outline({ size, pixels }) {
  const at = (x, y) => x >= 0 && y >= 0 && x < size && y < size ? pixels[y * size + x] : undefined
  return { size, pixels: pixels.map((c, i) => {
    const x = i % size, y = Math.floor(i / size)
    return c ?? (at(x - 1, y) || at(x + 1, y) || at(x, y - 1) || at(x, y + 1) ? COLOURS.black : undefined)
  }) }
}
/** Pixel art is enlarged by whole pixels only. */
function enlarge({ size, pixels }, factor) {
  const big = size * factor
  return { size: big, pixels: Array.from({ length: big * big }, (_, i) => pixels[Math.floor(Math.floor(i / big) / factor) * size + Math.floor(i % big / factor)]) }
}

function duck(size) {
  if (size > 48) return enlarge(duck(32), size / 32)
  return { size, pixels: rasterIcon('app', size).px.map(letter => PALETTE[letter]) }
}
/** Puts a smaller picture on a larger one. */
function place(large, small, left, top) {
  const pixels = [...large.pixels]
  small.pixels.forEach((c, i) => { if (c) pixels[(top + Math.floor(i / small.size)) * large.size + left + i % small.size] = c })
  return { size: large.size, pixels }
}

/** Sheet of paper with a small emblem of half the size, for bookmark and profile files. */
function sheet(size, emblem) {
  if (size > 48) return enlarge(sheet(32, emblem), size / 32)
  const paper = outline(draw(size, [['white', polygon([5, 1], [20, 1], [27, 8], [27, 31], [5, 31])], ['silver', polygon([20, 1], [27, 8], [20, 8])]]))
  return place(paper, emblem(size / 2), Math.round(size / 4), Math.round(size * 0.42))
}
/** Emblem of connection profiles. */
const PLUG = [
  ['grey', polygon([4, 12], [18, 12], [18, 24], [4, 24])], ['silver', polygon([5, 13], [17, 13], [17, 16], [5, 16])],
  ['olive', polygon([18, 14], [26, 14], [26, 16.5], [18, 16.5])], ['olive', polygon([18, 19.5], [26, 19.5], [26, 22], [18, 22])], ['teal', polygon([-2, 16.5], [4, 16.5], [4, 19.5], [-2, 19.5])],
]

/** 3 x 5 pixel digits, one octal number per row. */
const DIGITS = ['75557', '26227', '71747', '71717', '55711', '74717', '74757', '71111', '75757', '75717']
/** Number for the task bar button, `9+` for more than nine. */
function badge(n) {
  const p = outline(draw(16, [['red', ellipse(16, 16, 13.5, 13.5)]]))
  const glyph = (rows, left) => [...rows].forEach((bits, y) => { for (let x = 0; x < 3; x++) if (Number(bits) & 4 >> x) p.pixels[(5 + y) * p.size + left + x] = COLOURS.white })
  if (n > 9) { glyph(DIGITS[9], 4); glyph('02720', 8) } else glyph(DIGITS[n], 6)
  return p
}

// ---- file formats
function rgba({ pixels }) {
  const data = Buffer.alloc(pixels.length * 4)
  pixels.forEach((c, i) => { if (c) data.writeUInt32BE(parseInt(c.slice(1), 16) * 256 + 255, i * 4) })
  return data
}
function png(picture) {
  const { size } = picture, data = rgba(picture)
  const chunk = (type, body) => {
    const typed = Buffer.concat([Buffer.from(type), body])
    const head = Buffer.alloc(4), tail = Buffer.alloc(4)
    head.writeUInt32BE(body.length)
    tail.writeUInt32BE(crc32(typed))
    return Buffer.concat([head, typed, tail])
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(size, 0)
  header.writeUInt32BE(size, 4)
  header.set([8, 6, 0, 0, 0], 8)
  const rows = Buffer.concat(Array.from({ length: size }, (_, y) => Buffer.concat([Buffer.alloc(1), data.subarray(y * size * 4, (y + 1) * size * 4)])))
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(rows, { level: 9 })), chunk('IEND', Buffer.alloc(0))])
}
/** 32 bit bitmap as stored in .ico files: bottom-up BGRA followed by a one bit mask. */
function bitmap(picture) {
  const { size } = picture, data = rgba(picture)
  const header = Buffer.alloc(40)
  header.writeUInt32LE(40, 0)
  header.writeInt32LE(size, 4)
  header.writeInt32LE(size * 2, 8)
  header.writeUInt16LE(1, 12)
  header.writeUInt16LE(32, 14)
  const stride = Math.ceil(size / 32) * 4
  const colours = Buffer.alloc(size * size * 4), mask = Buffer.alloc(stride * size)
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const from = ((size - 1 - y) * size + x) * 4
    colours.set([data[from + 2], data[from + 1], data[from], data[from + 3]], (y * size + x) * 4)
    if (!data[from + 3]) mask[y * stride + (x >> 3)] |= 128 >> (x & 7)
  }
  return Buffer.concat([header, colours, mask])
}
function ico(render) {
  const images = [16, 24, 32, 48, 256].map(size => ({ size, data: size > 48 ? png(render(size)) : bitmap(render(size)) }))
  const head = Buffer.alloc(6 + images.length * 16)
  head.writeUInt16LE(1, 2)
  head.writeUInt16LE(images.length, 4)
  let offset = head.length
  images.forEach(({ size, data }, i) => {
    const e = 6 + i * 16
    head[e] = head[e + 1] = size % 256
    head.writeUInt16LE(1, e + 4)
    head.writeUInt16LE(32, e + 6)
    head.writeUInt32LE(data.length, e + 8)
    head.writeUInt32LE(offset, e + 12)
    offset += data.length
  })
  return Buffer.concat([head, ...images.map(i => i.data)])
}
function icns(render) {
  const types = { icp4: 16, icp5: 32, ic11: 32, ic12: 64, ic07: 128, ic13: 256, ic08: 256, ic14: 512, ic09: 512, ic10: 1024 }
  const entry = (type, body) => { const head = Buffer.alloc(8); head.write(type); head.writeUInt32BE(body.length + 8, 4); return Buffer.concat([head, body]) }
  return entry('icns', Buffer.concat(Object.entries(types).map(([type, size]) => entry(type, png(render(size))))))
}

const save = async (path, data) => { await mkdir(join(root, path, '..'), { recursive: true }); await writeFile(join(root, path), data) }
const bookmark = size => sheet(size, duck), profile = size => sheet(size, s => outline(draw(s, PLUG)))
await save('build/icon.ico', ico(duck))
await save('build/icon.icns', icns(duck))
for (const size of [16, 24, 32, 48, 64, 128, 256, 512]) await save(`build/icons/${size}x${size}.png`, png(duck(size)))
await save('build/bookmark.ico', ico(bookmark))
await save('build/bookmark.icns', icns(bookmark))
await save('build/profile.ico', ico(profile))
await save('build/profile.icns', icns(profile))
await save('resources/icons/icon.ico', ico(duck))
for (const size of [32, 256]) await save(`resources/icons/${size}x${size}.png`, png(duck(size)))
for (let n = 1; n <= 10; n++) await save(`resources/badges/${n}.png`, png(badge(n)))
