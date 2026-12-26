/** Tiny pixel painter. Drawings use a 32 x 32 grid and are rasterised for the real device size, with outlines of whole pixels. */
export const PALETTE = {
  k: '#000000', w: '#ffffff', g: '#808080', s: '#c0c0c0', l: '#dfdfdf', d: '#404040',
  n: '#000080', b: '#0000ff', i: '#a6caf0', u: '#3a6ea5', c: '#00ffff', t: '#008080',
  r: '#ff0000', m: '#800000', o: '#808000', y: '#ffff00', a: '#ffcf60', j: '#fff3b0', q: '#ff8000',
  e: '#008000', h: '#00c000', v: '#90e090', p: '#800080', f: '#ff80ff', x: '#c08040', z: '#804000',
} as const
export type Ink = keyof typeof PALETTE
/** `size` x `size` palette letters, `.` = transparent. */
export interface Raster { size: number; px: (Ink | '.')[] }
type Point = readonly [number, number]

export class Pen implements Raster {
  readonly size: number
  readonly px: (Ink | '.')[]
  private readonly scale: number
  /** Outline width in device pixels. */
  private readonly line: number
  private readonly ox: number
  private readonly oy: number
  constructor(size: number, target?: { px: (Ink | '.')[]; scale: number; ox: number; oy: number }) {
    this.size = size
    this.px = target?.px ?? new Array<Ink | '.'>(size * size).fill('.')
    this.scale = target?.scale ?? size / 32
    this.line = Math.max(1, Math.floor(this.scale + 0.01))
    this.ox = target?.ox ?? 0
    this.oy = target?.oy ?? 0
  }
  /** Small icons, where shapes are replaced by hand-set pixels (`map` with `cell` 2 = one pixel). */
  get tiny(): boolean { return this.scale < 0.6 }
  /** The same drawing surface moved to (x, y) and scaled, for overlays. */
  at(x: number, y: number, scale = 1): Pen { return new Pen(this.size, { px: this.px, scale: this.scale * scale, ox: this.x(x), oy: this.y(y) }) }
  private x(v: number): number { return this.ox + Math.round(v * this.scale) }
  private y(v: number): number { return this.oy + Math.round(v * this.scale) }
  private set(x: number, y: number, ink: Ink | '.') { if (x >= 0 && y >= 0 && x < this.size && y < this.size) this.px[y * this.size + x] = ink }
  private span(x0: number, y0: number, x1: number, y1: number, ink: Ink | '.') { for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) this.set(x, y, ink) }

  /** Filled rectangle, optionally with an outline inside its bounds. */
  box(x: number, y: number, w: number, h: number, fill: Ink | '.', edge?: Ink): this {
    const [x0, y0, x1, y1, n] = [this.x(x), this.y(y), this.x(x + w), this.y(y + h), this.line]
    if (edge) { this.span(x0, y0, x1, y1, edge); this.span(x0 + n, y0 + n, x1 - n, y1 - n, fill) } else this.span(x0, y0, x1, y1, fill)
    return this
  }
  /** Horizontal or vertical outline-thin rule starting at (x, y). */
  rule(x: number, y: number, length: number, ink: Ink, vertical = false): this {
    const [x0, y0, n] = [this.x(x), this.y(y), this.line]
    if (vertical) this.span(x0, y0, x0 + n, this.y(y + length), ink); else this.span(x0, y0, this.x(x + length), y0 + n, ink)
    return this
  }
  /** Everything whose pixel centre satisfies `inside`; the outline are the filled pixels that touch the outside. */
  private area(inside: (x: number, y: number) => boolean, fill: Ink | undefined, edge?: Ink) {
    const size = this.size
    const mask = new Uint8Array(size * size)
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (inside((x + 0.5 - this.ox) / this.scale, (y + 0.5 - this.oy) / this.scale)) mask[y * size + x] = 1
    const has = (x: number, y: number) => x >= 0 && y >= 0 && x < size && y < size && mask[y * size + x] === 1
    const n = this.line
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      if (!has(x, y)) continue
      const border = edge && !(has(x - n, y) && has(x + n, y) && has(x, y - n) && has(x, y + n))
      if (border) this.set(x, y, edge); else if (fill) this.set(x, y, fill)
    }
  }
  poly(points: readonly Point[], fill: Ink | undefined, edge?: Ink): this {
    this.area((x, y) => {
      let odd = false
      for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
        const [xi, yi] = points[i]!
        const [xj, yj] = points[j]!
        if (yi > y !== yj > y && x < (xj - xi) * (y - yi) / (yj - yi) + xi) odd = !odd
      }
      return odd
    }, fill, edge)
    return this
  }
  oval(cx: number, cy: number, rx: number, ry: number, fill: Ink | undefined, edge?: Ink): this {
    this.area((x, y) => ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1, fill, edge)
    return this
  }
  /** Straight stroke; `width` in grid units, at least one pixel. */
  stroke(x0: number, y0: number, x1: number, y1: number, ink: Ink, width = 0): this {
    if (width) {
      const [dx, dy] = [x1 - x0, y1 - y0]
      const length = Math.hypot(dx, dy) || 1
      this.area((x, y) => {
        const along = clamp01(((x - x0) * dx + (y - y0) * dy) / length ** 2)
        return Math.hypot(x - x0 - along * dx, y - y0 - along * dy) <= width / 2
      }, ink)
      return this
    }
    const [ax, ay, bx, by] = [this.x(x0), this.y(y0), this.x(x1), this.y(y1)]
    const steps = Math.max(Math.abs(bx - ax), Math.abs(by - ay), 1)
    for (let i = 0; i <= steps; i++) { const x = Math.round(ax + (bx - ax) * i / steps); const y = Math.round(ay + (by - ay) * i / steps); this.span(x, y, x + this.line, y + this.line, ink) }
    return this
  }
  /** Arc between two angles in degrees (0 = right, clockwise). */
  arc(cx: number, cy: number, r: number, from: number, to: number, ink: Ink, width: number): this {
    this.area((x, y) => {
      const angle = ((Math.atan2(y - cy, x - cx) * 180 / Math.PI - from) % 360 + 360) % 360
      return angle <= to - from && Math.abs(Math.hypot(x - cx, y - cy) - r) <= width / 2
    }, ink)
    return this
  }
  /** Literal pixel rows at (x, y); every character covers `cell` grid units. */
  map(x: number, y: number, rows: readonly string[], cell = 1): this {
    rows.forEach((row, r) => { [...row].forEach((c, i) => { if (c !== '.') this.span(this.x(x + i * cell), this.y(y + r * cell), this.x(x + (i + 1) * cell), this.y(y + (r + 1) * cell), c as Ink) }) })
    return this
  }
}
const clamp01 = (v: number) => Math.max(0, Math.min(1, v))

