/** Text for sizes, speeds, durations, dates, kinds and icons. Unknown values are shown as `--`. */
import type { PathRef, RemoteItem } from '../../../core/contracts/index.ts'
import { extname } from '../../../core/util/paths.ts'
import { formatLocale, t, tn } from '../../../shared/i18n.ts'

export const UNKNOWN = '--'
const UNITS = ['{0} KB', '{0} MB', '{0} GB', '{0} TB', '{0} PB', '{0} EB']

const cache = new Map<string, Intl.NumberFormat | Intl.DateTimeFormat>()
function cached<F extends Intl.NumberFormat | Intl.DateTimeFormat>(kind: string, create: (locale: string) => F): F {
  const key = `${formatLocale()}/${kind}`
  let format = cache.get(key) as F | undefined
  if (!format) cache.set(key, format = create(formatLocale()))
  return format
}

export function formatNumber(n: number, digits = 0): string {
  return cached(`n${digits}`, l => new Intl.NumberFormat(l, { minimumFractionDigits: digits, maximumFractionDigits: digits })).format(n)
}

/** `512 B`, `1.8 MB`, in French `1,8 Mo`; units are powers of 1024. */
export function formatSize(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return UNKNOWN
  if (bytes < 1024) return t('{0} B', formatNumber(bytes))
  let value = bytes / 1024
  let unit = 0
  // 1023.95 would be rounded to `1,024.0`.
  while (value >= 1023.95 && unit < UNITS.length - 1) { value /= 1024; unit++ }
  return t(UNITS[unit]!, formatNumber(value, 1))
}

/** `1.8 MB (1,830,112 bytes)` */
export function formatSizeExact(bytes: number | undefined): string {
  if (bytes === undefined || bytes < 0) return UNKNOWN
  const exact = tn(bytes, '1 byte', '{0} bytes')
  return bytes < 1024 ? exact : `${formatSize(bytes)} (${exact})`
}

/** `412.3 KB/sec` */
export function formatSpeed(bytesPerSecond: number | undefined): string {
  return bytesPerSecond === undefined || bytesPerSecond < 0 ? UNKNOWN : t('{0}/sec', formatSize(Math.round(bytesPerSecond)))
}

/** `1.7 MB of 4.9 MB (35%)`; without a known total only the first part. */
export function formatProgress(transferred: number, total: number | undefined): string {
  if (total === undefined) return formatSize(transferred)
  const percent = total > 0 ? Math.min(100, Math.floor(transferred / total * 100)) : 100
  return t('{0} of {1} ({2}%)', formatSize(transferred), formatSize(total), percent)
}

/** `8 seconds`, `5 minutes`, `2 hours 10 minutes`, `3 days` */
export function formatDuration(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return UNKNOWN
  const s = Math.round(seconds)
  if (s < 60) return tn(s, '1 second', '{0} seconds')
  const m = Math.round(s / 60)
  if (m < 60) return tn(m, '1 minute', '{0} minutes')
  const h = Math.floor(m / 60)
  if (h < 24) return tn(h, '1 hour', '{0} hours') + (m % 60 ? ' ' + tn(m % 60, '1 minute', '{0} minutes') : '')
  return tn(Math.round(h / 24), '1 day', '{0} days')
}

/** `6/1/2026 9:30 AM` in local time, for list columns. */
export function formatDate(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return UNKNOWN
  const day = cached('day', l => new Intl.DateTimeFormat(l, { year: 'numeric', month: 'numeric', day: 'numeric' }))
  const time = cached('time', l => new Intl.DateTimeFormat(l, { timeStyle: 'short' }))
  return `${day.format(ms)} ${time.format(ms)}`
}

/** `Monday, June 1, 2026 9:30:00 AM` in local time, for property sheets. */
export function formatDateLong(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return UNKNOWN
  const day = cached('longday', l => new Intl.DateTimeFormat(l, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }))
  const time = cached('longtime', l => new Intl.DateTimeFormat(l, { timeStyle: 'medium' }))
  return `${day.format(ms)} ${time.format(ms)}`
}

