/** Building blocks shared by many drawings, on the 32 x 32 grid. */
import type { Ink, Pen } from './raster.ts'

/** Sheet of paper with a folded corner; `x`, `y` is the upper left corner. */
export function page(p: Pen, x = 5, y = 1, w = 21, h = 30): Pen {
  const fold = 7
  p.poly([[x, y], [x + w - fold, y], [x + w, y + fold], [x + w, y + h], [x, y + h]], 'w', 'k')
  p.poly([[x + w - fold, y], [x + w, y + fold], [x + w - fold, y + fold]], 's', 'k')
  p.rule(x + 1, y + h - 2, w - 2, 's')
  p.rule(x + w - 2, y + fold + 1, h - fold - 2, 's', true)
  return p
}
export function lines(p: Pen, x: number, y: number, widths: number[], ink: Ink = 'g', gap = 3): Pen {
  widths.forEach((w, i) => { if (w) p.rule(x, y + i * gap, w, ink) })
  return p
}
const FOLDER = ['.ggggg.........', 'gjjjjjg........', 'gjaaaaaggggggk.', 'gjjjjjjjjjjjjxk', ...Array<string>(7).fill('gjaaaaaaaaaaaxk'), 'gxxxxxxxxxxxxxk', 'kkkkkkkkkkkkkkk']
const FOLDER_OPEN = ['.ggggg..........', 'gjjjjjg.........', 'gjaaaaaggggggk..', 'gjjjjjjjjjjjxk..', 'gjagggggggggggkk', 'gjgjjjjjjjjjjjxk', 'gjgjaaaaaaaaaxk.', 'ggjaaaaaaaaaaxk.', 'ggjaaaaaaaaaxk..', 'gjaaaaaaaaaaxk..', 'gxxxxxxxxxxxk...', 'kkkkkkkkkkkkk...']
export function folder(p: Pen, x = 1, y = 5): Pen {
  if (p.tiny) return p.map(0, Math.floor(y / 2) * 2, FOLDER, 2)
  p.poly([[x, y + 3], [x + 2, y], [x + 11, y], [x + 13, y + 3], [x + 29, y + 3], [x + 29, y + 22], [x, y + 22]], 'a', 'k')
  p.rule(x + 1, y + 6, 27, 'j')
  p.rule(x + 1, y + 6, 14, 'j', true)
  p.rule(x + 2, y + 2, 9, 'j')
  p.rule(x + 1, y + 20, 27, 'x')
  p.rule(x + 27, y + 7, 14, 'x', true)
  p.rule(x + 2, y + 22, 28, 'g')
  return p
}
export function folderOpen(p: Pen, x = 1, y = 5): Pen {
  if (p.tiny) return p.map(0, Math.floor(y / 2) * 2, FOLDER_OPEN, 2)
  p.poly([[x, y + 3], [x + 2, y], [x + 10, y], [x + 12, y + 3], [x + 24, y + 3], [x + 24, y + 22], [x, y + 22]], 'x', 'k')
  p.poly([[x + 6, y + 9], [x + 30, y + 9], [x + 24, y + 22], [x, y + 22]], 'a', 'k')
  p.stroke(x + 7, y + 11, x + 28, y + 11, 'j')
  p.stroke(x + 6, y + 11, x + 2, y + 20, 'j')
  return p
}
export function globe(p: Pen, cx = 16, cy = 16, r = 13): Pen {
  p.oval(cx, cy, r, r, 'b', 'k')
  const s = r / 13
  const land = (points: [number, number][]) => p.poly(points.map(([x, y]) => [cx + x * s, cy + y * s]), 'h')
  land([[-9, -7], [-4, -11], [2, -11], [1, -7], [-3, -5], [-2, -1], [-6, 1], [-10, -2]])
  land([[-5, 2], [0, 3], [2, 6], [-1, 11], [-4, 10], [-6, 5]])
  land([[5, -8], [9, -7], [12, -1], [10, 5], [7, 7], [4, 3], [5, -1], [3, -4]])
  p.arc(cx, cy, r - 2.5 * s, 200, 250, 'c', 1.6 * s)
  return p
}
/** Desk drive box in the style of a classic device icon. */
export function drive(p: Pen, y = 14): Pen {
  p.poly([[5, y], [27, y], [31, y + 6], [1, y + 6]], 'l', 'k')
  p.box(1, y + 5, 30, 11, 's', 'k')
  p.rule(2, y + 6, 28, 'w')
  p.rule(2, y + 6, 9, 'w', true)
  p.rule(2, y + 14, 28, 'g')
  p.rule(5, y + 10, 14, 'k')
  p.rule(5, y + 11, 14, 'w')
  p.box(24, y + 9, 4, 2, 'h')
  return p
}
export function computer(p: Pen, x = 3, y = 2): Pen {
  p.box(x, y, 26, 19, 's', 'k')
  p.rule(x + 1, y + 1, 24, 'w').rule(x + 1, y + 1, 17, 'w', true)
  p.box(x + 3, y + 3, 20, 13, 't', 'k')
  p.rule(x + 5, y + 5, 6, 'c')
  p.box(x + 9, y + 19, 8, 3, 'g', 'k')
  p.box(x - 1, y + 21, 28, 7, 's', 'k')
  p.rule(x, y + 22, 26, 'w')
  p.rule(x + 3, y + 25, 8, 'g')
  p.box(x + 20, y + 24, 4, 2, 'h')
  return p
}
export function server(p: Pen, x = 7, y = 1): Pen {
  p.poly([[x + 14, y + 2], [x + 18, y], [x + 18, y + 27], [x + 14, y + 30]], 'g', 'k')
  p.poly([[x, y + 2], [x + 4, y], [x + 18, y], [x + 14, y + 2]], 'w', 'k')
  p.box(x, y + 2, 15, 28, 's', 'k')
  p.rule(x + 1, y + 3, 13, 'w').rule(x + 1, y + 3, 26, 'w', true)
  for (const r of [5, 10]) p.box(x + 3, y + r, 9, 4, 'l', 'g').rule(x + 4, y + r + 2, 7, 'k')
  p.box(x + 3, y + 16, 2, 2, 'h').box(x + 6, y + 16, 2, 2, 'y')
  lines(p, x + 3, y + 21, [9, 9, 9], 'g', 2)
  return p
}
/** Block arrow; the tip points to `dir` and the arrow fills a box of `w` x `h` at (x, y). */
export function arrow(p: Pen, dir: 'up' | 'down' | 'left' | 'right', x: number, y: number, w: number, h: number, ink: Ink, edge: Ink = 'k'): Pen {
  const vertical = dir === 'up' || dir === 'down'
  const [len, wide] = vertical ? [h, w] : [w, h]
  const head = Math.min(len * 0.55, wide / 2 + 1)
  const shaft = wide * 0.24
  const shape: [number, number][] = [[0, wide / 2], [head, 0], [head, wide / 2 - shaft], [len, wide / 2 - shaft], [len, wide / 2 + shaft], [head, wide / 2 + shaft], [head, wide]]
  p.poly(shape.map(([a, b]) => dir === 'up' ? [x + b, y + a] : dir === 'down' ? [x + b, y + h - a] : dir === 'left' ? [x + a, y + b] : [x + w - a, y + b]), ink, edge)
  return p
}
export function lens(p: Pen, x = 3, y = 3): Pen {
  p.stroke(x + 15, y + 15, x + 23, y + 23, 'k', 6).stroke(x + 15.5, y + 15.5, x + 22.5, y + 22.5, 'o', 3)
  p.oval(x + 9, y + 9, 9.500, 9.500, 'k').oval(x + 9, y + 9, 7.500, 7.500, 'i')
  p.arc(x + 9, y + 9, 5, 190, 260, 'w', 1.800)
  return p
}
export function pencil(p: Pen, x = 0, y = 0): Pen {
  p.poly([[x + 21, y], [x + 27, y + 6], [x + 10, y + 23], [x + 2, y + 26], [x + 4, y + 17]], 'y', 'k')
  p.poly([[x + 21, y], [x + 27, y + 6], [x + 24.5, y + 8.500], [x + 18.500, y + 2.500]], 'r', 'k')
  p.stroke(x + 17, y + 6, x + 6, y + 17, 'j')
  p.poly([[x + 4, y + 17], [x + 10, y + 23], [x + 2, y + 26]], 'j', 'k')
  p.poly([[x + 2.500, y + 23], [x + 5, y + 25], [x + 2, y + 26]], 'k')
  return p
}
export function gear(p: Pen, cx: number, cy: number, r: number, ink: Ink = 's'): Pen {
  const points = Array.from({ length: 32 }, (_, i): [number, number] => { const a = (i + 0.5) * Math.PI / 16; const d = i % 4 < 2 ? r : r * 0.76; return [cx + d * Math.cos(a), cy + d * Math.sin(a)] })
  p.poly(points, ink, 'k')
  p.oval(cx, cy, r * 0.32, r * 0.32, 'w', 'k')
  return p
}
/** Overlapping red cross strokes. */
export function cross(p: Pen, x: number, y: number, s: number, ink: Ink = 'r', edge: Ink = 'm', width = 4.500): Pen {
  p.stroke(x, y, x + s, y + s, edge, width + 1.500).stroke(x + s, y, x, y + s, edge, width + 1.500)
  p.stroke(x, y, x + s, y + s, ink, width - 0.800).stroke(x + s, y, x, y + s, ink, width - 0.800)
  return p
}
export function plus(p: Pen, x: number, y: number, s: number, ink: Ink = 'h', edge: Ink = 'k'): Pen {
  const a = s * 0.33
  p.poly([[x + a, y], [x + s - a, y], [x + s - a, y + a], [x + s, y + a], [x + s, y + s - a], [x + s - a, y + s - a], [x + s - a, y + s], [x + a, y + s], [x + a, y + s - a], [x, y + s - a], [x, y + a], [x + a, y + a]], ink, edge)
  return p
}
/** A spark in the upper right corner marks everything new. */
export function sparkle(p: Pen, x = 25, y = 7): Pen {
  p.stroke(x - 6, y, x + 6, y, 'k', 3).stroke(x, y - 6, x, y + 6, 'k', 3)
  p.poly([[x, y - 6], [x + 1.600, y - 1.600], [x + 6, y], [x + 1.600, y + 1.600], [x, y + 6], [x - 1.600, y + 1.600], [x - 6, y], [x - 1.600, y - 1.600]], 'y')
  p.stroke(x - 3.500, y - 3.500, x + 3.500, y + 3.500, 'y').stroke(x + 3.500, y - 3.500, x - 3.500, y + 3.500, 'y')
  return p
}
/** The padlock in the lower right corner of a 16 pixel icon. */
export const smallPadlock = (p: Pen, body: Ink = 'a'): Pen => p.map(18, 14, ['..kkk..', '.kwwwk.', '.kw.wk.', 'kkkkkkk', 'k#####k', 'k##k##k', 'k##k##k', 'k#####k', 'kkkkkkk'].map(r => r.replaceAll('#', body)), 2)
export function padlock(p: Pen, x: number, y: number, open = false, body: Ink = 'a'): Pen {
  p.arc(x + (open ? 14 : 8), y + 7, 5, 180, 360, 'k', 4).arc(x + (open ? 14 : 8), y + 7, 5, 180, 360, 's', 1.800)
  for (const at of open ? [9] : [3, 13]) p.box(x + at - 2, y + 6.500, 4, 6, 's', 'k')
  if (open) p.box(x + 17, y + 6.500, 4, 3, 's', 'k')
  p.box(x, y + 11, 16, 12, body, 'k')
  p.rule(x + 1, y + 12, 14, 'j').rule(x + 1, y + 12, 10, 'j', true).rule(x + 1, y + 21, 14, 'x')
  p.box(x + 7, y + 14.500, 2.500, 5, 'k')
  return p
}
export function key(p: Pen, x = 0, y = 0): Pen {
  p.stroke(x + 13, y + 13, x + 28, y + 28, 'k', 6)
  p.stroke(x + 24, y + 24, x + 28, y + 20, 'k', 5).stroke(x + 19, y + 19, x + 23, y + 15, 'k', 5)
  p.oval(x + 9, y + 9, 8.500, 8.500, 'k').oval(x + 9, y + 9, 7, 7, 'a').oval(x + 7, y + 7, 2.700, 2.700, 'w', 'k')
  p.stroke(x + 13, y + 13, x + 28, y + 28, 'a', 3).stroke(x + 24, y + 24, x + 28, y + 20, 'a', 2.200).stroke(x + 19, y + 19, x + 23, y + 15, 'a', 2.200)
  p.arc(x + 9, y + 9, 5.500, 130, 200, 'j', 1.500)
  return p
}
export function bookmark(p: Pen, x = 5, y = 2): Pen {
  p.box(x, y, 22, 27, 'm', 'k')
  p.box(x + 3, y, 19, 24, 'r', 'k')
  p.box(x + 4, y + 24, 17, 2, 'w')
  p.rule(x + 4, y + 1, 22, 'f', true)
  p.poly([[x + 12, y], [x + 18, y], [x + 18, y + 14], [x + 15, y + 11], [x + 12, y + 14]], 'y', 'k')
  return p
}
export function balloon(p: Pen, ink: Ink = 'w'): Pen {
  p.oval(16, 14, 14, 13, ink, 'k')
  p.poly([[13, 24], [22, 24], [21, 31]], ink, 'k')
  p.box(14, 23, 6, 3, ink)
  return p
}

