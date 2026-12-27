// Tests skip themselves when their peer is missing: a Python package, OpenSSH, an emulator. On the build machines that must
// not happen unnoticed. Reads the JSON report of vitest and fails when a whole group of tests was skipped without being
// listed here. Single skipped tests inside of a group that ran, such as those of optional features, are only printed.
//   npx vitest run --reporter=default --reporter=json --outputFile.json=report.json; node scripts/check-skipped.mjs report.json
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const NOT_WINDOWS = ['darwin', 'linux']
/** `group` is the title of the outermost `describe`, or of the test itself. */
const EXPECTED = [
  { file: /^test\/interop\//, reason: 'needs servers that a person installs, or interop.yml' },
  { file: /^test\/main\/packaged\.test/, reason: 'runs in a step of its own after packing' },
  { file: /^test\/protocols\/smb\//, on: NOT_WINDOWS, reason: 'the servers need pywin32' },
  { file: /^test\/main\/(terminal|isolated)\.test/, group: /Windows|desktop/, on: NOT_WINDOWS, reason: 'about Windows' },
  { file: /^test\/(cli|core|protocols\/local|ui)\//, group: /Windows|uduck\.exe|batch files|current folder|registry|shell of this computer|in use|cannot read|damaged file/, on: NOT_WINDOWS, reason: 'about Windows' },
  { file: /^test\/main\/launchers\.test/, on: ['darwin'], reason: 'the packed application is tested instead' },
  { file: /^test\/main\/shell\.test/, group: /task bar button/, on: NOT_WINDOWS, reason: 'about Windows' },
  { file: /^test\/main\/programs\.test/, group: /mark any file as executable/, on: ['win32'], reason: 'about UNIX' },
  { file: /^test\/(core|protocols\/local)\//, group: /UNIX|folder for temporary files|permissions of a file/, on: ['win32'], reason: 'about UNIX' },
]

/** Groups of a report in which nothing ran, and the number of tests skipped elsewhere. */
export function findSkipped(report, root) {
  const base = root.replaceAll('\\', '/').replace(/\/?$/, '/')
  const groups = new Map()
  for (const { name, assertionResults } of report.testResults) {
    const file = name.replaceAll('\\', '/').replace(base, '')
    for (const { ancestorTitles: [group], title, status } of assertionResults) {
      const key = JSON.stringify([file, group ?? title])
      const entry = groups.get(key) ?? { file, group: group ?? title, skipped: 0, ran: 0 }
      if (status === 'passed' || status === 'failed') entry.ran++
      else entry.skipped++
      groups.set(key, entry)
    }
  }
  const all = [...groups.values()].filter(g => g.skipped > 0)
  return { missing: all.filter(g => g.ran === 0), partly: all.filter(g => g.ran > 0) }
}

export function reasonFor({ file, group }, platform) {
  return EXPECTED.find(e => e.file.test(file) && (!e.group || e.group.test(group)) && (!e.on || e.on.includes(platform)))?.reason
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { missing, partly } = findSkipped(JSON.parse(readFileSync(process.argv[2], 'utf8')), process.cwd())
  const line = g => `${g.file} > ${g.group} (${g.skipped})`
  for (const g of partly) console.log(`Partly skipped: ${line(g)}`)
  const unexpected = missing.filter(g => {
    const reason = reasonFor(g, process.platform)
    if (reason) console.log(`Skipped, ${reason}: ${line(g)}`)
    return !reason
  })
  if (unexpected.length) {
    console.error(`These tests did not run, probably because their peer is missing:\n${unexpected.map(line).join('\n')}`)
    process.exitCode = 1
  }
}
