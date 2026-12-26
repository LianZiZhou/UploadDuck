// Texts of the user interface and their translations in src/locales/<tag>.json.
//   node scripts/i18n.mjs [<tag>...]            checks sources and catalogues; exit code 1 on errors. Named languages also show warnings.
//   node scripts/i18n.mjs texts                 JSON of all texts with file and line
//   node scripts/i18n.mjs missing <tag>         JSON of the texts without translation, to be filled in
//   node scripts/i18n.mjs merge <tag> [<file>]  adds the translations of a JSON file, drops obsolete ones, assigns mnemonics, sorts
import { globSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { posix } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseAst } from 'rolldown/parseAst'

// ---- what the extractor has to be told

/** Constants whose texts reach t() at another place: file, name and path to the texts; `*` stands for every element or member. */
const TABLES = {
  commands: ['src/shared/commands.ts', 'COMMANDS', '*.1'],
  menus: ['src/shared/commands.ts', 'MENUS', '*.label'],
  errorTitles: ['src/core/errors.ts', 'TITLES', '*'],
  kinds: ['src/ui/windows/shared/format.ts', 'KINDS', '*.1'],
  exists: ['src/ui/windows/shared/TransferPromptDialog.tsx', 'EXISTS', '*.1'],
  sync: ['src/ui/windows/shared/TransferPromptDialog.tsx', 'SYNC', '*.1'],
  columns: ['src/ui/windows/browser/columns.ts', 'COLUMNS', '*.label'],
  toolbar: ['src/ui/windows/browser/toolbar-config.ts', 'SPECIAL', '*.label'],
  bookmarkSizes: ['src/ui/windows/browser/BookmarksView.tsx', 'SIZES', '*.1'],
  regions: ['src/ui/windows/preferences/choices.ts', 'REGION_NAMES', '*.1'],
  pages: ['src/ui/windows/preferences/index.tsx', 'PAGES', '*.label'],
  strength: ['src/ui/windows/browser/dialogs/strength.ts', 'LABELS', '*'],
  keyFilters: ['src/ui/windows/shared/PathField.tsx', 'KEY_FILTERS', '*.name'],
  certificateFilters: ['src/ui/windows/shared/PathField.tsx', 'CERTIFICATE_FILTERS', '*.name'],
  permissionClasses: ['src/ui/windows/shared/PermissionGrid.tsx', 'CLASSES', '*.0'],
  permissionBits: ['src/ui/windows/shared/PermissionGrid.tsx', 'CLASSES', '*.3'],
  registrations: ['src/ui/windows/preferences/oauth.ts', 'REGISTRATIONS', '*.steps'],
  registration: ['src/ui/windows/preferences/oauth.ts', 'GENERAL', 'steps'],
  transferStatus: ['src/core/transfer/units.ts', 'MESSAGES', '*'],
  ticketPlaces: ['src/core/kerberos/ccache.ts', 'SYSTEM_CACHES', '*'],
  transferResult: ['src/core/transfer/queue.ts', 'COMPLETE', '*'],
}

/** Expressions passed to t() that the extractor cannot follow, with the table they come from or `engine`. */
const DYNAMIC = {
  'src/main/index.ts': { 'error.message': 'engine', title: 'engine', message: 'engine' },
  'src/main/menu.ts': { 'spec.label': 'commands', 'c.label': 'columns', 'menu.label': 'menus' },
  'src/main/platform.ts': { title: 'engine', body: 'engine' },
  'src/ui/windows/activity/index.tsx': { 'activity.title': 'engine', 'activity.status': 'engine' },
  'src/ui/windows/bookmark/HostForm.tsx': { 'reachability.reason': 'engine', 'd.usernamePlaceholder': 'engine', 'd.passwordPlaceholder': 'engine', 'd.regionLabel': 'engine' },
  'src/ui/windows/browser/bookmarks.ts': { 's.reason': 'engine' },
  'src/ui/windows/browser/BookmarksView.tsx': { label: 'bookmarkSizes' },
  'src/ui/windows/browser/FilesView.tsx': { 'spec.label': 'columns' },
  'src/ui/windows/browser/dialogs/NewFolderDialog.tsx': { 'level.label': 'strength', 'r.label': 'engine' },
  'src/ui/windows/browser/dialogs/ShareDialog.tsx': { 'c.label': 'engine' },
  'src/ui/windows/info/controls.tsx': { 'entry.label': 'engine' },
  'src/ui/windows/browser/menus.ts': { 'u.label': 'engine', 'c.label': 'columns', 'spec.label': 'commands', 'm.label': 'menus' },
  'src/ui/windows/browser/print.ts': { 'c.label': 'columns' },
  'src/ui/windows/browser/session.ts': { 'm.message': 'engine' },
  'src/ui/windows/browser/toolbar-config.ts': { 'special.label': 'toolbar', 'command(id).label': 'commands' },
  'src/ui/windows/info/AclTab.tsx': { 'r.entry.displayName': 'engine', 'g.label': 'engine', 'template.placeholder': 'engine' },
  'src/ui/windows/info/CdnTab.tsx': { 'd.status': 'engine' },
  'src/ui/windows/info/StorageTab.tsx': { 'c.label': 'engine', 'o.label': 'engine', 'u.label': 'engine', 'region.label': 'engine' },
  'src/ui/windows/preferences/choices.ts': { name: 'regions' },
  'src/ui/windows/preferences/index.tsx': { 'page.label': 'pages', 'p.label': 'pages' },
  'src/ui/windows/preferences/pages/OAuth.tsx': { steps: 'registrations' },
  'src/ui/windows/shared/CertificateDialog.tsx': { 'request.reason': 'engine' },
  'src/ui/windows/shared/LoginDialog.tsx': { 'prompt.title': 'engine', 'prompt.reason': 'engine', 'fields.username.label': 'engine', 'fields.password.label': 'engine', 'descriptor.usernamePlaceholder': 'engine' },
  'src/ui/windows/shared/MessagePrompts.tsx': { 'request.title': 'engine', 'request.message': 'engine', 'request.ok': 'engine', other: 'engine', 'request.cancel': 'engine' },
  'src/ui/windows/shared/PathField.tsx': { 'f.name': 'certificateFilters' },
  'src/ui/windows/shared/PermissionGrid.tsx': { name: 'permissionClasses', label: 'permissionBits' },
  'src/ui/windows/shared/TransferPromptDialog.tsx': { label: 'exists', 'item.warning': 'engine' },
  'src/ui/windows/shared/errors.ts': { 'e.title': 'engine', 'e.message': 'engine' },
  'src/ui/windows/shared/format.ts': { 'known.kind': 'kinds' },
  'src/ui/windows/shared/prompts.tsx': { 'request.title': 'engine', 'request.message': 'engine' },
  'src/ui/windows/transfers/Details.tsx': { 'one.error.title': 'engine', 'one.error.message': 'engine' },
  'src/ui/windows/transfers/model.ts': { 'x.message': 'engine', 'x.error.title': 'engine', 'x.error.message': 'engine' },
}

