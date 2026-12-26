/**
 * Google Drive names may contain slashes and may be `.` or `..`, none of which can be a path segment. They are shown with
 * look-alike characters; the mapping is reversed when names are sent, so that a rename keeps the slashes.
 */
const SLASH = '\u2215'
const DOT = '\uff0e'

export function toSegment(name: string): string {
  if (name === '.' || name === '..') return name.replaceAll('.', DOT)
  return name.replaceAll('/', SLASH) || 'Untitled'
}

export function toName(segment: string): string {
  if (segment === DOT || segment === DOT + DOT) return segment.replaceAll(DOT, '.')
  return segment.replaceAll(SLASH, '/')
}

/** All names under which an item shown as `segment` may be stored. `extension` was possibly added to a Google document. */
export function storedNames(segment: string, extensions: string[]): string[] {
  const names = new Set([toName(segment), segment])
  const dot = segment.lastIndexOf('.')
  if (dot > 0 && extensions.includes(segment.slice(dot + 1).toLowerCase())) for (const n of [...names]) names.add(n.slice(0, dot))
  for (const n of [...names]) names.add(n.normalize('NFC')).add(n.normalize('NFD'))
  return [...names]
}
