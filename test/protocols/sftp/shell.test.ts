import { execFileSync } from 'node:child_process'
import { expect, it } from 'vitest'
import { quote } from '../../../src/protocols/sftp/shell.ts'
import { posixShell } from './server.ts'

const NAMES = ['plain', "it's", '$(touch x) `touch y` $HOME', 'a\nb', '-rf', 'back\\slash', "a\\'; echo injected; #", 'ends with \\', '"!*?[x]~', "''", '']
it.skipIf(!posixShell)('quotes names for sh', () => {
  // Not as an argument, which the shell of Git for Windows would unquote itself.
  for (const name of NAMES) expect(execFileSync(posixShell!, [], { input: `printf '%s|' ${quote(name)}\n` }).toString()).toBe(`${name}|`)
})
it('leaves no backslash inside quotes, where fish does not take it literally', () => {
  // The login shell reads the folder of a command. For fish, `\\'` inside single quotes does not end them.
  for (const name of NAMES) for (const part of quote(name).match(/'[^']*'|\\./g) ?? []) if (part.startsWith("'")) expect(part).not.toContain('\\')
})
