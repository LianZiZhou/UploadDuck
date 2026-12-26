// Compiles uduck.cs, the command line client of the packages for Windows.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

export function compile(file) {
  // Part of every Windows 10 and 11, like the .NET Framework that the program needs.
  const folder = join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET')
  const compiler = ['Framework64', 'Framework'].map(f => join(folder, f, 'v4.0.30319', 'csc.exe')).find(f => existsSync(f))
  if (!compiler) throw new Error('uduck.exe needs the compiler of the .NET Framework 4, which is part of Windows. Build the packages for Windows there.')
  mkdirSync(dirname(file), { recursive: true })
  execFileSync(compiler, ['/nologo', '/optimize+', '/warnaserror+', '/target:exe', '/platform:anycpu', `/out:${resolve(file)}`, join(import.meta.dirname, 'uduck.cs')], { stdio: ['ignore', 'inherit', 'inherit'] })
}
