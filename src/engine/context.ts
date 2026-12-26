import type { Prompts } from '../core/auth/prompts.ts'
import type { AppRegistry, DesktopEditorService } from '../core/editor/index.ts'
import type {
  AppPaths, BookmarkImporter, CredentialStore, CustomVersioning, DiscoveryService, Host, HostCollection, Logger, PlatformServices, PreferenceStore, ProfileRegistry, RemoteItem,
} from '../core/contracts/index.ts'
import type { SessionServices } from '../core/session/factory.ts'
import type { Activities } from './activities.ts'
import type { Bookmarks } from './bookmarks.ts'
import type { Hub } from './hub.ts'
import type { PromptBroker } from './prompts.ts'

/** Services the engine works with. The desktop app, the command line client and tests bring their own. */
export interface EngineDeps {
  paths: AppPaths
  preferences: PreferenceStore
  credentials: CredentialStore
  bookmarks: HostCollection
  history: HostCollection
  profiles: ProfileRegistry
  importers: BookmarkImporter[]
  discovery: DiscoveryService
  platform: PlatformServices
  log: Logger & { flush?(): Promise<void> }
  /** Applications for the external editor; those of the operating system by default. */
  apps?: AppRegistry
  /** Time a browser connection survives without its window, ms. */
  windowGrace?: number
}

/** What the parts of the engine share. */
export interface EngineContext extends EngineDeps {
  bookmarks: Bookmarks
  hub: Hub
  prompts: PromptBroker
  activities: Activities
  sessions: SessionServices
  versioning: CustomVersioning
  editor: DesktopEditorService
}

/** The same account on the same server, whatever bookmark it comes from. */
export function sameServer(a: Host, b: Host): boolean {
  const user = (h: Host) => h.anonymous ? 'anonymous' : h.username ?? ''
  return a.protocol === b.protocol && (a.vendor ?? '') === (b.vendor ?? '') && a.hostname.toLowerCase() === b.hostname.toLowerCase() && a.port === b.port && user(a) === user(b)
}

/** Whether something may be replaced. */
export async function confirm(prompts: Prompts, title: string, message: string, ok: string, signal?: AbortSignal): Promise<boolean> {
  return (await prompts.ask({ kind: 'confirm', title, message, ok, cancel: 'Cancel', cautious: true }, signal)).ok
}

export function quoted(items: Pick<RemoteItem, 'name'>[]): string {
  const names = items.slice(0, 10).map(i => i.name).join(', ')
  return items.length > 10 ? `${names} and ${items.length - 10} more` : names
}
