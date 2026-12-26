/** Vector outlines whose aliased rendering gives the original pixel glyphs at 100 percent and sharp ones at any scale. */
const GLYPHS = {
  check: [7, 7, 'M0 1.5L2.5 4L7-.5V2.5L2.5 7L0 4.5z'],
  close: [8, 7, 'M0 0h2l2 2.300L6 0h2L5 3.500L8 7H6L4 4.700L2 7H0l3-3.500z'],
  minimize: [8, 7, 'M0 5h6v2H0z'],
  maximize: [9, 9, 'M0 0h9v9H0zM1 2v6h7V2z'],
  restore: [8, 9, 'M2 0h6v6H6V5h1V2H3v1H2zM0 3h6v6H0zM1 5v3h4V5z'],
  help: [6, 9, 'M1 0h4v1h1v3H5v1H4v2H2V5h1V4h1V1H2v2H0V1h1zM2 8h2v1.500H2z'],
  down: [7, 4, 'M0 0h7L3.500 4z'],
  up: [7, 4, 'M0 4h7L3.500 0z'],
  left: [4, 7, 'M4 0v7L0 3.500z'],
  right: [4, 7, 'M0 0v7L4 3.500z'],
  spinUp: [5, 3, 'M0 3h5L2.500 0z'],
  spinDown: [5, 3, 'M0 0h5L2.500 3z'],
  bullet: [6, 6, 'M2 0h2v1h1v1h1v2H5v1H4v1H2V5H1V4H0V2h1V1h1z'],
  chevron: [8, 5, 'M0 0h2l2 2.500L2 5H0l2-2.500zM4 0h2l2 2.500L6 5H4l2-2.500z'],
} as const
export type GlyphName = keyof typeof GLYPHS

export function Glyph({ name, className }: { name: GlyphName; className?: string }) {
  const [w, h, d] = GLYPHS[name]
  return <svg className={className ? `glyph ${className}` : 'glyph'} width={w} height={h} viewBox={`0 0 ${w} ${h}`} shapeRendering="crispEdges" aria-hidden><path fill="currentColor" fillRule="evenodd" d={d} /></svg>
}

/** Header sort arrow, etched like in the common controls. */
export function SortArrow({ ascending }: { ascending: boolean }) {
  return <svg className="glyph k-sort" width={8} height={7} viewBox="0 0 8 7" shapeRendering="crispEdges" aria-hidden>
    {ascending
      ? <><path fill="var(--shadow)" d="M4 0L0 7h1L4.500 1z" /><path fill="var(--highlight)" d="M4 0L8 7H0V6h6.500L3.500 1z" /><path fill="var(--shadow)" d="M3 0h1L1 6v1H0V5.500z" /></>
      : <><path fill="var(--shadow)" d="M0 0h8L7 2V1H1.500L4 6L3.500 7z" /><path fill="var(--highlight)" d="M8 0L4.500 7h-1L7 0z" /><path fill="var(--shadow)" d="M0 0h7v1H0z" /></>}
  </svg>
}

export function RadioGlyph({ checked, disabled }: { checked: boolean; disabled?: boolean }) {
  return <svg className="glyph" width={12} height={12} viewBox="0 0 12 12" shapeRendering="crispEdges" aria-hidden>
    <circle cx="6" cy="6" r="6" fill="var(--highlight)" /><path d="M1.757 10.243A6 6 0 0 1 10.243 1.757z" fill="var(--shadow)" />
    <circle cx="6" cy="6" r="5" fill="var(--light)" /><path d="M2.464 9.536A5 5 0 0 1 9.536 2.464z" fill="var(--dkshadow)" />
    <circle cx="6" cy="6" r="4" className="k-radio-face" />
    {checked && <circle cx="6" cy="6" r="2" fill={disabled ? 'var(--shadow)' : 'var(--window-text)'} />}
  </svg>
}
