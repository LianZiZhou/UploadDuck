import { statSync } from 'node:fs'
import { extname, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Something the operating system asked the application to open. */
export type OpenTarget =
  | { kind: 'url'; url: string }
  | { kind: 'oauth'; url: string }
  | { kind: 'bookmark'; path: string }
  | { kind: 'profile'; path: string }
  /** Any other file or folder: upload it. */
  | { kind: 'upload'; path: string }

/** Redirect target of the authorization code flow, handled by this application only. */
export const OAUTH_SCHEME = 'x-uploadduck-action'

export function urlTarget(url: string, oauthSchemes: ReadonlySet<string>): OpenTarget {
  const scheme = url.slice(0, url.indexOf(':')).toLowerCase()
  if (scheme === 'file') { const path = localPath(url); return path === undefined ? { kind: 'url', url } : fileTarget(path) }
  return { kind: scheme === OAUTH_SCHEME || oauthSchemes.has(scheme) ? 'oauth' : 'url', url }
}

export function fileTarget(path: string): OpenTarget {
  switch (extname(path).toLowerCase()) {
    case '.duck': return { kind: 'bookmark', path }
    case '.cyberduckprofile': return { kind: 'profile', path }
    default: return { kind: 'upload', path }
  }
}

/** An address without a path names nothing, although UNIX reads the whole disk into it. */
function localPath(url: string): string | undefined { try { return /^file:\/*$/i.test(url) ? undefined : fileURLToPath(url) } catch { return undefined } }

/** Reads the command line without the executable. Switches and arguments that name nothing are ignored. */
export function argumentTargets(args: string[], cwd: string, oauthSchemes: ReadonlySet<string>): OpenTarget[] {
  return args.flatMap((arg): OpenTarget[] => {
    if (!arg || arg.startsWith('-')) return []
    // A single letter before the colon is a Windows drive.
    if (/^file:/i.test(arg)) { const path = localPath(arg); return path === undefined ? [] : [fileTarget(path)] }
    if (/^[a-z][a-z0-9+.-]+:/i.test(arg)) return [urlTarget(arg, oauthSchemes)]
    const path = isAbsolute(arg) ? arg : resolve(cwd, arg)
    return exists(path) ? [fileTarget(path)] : []
  })
}

/** Without access or while the system has the file open, the upload reports the reason. */
function exists(path: string): boolean {
  try { return statSync(path, { throwIfNoEntry: false }) !== undefined } catch (e) { return ['EPERM', 'EACCES', 'EBUSY'].includes((e as NodeJS.ErrnoException).code ?? '') }
}

/** Links come from web pages and mails. Nobody needs control characters in them, except to confuse a server or the reader. */
export function isCleanLink(url: string): boolean { return url.length <= 4096 && !/[\0-\x1f\x7f]|%[01][0-9a-f]|%7f/i.test(url) }

/** Arguments for another start with these targets. Logins end with this process, and Electron takes one address only, as the last argument. */
export function targetArguments(targets: OpenTarget[]): string[] {
  return [...targets.flatMap(x => 'path' in x ? [x.path] : []), ...targets.flatMap(x => x.kind === 'url' ? [x.url] : []).slice(-1)]
}
