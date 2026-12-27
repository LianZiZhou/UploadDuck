// Licences of everything the packaged application contains: packages that esbuild bundled, packages that electron-builder
// packs next to the bundles, and Electron.
//   node scripts/licenses.mjs                     writes THIRD-PARTY-NOTICES.txt and the list of the About window
//   node scripts/licenses.mjs --check             fails when these files are out of date
//   node scripts/licenses.mjs --packed=<folder>   compares the resources folder of a packed application with the list
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, matchesGlob } from 'node:path'
import { fileURLToPath } from 'node:url'
// Neither of them is a direct dependency: electron-updater ships js-yaml, electron-builder brings @electron/asar.
import { load as parseYaml } from 'js-yaml'

const NOTICES = 'THIRD-PARTY-NOTICES.txt'
const ABOUT = 'src/ui/windows/about/licenses.json'
/** Licences that allow redistribution in binary form, under any terms, as long as their text is included. */
const ALLOWED = new Set([
  '0BSD', 'Apache-2.0', 'BlueOak-1.0.0', 'BSD-2-Clause', 'BSD-3-Clause', 'BSL-1.0', 'CC0-1.0', 'ISC', 'MIT', 'MIT-0',
  'Python-2.0', 'Unicode-3.0', 'Unlicense', 'Zlib',
])
const MIT = `Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`

const readJson = file => JSON.parse(readFileSync(file, 'utf8'))
const unixLines = text => text.replaceAll('\r\n', '\n')
const nameOf = path => path.slice(path.lastIndexOf('node_modules/') + 13)

/** Evaluates an SPDX expression: one side of OR is enough, AND needs both, and the exception after WITH only permits more. */
export function isAllowed(expression) {
  const tokens = expression.match(/[()]|[^\s()]+/g) ?? []
  const term = () => {
    const token = tokens.shift()
    if (token !== '(') return (tokens[0] !== 'WITH' || tokens.splice(0, 2).length === 2) && ALLOWED.has(token)
    const value = any()
    return tokens.shift() === ')' && value
  }
  const all = () => { let value = term(); while (tokens[0] === 'AND') { tokens.shift(); value = term() && value } return value }
  const any = () => { let value = all(); while (tokens[0] === 'OR') { tokens.shift(); value = all() || value } return value }
  return any() && tokens.length === 0
}

/** Folders of the packages that contributed code to a bundle. */
export function bundledPackages(metafiles) {
  const inputs = metafiles.flatMap(m => Object.values(m.outputs)).flatMap(o => Object.entries(o.inputs))
  return new Set(inputs.filter(([, use]) => use.bytesInOutput > 0).map(([file]) => /^.*node_modules\/(?:@[^/]+\/)?[^/]+/.exec(file)?.[0]).filter(Boolean))
}

/**
 * Folders of the production packages that `files` of electron-builder.yml does not exclude. Packages for a single system
 * (the libraries of @napi-rs/keyring) are left out, so that the result is the same everywhere.
 */
export function packedPackages(lock, patterns) {
  const isPacked = path => patterns.filter(p => typeof p === 'string')
    .reduce((packed, p) => matchesGlob(`${path}/package.json`, p.replace(/^!/, '')) ? !p.startsWith('!') : packed, true)
  return new Set(Object.entries(lock.packages).filter(([path, entry]) => path && !entry.dev && !entry.os && isPacked(path)).map(([path]) => path))
}

export function readPackage(root, path) {
  const folder = join(root, path)
  const manifest = readJson(join(folder, 'package.json'))
  const name = nameOf(path)
  // Old packages have a list.
  const license = manifest.license ?? manifest.licenses?.map(l => l.type).join(' OR ')
  if (!license) throw new Error(`${name} declares no licence`)
  if (!isAllowed(license)) throw new Error(`${name}: the licence ${license} is not on the allow list of scripts/licenses.mjs`)
  const files = readdirSync(folder).filter(f => /^(licen[sc]e|copying|notice|unlicense)([-.].*)?$/i.test(f)).sort()
  if (!files.length && license !== 'MIT') throw new Error(`${name} has no licence file`)
  const author = manifest.author?.name ?? manifest.author ?? `the authors of ${name}`
  const text = files.length ? files.map(f => unixLines(readFileSync(join(folder, f), 'utf8')).trim()).join('\n\n') : `The MIT License (MIT)\n\nCopyright (c) ${author}\n\n${MIT}`
  return { name, version: manifest.version, license, text }
}

/** Same texts are stored once. */
export function collect(root, paths) {
  const order = (a, b) => a < b ? -1 : a > b ? 1 : 0
  const unique = new Map([...paths].map(path => readPackage(root, path)).map(p => [`${p.name}@${p.version}`, p]))
  const texts = []
  const packages = [...unique.values()].sort((a, b) => order(a.name, b.name) || order(a.version, b.version)).map(({ text, ...p }) => {
    if (!texts.includes(text)) texts.push(text)
    return { ...p, text: texts.indexOf(text) }
  })
  return { packages, texts }
}

