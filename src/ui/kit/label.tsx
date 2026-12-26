import { parseLabel } from './dom.ts'
import type { Label } from './types.ts'

/** Label text with the mnemonic underlined. */
export function LabelText({ label }: { label: Label }) {
  const { text, index } = parseLabel(label)
  if (index < 0) return text
  return <>{text.slice(0, index)}<u className="mn">{text[index]}</u>{text.slice(index + 1)}</>
}
