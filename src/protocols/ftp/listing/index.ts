import { as400Parser, mvsParser, vmsParser } from './host.ts'
import { dosParser, eplfParser, netwareParser, os2Parser } from './pc.ts'
import { unixParser } from './unix.ts'
import type { LineParser, ParseContext } from './types.ts'

const PARSERS = { eplf: eplfParser, unix: unixParser, dos: dosParser, netware: netwareParser, vms: vmsParser, as400: as400Parser, os2: os2Parser, mvs: mvsParser }
type Format = keyof typeof PARSERS

/** The reply to SYST tells which format to expect; Windows servers can imitate UNIX and vice versa. */
const HINTS: [RegExp, Format][] = [[/VMS/i, 'vms'], [/^MVS|z\/OS/i, 'mvs'], [/OS\/400/i, 'as400'], [/NETWARE/i, 'netware'], [/OS\/2/i, 'os2'], [/Windows|WIN32/i, 'dos']]

/** Parser for the output of LIST. It settles on the format of the first line it understands and still accepts others afterwards. */
export function listParser(system: string, context: ParseContext): LineParser {
  const hint = HINTS.find(([pattern]) => pattern.test(system))?.[1] ?? 'eplf'
  let parsers = [hint, ...(Object.keys(PARSERS) as Format[]).filter(f => f !== hint)].map(f => PARSERS[f](context))
  return line => {
    for (const parser of parsers) {
      const entry = parser(line)
      if (entry === undefined) continue
      if (parser !== parsers[0]) parsers = [parser, ...parsers.filter(p => p !== parser)]
      return entry
    }
    return undefined
  }
}