/** Icon name, kind text and extensions. */
const KINDS: [icon: string, kind: string, extensions: string][] = [
  ['file-text', 'Text Document', 'txt'], ['file-text', 'Log File', 'log'], ['file-text', 'Markdown Document', 'md markdown'],
  ['file-doc', 'Rich Text Document', 'rtf'], ['file-doc', 'Word Document', 'doc docx docm odt'], ['file-text', 'CSV Document', 'csv tsv'],
  ['file-doc', 'Excel Worksheet', 'xls xlsx xlsm ods'], ['file-doc', 'PowerPoint Presentation', 'ppt pptx pptm odp'], ['file-pdf', 'PDF Document', 'pdf'],
  ['file-web', 'HTML Document', 'html htm xhtml'], ['file-web', 'Style Sheet', 'css scss sass less'], ['file-code', 'JavaScript File', 'js mjs cjs jsx'],
  ['file-code', 'TypeScript File', 'ts tsx mts cts'], ['file-code', 'JSON File', 'json'], ['file-code', 'XML Document', 'xml xsl xsd plist'],
  ['file-code', 'YAML File', 'yml yaml'], ['file-code', 'PHP Script', 'php phtml'], ['file-code', 'Python Script', 'py'], ['file-code', 'Shell Script', 'sh bash zsh'],
  ['file-code', 'Configuration Settings', 'ini conf cfg toml'], ['file-code', 'Source File', 'c h cc cpp hpp cs java go rs rb pl swift kt sql lua'],
  ['file-image', 'JPEG Image', 'jpg jpeg'], ['file-image', 'PNG Image', 'png'], ['file-image', 'GIF Image', 'gif'], ['file-image', 'Bitmap Image', 'bmp'],
  ['file-image', 'TIFF Image', 'tif tiff'], ['file-image', 'SVG Image', 'svg'], ['file-image', 'WebP Image', 'webp'], ['file-image', 'Icon', 'ico'], ['file-image', 'Image', 'heic heif avif psd raw cr2 nef'],
  ['file-audio', 'Sound', 'mp3 wav ogg flac m4a aac wma aiff mid'], ['file-video', 'Video Clip', 'mp4 m4v mov avi mkv webm wmv mpg mpeg flv'],
  ['file-archive', 'ZIP Archive', 'zip'], ['file-archive', 'Compressed Archive', 'tar gz tgz bz2 tbz xz 7z rar zst cab'], ['file-archive', 'Disk Image', 'iso dmg img'],
  ['file-exe', 'Application', 'exe com'], ['file-exe', 'Installer Package', 'msi pkg deb rpm appimage'], ['file-exe', 'Batch File', 'bat cmd ps1'], ['file-exe', 'Application Extension', 'dll so dylib'],
]
const byExtension = new Map(KINDS.flatMap(([icon, kind, extensions]) => extensions.split(' ').map(e => [e, { icon, kind }] as const)))

/** Explorer style type name: `HTML Document`, `XYZ File`, `Folder`. */
export function formatKind(item: PathRef & { linkTargetType?: 'file' | 'directory' }): string {
  if (item.type === 'volume') return t('Volume')
  if (item.type === 'directory') return t('Folder')
  if (item.type === 'symlink') return item.linkTargetType === 'directory' ? t('Symbolic Link (Folder)') : t('Symbolic Link (File)')
  const extension = extname(item.path)
  const known = byExtension.get(extension.toLowerCase())
  return known ? t(known.kind) : extension ? t('{0} File', extension.toUpperCase()) : t('File')
}

/** Icon of the kit set plus overlay, in the form `ListView` expects. */
export function itemIcon(item: PathRef & Partial<Pick<RemoteItem, 'attributes' | 'linkTargetType'>>): { name: string; badge?: string; ghosted?: boolean } {
  const ghosted = item.attributes?.previousVersion || item.attributes?.trashed || item.attributes?.incompleteUpload
  const base = { ...(ghosted && { ghosted: true }) }
  if (item.type === 'volume') return { name: 'volume', ...base }
  if (item.type === 'directory') return { name: 'folder', ...base }
  const name = byExtension.get(extname(item.path).toLowerCase())?.icon ?? 'file'
  if (item.type === 'symlink') return { name: item.linkTargetType === 'directory' ? 'folder' : name, badge: 'symlink', ...base }
  return { name, ...base }
}
