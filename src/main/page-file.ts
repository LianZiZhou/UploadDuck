import { join, normalize, sep } from 'node:path'

/** File below the folder `pages` for a URL path, or undefined for anything outside. */
export function pageFile(pages: string, pathname: string): string | undefined {
  let name: string
  try { name = decodeURIComponent(pathname) } catch { return undefined }
  const file = normalize(join(pages, name))
  return !name.includes('\0') && file.startsWith(pages + sep) ? file : undefined
}