/** 3 x 5 pixel capitals and digits, only those in use. */
const FONT: Record<string, string> = {
  '2': '##./..#/.#./#../###', '3': '##./..#/.#./..#/##.', A: '.#./#.#/###/#.#/#.#', B: '##./#.#/##./#.#/##.',
  C: '.##/#../#../#../.##', D: '##./#.#/#.#/#.#/##.', F: '###/#../##./#../#..', G: '.##/#../#.#/#.#/.##',
  H: '#.#/#.#/###/#.#/#.#', I: '###/.#./.#./.#./###', L: '#../#../#../#../###', M: '#.#/###/###/#.#/#.#',
  N: '##./#.#/#.#/#.#/#.#', O: '###/#.#/#.#/#.#/###', P: '##./#.#/##./#../#..', R: '##./#.#/##./#.#/#.#',
  S: '.##/#../.#./..#/##.', T: '###/.#./.#./.#./.#.', V: '#.#/#.#/#.#/#.#/.#.', X: '#.#/#.#/.#./#.#/#.#',
  Z: '###/..#/.#./#../###',
}
export function write(p: Pen, text: string, x: number, y: number, ink: Ink, cell = 2): Pen {
  ;[...text].forEach((c, i) => p.map(x + i * 4 * cell, y, FONT[c]!.replaceAll('#', ink).split('/'), cell))
  return p
}
