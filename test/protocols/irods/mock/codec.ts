/**
 * Packs and unpacks messages from the pack instructions that iRODS publishes in its headers (`rodsPackInstruct.h` and
 * the headers of the API functions). Field order, repetition, lengths and escaping are checked strictly.
 */
const CONSTANTS: Record<string, number> = { HEADER_TYPE_LEN: 128, NAME_LEN: 64, LONG_NAME_LEN: 256, MAX_NAME_LEN: 1088, ERR_MSG_LEN: 1024, MAX_SQL_ATTR: 50, CHALLENGE_LEN: 64, RESPONSE_LEN: 16 }

const INSTRUCTIONS: Record<string, string> = {
  MsgHeader_PI: 'str type[HEADER_TYPE_LEN]; int msgLen; int errorLen; int bsLen; int intInfo;',
  StartupPack_PI: 'int irodsProt; int reconnFlag; int connectCnt; str proxyUser[NAME_LEN]; str proxyRcatZone[NAME_LEN]; str clientUser[NAME_LEN]; str clientRcatZone[NAME_LEN]; str relVersion[NAME_LEN]; str apiVersion[NAME_LEN]; str option[LONG_NAME_LEN];',
  Version_PI: 'int status; str relVersion[NAME_LEN]; str apiVersion[NAME_LEN]; int reconnPort; str reconnAddr[LONG_NAME_LEN]; int cookie;',
  RErrMsg_PI: 'int status; str msg[ERR_MSG_LEN];',
  RError_PI: 'int count; struct *RErrMsg_PI[count];',
  KeyValPair_PI: 'int ssLen; str *keyWord[ssLen]; str *svalue[ssLen];',
  CS_NEG_PI: 'int status; str result[MAX_NAME_LEN];',
  InxIvalPair_PI: 'int iiLen; int *inx(iiLen); int *ivalue(iiLen);',
  InxValPair_PI: 'int isLen; int *inx(isLen); str *svalue[isLen];',
  SpecColl_PI: 'int collClass; int type; str collection[MAX_NAME_LEN]; str objPath[MAX_NAME_LEN]; str resource[NAME_LEN]; str rescHier[MAX_NAME_LEN]; str phyPath[MAX_NAME_LEN]; str cacheDir[MAX_NAME_LEN]; int cacheDirty; int replNum;',
  DataObjInp_PI: 'str objPath[MAX_NAME_LEN]; int createMode; int openFlags; double offset; double dataSize; int numThreads; int oprType; struct *SpecColl_PI; struct KeyValPair_PI;',
  DataObjCopyInp_PI: 'struct DataObjInp_PI; struct DataObjInp_PI;',
  OpenedDataObjInp_PI: 'int l1descInx; int len; int whence; int oprType; double offset; double bytesWritten; struct KeyValPair_PI;',
  fileLseekOut_PI: 'double offset;',
  CollInpNew_PI: 'str collName[MAX_NAME_LEN]; int flags; int oprType; struct KeyValPair_PI;',
  CollOprStat_PI: 'int filesCnt; int totalFileCnt; double bytesWritten; str lastObjPath[MAX_NAME_LEN];',
  GenQueryInp_PI: 'int maxRows; int continueInx; int partialStartIndex; int options; struct KeyValPair_PI; struct InxIvalPair_PI; struct InxValPair_PI;',
  GenQueryOut_PI: 'int rowCnt; int attriCnt; int continueInx; int totalRowCount; struct SqlResult_PI[MAX_SQL_ATTR];',
  SqlResult_PI: 'int attriInx; int reslen; str *value(rowCnt)(reslen);',
  STR_PI: 'str myStr;',
  BinBytesBuf_PI: 'int buflen; bin *buf(buflen);',
  MiscSvrInfo_PI: 'int serverType; int serverBootTime; str relVersion[NAME_LEN]; str apiVersion[NAME_LEN]; str rodsZone[NAME_LEN];',
  authRequestOut_PI: 'bin *challenge(CHALLENGE_LEN);',
  authResponseInp_PI: 'bin *response(RESPONSE_LEN); str *username;',
  authPlugReqInp_PI: 'str auth_scheme_[MAX_NAME_LEN]; str context_[MAX_NAME_LEN];',
  authPlugReqOut_PI: 'str result_[MAX_NAME_LEN];',
  pamAuthRequestInp_PI: 'str *pamUser; str *pamPassword; int timeToLive;',
  pamAuthRequestOut_PI: 'str *irodsPamPassword;',
  modAccessControlInp_PI: 'int recursiveFlag; str *accessLevel; str *userName; str *zone; str *path;',
  ModAVUMetadataInp_PI: 'str *arg0; str *arg1; str *arg2; str *arg3; str *arg4; str *arg5; str *arg6; str *arg7; str *arg8; str *arg9; struct KeyValPair_PI;',
}

