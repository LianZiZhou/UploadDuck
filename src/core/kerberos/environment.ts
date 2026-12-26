import { tmpdir, userInfo } from 'node:os'
import type { Resolver } from 'node:dns/promises'
import type { Logger } from '../contracts/context.ts'

/** Everything that is taken from the computer and the user account. */
export interface Environment {
  platform: NodeJS.Platform
  variables: Record<string, string | undefined>
  uid: number
  username: string
  temporary: string
  /** Milliseconds since 1970. */
  now(): number
  /** Replaces the DNS servers of the system. */
  resolver?: Resolver
}

export function systemEnvironment(): Environment {
  const { uid, username } = userInfo()
  return { platform: process.platform, variables: process.env, uid, username, temporary: tmpdir(), now: Date.now }
}

/** State of one operation. */
export interface Call { environment: Environment; log: Logger; signal?: AbortSignal; /** Milliseconds for each request to a KDC. */ timeout: number }

/** Replaces `%{uid}`, `%{TEMP}` and the like in paths of the configuration. Unknown ones stay, so that the message about the missing file names them. */
export function expandTokens(text: string, e: Environment): string {
  const v = e.variables
  const values: Record<string, string | undefined> = {
    uid: String(e.uid), euid: String(e.uid), USERID: String(e.uid), username: e.username, TEMP: e.temporary, null: '',
    APPDATA: v.APPDATA, LOCAL_APPDATA: v.LOCALAPPDATA, COMMON_APPDATA: v.ProgramData, WINDOWS: v.SystemRoot,
  }
  return text.replace(/%\{(\w+)\}/g, (token, name: string) => values[name] ?? token)
}
