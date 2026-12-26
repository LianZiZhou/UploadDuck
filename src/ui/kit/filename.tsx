import type { ReactNode } from 'react'
import { visibleText } from './text.ts'

/** Longer ones do not tell the type of a file. */
const EXTENSION = /(?<=[^.])\.[^.\s]{1,12}$/u

/**
 * File name for list cells. When the column is too narrow the part before the extension is cut, so that a long name cannot hide
 * what kind of file it is. A function instead of a component, because the list reads the text of its cells for type-ahead.
 */
export function fileName(name: string): ReactNode {
  const text = visibleText(name)
  const at = EXTENSION.exec(text)?.index ?? text.length
  return <><span className="k-name">{text.slice(0, at)}</span>{at < text.length && <span className="k-extension">{text.slice(at)}</span>}</>
}