interface Item { type: 'int' | 'double' | 'str' | 'bin' | 'struct'; pointer: boolean; name: string; count: (scope: Scope) => number; limit: (scope: Scope) => number }
type Scope = Record<string, unknown>
export type Struct = Record<string, any>

export interface CodecOptions {
  /** The peer encodes apostrophes like versions before 4.2.9, which used the entity for backticks. */
  legacyQuotes?: boolean
  /** Accept missing fields that are no pointers. The official Python client omits some. */
  lenient?: boolean
}

const parsed = new Map<string, Item[]>()
function itemsOf(struct: string): Item[] {
  let items = parsed.get(struct)
  if (items) return items
  const instruction = INSTRUCTIONS[struct]
  if (!instruction) throw new Error(`no pack instruction for ${struct}`)
  items = instruction.split(';').map(s => s.trim()).filter(Boolean).map(text => {
    const m = /^(int|double|str|bin|struct) (\*?)(\w+)((?:[[(]\w+[\])])*)$/.exec(text)
    if (!m) throw new Error(`cannot parse ${text}`)
    const type = m[1] as Item['type']
    const pointer = m[2] === '*'
    const dims = [...m[4]!.matchAll(/([[(])(\w+)[\])]/g)].map(d => ({ hint: d[1] === '(', of: (scope: Scope) => Number(CONSTANTS[d[2]!] ?? scope[d[2]!]) }))
    // The last hint, or the only dimension of a string that is no pointer, is its length; everything else repeats the element.
    const limit = (type === 'str' && !pointer) || type === 'bin' || (type === 'str' && dims.length === 2) ? dims.pop() : undefined
    return { type, pointer, name: m[3]!, count: dims[0]?.of ?? (() => 1), limit: limit?.of ?? (() => Infinity) }
  })
  parsed.set(struct, items)
  return items
}

export function encode(struct: string, value: Struct, options: CodecOptions = {}, scope: Scope = {}): string {
  const inner: Scope = { ...scope, ...value }
  const seen: Record<string, number> = {}
  const parts = itemsOf(struct).map(item => {
    const all: unknown[] = Array.isArray(value[item.name]) ? value[item.name] : value[item.name] === undefined ? [] : [value[item.name]]
    const from = seen[item.name] ?? 0
    const count = item.count(inner)
    seen[item.name] = from + count
    return Array.from({ length: count }, (_, i) => {
      const v = all[from + i]
      if (v === undefined && item.pointer) return ''
      if (item.type === 'struct') return encode(item.name, (v ?? {}) as Struct, options, inner)
      const text = item.type === 'str' ? escape(String(v ?? ''), options) : item.type === 'bin' ? Buffer.from(v as Uint8Array).toString('base64') : String(v ?? 0)
      return `<${item.name}>${text}</${item.name}>\n`
    }).join('')
  })
  return `<${struct}>\n${parts.join('')}</${struct}>\n`
}

export function decode(struct: string, text: string, options: CodecOptions = {}): Struct {
  const cursor = { text, at: 0 }
  const value = decodeStruct(struct, cursor, options, {})
  if (cursor.text.slice(cursor.at).trim()) throw new Error(`garbage after ${struct}`)
  return value
}

