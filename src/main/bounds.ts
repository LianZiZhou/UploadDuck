export interface Rect { x: number; y: number; width: number; height: number }
export interface SizeRules { width: number; height: number; minWidth: number; minHeight: number }

/** Part of the caption bar that must stay reachable with the mouse. */
const GRIP = { width: 100, height: 24 }
const CASCADE = 24

/**
 * Position of a new window. `areas` are the work areas of all displays, the preferred one first. A saved position is
 * kept when its caption bar is still reachable (a monitor may be gone since); windows never open exactly on top of another.
 */
export function placeWindow(rules: SizeRules, saved: Rect | undefined, areas: Rect[], others: Rect[] = []): Rect {
  const home = saved && areas.find(a => reachable(saved, a))
  const area = home ?? areas[0]!
  const width = clamp(saved?.width ?? rules.width, rules.minWidth, area.width)
  const height = clamp(saved?.height ?? rules.height, rules.minHeight, area.height)
  let { x, y } = saved && home ? saved : { x: area.x + Math.round((area.width - width) / 2), y: area.y + Math.round((area.height - height) / 2) }
  for (let i = 0; i < others.length && others.some(o => o.x === x && o.y === y); i++) {
    x += CASCADE
    y += CASCADE
    if (x + width > area.x + area.width || y + height > area.y + area.height) { x = area.x + CASCADE * i; y = area.y }
  }
  return { x, y, width, height }
}

function reachable(r: Rect, area: Rect): boolean {
  const visible = Math.min(r.x + r.width, area.x + area.width) - Math.max(r.x, area.x)
  return visible >= GRIP.width && r.y >= area.y && r.y + GRIP.height <= area.y + area.height
}

/** The minimum wins on displays smaller than the minimum. */
function clamp(v: number, min: number, max: number): number { return Math.max(min, Math.min(max, v)) }
