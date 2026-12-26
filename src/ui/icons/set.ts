/** The icon set. Every drawing works at any size; those that need it have a hand-set version for 16 pixels. */
import { arrow, balloon, bookmark, computer, cross, drive, folder, folderOpen, gear, globe, key, lens, lines, padlock, page, pencil, plus, server, smallPadlock, sparkle, write } from './parts.ts'
import { PROTOCOLS } from './protocols.ts'
import type { Ink, Pen } from './raster.ts'

type Drawing = (p: Pen) => void

const windowBox = (p: Pen, x = 1, y = 4, w = 28, h = 24): Pen => {
  p.box(x, y, w, h, 'w', 'k')
  p.box(x + 1, y + 1, w - 2, 5, 'n')
  p.box(x + w - 6, y + 2, 3, 3, 's')
  return p
}
const music: Drawing = p => { p.box(13, 12, 2, 13, 'n').box(20, 10, 2, 13, 'n'); p.poly([[13, 12], [22, 9.500], [22, 13], [13, 15.500]], 'n'); p.oval(12, 25, 3.200, 2.500, 'n').oval(19, 23, 3.200, 2.500, 'n') }
const zipper = (p: Pen, x: number, y: number, n: number) => { for (let i = 0; i < n; i++) p.box(x + (i % 2 ? 2 : 0), y + i * 2, 2, 2, i % 2 ? 'd' : 'g') }
const box: Drawing = p => {
  p.poly([[2, 10], [16, 4], [30, 10], [16, 16]], 'j', 'k')
  p.poly([[2, 10], [16, 16], [16, 30], [2, 24]], 'a', 'k')
  p.poly([[30, 10], [16, 16], [16, 30], [30, 24]], 'x', 'k')
  p.poly([[8, 7.500], [22, 13.500], [22, 19], [18, 20.500], [18, 15.500], [5, 9]], 'q')
}
const bucket: Drawing = p => {
  p.arc(16, 11, 11, 180, 360, 'g', 2)
  p.poly([[4, 10], [28, 10], [25, 28], [7, 28]], 's', 'k')
  p.oval(16, 28, 9, 2.500, 's', 'k').box(8, 25, 16, 3, 's')
  p.oval(16, 10, 12.500, 3.500, 'g', 'k')
  p.oval(16, 11, 9.500, 2, 'u')
  p.stroke(8, 15, 9.500, 26, 'w', 2).stroke(23, 15, 22, 26, 'g', 2)
}
const printer: Drawing = p => {
  p.box(8, 2, 16, 12, 'w', 'k')
  lines(p, 11, 5, [10, 8, 10])
  p.poly([[5, 12], [27, 12], [30, 16], [2, 16]], 'l', 'k')
  p.box(2, 15, 28, 11, 's', 'k').rule(3, 16, 26, 'w').rule(5, 21, 22, 'k').box(24, 18, 3, 2, 'h')
  p.box(7, 23, 18, 7, 'w', 'k').rule(10, 26, 12, 'g')
}
const monitorWave: Drawing = p => {
  p.box(1, 3, 30, 25, 's', 'k').rule(2, 4, 28, 'w').rule(2, 4, 23, 'w', true)
  p.box(4, 6, 24, 17, 'k')
  for (const x of [9, 15, 21]) p.rule(x, 7, 15, 'e', true)
  for (const y of [11, 16]) p.rule(5, y, 22, 'e')
  const wave = [[5, 18], [9, 18], [12, 9], [15, 20], [18, 13], [21, 16], [27, 10]] as const
  wave.slice(1).forEach(([x, y], i) => p.stroke(wave[i]![0], wave[i]![1], x, y, 'h', 1.600))
}
const clock = (p: Pen, cx = 16, cy = 16, r = 13) => {
  if (p.tiny) { p.map(Math.floor((cx - 9) / 2) * 2, Math.floor((cy - 9) / 2) * 2, ['..kkkkk..', '.kwwwwwk.', 'kwwwkwwwk', 'kwwwkwwwk', 'kwwwkkkwk', 'kwwwwwwwk', 'kwwwwwwwk', '.kwwwwwk.', '..kkkkk..'], 2); return }
  p.oval(cx, cy, r, r, 'g', 'k').oval(cx, cy, r - 2, r - 2, 'w', 'k')
  for (const [x, y] of [[0, -1], [1, 0], [0, 1], [-1, 0]] as const) p.box(cx + x * (r - 4.500) - 0.500, cy + y * (r - 4.500) - 0.500, 1.500, 1.500, 'k')
  p.stroke(cx, cy, cx, cy - r * 0.55, 'k', 1.800).stroke(cx, cy, cx + r * 0.4, cy + r * 0.2, 'r', 1.800)
}
const swirl = (p: Pen, ink: Ink) => {
  p.arc(16, 16, 10, 200, 340, 'k', 7).arc(16, 16, 10, 20, 160, 'k', 7)
  p.poly([[31, 5], [31, 18], [18, 18]], ink, 'k').poly([[1, 27], [1, 14], [14, 14]], ink, 'k')
  p.arc(16, 16, 10, 203, 342, ink, 4).arc(16, 16, 10, 23, 162, ink, 4)
}
const plug = (p: Pen, x: number, y: number, dir: 1 | -1, ink: Ink) => {
  const at = (dx: number) => x + dx * dir
  const block = (from: number, to: number, y0: number, h: number, fill: Ink) => p.box(Math.min(at(from), at(to)), y0, Math.abs(to - from), h, fill, 'k')
  p.stroke(at(-9), y + 5, at(-3), y + 5, 'k', 3)
  block(-4, 5, y, 10, ink)
  block(4, 7, y - 1, 12, ink)
  return { block }
}
const DUCK = ['....kkkk........', '...keehek.......', '..kewkheek......', '.kyekkeeek....kk', 'kyyqkeeeek...kdk', '.kkkkeeek...kddk', '....kwwwkkkkkdk.', '...kzzzsssbsskk.', '..kzzzssbbbsssk.', '..kzzzsbbbbbssk.', '..kzzzsssbsslsk.', '...kzzzssbslsk..', '.bbbkkkkkkkkbbb.', 'bbcccbbbbbcccbbb', '..bbbbbbbbbbb...']
const duck: Drawing = p => {
  if (p.tiny) { p.map(0, 0, DUCK, 2); return }
  // Water
  p.oval(16, 27, 15, 4, 'b', 'k').rule(5, 27, 6, 'c').rule(20, 28, 7, 'c')
  // Tail, body and breast of a drake
  p.poly([[22, 15], [31, 11], [30, 20], [24, 25]], 'd', 'k')
  p.oval(18, 20.500, 11.500, 7, 's', 'k')
  p.oval(10.500, 20.500, 5.500, 6, 'z', 'k').box(11, 16, 5, 9, 's').oval(10, 20.500, 4.500, 5, 'z')
  p.oval(20.500, 20, 7, 4.300, 'l', 'g')
  // White arrow on the wing: the upload in the name
  arrow(p, 'up', 16.500, 13.500, 8, 11, 'b', 'n')
  // Neck ring, head, bill, eye
  p.box(7, 13, 8, 3, 'w', 'k')
  p.oval(10.500, 8, 6, 6.500, 'e', 'k')
  p.arc(10.500, 8, 3.800, 230, 330, 'h', 1.800)
  p.poly([[5.500, 7], [0, 9.500], [0, 12], [6.500, 12]], 'y', 'k').rule(1, 10.500, 5, 'q')
  p.oval(8.800, 6.800, 1.900, 1.900, 'w').box(8, 6, 1.700, 1.700, 'k')
}
const documentOf = (mark: Drawing): Drawing => p => { page(p); mark(p) }
const onFolder = (mark: Drawing): Drawing => p => { folder(p, 0, 7); mark(p) }
const vaultLock: Drawing = p => { if (p.tiny) smallPadlock(p); else padlock(p.at(14, 11, 0.9), 2, 0) }
const onBookmark = (mark: Drawing): Drawing => p => { bookmark(p, 1, 3); mark(p) }