/** Win32 disabled look: dark parts engraved in shadow colour with a highlight at the lower right. */
export function embossed(r: Raster): { size: number; px: (string | undefined)[] } {
  const dark = r.px.map(c => { if (c === '.') return false; const n = Number.parseInt(PALETTE[c].slice(1), 16); return (n >> 16) * 0.3 + (n >> 8 & 255) * 0.59 + (n & 255) * 0.11 < 176 })
  return { size: r.size, px: r.px.map((_, i) => dark[i] ? '#808080' : i % r.size && dark[i - r.size - 1] ? '#ffffff' : undefined) }
}

/** Pixels as an SVG data URI: one path per colour, made of horizontal runs. */
export function toDataUri({ size, px }: { size: number; px: (string | undefined)[] }): string {
  const paths = new Map<string, string>()
  for (let y = 0; y < size; y++) for (let x = 0; x < size;) {
    const color = px[y * size + x]
    let end = x + 1
    while (end < size && px[y * size + end] === color) end++
    if (color) paths.set(color, `${paths.get(color) ?? ''}M${x} ${y}h${end - x}v1h${x - end}z`)
    x = end
  }
  const body = [...paths].map(([color, d]) => `<path fill='${color}' d='${d}'/>`).join('')
  return `data:image/svg+xml,${`<svg xmlns='http://www.w3.org/2000/svg' width='${size}' height='${size}' viewBox='0 0 ${size} ${size}' shape-rendering='crispEdges'>${body}</svg>`.replaceAll('#', '%23').replaceAll('<', '%3C').replaceAll('>', '%3E')}`
}
