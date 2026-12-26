import { isPositive, replyBody } from './reply.ts'
import type { Reply } from './reply.ts'

const SITE_COMMANDS = ['CHMOD', 'CHGRP', 'CHOWN', 'UTIME', 'SYMLINK', 'RMDIR'] as const
export type SiteCommand = typeof SITE_COMMANDS[number]

/** What the server announced with FEAT and SITE HELP. */
export class Capabilities {
  /** Upper-case command or extension name with its parameters. */
  readonly #features = new Map<string, string>()
  readonly #site = new Set<string>()
  /** The server answered to FEAT. */
  known = false
  /** SITE HELP or FEAT named at least one SITE command, so that the others can be considered missing. */
  siteKnown = false

  /** A later reply takes precedence, since servers announce more after AUTH and login. */
  addFeatures(reply: Reply): void {
    if (!isPositive(reply)) return
    this.known = true
    const found = new Map<string, string>()
    for (const line of replyBody(reply)) {
      const [, name = '', parameters = ''] = /^\s*(\S+)\s*(.*)$/.exec(line) ?? []
      if (name.toUpperCase() === 'SITE') this.#addSite(parameters.toUpperCase())
      else if (name) found.set(name.toUpperCase(), [found.get(name.toUpperCase()), parameters].filter(Boolean).join(' '))
    }
    for (const [name, parameters] of found) this.#features.set(name, parameters)
  }

  addSiteHelp(reply: Reply): void {
    if (isPositive(reply)) for (const line of reply.lines) this.#addSite(line)
  }

  /** An asterisk marks commands that are recognised but not implemented. */
  #addSite(text: string): void {
    for (const [, name = ''] of text.matchAll(/\b([A-Z]+)\b(?!\*)/g)) {
      if ((SITE_COMMANDS as readonly string[]).includes(name)) { this.#site.add(name); this.siteKnown = true }
    }
  }

  has(feature: string): boolean { return this.#features.has(feature) }
  parameters(feature: string): string { return this.#features.get(feature) ?? '' }
  hasSite(command: SiteCommand): boolean { return this.#site.has(command) }
  removeSite(command: SiteCommand): void { this.#site.delete(command) }

  /** `AUTH TLS`, `AUTH SSL;TLS`, `AUTH TLS-C` ... */
  get tls(): boolean { return /TLS|SSL/i.test(this.parameters('AUTH')) }
}
