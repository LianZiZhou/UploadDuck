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
  if (scheme === 'file') return fileTarget(fileURLToPath(url))
  return { kind: scheme === OAUTH_SCHEME || oauthSchemes.has(scheme) ? 'oauth' : 'url', url }
}

export function fileTarget(path: string): OpenTarget {
  switch (extname(path).toLowerCase()) {
    case '.duck': return { kind: 'bookmark', path }
    case '.cyberduckprofile': return { kind: 'profile', path }
    default: return { kind: 'upload', path }
  }
}

/** Reads the command line without the executable. Switches and arguments that name nothing are ignored. */
export function argumentTargets(args: string[], cwd: string, oauthSchemes: ReadonlySet<string>): OpenTarget[] {
  return args.flatMap((arg): OpenTarget[] => {
    if (!arg || arg.startsWith('-')) return []
    // A single letter before the colon is a Windows drive.
    if (/^[a-z][a-z0-9+.-]+:/i.test(arg)) return [urlTarget(arg, oauthSchemes)]
    const path = isAbsolute(arg) ? arg : resolve(cwd, arg)
    return exists(path) ? [fileTarget(path)] : []
  })
}

function exists(path: string): boolean { return statSync(path, { throwIfNoEntry: false }) !== undefined }