export function renderNotices({ packages, texts }) {
  const rule = '='.repeat(80)
  return [
    'THIRD-PARTY SOFTWARE IN UPLOADDUCK', '',
    'UploadDuck contains the packages below. This file is generated by scripts/licenses.mjs.', '',
    'Electron contains Chromium and Node.js. Their licences are in the file LICENSES.chromium.html of the installed',
    'application. The native library of @napi-rs/keyring contains Rust crates, whose licences are in the file',
    'LICENSE.third-party.md next to that library.', '',
    ...packages.map(p => `${p.name} ${p.version} (${p.license})`), '',
    ...texts.flatMap((text, i) => [rule, ...packages.filter(p => p.text === i).map(p => `${p.name} ${p.version}`), rule, '', text, '']),
  ].join('\n')
}

/** Crates of the libraries installed for this system, from the table `| crate | version | licence |` that they bring along. */
export function checkCrates(markdown, name) {
  const rows = [...markdown.matchAll(/^\| ([\w-]+) \| (\d[^ |]*) \| ([^|]+) \|$/gm)]
  if (!rows.length) throw new Error(`${name} does not list its crates`)
  for (const [, crate, version, license] of rows) if (!isAllowed(license.trim())) throw new Error(`${name}: ${crate} ${version} has the licence ${license.trim()}, which is not on the allow list`)
}

/** `node_modules` folder and package names of an app.asar. */
async function comparePacked(resources, { packages }) {
  const { listPackage } = await import('@electron/asar')
  const listed = new Set(packages.map(p => p.name))
  const found = listPackage(join(resources, 'app.asar'), {}).map(f => f.replaceAll('\\', '/').slice(1))
    .filter(f => /(^|\/)node_modules\/(@[^/]+\/)?[^/]+\/package\.json$/.test(f)).map(f => nameOf(f.slice(0, -13)))
  const native = found.filter(name => name.startsWith('@napi-rs/keyring-'))
  const problems = found.filter(name => !listed.has(name) && !native.includes(name)).map(name => `${name} is packed but not listed`)
  if (!native.length) problems.push('the native library of @napi-rs/keyring is missing')
  for (const name of native) if (!existsSync(join(resources, 'app.asar.unpacked/node_modules', name, 'LICENSE.third-party.md'))) problems.push(`${name} is packed without LICENSE.third-party.md`)
  if (!existsSync(join(resources, NOTICES))) problems.push(`${NOTICES} is missing`)
  if (problems.length) throw new Error(problems.join('\n'))
  console.log(`${found.length} packed packages, all of them listed.`)
}

function bundle(root) {
  mkdirSync(join(root, '.tmp'), { recursive: true })
  const folder = mkdtempSync(join(root, '.tmp/licenses-'))
  try {
    const metafile = join(folder, 'meta.json')
    // build.mjs only empties output folders below .tmp/ when they are given with a slash.
    const out = `.tmp/${folder.replaceAll('\\', '/').split('/').pop()}/dist`
    const { status } = spawnSync(process.execPath, ['scripts/build.mjs', `--out=${out}`, `--metafile=${metafile}`], { cwd: root, stdio: 'inherit' })
    if (status !== 0) throw new Error('The build failed')
    return readJson(metafile)
  } finally { rmSync(folder, { recursive: true, force: true }) }
}

async function main(args) {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const lock = readJson(join(root, 'package-lock.json'))
  const packed = packedPackages(lock, parseYaml(readFileSync(join(root, 'electron-builder.yml'), 'utf8')).files)
  const data = collect(root, [...bundledPackages(bundle(root)), ...packed, 'node_modules/electron'])
  const native = readdirSync(join(root, 'node_modules/@napi-rs')).filter(n => n.startsWith('keyring-'))
  if (!native.length) throw new Error('No native library of @napi-rs/keyring is installed')
  for (const n of native) checkCrates(readFileSync(join(root, 'node_modules/@napi-rs', n, 'LICENSE.third-party.md'), 'utf8'), n)

  const files = { [NOTICES]: renderNotices(data), [ABOUT]: JSON.stringify(data, null, 1) + '\n' }
  if (args.includes('--check')) {
    const stale = Object.entries(files).filter(([f, content]) => !existsSync(join(root, f)) || unixLines(readFileSync(join(root, f), 'utf8')) !== content).map(([f]) => f)
    if (stale.length) throw new Error(`Out of date, run node scripts/licenses.mjs: ${stale.join(', ')}`)
  } else if (!args.some(a => a.startsWith('--packed='))) for (const [f, content] of Object.entries(files)) writeFileSync(join(root, f), content)
  const resources = args.find(a => a.startsWith('--packed='))?.slice(9)
  if (resources) await comparePacked(resources, data)
  console.log(`${data.packages.length} packages: ${[...new Set(data.packages.map(p => p.license))].sort().join(', ')}`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2)).catch(e => { console.error(e.message); process.exitCode = 1 })
}