/** Texts of the engine are found by the shape of the code: members of object literals and arguments of methods. */
const ENGINE = /^src\/(core|engine|protocols|main)\//
const ENGINE_MEMBERS = new Set(['title', 'reason', 'message', 'ok', 'cancel', 'other', 'label', 'displayName', 'placeholder', 'usernamePlaceholder', 'passwordPlaceholder', 'regionLabel', 'warning', 'status'])
const ENGINE_METHODS = { status: 0, task: 0, notify: 0, message: 0, run: 1 }

/** Names, identifiers and formats that are the same in every language. */
const NAMES = [
  'UploadDuck', 'UploadDuck {0}', 'FTP', 'SFTP', 'S3', 'ACL', 'Cryptomator', 'Backblaze B2', 'Files.com', 'Google Cloud Storage', 'Torrent', 'PKCS#12', 'URL:', 'SHA-1:', 'SHA-256:', 'Set UID', 'Set GID',
  'Box Web App', 'DRACOON Web App', 'DeepBox Web', 'Storegate Web', 'Google Storage URI', 'Triple-Crypt (client-side)', 'AWS IAM Identity Center', 'Project ID:User ID', 'Project:Domain:Username',
  // Encryption and storage classes, as in the consoles of the providers.
  /^(SSE|DSSE)-(S3|B2|KMS)/, /^AWS GovCloud/, /^Glacier/, /^(Standard|Archive|Nearline|Coldline|Regional|Multi-Regional) Storage$/, 'Nearline', 'Coldline', 'Multi-Regional', 'Regional',
  'Intelligent-Tiering', 'Regular Amazon S3 Storage', 'Standard IA (Infrequent Access)', 'One Zone-Infrequent Access', 'Reduced Redundancy Storage (RRS)',
  /^CloudBerry Explorer/, /^S3 \(Credentials/,
  // Examples in empty fields, and texts for others: page titles of the provider, comments in accounts.
  'Please upload your files here.', 'You have connected to a URL', 'Created by UploadDuck',
  /^arn:/, 'EXAMPLE.NET', 'index.html', 'error.html', 'logs/', '.DS_Store', '<local>, *.example.com, 10.0.0.0/8',
]

// ---- reading the sources

const cache = new Map()
function moduleOf(file) {
  let m = cache.get(file)
  if (m) return m
  const src = readFileSync(file, 'utf8')
  const starts = [0]
  for (let i = src.indexOf('\n'); i >= 0; i = src.indexOf('\n', i + 1)) starts.push(i + 1)
  m = { file, src, body: parseAst(src, { lang: file.endsWith('x') ? 'tsx' : 'ts' }).body, names: new Map(), imports: new Map(), line: at => starts.findLastIndex(s => s <= at) + 1 }
  cache.set(file, m)
  walk(m.body, node => {
    // Good enough without scopes: a name with several declarations is not followed.
    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier') m.names.set(node.id.name, m.names.has(node.id.name) ? null : node.init)
    if (node.type === 'FunctionDeclaration') m.names.set(node.id.name, m.names.has(node.id.name) ? null : node)
    if (isFunction(node)) for (const p of node.params) if (p.type === 'Identifier') m.names.set(p.name, null)
    if (node.type === 'MethodDefinition') m.names.set('this.' + nameOf(node.key), node.value)
    if (node.type === 'ImportDeclaration' && node.source.value.startsWith('.')) for (const s of node.specifiers) {
      if (s.imported) m.imports.set(s.local.name, { file: posix.join(posix.dirname(file), node.source.value), name: s.imported.name })
    }
  })
  return m
}

function walk(node, visit, parents = []) {
  if (Array.isArray(node)) { for (const x of node) walk(x, visit, parents); return }
  if (!node?.type) return
  visit(node, parents)
  const next = [...parents, node]
  for (const key in node) if (node[key] && typeof node[key] === 'object') walk(node[key], visit, next)
}
const nameOf = key => key?.name ?? (typeof key?.value === 'string' ? key.value : undefined)
const isFunction = node => /^(FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/.test(node?.type)
const bare = node => /^(TSAsExpression|TSNonNullExpression|TSSatisfiesExpression|ParenthesizedExpression)$/.test(node?.type) ? bare(node.expression) : node

/** Declaration of a name in its module or in the one it is imported from. */
function lookup(m, name) {
  if (m.names.get(name)) return { m, node: bare(m.names.get(name)) }
  const from = m.imports.get(name)
  return from && /\.tsx?$/.test(from.file) ? lookup(moduleOf(from.file), from.name) : undefined
}

/** Object, array and call literals behind an expression, for lookups in constant tables. */
function containers(node, m, depth = 0) {
  node = bare(node)
  if (/^(ObjectExpression|ArrayExpression|CallExpression)$/.test(node?.type)) return [{ node, m }]
  if (depth > 5) return []
  if (node?.type === 'Identifier') { const d = lookup(m, node.name); return d ? containers(d.node, d.m, depth + 1) : [] }
  if (node?.type === 'MemberExpression') return containers(node.object, m, depth + 1).flatMap(c => children(c, node.computed && node.property.type !== 'Literal' ? '*' : String(nameOf(node.property) ?? node.property.value))).flatMap(c => containers(c.node, c.m, depth + 1))
  return []
}
function children({ node, m }, step) {
  if (node.type === 'ObjectExpression') return node.properties.filter(p => p.value && (step === '*' || nameOf(p.key) === step)).map(p => ({ node: p.value, m }))
  const list = node.type === 'ArrayExpression' ? node.elements : node.type === 'CallExpression' ? node.arguments : []
  return (step === '*' ? list : [list[step]]).filter(Boolean).map(node => ({ node, m }))
}

/** Texts of a template with `\0` for each value. Parts that depend on a condition give one text for each case: `failed${reason ? `: ${reason}` : ''}`. */
function variants(node) {
  node = bare(node)
  if (node.type === 'Literal' && typeof node.value === 'string') return [node.value]
  if (node.type === 'ConditionalExpression') {
    const both = [node.consequent, node.alternate].map(bare)
    if (both.every(b => /^(TemplateLiteral|ConditionalExpression)$/.test(b.type) || typeof b.value === 'string')) return [...new Set(both.flatMap(variants))]
  }
  if (node.type !== 'TemplateLiteral') return ['\0']
  return node.quasis.reduce((texts, q, i) => texts.flatMap(t => (i ? variants(node.expressions[i - 1]) : ['']).map(v => t + v + q.value.cooked)), [''])
}
const numbered = text => { let n = 0; return text.replace(/\0/g, () => `{${n++}}`) }

/** Follows an expression to its texts. `open` are the parts that are only known at run time. */
function resolve(node, m, depth = 0) {
  node = bare(node)
  const all = parts => ({ texts: parts.flatMap(p => p.texts), open: parts.flatMap(p => p.open) })
  const open = { texts: [], open: [{ node, m }] }
  if (!node || depth > 6) return open
  switch (node.type) {
    case 'Literal': return { texts: typeof node.value === 'string' && node.value ? [{ text: node.value, node, m }] : [], open: [] }
    case 'TemplateLiteral': return { texts: variants(node).map(text => ({ text: numbered(text), node, m, filled: node.expressions.length > 0 })), open: [] }
    case 'ConditionalExpression': return all([resolve(node.consequent, m, depth), resolve(node.alternate, m, depth)])
    case 'LogicalExpression': return node.operator === '&&' ? resolve(node.right, m, depth) : all([resolve(node.left, m, depth), resolve(node.right, m, depth)])
    case 'Identifier': {
      if (node.name === 'undefined') return all([])
      const d = lookup(m, node.name)
      return d && !isFunction(d.node) ? resolve(d.node, d.m, depth + 1) : open
    }
    case 'MemberExpression': {
      const found = containers(node.object, m).flatMap(c => children(c, node.computed && node.property.type !== 'Literal' ? '*' : String(nameOf(node.property) ?? node.property.value)))
      return found.length ? all(found.map(c => resolve(c.node, c.m, depth + 1))) : open
    }
    case 'ArrayExpression': return all(node.elements.filter(e => e.type !== 'SpreadElement').map(e => resolve(e, m, depth)))
    case 'CallExpression': {
      if (node.callee.type === 'MemberExpression' && nameOf(node.callee.property) === 'join') return resolve(node.callee.object, m, depth)
      const d = node.callee.type === 'Identifier' && lookup(m, node.callee.name)
      if (!d || !isFunction(d.node)) return open
      if (d.node.body.type !== 'BlockStatement') return resolve(d.node.body, d.m, depth + 1)
      const results = []
      walk(d.node.body, (x, parents) => { if (x.type === 'ReturnStatement' && !parents.some(isFunction)) results.push(resolve(x.argument ?? { type: 'Literal' }, d.m, depth + 1)) })
      return all(results)
    }
    default: return open
  }
}

// ---- extraction

/** Without words, but written differently in some languages: `512 o`, `Mot de passe :`. */
const FORMATS = new Set(['{0} B', '{0}:'])
const isText = text => FORMATS.has(text) || /\p{L}{2}/u.test(text.replace(/\{\d+\}/g, ''))
export const isName = text => !isText(text) || NAMES.some(n => typeof n === 'string' ? n === text : n.test(text))
/** Text of the engine that is meant to be read: starts like a sentence or a heading and is no identifier. */
const isReadable = text => /^(\p{Lu}|(\{\d\}|\d+) \p{L}|")/u.test(text) && !/^[\w-]*[\d_-][\w-]*$|^\w+[A-Z]\w*$|^[A-Z]+$|^[A-Z]+_|<\?xml|https?:/.test(text)

/** Messages may have several lines, which t() translates one by one. The placeholders of each line start at {0}. */
function lines(text) {
  return text.split('\n').map(line => { const order = []; return line.replace(/\{(\d+)\}/g, (m, n) => { if (!order.includes(n)) order.push(n); return `{${order.indexOf(n)}}` }) })
}

/** Sentences and phrases, as opposed to names (`South Carolina`), commands and lists of codes. */
const isSentence = text => isReadable(text) && /^\S+ .*(?<![\p{L}\d_.-])\p{Ll}{2,}/u.test(text) && !/^[A-Z]{3,} |^LC_|\w+[a-z][A-Z]\w+ \w+[a-z][A-Z]| = |^Content-|^\{0\} (and \(|for \{1\})|errorlevel|-LiteralPath/.test(text)
/** Log entries, internal errors and names of protocols are not translated. */
function isInternal(parents, m) {
  return parents.some((p, i) => p.type === 'ImportDeclaration' || (p.type === 'NewExpression' && /^(Type|Range)?Error$|^RegExp$/.test(nameOf(p.callee)))
    || (p.type === 'CallExpression' && /\blog(ger)?\??\.|\btranscript|\.(replace|startsWith|includes|test)$/i.test(m.src.slice(p.callee.start, p.callee.end)))
    || (p.type === 'Property' && i === parents.length - 1 && ['description', 'name', 'defaultNickname'].includes(nameOf(p.key))))
}

/**
 * All texts with their places. `plural` texts need the plural forms of the language, `limit` is the width in pixels the text has to fit in,
 * `scope` groups texts that are visible together and need different mnemonics.
 */
export function extract(files = globSync('src/{ui,shared,main,core,engine,protocols}/**/*.{ts,tsx}').map(f => f.replaceAll('\\', '/')).filter(f => !f.startsWith('src/ui/dev/') && !f.endsWith('.d.ts')).sort()) {
  const texts = new Map(), problems = [], consumed = new Set(), used = new Set()
  const place = ({ node, m }) => `${m.file}:${m.line(node.start)}`
  const add = (found, use, extra = {}) => {
    consumed.add(found.node)
    let entry = texts.get(found.text)
    if (!entry) texts.set(found.text, entry = { text: found.text, places: [], uses: [] })
    const at = place(found)
    if (!entry.places.includes(at)) entry.places.push(at)
    if (!entry.uses.includes(use)) entry.uses.push(use)
    if (extra.plural) entry.plural = true
    if (extra.limit) entry.limit = Math.min(entry.limit ?? Infinity, extra.limit)
    if (extra.scope) (entry.scopes ??= new Set()).add(extra.scope)
  }

  for (const [name, [file, constant, path]] of Object.entries(TABLES)) {
    let nodes = lookup(moduleOf(file), constant) ? [lookup(moduleOf(file), constant)] : []
    for (const step of path.split('.')) nodes = nodes.flatMap(n => containers(n.node, n.m)).flatMap(c => children(c, step))
    const found = nodes.flatMap(n => resolve(n.node, n.m).texts)
    if (!found.length) problems.push({ kind: 'config', at: file, text: `Table ${name} (${constant}) has no texts` })
    for (const f of found) add(f, 'ui')
  }

  // Functions that pass a parameter on to t() or into an error are followed to their callers, over several rounds.
  const sinks = [{ name: 't', at: 0, use: 'ui' }, { name: 'tn', at: 1, use: 'ui' }, { name: 'tn', at: 2, use: 'ui', plural: true }]
  const i18n = files.find(f => f.endsWith('shared/i18n.ts'))
  const forward = (open, parents, use, extra) => {
    if (open.node?.type !== 'Identifier') return false
    for (let i = parents.length - 1; i >= 0; i--) {
      const f = parents[i]
      if (!isFunction(f)) continue
      const at = f.params.findIndex(p => (p.type === 'AssignmentPattern' ? p.left : p).name === open.node.name)
      if (at < 0) continue
      const p = parents[i - 1], name = f.id?.name ?? (p?.type === 'VariableDeclarator' ? p.id.name : p?.type === 'MethodDefinition' ? 'this.' + nameOf(p.key) : undefined)
      if (!name) return false
      if (!sinks.some(s => s.name === name && s.at === at && s.file === open.m.file)) sinks.push({ name, at, use, file: open.m.file, ...(extra.plural && { plural: true }) })
      return true
    }
    return false
  }
  const target = (m, callee) => {
    if (callee.type === 'Identifier') {
      const from = m.imports.get(callee.name)
      return from ? { name: from.name, file: from.file } : { name: callee.name, file: m.file }
    }
    return callee.type === 'MemberExpression' && callee.object.type === 'ThisExpression' ? { name: 'this.' + nameOf(callee.property), file: m.file } : undefined
  }
  const matches = (s, to) => s.name === to?.name && (s.file ?? i18n) === to.file

  for (let known = -1; known !== sinks.length;) {
    known = sinks.length
    for (const file of files) {
      const m = moduleOf(file), engine = ENGINE.test(file)
      const take = (node, parents, use, extra = {}) => {
        const { texts: found, open } = resolve(node, m)
        for (const f of found) {
          if (use === 'engine') { for (const text of lines(f.text)) if (isReadable(text)) add({ ...f, text }, use, extra) } else if (f.filled) problems.push({ kind: 'built', at: place(f), text: f.m.src.slice(f.node.start, f.node.end) }); else add(f, use, extra)
        }
        for (const o of open) {
          if (forward(o, parents, use, extra) || use === 'engine') continue
          const expression = o.node ? o.m.src.slice(o.node.start, o.node.end) : '', source = DYNAMIC[o.m.file]?.[expression]
          if (source === 'engine' || TABLES[source]) used.add(`${o.m.file} ${expression}`)
          else problems.push({ kind: 'unknown', at: place(o), text: expression })
        }
      }
      walk(m.body, (node, parents) => {
        if (node.type === 'CallExpression') {
          const to = target(m, node.callee)
          for (const s of sinks) if (matches(s, to) && file !== i18n && node.arguments[s.at]) take(node.arguments[s.at], parents, s.use, { plural: s.plural, ...(s.use === 'ui' && layout(node, parents, m)) })
          const method = engine && node.callee.type === 'MemberExpression' ? ENGINE_METHODS[nameOf(node.callee.property)] : undefined
          if (method !== undefined && node.arguments[method]) take(node.arguments[method], parents, 'engine')
        }
        if (!engine) return
        if ((node.type === 'Literal' && typeof node.value === 'string') || node.type === 'TemplateLiteral') {
          for (const f of resolve(node, m).texts) for (const text of lines(f.text)) if (isSentence(text) && !isInternal(parents, m)) add({ ...f, text }, 'engine')
        }
        if (node.type === 'ConditionalExpression' && !isInternal(parents, m)) {
          // Opposite a sentence there is another text, however short: `n ? `In progress: ${n}` : 'Deployed'`.
          const branches = [node.consequent, node.alternate].flatMap(b => resolve(b, m).texts).flatMap(f => lines(f.text).map(text => ({ ...f, text })))
          if (branches.some(f => isSentence(f.text))) for (const f of branches) if (isReadable(f.text)) add(f, 'engine')
        }
        if (node.type === 'BinaryExpression' && node.operator === '+' && !isInternal(parents, m)) {
          // t() sees the joined text and finds neither part. A line break between sentences solves it, see lines().
          const [left, right] = [node.left, node.right].map(x => /^(Literal|TemplateLiteral)$/.test(bare(x).type) ? resolve(x, m).texts[0]?.text ?? '' : undefined)
          if ((isSentence(left ?? '') && !left.endsWith('\n') && !right?.startsWith('\n')) || (isSentence(right?.trim() ?? '') && !right.startsWith('\n') && !left?.endsWith('\n'))) problems.push({ kind: 'joined', at: place({ node, m }), text: m.src.slice(node.start, node.end) })
        }
        if (node.type === 'NewExpression' && nameOf(node.callee) === 'BackendError' && node.arguments[1]) take(node.arguments[1], parents, 'engine')
        if (node.type === 'Property' && ENGINE_MEMBERS.has(nameOf(node.key)) && parents.at(-1)?.type === 'ObjectExpression') take(node.value, parents, 'engine')
      })
    }
  }

  for (const [file, expressions] of Object.entries(DYNAMIC)) for (const e of Object.keys(expressions)) {
    if (!used.has(`${file} ${e}`)) problems.push({ kind: 'config', at: file, text: `t(${e}) does not exist any more` })
  }
  for (const file of files) if (file.endsWith('.tsx') || file.startsWith('src/ui/')) problems.push(...unwrapped(moduleOf(file), consumed).map(n => ({ kind: 'unwrapped', at: place({ node: n, m: moduleOf(file) }), text: n.value.trim() })))
  const unique = new Map(problems.map(p => [`${p.kind} ${p.at} ${p.text}`, p]))
  return { texts: [...texts.values()].sort((a, b) => a.text < b.text ? -1 : 1), problems: [...unique.values()] }
}

const VISIBLE = new Set(['label', 'title', 'caption', 'heading', 'message', 'detail', 'placeholder', 'emptyText', 'tooltip', 'text'])
/** Literal texts in components that never went through t(). */
function unwrapped(m, consumed) {
  const found = []
  walk(m.body, (node, parents) => {
    if (node.type === 'JSXText' && isText(node.value) && !isName(node.value.trim())) found.push(node)
    if (node.type !== 'Literal' || typeof node.value !== 'string' || consumed.has(node) || !isText(node.value) || isName(node.value)) return
    const p = parents.at(-1), direct = p.type === 'JSXExpressionContainer' ? parents.at(-2) : p
    if ((direct.type === 'JSXAttribute' && VISIBLE.has(nameOf(direct.name))) || (direct.type === 'JSXElement' && p.type === 'JSXExpressionContainer')
      || (direct.type === 'Property' && direct.value === node && VISIBLE.has(nameOf(direct.key)))) found.push(node)
  })
  return found
}

/** Where a text is shown: the component or function around it, and the width of its label or column. */
function layout(call, parents, m) {
  const number = node => { const v = bare(node?.type === 'JSXExpressionContainer' ? node.expression : node); return typeof v?.value === 'number' ? v.value : v?.type === 'Identifier' ? number(lookup(m, v.name)?.node) : undefined }
  const outer = parents.find(p => /^(FunctionDeclaration|VariableDeclaration)$/.test(p.type))
  const p = parents.at(-1), result = { scope: `${m.file}#${outer?.id?.name ?? outer?.declarations?.[0].id.name ?? ''}` }
  if (p?.type === 'Property' && nameOf(p.key) === 'label') {
    const width = number(parents.at(-2).properties.find(x => nameOf(x.key) === 'width')?.value)
    // Column headers have a margin of 6 pixels on both sides.
    if (width) result.limit = width - 12
  }
  const attribute = p?.type === 'JSXExpressionContainer' ? parents.at(-2) : undefined
  if (attribute?.type === 'JSXAttribute' && nameOf(attribute.name) === 'label') {
    const width = number(parents.at(-3).attributes.find(a => nameOf(a.name) === 'labelWidth')?.value)
    if (width) result.limit = width
  }
  return result
}

// ---- mnemonics

const EAST_ASIAN = /^(zh|ja|ko)/
/** Position of the mnemonic letter after its `&`, or -1. `&&` is a literal ampersand. */
function mnemonicAt(label) { for (let i = 0; i < label.length - 1; i++) if (label[i] === '&') { if (label[i + 1] !== '&') return i + 1; i++ } return -1 }
export function mnemonic(label) { const at = mnemonicAt(label); return at < 0 ? undefined : label[at].toLowerCase() }
const withoutMnemonic = label => { const s = label.replace(/\s*\(&[A-Za-z0-9]\)/, ''), at = mnemonicAt(s); return at < 0 ? s : s.slice(0, at - 1) + s.slice(at) }

/** Menus and dialogs with the texts that need different letters. */
export function mnemonicScopes(texts) {
  const scopes = new Map()
  const { COMMANDS, MENUS } = commandTable()
  scopes.set('menu bar', MENUS.map(m => m.label))
  for (const m of MENUS) scopes.set(`menu ${m.label.replace('&', '')}`, m.items.filter(i => COMMANDS.has(i)).map(i => COMMANDS.get(i)))
  for (const { text, scopes: places } of texts) for (const s of places ?? []) { if (!scopes.has(s)) scopes.set(s, []); scopes.get(s).push(text) }
  for (const [name, list] of scopes) {
    const labels = [...new Set(list)].filter(mnemonic)
    if (labels.length > 1) scopes.set(name, labels); else scopes.delete(name)
  }
  return scopes
}
function commandTable() {
  const m = moduleOf('src/shared/commands.ts')
  const text = c => resolve(c.node, c.m).texts[0]?.text
  const list = name => containers(lookup(m, name).node, m).flatMap(c => children(c, '*'))
  return {
    COMMANDS: new Map(list('COMMANDS').map(c => [text(children(c, 0)[0]), text(children(c, 1)[0])])),
    MENUS: list('MENUS').map(c => ({ label: text(children(c, 'label')[0]), items: children(c, 'items').flatMap(i => children(i, '*')).map(text) })),
  }
}

/** Letters of a label that can be typed: first letters of words before others, plain letters before accented ones. */
function candidates(label, tag) {
  const letters = tag === 'th' ? /[\u0e01-\u0e2e]/ : /[\p{L}\d]/u
  const plain = c => c.normalize('NFD').length === 1 || /[йїґў]/i.test(c)
  const found = [...label.replace(/\{\d\}/g, m => ' '.repeat(m.length))].map((c, at) => ({ c, at })).filter(x => letters.test(x.c) && x.c.toLowerCase().length === 1)
  const rank = ({ c, at }) => (plain(c) ? 0 : 4) + (at === 0 ? 0 : /[\s("/-]/.test(label[at - 1]) ? 1 : /[ijlIJL]/.test(c) ? 3 : 2)
  return found.sort((a, b) => rank(a) - rank(b) || a.at - b.at).filter((x, i, all) => all.findIndex(y => y.c.toLowerCase() === x.c.toLowerCase()) === i)
}

/** Gives every label a letter that is unique within its menu or dialog. The letter chosen by the translator is kept if possible. */
export function assignMnemonics(tag, catalogue, scopes) {
  const result = { ...catalogue }, chosen = new Map()
  if (EAST_ASIAN.test(tag)) {
    for (const key of Object.keys(catalogue)) if (mnemonic(key)) {
      const label = withoutMnemonic(catalogue[key]), end = /\s*(\.\.\.|…|[:：])?$/.exec(label)
      result[key] = `${label.slice(0, end.index)}(&${mnemonic(key).toUpperCase()})${end[0]}`
    }
    return result
  }
  const options = new Map(Object.keys(catalogue).filter(mnemonic).map(key => {
    const own = mnemonic(catalogue[key]), list = candidates(withoutMnemonic(catalogue[key]), tag)
    return [key, [...list.filter(x => x.c.toLowerCase() === own), ...list.filter(x => x.c.toLowerCase() !== own)]]
  }))
  // The largest groups have the least choice. Within a group this is a matching of labels and letters.
  for (const labels of [[...scopes.values()].sort((a, b) => b.length - a.length), [...options.keys()].map(k => [k])].flat()) {
    const open = labels.filter(k => options.has(k)), owner = new Map()
    for (const key of open) if (chosen.has(key)) owner.set(chosen.get(key).c.toLowerCase(), key)
    const place = (key, seen) => {
      for (const x of options.get(key)) {
        const letter = x.c.toLowerCase()
        if (seen.has(letter)) continue
        seen.add(letter)
        const other = owner.get(letter)
        if (other !== undefined && other !== key && (fixed.has(other) || !place(other, seen))) continue
        owner.set(letter, key)
        chosen.set(key, x)
        return true
      }
      return false
    }
    const fixed = new Set(open.filter(k => chosen.has(k)))
    // First all wishes that do not collide, then the rest, which may move the others.
    for (const key of open) if (!chosen.has(key)) { const x = options.get(key)[0]; if (x && !owner.has(x.c.toLowerCase())) { owner.set(x.c.toLowerCase(), key); chosen.set(key, x) } }
    for (const key of open) if (!chosen.has(key) && !place(key, new Set()) && options.get(key)[0]) chosen.set(key, options.get(key)[0])
  }
  repair(options, chosen, [...scopes.values()])
  // Real menus count more than windows, whose labels are not all visible together.
  repair(options, chosen, [...scopes].filter(([name]) => name.startsWith('menu')).map(([, labels]) => labels))
  for (const [key, { at }] of chosen) { const label = withoutMnemonic(catalogue[key]); result[key] = label.slice(0, at) + '&' + label.slice(at) }
  return result
}

/** A label can belong to several menus. Where its letter collides in one of them, it or the other label moves to a letter that is free everywhere. */
function repair(options, chosen, groups) {
  const letter = key => chosen.get(key)?.c.toLowerCase()
  const clashes = (key, wanted) => groups.filter(g => g.includes(key)).flatMap(g => g.filter(other => other !== key && letter(other) === wanted))
  const move = key => {
    const x = options.get(key).find(o => !clashes(key, o.c.toLowerCase()).length)
    if (x) chosen.set(key, x)
    return Boolean(x)
  }
  for (const key of chosen.keys()) {
    if (!clashes(key, letter(key)).length || move(key)) continue
    // Each letter of the label is taken; one of the owners may have an alternative.
    for (const x of options.get(key)) {
      const owners = clashes(key, x.c.toLowerCase()), before = new Map(chosen)
      chosen.set(key, x)
      if (owners.every(o => !clashes(o, letter(o)).length || move(o))) break
      for (const [k, v] of before) chosen.set(k, v)
    }
  }
}

/** Pairs of labels in one menu or dialog with the same letter although the source texts have different ones. */
function collisions(catalogue, scopes) {
  const found = []
  for (const [scope, labels] of scopes) labels.forEach((a, i) => labels.slice(i + 1).forEach(b => {
    if (mnemonic(a) !== mnemonic(b) && catalogue[a] && catalogue[b] && mnemonic(catalogue[a]) !== undefined && mnemonic(catalogue[a]) === mnemonic(catalogue[b])) found.push({ scope, a, b })
  }))
  return found
}

/** Letters used twice in a menu of the source texts. The File menu has more entries than the alphabet has letters. */
export function sourceCollisions(scopes) {
  return [...scopes].filter(([name]) => name.startsWith('menu') && name !== 'menu File').flatMap(([name, labels]) => {
    const twice = labels.filter((x, i) => labels.findIndex(y => mnemonic(y) === mnemonic(x)) !== i)
    return twice.map(text => ({ kind: 'letter', at: `src/shared/commands.ts, ${name}`, text }))
  })
}

// ---- catalogues

/** Plural forms besides the main one, which is the form of the number 5. */
export function pluralForms(tag) {
  const rules = new Intl.PluralRules(tag), forms = new Set()
  for (let n = 2; n <= 200; n++) forms.add(rules.select(n))
  forms.delete(rules.select(5))
  return [...forms]
}
/** Keys a complete catalogue has. */
export const keysFor = (tag, texts) => texts.filter(x => !isName(x.text)).flatMap(x => [x.text, ...(x.plural ? pluralForms(tag).map(f => `${x.text}|${f}`) : [])])

/** Average widths in pixels at the 11 pixel system font. */
const widthOf = text => [...text].reduce((sum, c) => sum + (/[\u1100-\u11ff\u2e80-\ud7a3\uf900-\ufaff\uff00-\uff60]/.test(c) ? 11 : /[ijlt.,:;|!' ()\u0e31\u0e34-\u0e3a\u0e47-\u0e4e]/.test(c) ? 3 : /[mwMWжшщюЖШЩЮ]/.test(c) ? 8.5 : /\p{Lu}/u.test(c) ? 6.8 : 5.7), 0)
const placeholders = text => [...new Set(text.match(/\{\d+\}/g) ?? [])].sort().join(' ')
/** Folder names, options, commands and variables: the user has to find or type them exactly like this. */
const LITERAL = /\bMy Drive\b|\bGroups(?= folder)|(?<=folder )Groups\b|\bUploadDuck\b|\bKRB5CCNAME\b|\bTERMINAL\b|\b(kinit|ssh-add|imcoll)\b|(?<![\w/])\.duckversions|~\/[\w./-]*\w|\b(?!e\.g)[a-z][a-z0-9]*(?:[._][a-z0-9]+)+\b|\b[A-Z]+(?:_[A-Z]+)+\b/g
/** Texts that need a left-to-right mark in Hebrew and are only shown where visibleText() is not used: the hint for regular expressions. */
const MARKED = /^The expression has to match the whole name\./
const END = [[/(\.\.\.|…)$/, 'the dots at the end'], [/[:：]$/, 'the colon at the end']]

/** Compares a catalogue with the texts. Errors break the user interface, warnings are worth a look. */
export function checkCatalogue(tag, catalogue, texts, scopes) {
  const errors = [], warnings = [], expected = new Set(keysFor(tag, texts)), known = new Map(texts.map(x => [x.text, x]))
  const missing = [...expected].filter(k => !catalogue[k]), obsolete = Object.keys(catalogue).filter(k => !expected.has(k))
  for (const [key, value] of Object.entries(catalogue)) {
    if (!expected.has(key)) continue
    const source = key.replace(/\|\w+$/, m => known.has(key) ? m : ''), say = (list, what) => list.push(`${what}: ${JSON.stringify(key)} -> ${JSON.stringify(value)}`)
    if (typeof value !== 'string' || !value.trim()) { say(errors, 'empty'); continue }
    // The number may be written as a word in the forms for one and two.
    if (placeholders(source) !== placeholders(value) && !/\|(one|two|zero)$/.test(key)) say(errors, 'different placeholders')
    if (/^\s*/.exec(source)[0] !== /^\s*/.exec(value)[0] || /\s*$/.exec(source)[0] !== /\s*$/.exec(value)[0]) say(errors, 'different blanks at the ends')
    const marks = [mnemonic(source), mnemonic(value)]
    if (!marks[0] !== !marks[1]) say(errors, marks[0] ? 'no mnemonic' : 'mnemonic without one in the source')
    else if (marks[1] && !(EAST_ASIAN.test(tag) ? /\(&[A-Z0-9]\)/.test(value) : candidates(marks[1], tag).length)) say(errors, 'the mnemonic cannot be typed')
    for (const [pattern, what] of END) if (pattern.test(source) !== pattern.test(value)) say(errors, `only one text has ${what}`)
    for (const word of new Set(withoutMnemonic(source).match(LITERAL) ?? [])) if (!withoutMnemonic(value).includes(word)) say(errors, `${word} has to stay`)
    // The interface shows direction marks and other invisible characters as U+FFFD, see visibleText() in src/ui/kit/text.ts.
    if (/[\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufffd]/.test(MARKED.test(source) ? value.replaceAll('\u200e', '') : value)) say(errors, 'invisible or damaged character')
    const limit = known.get(source)?.limit
    if (limit && widthOf(withoutMnemonic(value)) > Math.max(limit, widthOf(withoutMnemonic(source)))) say(warnings, `wider than ${limit} pixels`)
    if (value === source && / \p{L}+ /u.test(source)) say(warnings, 'not translated')
  }
  const best = collisions(assignMnemonics(tag, catalogue, scopes), scopes).length, actual = collisions(catalogue, scopes)
  for (const { scope, a, b } of actual) (actual.length > best ? errors : warnings).push(`same mnemonic in ${scope}: ${JSON.stringify(catalogue[a])} and ${JSON.stringify(catalogue[b])}`)
  return { errors, warnings, missing, obsolete }
}

const fileOf = tag => `src/locales/${tag}.json`
export const readCatalogue = tag => JSON.parse(readFileSync(fileOf(tag), 'utf8'))
export const locales = () => readdirSync('src/locales').filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)).sort()

export function merge(tag, additions, texts, scopes, old = {}) {
  const all = { ...old, ...Object.fromEntries(Object.entries(additions).filter(([, v]) => v)) }
  const kept = Object.fromEntries(keysFor(tag, texts).filter(k => all[k]).map(k => [k, all[k]]))
  return assignMnemonics(tag, kept, scopes)
}

function main([command, tag, file]) {
  const { texts, problems } = extract(), scopes = mnemonicScopes(texts)
  problems.push(...sourceCollisions(scopes))
  if (command === 'texts') return console.log(JSON.stringify(texts.filter(x => !isName(x.text)).map(({ scopes: _, ...x }) => x), null, 1))
  const old = () => { try { return readCatalogue(tag) } catch { return {} } }
  if (command === 'missing') { const have = old(); return console.log(JSON.stringify(Object.fromEntries(keysFor(tag, texts).filter(k => !have[k]).map(k => [k, ''])), null, 1)) }
  if (command === 'merge') {
    writeFileSync(fileOf(tag), JSON.stringify(merge(tag, file ? JSON.parse(readFileSync(file, 'utf8')) : {}, texts, scopes, old()), null, 1) + '\n')
    return report([tag], texts, scopes)
  }
  const EXPLAIN = { unknown: 'unknown source of a text', built: 'text is put together at run time', unwrapped: 'text without t()', config: 'scripts/i18n.mjs is out of date', letter: 'letter used twice', joined: 'texts joined with +, use a line break between sentences or one text' }
  for (const p of problems) console.log(`${p.at}: ${EXPLAIN[p.kind]}: ${p.text}`)
  if (problems.length) process.exitCode = 1
  report(command ? process.argv.slice(2) : locales(), texts, scopes, !command)
}
function report(tags, texts, scopes, brief) {
  console.log(`${texts.filter(x => !isName(x.text)).length} texts`)
  for (const tag of tags) {
    const { errors, warnings, missing, obsolete } = checkCatalogue(tag, readCatalogue(tag), texts, scopes)
    console.log(`${tag}: ${missing.length} missing, ${obsolete.length} obsolete, ${errors.length} errors, ${warnings.length} warnings`)
    for (const e of errors) console.log(`  error: ${e}`)
    if (!brief) for (const w of [...warnings, ...missing.map(m => `missing: ${JSON.stringify(m)}`), ...obsolete.map(m => `obsolete: ${JSON.stringify(m)}`)]) console.log(`  ${w}`)
    if (errors.length || missing.length || obsolete.length) process.exitCode = 1
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2))
