import { basename } from 'node:path'
import type { EditorApp } from '../contracts/services.ts'
import type { AppRegistry } from './apps.ts'
import { run } from './process.ts'

/** LaunchServices through the JavaScript bridge of `osascript`: the default application first, then all others. */
const SCRIPT = `
ObjC.import('AppKit'); ObjC.import('UniformTypeIdentifiers')
function run(argv) {
  const workspace = $.NSWorkspace.sharedWorkspace
  const type = argv[0].length > 1 ? $.UTType.typeWithFilenameExtension(argv[0].slice(1)) : $.UTTypePlainText
  if (type.isNil()) return '[]'
  const urls = []
  const preferred = workspace.URLForApplicationToOpenContentType(type)
  if (!preferred.isNil()) urls.push(preferred.path.js)
  const all = workspace.URLsForApplicationsToOpenContentType(type)
  for (let i = 0; i < all.count; i++) urls.push(all.objectAtIndex(i).path.js)
  return JSON.stringify([...new Set(urls)].map(path => ({ path, name: $.NSFileManager.defaultManager.displayNameAtPath(path).js })))
}`

export function parseApplications(json: string): EditorApp[] {
  return (JSON.parse(json) as { path: string; name: string }[]).map(a => ({ id: a.path, name: (a.name || basename(a.path)).replace(/\.app$/, ''), path: a.path }))
}

export function macApps(): AppRegistry {
  return {
    async find(fileName) {
      // With its dot, because a name can end with something that looks like an option of the program.
      const extension = /\.[^./]+$/.exec(fileName)?.[0] ?? '.'
      return parseApplications(await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', SCRIPT, extension]))
    },
    async open(app, file) { await run('/usr/bin/open', ['-a', app.path, file]) },
  }
}