interface Cursor { text: string; at: number }

function tag(cursor: Cursor, name: string): boolean {
  while (cursor.text[cursor.at] === '\n') cursor.at++
  if (!cursor.text.startsWith(`<${name}>`, cursor.at)) return false
  cursor.at += name.length + 2
  return true
}

function decodeStruct(struct: string, cursor: Cursor, options: CodecOptions, scope: Scope): Struct {
  if (!tag(cursor, struct)) throw new Error(`expected <${struct}> at ${cursor.text.slice(cursor.at, cursor.at + 40)}`)
  const value: Struct = {}
  for (const item of itemsOf(struct)) {
    const count = item.count({ ...scope, ...value })
    const found: unknown[] = []
    for (let i = 0; i < count; i++) {
      if (item.type === 'struct') {
        const at = cursor.at
        if (item.pointer && !tag(cursor, item.name)) break
        cursor.at = at
        found.push(decodeStruct(item.name, cursor, options, { ...scope, ...value }))
        continue
      }
      if (!tag(cursor, item.name)) {
        if (options.lenient || (item.pointer && count === 1)) break
        throw new Error(`${struct} lacks <${item.name}> at ${cursor.text.slice(cursor.at, cursor.at + 40)}`)
      }
      const end = cursor.text.indexOf(`</${item.name}>`, cursor.at)
      if (end < 0) throw new Error(`<${item.name}> is not closed`)
      const raw = cursor.text.slice(cursor.at, end)
      cursor.at = end + item.name.length + 3
      const limit = item.limit({ ...scope, ...value })
      if (item.type === 'str') {
        const s = unescape(raw, options)
        // One byte is needed for the terminating NUL.
        if (Buffer.byteLength(s) >= limit) throw new Error(`${struct}.${item.name} is too long`)
        found.push(s)
      } else if (item.type === 'bin') {
        const b = Buffer.from(raw, 'base64')
        if (b.toString('base64') !== raw || b.length !== limit) throw new Error(`${struct}.${item.name} is no base64 of ${limit} bytes`)
        found.push(b)
      } else {
        if (!/^-?\d+$/.test(raw)) throw new Error(`${struct}.${item.name} is no number: ${raw}`)
        found.push(Number(raw))
      }
    }
    // `DataObjCopyInp_PI` has two structures of the same name.
    const before = value[item.name]
    value[item.name] = before !== undefined ? [before, ...found] : isList(struct, item.name) ? found : found[0]
  }
  while (cursor.text[cursor.at] === '\n') cursor.at++
  if (!cursor.text.startsWith(`</${struct}>`, cursor.at)) throw new Error(`unexpected content in ${struct}: ${cursor.text.slice(cursor.at, cursor.at + 40)}`)
  cursor.at += struct.length + 3
  return value
}

function isList(struct: string, name: string): boolean { return /^(KeyValPair|InxIvalPair|InxValPair|RError)_PI$/.test(struct) && !/Len$|^count$/.test(name) }

function escape(s: string, { legacyQuotes }: CodecOptions): string {
  const quoted = s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
  return quoted.replaceAll(legacyQuotes ? '`' : "'", '&apos;')
}

function unescape(s: string, { legacyQuotes }: CodecOptions): string {
  if (/<|&(?!(amp|lt|gt|quot|apos);)/.test(s)) throw new Error(`invalid escaping: ${s.slice(0, 80)}`)
  const names: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: legacyQuotes ? '`' : "'" }
  return s.replace(/&(\w+);/g, (_, n: string) => names[n]!)
}

/** Keyword-value pairs as an object. */
export function keywords(value: Struct | undefined): Record<string, string> {
  const pairs = value?.KeyValPair_PI ?? value
  return Object.fromEntries((pairs?.keyWord ?? []).map((k: string, i: number) => [k, pairs.svalue[i]]))
}
