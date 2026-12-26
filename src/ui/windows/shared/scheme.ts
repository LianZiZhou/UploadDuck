import type { DuckBridge } from '../../../shared/api.ts'
import { DEFAULTS } from '../../../shared/defaults.ts'

const OPTION = 'browser.appearance.scheme'
/** Copy of the preference that can be read without waiting for the engine. */
const STORED = 'uploadduck.scheme'

/** Colours of this window. Call before the first rendering: it starts with the last known scheme, so that the colours do not change visibly. */
export function followScheme(engine: DuckBridge['engine']): void {
  const apply = (value: string | null | undefined) => {
    const scheme = value === '2000' ? '2000' : DEFAULTS[OPTION]!
    document.documentElement.dataset.scheme = scheme
    localStorage.setItem(STORED, scheme)
  }
  apply(localStorage.getItem(STORED))
  engine.on('prefs.changed', ({ key, value }) => { if (key === OPTION) apply(value) })
  // Windows report a broken connection to the engine themselves.
  engine.call('prefs.all').then(prefs => apply(prefs[OPTION]), () => {})
}
