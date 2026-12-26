import type { Choice, Credentials, Host, PathRef, ProtocolDescriptor, RemoteItem, UrlEntry } from '../../../core/contracts/index.ts'
import type { Platform } from './names.ts'

export interface Question {
  title: string
  message: string
  detail?: string
  icon?: 'info' | 'warning' | 'error' | 'question'
  /** Label of the button that goes ahead. */
  ok: string
  /** Adds a check box. */
  checkbox?: string
  /** Cancel is the default button. */
  dangerous?: boolean
}
export interface TextQuestion { title: string; message: string; value?: string; ok?: string; icon?: string; validate?: (value: string) => string | undefined }
export interface FolderQuestion { directory: PathRef; /** A bucket or container is created. */ volume: boolean; regions: Choice[]; defaultRegion?: string; exists: (name: string) => boolean }
export interface ShareRequest {
  item: RemoteItem
  direction: 'download' | 'upload'
  password: boolean
  /** Longest life of the link; 0 when it cannot be chosen. */
  maxDays?: number
  /** Recipients are found by a search term; otherwise all of them are listed. */
  search: boolean
  recipients: (query?: string) => Promise<Choice[]>
  create: (options: { password?: string; expires?: number; recipient?: string }) => Promise<UrlEntry>
  copy: (url: string) => void
  open: (url: string) => void
}
export interface CommandRequest { host: Host; cwd: string; run: (command: string) => Promise<void>; onOutput: (listener: (line: string) => void) => () => void }
export interface ImporterChoice { id: string; name: string; path?: string; found: boolean }

/** Everything the window logic asks the user. Tests answer these questions without a page. `undefined` means canceled. */
export interface Ui {
  /** Resolves true when the user wants to try again. */
  error(error: unknown, options?: { retry?: boolean }): Promise<boolean>
  message(title: string, message: string): Promise<void>
  confirm(question: Question): Promise<{ ok: boolean; checked: boolean }>
  text(question: TextQuestion): Promise<string | undefined>
  newFolder(question: FolderQuestion): Promise<{ name: string; region?: string } | undefined>
  newVault(question: FolderQuestion): Promise<{ name: string; passphrase: string; save: boolean; region?: string } | undefined>
  upload(question: { directories: PathRef[]; server: string; platform: Platform }): Promise<{ paths: string[]; directory: PathRef } | undefined>
  synchronize(question: { directory: PathRef; server: string }): Promise<string | undefined>
  download(): Promise<{ url: string; folder?: string } | undefined>
  /** `days` is the proposed number. */
  restoreDays(items: RemoteItem[], days: number): Promise<number | undefined>
  share(request: ShareRequest): Promise<void>
  command(request: CommandRequest): Promise<void>
  /** Receiver of opened files; `selected` is a UUID. */
  chooseHost(question: { hosts: Host[]; descriptors: ProtocolDescriptor[]; selected: string }): Promise<Host | undefined>
  connection(host?: Host): Promise<{ host: Host; credentials?: Credentials } | undefined>
  importBookmarks(importers: ImporterChoice[]): Promise<{ importers: string[]; files: boolean } | undefined>
  toolbar(current: string[], labels: boolean): Promise<{ items: string[]; labels: boolean } | undefined>
}
