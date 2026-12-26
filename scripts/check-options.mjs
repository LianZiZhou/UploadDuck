// Compares the options declared in src/shared/defaults.ts with the code. Fails when
//   - a declared option, or a property of an included connection profile, is read nowhere,
//   - the code reads an option that is not declared,
//   - an option has no description on the page Advanced of the preferences.
import { globSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
// The TypeScript parser of vitest.
import { parseAst } from 'rolldown/parseAst'

/** Read on purpose without a default: being unset has a meaning of its own. */
const WITHOUT_DEFAULT = ['ftp.tls.implicit', 'webdav.basic.preemptive', 's3.upload.multipart.parts', 's3.storage.class.options', 's3.acl.default']
/** One key per connection profile or service. */
const FAMILIES = [/^profiles\.enable\./, /\.oauth\.(client(id|secret)|redirecturi|\0)$/]
/** Offer options for editing, which does not give them an effect. */
const EDITORS = /^src\/(shared\/defaults\.ts|ui\/windows\/preferences\/|ui\/dev\/)/

const isOption = text => /^[a-z][\w-]*(\.[\w-]+)+$/i.test(text)
/** Unknown parts of a composed key. */
const ANY = '\0'

/** Possible values of an expression that is a text. */
function texts(node) {
  switch (node?.type) {
    case 'Literal': return [typeof node.value === 'string' ? node.value : ANY]
    case 'TemplateLiteral': return node.quasis.reduce((all, quasi, i) => combine(i ? combine(all, texts(node.expressions[i - 1])) : all, [quasi.value.cooked]), [''])
    case 'BinaryExpression': return node.operator === '+' ? combine(texts(node.left), texts(node.right)) : [ANY]
    case 'ConditionalExpression': return [...texts(node.consequent), ...texts(node.alternate)]
    case 'ParenthesizedExpression': case 'TSNonNullExpression': case 'TSAsExpression': case 'TSSatisfiesExpression': return texts(node.expression)
    default: return [ANY]
  }
}
const combine = (a, b) => a.flatMap(x => b.map(y => x + y))
const nameOf = node => node?.type === 'Identifier' || node?.type === 'PrivateIdentifier' ? node.name : node?.type === 'MemberExpression' && !node.computed ? nameOf(node.property) : node?.type === 'CallExpression' ? nameOf(node.callee) : ''
const isReader = node => /(options|prefs|preferences|settings|reader|store)$/i.test(nameOf(node))

/** Keys that a file reads for certain, and all texts in it that could be keys. */
export function readOptions(source, file = 'a.ts') {
  const reads = [], mentioned = []
  const visit = (node, written) => {
    if (Array.isArray(node)) { for (const n of node) visit(n, written); return }
    if (typeof node?.type !== 'string') return
    if (node.type === 'CallExpression') {
      const { callee, arguments: [first, second] } = node, method = callee.type === 'MemberExpression' ? nameOf(callee) : ''
      if (/^get(String|Number|Boolean|List)$/.test(method) || (method === 'get' && isReader(callee.object))) reads.push(...texts(first))
      // Writing an option does not use it.
      const target = method === 'set' ? first : method === 'call' && first?.value === 'prefs.set' ? second : undefined
      if (target) { visit(callee); for (const argument of node.arguments) if (argument !== target) visit(argument); return }
    }
    if (node.type === 'MemberExpression' && node.computed && isReader(node.object)) reads.push(...texts(node.property).filter(isOption))
    if (node.type === 'Literal' || node.type === 'TemplateLiteral' || node.type === 'BinaryExpression') mentioned.push(...texts(node))
    for (const [key, value] of Object.entries(node)) if (value !== null && typeof value === 'object' && key !== 'typeAnnotation') visit(value)
  }
  visit(parseAst(source, { lang: file.endsWith('x') ? 'tsx' : 'ts' }).body)
  // A composed text says something about an option only if it begins like one.
  return { reads: reads.filter(k => k !== ANY), mentioned: mentioned.filter(k => isOption(k) || /^[a-z][\w-]*\.[^\0]*\0/i.test(k)) }
}

const matches = (pattern, key) => new RegExp(`^${pattern.split(ANY).map(p => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.+')}$`).test(key)

export function findProblems({ files, declared, described, properties }) {
  const known = [], problems = []
  for (const [file, source] of Object.entries(files)) {
    if (EDITORS.test(file)) continue
    const { reads, mentioned } = readOptions(source, file)
    known.push(...reads, ...mentioned)
    for (const key of new Set(reads)) {
      // Names without a dot are properties of profiles in the notation of Cyberduck, such as `role_arn`.
      if (!key.includes('.') || WITHOUT_DEFAULT.includes(key) || FAMILIES.some(f => f.test(key)) || declared.some(d => matches(key, d))) continue
      problems.push(`${file} reads ${key.replaceAll(ANY, '*')}, which is not declared in src/shared/defaults.ts`)
    }
  }
  const patterns = [...new Set(known)]
  const isUsed = key => patterns.some(p => p === key || (p.includes(ANY) && matches(p, key)))
  problems.push(...declared.filter(k => !isUsed(k)).map(k => `${k} is declared, but nothing reads it`))
  problems.push(...properties.filter(k => !isUsed(k) && !declared.includes(k)).map(k => `${k} is set by an included connection profile, but nothing reads it`))
  problems.push(...declared.filter(k => !described(k)).map(k => `${k} has no description in src/ui/windows/preferences/catalogue.ts`))
  return problems
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.chdir(fileURLToPath(new URL('..', import.meta.url)))
  const { DEFAULTS } = await import('../src/shared/defaults.ts')
  const { hasDescription } = await import('../src/ui/windows/preferences/catalogue.ts')
  const paths = globSync('src/**/*.{ts,tsx}').map(f => f.replaceAll('\\', '/')).sort()
  const profiles = globSync('resources/profiles/*.json').flatMap(f => JSON.parse(readFileSync(f, 'utf8')))
  const problems = findProblems({
    files: Object.fromEntries(paths.map(f => [f, readFileSync(f, 'utf8')])), declared: Object.keys(DEFAULTS), described: hasDescription,
    properties: [...new Set(profiles.flatMap(p => Object.keys(p.properties ?? {})))],
  })
  if (problems.length) { console.error(problems.join('\n')); process.exitCode = 1 } else console.log(`${Object.keys(DEFAULTS).length} options are declared, read and described.`)
}
