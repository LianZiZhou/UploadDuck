import type { OptionReader } from '../../core/contracts/index.ts'
import { GOOGLE_TYPE } from './types.ts'

/** How a Google document, which has no bytes of its own, appears as a file. */
export interface DocumentView {
  extension: string
  /** Export format, or undefined for a small file that links to the online editor. */
  exportType?: string
}

const TYPES: Record<string, string> = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', odt: 'application/vnd.oasis.opendocument.text',
  rtf: 'application/rtf', pdf: 'application/pdf', txt: 'text/plain', html: 'text/html', zip: 'application/zip', epub: 'application/epub+zip', md: 'text/markdown',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ods: 'application/vnd.oasis.opendocument.spreadsheet',
  csv: 'text/csv', tsv: 'text/tab-separated-values',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', odp: 'application/vnd.oasis.opendocument.presentation',
  jpg: 'image/jpeg', png: 'image/png', svg: 'image/svg+xml', json: 'application/vnd.google-apps.script+json',
}
/** Formats of `files.export` by document type; the first one is the default. */
const EXPORTS: Record<string, string[]> = {
  document: ['docx', 'odt', 'rtf', 'pdf', 'txt', 'html', 'zip', 'epub', 'md'],
  spreadsheet: ['xlsx', 'ods', 'pdf', 'zip', 'csv', 'tsv'],
  presentation: ['pptx', 'odp', 'pdf', 'txt'],
  drawing: ['pdf', 'jpg', 'png', 'svg'],
  script: ['json'],
}
const LINKS = ['url', 'webloc', 'desktop']
/** Types with this prefix that are not documents; some of them stand for ordinary files. */
const OTHER = new Set(['folder', 'shortcut', 'audio', 'file', 'photo', 'unknown', 'video'])

export function isDocument(mimeType: string): boolean {
  return mimeType.startsWith(GOOGLE_TYPE) && !OTHER.has(mimeType.slice(GOOGLE_TYPE.length))
}

/**
 * Options: `googledrive.docs.export` exports documents instead of showing links; `googledrive.docs.<type>` selects the format
 * (`docx`, `pdf`, ... or `link`); `googledrive.docs.link.format` is `url`, `webloc` or `desktop`.
 */
export function documentViews(options: OptionReader): (mimeType: string) => DocumentView | undefined {
  const preferred = options.getString('googledrive.docs.link.format', '')
  const link: DocumentView = { extension: LINKS.includes(preferred) ? preferred : process.platform === 'win32' ? 'url' : process.platform === 'darwin' ? 'webloc' : 'desktop' }
  const exporting = options.getBoolean('googledrive.docs.export', false)
  return mimeType => {
    if (!isDocument(mimeType)) return undefined
    const type = mimeType.slice(GOOGLE_TYPE.length)
    const formats = Object.hasOwn(EXPORTS, type) ? EXPORTS[type] : undefined
    if (!exporting || !formats) return link
    const format = options.getString(`googledrive.docs.${type}`, formats[0]!).trim().toLowerCase()
    if (format === 'link') return link
    const extension = formats.includes(format) ? format : formats[0]!
    return { extension, exportType: TYPES[extension]! }
  }
}

const escapeXml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** Content of the file that opens a document in the web browser. */
export function linkContent(extension: string, name: string, url: string): Buffer {
  switch (extension) {
    case 'webloc': return Buffer.from([
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      `<plist version="1.0"><dict><key>URL</key><string>${escapeXml(url)}</string></dict></plist>`, '',
    ].join('\n'))
    case 'desktop': return Buffer.from(`[Desktop Entry]\nType=Link\nName=${name.replace(/[\\\r\n]/g, ' ')}\nURL=${url}\n`)
    default: return Buffer.from(`[InternetShortcut]\r\nURL=${url}\r\n`)
  }
}
