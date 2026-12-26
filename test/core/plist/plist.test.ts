import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildPlist, parsePlist } from '../../../src/core/plist/index.ts'
import type { PlistValue } from '../../../src/core/plist/index.ts'

const python = ['.venv-test/Scripts/python.exe', '.venv-test/bin/python'].find(p => existsSync(p))
const xml = (body: string) => `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">${body}</plist>`

const SAMPLE = {
  text: 'Grüße & <b>"quotes"</b> \u{1f986}\r\nline 2\ttab', empty: '', spaces: '  padded  ', '': 'empty key', 'key & <key>': 'k',
  yes: true, no: false, zero: 0, small: 200, medium: 70000, negative: -5, large: 2 ** 40, huge: 2n ** 63n, lowest: -(2n ** 63n), pi: 3.25, tiny: 1e-7,
  date: new Date('2024-02-29T12:34:56Z'), old: new Date('1969-12-31T23:59:59Z'),
  data: new Uint8Array([0, 1, 2, 253, 254, 255]), none: new Uint8Array(0), long: new Uint8Array(500).fill(7),
  list: ['a', 1, [], {}, ['nested', { deep: true }]], emptyDict: {}, longList: Array.from({ length: 300 }, (_, i) => `item ${i}`),
  accented: 'é', long_text: 'x'.repeat(70000),
} satisfies PlistValue

describe('XML property lists', () => {
  it('writes what it reads', () => expect(parsePlist(buildPlist(SAMPLE))).toEqual(SAMPLE))
  it('writes stable output', () => expect(buildPlist({ a: ['b', 1, true], d: new Date(0), e: {}, f: [] })).toMatchInlineSnapshot(`
    "<?xml version="1.0" encoding="UTF-8"?>
    <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
    <plist version="1.0">
    <dict>
    	<key>a</key>
    	<array>
    		<string>b</string>
    		<integer>1</integer>
    		<true/>
    	</array>
    	<key>d</key>
    	<date>1970-01-01T00:00:00Z</date>
    	<key>e</key>
    	<dict/>
    	<key>f</key>
    	<array/>
    </dict>
    </plist>
    "
  `))
  it('drops characters that XML cannot represent', () => expect(parsePlist(buildPlist('a\0b\x1bc'))).toBe('abc'))
  it('handles __proto__ as an ordinary key', () => {
    const value = parsePlist(xml('<dict><key>__proto__</key><string>x</string></dict>'))
    expect(Object.entries(value)).toEqual([['__proto__', 'x']])
    expect(buildPlist(value)).toContain('<key>__proto__</key>')
  })
  it('reads comments, CDATA, entities and encodings', () => {
    expect(parsePlist(xml('<!-- c --><dict><!-- d --><key>a</key><!-- e --><string>x&#8364;<![CDATA[<&>]]></string></dict>'))).toEqual({ a: 'x€<&>' })
    expect(parsePlist(Buffer.from('<?xml version="1.0" encoding="ISO-8859-1"?><plist><string>\xe9</string></plist>', 'latin1'))).toBe('é')
    expect(parsePlist(Buffer.from('\ufeff' + xml('<string>é</string>'), 'utf16le'))).toBe('é')
    expect(parsePlist(Buffer.from('\ufeff' + xml('<string>é</string>'), 'utf8'))).toBe('é')
  })
  it.each([
    ['empty input', ''], ['text', 'not a plist'], ['truncated document', xml('<dict><key>a</key><string>b</string></dict>').slice(0, -30)],
    ['missing value', xml('<dict><key>a</key></dict>')], ['missing key', xml('<dict><string>a</string><string>b</string></dict>')],
    ['unknown element', xml('<set/>')], ['bad integer', xml('<integer>1x</integer>')], ['bad date', xml('<date>yesterday</date>')], ['no value', xml('')],
  ])('rejects %s', (_, text) => expect(() => parsePlist(text)).toThrow(expect.objectContaining({ code: 'invalid-argument' })))
})

describe('binary property lists', () => {
  it('rejects damaged files', () => {
    // bplist00, dict that refers to itself, offset table, trailer
    const cycle = Buffer.concat([Buffer.from('bplist00'), Buffer.from([0xa1, 0x00, 0x08]), Buffer.alloc(6), Buffer.from([1, 1]), Buffer.from('000000000000000100000000000000000000' + '00000000000a', 'hex'), Buffer.alloc(8)])
    for (const data of [cycle, cycle.subarray(0, 20), Buffer.concat([Buffer.from('bplist00'), Buffer.alloc(100, 0xff)]), Buffer.from('bplist00')]) {
      expect(() => parsePlist(data)).toThrow(expect.objectContaining({ code: 'invalid-argument' }))
    }
  })
})

describe.skipIf(!python)('exchange with Python plistlib', () => {
  let dir: string
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'uduck-plist-')) })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  const run = (script: string) => execFileSync(python!, ['-c', script, dir], { encoding: 'utf8' })

  it('reads binary and XML files written by plistlib from our XML', () => {
    writeFileSync(join(dir, 'ours.plist'), buildPlist(SAMPLE))
    run([
      'import plistlib, sys, os',
      'd = sys.argv[1]',
      'v = plistlib.load(open(os.path.join(d, "ours.plist"), "rb"))',
      'plistlib.dump(v, open(os.path.join(d, "binary.plist"), "wb"), fmt=plistlib.FMT_BINARY)',
      'plistlib.dump(v, open(os.path.join(d, "xml.plist"), "wb"), fmt=plistlib.FMT_XML)',
    ].join('\n'))
    expect(readFileSync(join(dir, 'binary.plist')).toString('latin1', 0, 8)).toBe('bplist00')
    expect(parsePlist(readFileSync(join(dir, 'binary.plist')))).toEqual(SAMPLE)
    // The XML writer of plistlib converts line endings.
    expect(parsePlist(readFileSync(join(dir, 'xml.plist')))).toEqual({ ...SAMPLE, text: SAMPLE.text.replace('\r', '') })
  })
  it('reads references of keyed archives', () => {
    run('import plistlib, sys, os\nplistlib.dump({"$top": {"root": plistlib.UID(1)}, "$objects": ["$null", plistlib.UID(300)]}, open(os.path.join(sys.argv[1], "uid.plist"), "wb"), fmt=plistlib.FMT_BINARY)')
    expect(parsePlist(readFileSync(join(dir, 'uid.plist')))).toEqual({ $top: { root: { CF$UID: 1 } }, $objects: ['$null', { CF$UID: 300 }] })
  })
})
