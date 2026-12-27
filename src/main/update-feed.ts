/** Whether the `app-update.yml` of electron-builder leads to a server without encryption. This computer needs none. */
export function insecureFeed(config: string): boolean {
  const value = (key: string) => new RegExp(`^\\s*${key}:\\s*["']?([^"'\\s]+)`, 'im').exec(config)?.[1]
  const address = value('url') ?? `${value('protocol') ?? 'https'}://${value('host') ?? ''}`
  return /^http:/i.test(address) && !/^http:\/\/(127\.0\.0\.1|localhost)([:/]|$)/i.test(address)
}

const CHARACTERS: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

/** Release notes as text: GitHub delivers them as HTML. */
export function plainText(notes: string): string {
  if (!/<\/?[a-z][^>]*>/i.test(notes)) return notes.trim()
  return notes.replace(/\s+/g, ' ')
    .replace(/<li[^>]*>/gi, '\n• ').replace(/<br\s*\/?>|<\/tr>/gi, '\n').replace(/<\/?(p|h\d|pre|blockquote)( [^>]*)?>|<\/(ul|ol)>/gi, '\n\n').replace(/<[^>]*>/g, '')
    .replace(/&(?:#(\d+)|#x([\da-f]+)|(\w+));/gi, (whole, decimal?: string, hex?: string, name?: string) => name ? CHARACTERS[name.toLowerCase()] ?? whole : String.fromCodePoint(Math.min(decimal ? Number(decimal) : parseInt(hex!, 16), 0x10ffff)))
    .split('\n').map(line => line.trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim()
}
