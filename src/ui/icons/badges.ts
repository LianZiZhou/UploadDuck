/** Overlays in the lower corners, on the 32 x 32 grid. */
import { arrow, cross, padlock, plus, smallPadlock } from './parts.ts'
import type { Ink, Pen } from './raster.ts'

/** Lower right corner with a grid of 16 x 16. At 16 pixels this is 9 x 9 real pixels, the size of the shell's overlays. */
const corner = (p: Pen) => p.at(14, 14, 18 / 16)
const link = (p: Pen) => {
  if (p.tiny) { p.map(0, 14, ['kkkkkkkkk', 'kwwwwwwwk', 'kwwwkkkkk', 'kwwwwkkkk', 'kwwwkkkkk', 'kwwkkkwkk', 'kwkkkwwwk', 'kwkkwwwwk', 'kkkkkkkkk'], 2); return }
  const c = p.at(0, 14, 18 / 16); c.box(0, 0, 16, 16, 'w', 'k'); c.poly([[7, 2], [14, 2], [14, 9], [11.500, 6.500], [7, 11], [7, 14], [3, 14], [3, 10], [9, 4.500]], 'k')
}
const lock = (body?: Ink) => (p: Pen) => { if (p.tiny) smallPadlock(p, body); else padlock(corner(p).at(3, 0, 0.7), 0, 0, false, body) }
const barred = (p: Pen) => { const c = corner(p); c.oval(8, 8, 7.500, 7.500, 'r', 'k'); c.box(3, 6, 10, 4, 'w') }

export const BADGES: Record<string, (p: Pen) => void> = {
  alias: link,
  symlink: link,
  readonly: lock(),
  lock: lock(),
  vault: lock('v'),
  private: barred,
  'no-access': barred,
  dropbox: p => { if (p.tiny) p.map(18, 14, ['..kkk..', '..kbk..', '..kbk..', '..kbk..', 'kkkbkkk', '.kbbbk.', '..kbk..', '...k...'], 2); else arrow(corner(p), 'down', 1, 1, 14, 15, 'b') },
  version: p => { const c = corner(p); c.oval(8, 8, 7.500, 7.500, 'w', 'k'); c.stroke(8, 8, 8, 3.500, 'k', 1.800).stroke(8, 8, 11.500, 8, 'k', 1.800) },
  connected: p => { const c = corner(p); c.oval(9, 9, 6.500, 6.500, 'h', 'k'); c.oval(7, 7, 1.800, 1.800, 'v') },
  ghost: p => { const c = corner(p); c.oval(8, 8, 7, 7, 'l', 'g') },
  ok: p => { const c = corner(p); c.oval(8, 8, 7.500, 7.500, 'e', 'k'); c.stroke(4.500, 8, 7, 11, 'w', 2.500).stroke(7, 11, 12, 5, 'w', 2.500) },
  error: p => { const c = corner(p); c.oval(8, 8, 7.500, 7.500, 'r', 'k'); cross(c, 5.500, 5.500, 5, 'w', 'w', 2) },
  stopped: p => { const c = corner(p); c.oval(8, 8, 7.500, 7.500, 'g', 'k'); c.box(5, 5, 6, 6, 'w') },
  waiting: p => { const c = corner(p); c.oval(8, 8, 7.500, 7.500, 'y', 'k'); c.stroke(8, 8, 8, 3.500, 'k', 1.800).stroke(8, 8, 11.500, 8, 'k', 1.800) },
  warning: p => {
    if (p.tiny) { p.map(16, 14, ['...kk...', '..kyyk..', '..kkkk..', '.kykkyk.', '.kykkyk.', 'kyyyyyyk', 'kyykkyyk', 'kkkkkkkk'], 2); return }
    const c = corner(p); c.poly([[8, 0.500], [16, 15.500], [0, 15.500]], 'y', 'k'); c.box(7, 5.500, 2, 5, 'k').box(7, 12, 2, 2, 'k')
  },
  plus: p => { plus(corner(p), 1, 1, 14) },
}
