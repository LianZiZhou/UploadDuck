import { createContext, useContext } from 'react'
import type { Controller, WindowState } from './controller.ts'
import type { BookmarksState } from './bookmarks.ts'
import type { PrefValues } from './prefs.ts'
import type { SessionState } from './session.ts'
import { useStore } from './store.ts'

export const ControllerContext = createContext<Controller | undefined>(undefined)
export function useController(): Controller {
  const controller = useContext(ControllerContext)
  if (!controller) throw new Error('No controller')
  return controller
}
export const useWindowState = (): WindowState => useStore(useController().store)
export const useSession = (): SessionState => useStore(useController().session.store)
export const useBookmarks = (): BookmarksState => useStore(useController().bookmarks.store)
export const usePrefs = (): PrefValues => useStore(useController().prefs.store)