export const DRAWINGS: Record<string, Drawing> = {
  app: duck,
  duck,
  // Files and places
  file: p => { page(p) },
  'file-text': documentOf(p => { lines(p, 9, 10, [10, 14, 12, 14, 9, 13]) }),
  'file-doc': documentOf(p => { p.box(8, 9, 6, 6, 'b', 'n'); lines(p, 16, 10, [7, 7]); lines(p, 8, 18, [15, 13, 15, 10]) }),
  'file-pdf': documentOf(p => { p.box(2, 10, 26, 14, 'r', 'k'); write(p, 'PDF', 4, 12, 'w'); lines(p, 9, 26, [14]) }),
  'file-image': documentOf(p => { p.box(8, 10, 15, 14, 'i', 'k').oval(19, 14, 2, 2, 'y').poly([[9, 23], [13, 15.500], [18, 23]], 'e').poly([[15, 23], [19, 18], [22, 22], [22, 23]], 'h') }),
  'file-audio': documentOf(music),
  'file-video': documentOf(p => { p.box(7, 11, 17, 13, 'd', 'k'); for (const y of [12.500, 21]) for (const x of [9, 13, 17, 21]) p.box(x, y, 2, 1.500, 'w'); p.box(9, 15, 13, 5, 'i').poly([[14, 15], [18, 17.500], [14, 20]], 'k') }),
  'file-archive': documentOf(p => { zipper(p, 10, 3, 8); p.box(9, 19, 6, 7, 'a', 'k').box(11, 22, 2, 2, 'k') }),
  'file-code': documentOf(p => { if (p.tiny) p.map(6, 13, ['..n...n..', '.n..r..n.', 'n...r...n', '.n.r...n.', '..nr..n..'], 2); else p.stroke(12, 12, 8.500, 16.500, 'n', 2).stroke(8.500, 16.500, 12, 21, 'n', 2).stroke(19, 12, 22.500, 16.500, 'n', 2).stroke(22.500, 16.500, 19, 21, 'n', 2).stroke(17, 11, 14, 22, 'r', 2) }),
  'file-web': documentOf(p => { globe(p, 15.500, 18, 8) }),
  'file-exe': p => { windowBox(p, 2, 4, 28, 24); gear(p, 16, 18, 7) },
  folder: p => { folder(p) },
  'folder-open': p => { folderOpen(p) },
  symlink: documentOf(p => { p.poly([[14, 8], [24, 8], [24, 18], [20.500, 14.500], [14, 21], [14, 26], [9, 26], [9, 19], [17.500, 11.500]], 'b', 'n') }),
  volume: p => { drive(p, 9) },
  bucket,
  computer: p => { computer(p) },
  server: p => { server(p) },
  globe: p => { globe(p) },
  key: p => { key(p) },
  certificate: p => { p.box(1, 4, 30, 20, 'j', 'k').box(3, 6, 26, 16, 'j', 'x'); lines(p, 7, 10, [18, 14, 9]); p.poly([[18, 22], [26, 22], [27, 31], [22, 28], [17, 31]], 'r', 'k').oval(22, 20, 5.500, 5.500, 'a', 'k').oval(22, 20, 2.500, 2.500, 'j', 'x') },
  lock: p => { padlock(p.at(4, 1, 1.25), 1, 0) },
  unlock: p => { padlock(p.at(0, 1, 1.25), 1, 0, true) },
  // Commands
  'window-new': p => { windowBox(p, 1, 7, 26, 22); sparkle(p) },
  connect: p => { globe(p, 12, 12, 11); const { block } = plug(p, 21, 20, -1, 's'); block(6, 11, 21, 2.500, 'a'); block(6, 11, 26, 2.500, 'a') },
  disconnect: p => { const a = plug(p, 9, 14, 1, 's'); a.block(6, 11, 15, 2.500, 'a'); a.block(6, 11, 20, 2.500, 'a'); p.box(24, 12, 7, 13, 's', 'k').rule(25, 13, 5, 'w'); if (p.tiny) p.map(18, 2, ['rr..rr', '.rrrr.', '..rr..', '.rrrr.', 'rr..rr'], 2); else cross(p, 20, 3, 7) },
  download: p => { drive(p, 16); arrow(p, 'down', 8, 1, 16, 19, 'h') },
  upload: p => { drive(p, 16); arrow(p, 'up', 8, 1, 16, 19, 'b') },
  'folder-new': onFolder(p => { sparkle(p, 25, 8) }),
  'file-new': p => { page(p, 3, 2, 21, 28); sparkle(p) },
  vault: onFolder(vaultLock),
  edit: p => { page(p, 1, 3, 20, 27); lines(p, 5, 13, [10, 12, 8, 11]); pencil(p, 4, 1) },
  info: p => { balloon(p); p.oval(16, 7.500, 2.400, 2.400, 'b').box(13, 11.500, 5, 2, 'b').box(14.500, 11.500, 3.500, 9, 'b').box(12.500, 19.500, 7.500, 2, 'b') },
  sync: p => { folder(p, 0, 2); swirl(p.at(9, 9, 0.72), 'h') },
  share: p => { p.oval(11, 9, 5.500, 6, 'j', 'k').poly([[1, 29], [2, 20], [7, 16], [15, 16], [20, 20], [21, 29]], 'u', 'k'); arrow(p, 'right', 15, 8, 16, 14, 'h') },
  delete: p => { cross(p, 7, 7, 18) },
  archive: box,
  print: printer,
  search: p => { lens(p) },
  preferences: p => { p.box(2, 3, 28, 26, 'w', 'k').box(3, 4, 26, 4, 'n'); for (const [y, x] of [[12, 18], [18, 9], [24, 14]] as const) p.rule(6, y, 20, 'g').box(x, y - 2, 4, 5, 's', 'k') },
  log: p => { p.box(4, 3, 23, 27, 'w', 'k'); for (let x = 7; x < 25; x += 4) p.box(x, 1, 2, 5, 's', 'k'); lines(p, 8, 10, [12, 15, 9, 15, 13, 6]); for (const y of [10, 16, 22]) p.box(6, y, 1.500, 1.500, 'r') },
  refresh: p => { page(p, 5, 1, 22, 30); swirl(p.at(6.500, 8.500, 0.6), 'h') },
  back: p => { arrow(p, 'left', 2, 5, 28, 22, 'h') },
  forward: p => { arrow(p, 'right', 2, 5, 28, 22, 'h') },
  up: p => { folder(p); p.poly([[14, 13], [20, 19], [16, 19], [16, 24], [23, 24], [23, 26.500], [12.500, 26.500], [12.500, 19], [8, 19]], 'e', 'k') },
  command: p => { windowBox(p, 1, 4, 30, 24); p.box(2, 10, 28, 17, 'k').stroke(5, 13, 9, 16.500, 'w', 1.800).stroke(9, 16.500, 5, 20, 'w', 1.800).box(12, 20, 8, 2, 'w') },
  terminal: p => { p.box(2, 2, 28, 22, 's', 'k').rule(3, 3, 26, 'w').box(5, 5, 22, 15, 'k').stroke(8, 8, 11.500, 11, 'h', 1.800).stroke(11.500, 11, 8, 14, 'h', 1.800).box(14, 14, 7, 2, 'h'); p.box(10, 24, 12, 3, 'g', 'k').box(5, 26, 22, 4, 's', 'k') },
  stop: p => { p.poly([[10, 1], [22, 1], [31, 10], [31, 22], [22, 31], [10, 31], [1, 22], [1, 10]], 'r', 'k'); cross(p, 11, 11, 10, 'w', 'w', 3) },
  bookmark: p => { bookmark(p) },
  bookmarks: p => { p.poly([[2, 6], [9, 4], [16, 7], [16, 28], [9, 25], [2, 27]], 'w', 'k').poly([[30, 6], [23, 4], [16, 7], [16, 28], [23, 25], [30, 27]], 'w', 'k'); lines(p, 5, 11, [8, 8, 8, 6]); lines(p, 19, 11, [0, 0, 8, 7]); p.poly([[20, 5], [26, 5], [26, 17], [23, 14], [20, 17]], 'r', 'k') },
  'bookmark-new': onBookmark(p => { sparkle(p) }),
  'bookmark-edit': onBookmark(p => { pencil(p.at(9, 8, 0.85), 0, 0) }),
  'bookmark-delete': onBookmark(p => { cross(p, 18, 17, 10) }),
  history: p => { folder(p, 0, 3); clock(p, 22, 21, 9.500) },
  bonjour: p => { p.box(14, 12, 4, 17, 's', 'k').box(8, 27, 16, 3, 's', 'k').oval(16, 11, 3, 3, 'r', 'k'); for (const r of [7, 12]) p.arc(16, 11, r, 130, 230, 'b', 2.200).arc(16, 11, r, 310, 410, 'b', 2.200) },
  transfers: p => { arrow(p, 'up', 2, 3, 13, 24, 'b'); arrow(p, 'down', 17, 5, 13, 24, 'h') },
  activity: monitorWave,
  help: p => { p.poly([[4, 5], [16, 2], [28, 5], [28, 29], [4, 29]], 'p', 'k').poly([[4, 5], [16, 2], [28, 5], [16, 8]], 'w', 'k'); mark(p, 'y') },
  // Message boxes and states
  question: p => { balloon(p); mark(p.at(0, -5.500), 'b') },
  warning: p => { p.poly([[16, 1], [31, 30], [1, 30]], 'y', 'k').box(14, 11, 4, 10, 'k').box(14, 23, 4, 4, 'k') },
  error: p => { p.oval(16, 16, 14.500, 14.500, 'r', 'k').arc(16, 16, 12, 190, 260, 'f', 1.600); cross(p, 10.500, 10.500, 11, 'w', 'w', 4) },
  ok: p => { p.oval(16, 16, 14.500, 14.500, 'e', 'k').arc(16, 16, 12, 190, 260, 'v', 1.600).stroke(9, 16.500, 14, 22, 'w', 4.500).stroke(14, 22, 23, 10.500, 'w', 4.500) },
  running: p => { p.oval(16, 16, 14.500, 14.500, 'h', 'k').poly([[12, 8], [24, 16], [12, 24]], 'w', 'k') },
  waiting: p => { clock(p) },
  stopped: p => { p.oval(16, 16, 14.500, 14.500, 'g', 'k').box(10, 10, 12, 12, 'w', 'k') },
  'arrow-up': p => { arrow(p, 'up', 6, 3, 20, 26, 'b') },
  'arrow-down': p => { arrow(p, 'down', 6, 3, 20, 26, 'h') },
  plus: p => { plus(p, 4, 4, 24) },
  // Transfers window
  copy: p => { page(p, 1, 1, 18, 23); lines(p, 5, 11, [10, 8, 10]); page(p, 13, 8, 18, 23); lines(p, 17, 18, [10, 8, 10]) },
  resume: p => { p.poly([[7, 3], [27, 16], [7, 29]], 'h', 'k').stroke(9.500, 8, 9.500, 23, 'v', 1.600) },
  reload: p => { swirl(p, 'h') },
  remove: p => { p.box(3, 11, 26, 10, 'r', 'k').rule(4, 12, 24, 'f') },
  cleanup: p => { p.stroke(27, 2, 17, 15, 'k', 4.500).stroke(27, 2, 17, 15, 'x', 2.200); p.poly([[12, 12], [21, 19], [17, 30], [3, 27]], 'a', 'k').poly([[13, 11], [22, 18], [20, 21], [11, 14]], 'r', 'k').stroke(12, 19, 7, 26, 'x').stroke(16, 21, 12, 28, 'x').box(23, 25, 2, 2, 'g').box(27, 28, 2, 2, 'g') },
  open: p => { folderOpen(p); arrow(p, 'up', 14, 1, 13, 15, 'b') },
  show: p => { folderOpen(p, 0, 3); lens(p.at(10, 11, 0.8), 0, 0) },
  'list-view': p => { p.box(2, 3, 28, 26, 'w', 'k'); for (const y of [7, 13, 19]) { p.box(5, y, 4, 4, 'a', 'k'); p.rule(12, y + 1.500, 14, 'k') } },
  'outline-view': p => { p.box(2, 3, 28, 26, 'w', 'k').rule(7, 9, 15, 'g', true).rule(7, 16, 6, 'g').rule(7, 23, 6, 'g').box(5, 6, 4, 4, 'a', 'k').box(13, 14, 4, 4, 'a', 'k').box(13, 21, 4, 4, 'a', 'k').rule(12, 8, 13, 'k').rule(19, 15.500, 8, 'k').rule(19, 22.500, 8, 'k') },
  action: p => { gear(p, 16, 16, 14.500) },
  // Preference pages
  general: p => { p.box(3, 2, 26, 28, 's', 'k').rule(4, 3, 24, 'w').rule(4, 3, 26, 'w', true); for (const [y, on] of [[6, 1], [13, 0], [20, 1]] as const) { p.box(6, y, 6, 6, 'w', 'k'); if (on) p.stroke(7.500, y + 3, 8.500, y + 4.500, 'k', 1.500).stroke(8.500, y + 4.500, 11, y + 1, 'k', 1.500); p.rule(15, y + 2.500, 11, 'k') } },
  browser: p => { windowBox(p, 1, 3, 30, 26); p.box(2, 9, 10, 19, 'j').rule(12, 9, 19, 'k', true); for (const y of [12, 17, 22]) p.box(4, y, 3, 3, 'a', 'k').rule(15, y + 1, 12, 'g') },
  editor: p => { page(p, 1, 3, 20, 27); lines(p, 5, 13, [10, 12, 8, 11]); pencil(p, 4, 1) },
  bandwidth: p => { p.poly([[2, 24], [2, 18], [5, 10], [11, 5], [21, 5], [27, 10], [30, 18], [30, 24]], 'w', 'k').arc(16, 20, 10.500, 180, 240, 'h', 3).arc(16, 20, 10.500, 240, 300, 'y', 3).arc(16, 20, 10.500, 300, 360, 'r', 3).stroke(16, 21, 22.500, 12.500, 'k', 2).oval(16, 21, 2.500, 2.500, 'k'); p.box(2, 24, 28, 5, 's', 'k') },
  connection: p => { computer(p.at(0, 0, 0.62), 0, 0); computer(p.at(13, 13, 0.62), 1, 0); p.stroke(5, 19, 5, 26, 'y', 2).stroke(5, 26, 13, 26, 'y', 2) },
  profiles: p => { p.box(5, 1, 22, 12, 'w', 'k').box(3, 5, 26, 14, 'j', 'k').box(1, 10, 30, 20, 'w', 'k').box(4, 13, 8, 8, 'i', 'k').oval(8, 17, 2, 2, 'u'); lines(p, 15, 14, [12, 9, 12]); lines(p, 4, 24, [23, 17]) },
  oauth: p => { key(p) },
  language: p => { globe(p, 12, 13, 11); p.box(14, 13, 17, 13, 'w', 'k').poly([[24, 25], [29, 25], [28, 31]], 'w', 'k').box(24.500, 23, 4, 2, 'w'); lines(p, 17, 17, [11, 8], 'n') },
  update: p => { computer(p, 3, 2); arrow(p, 'down', 14, 9, 17, 20, 'h') },
  advanced: p => { gear(p, 11, 12, 10.500); gear(p, 23, 23, 8, 'a') },
  cryptomator: onFolder(vaultLock),
  ftp: PROTOCOLS.ftp!, sftp: PROTOCOLS.sftp!, s3: PROTOCOLS.s3!, googlestorage: PROTOCOLS.googlestorage!,
  ...Object.fromEntries(Object.entries(PROTOCOLS).map(([id, draw]) => [`protocol/${id}`, draw])),
}

function mark(p: Pen, ink: Ink) {
  p.arc(16, 13, 4.500, 180, 400, ink, 3.200).stroke(19, 16, 16, 19, ink, 3.200).stroke(16, 19, 16, 20.500, ink, 3.200).oval(16, 25, 2, 2, ink)
}
