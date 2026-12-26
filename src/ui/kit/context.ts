import { createContext, useContext } from 'react'

/** Id of the `Field` label, used by the edit controls inside as `aria-labelledby`. */
export const FieldLabel = createContext<string | undefined>(undefined)
export const useFieldLabel = (): string | undefined => useContext(FieldLabel)

/** Submits the surrounding dialog; pressed by buttons with `type="submit"`. */
export const Submit = createContext<(() => void) | undefined>(undefined)

/** True inside a window that can be resized by its status bar grip. */
export const Sizable = createContext(false)
