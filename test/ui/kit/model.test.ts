import { describe, expect, test } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'
import { mnemonicKey, parseLabel } from '../../../src/ui/kit/dom.ts'
import { byLetter, step, tidy } from '../../../src/ui/kit/menu-model.ts'
import { baseNameLength, createIndex, insertBefore, nodeText, sameKeys, textWeight, treeLines, typeAhead } from '../../../src/ui/kit/listview-model.ts'
import { tabRows } from '../../../src/ui/kit/tabs.tsx'
import { nextItem } from '../../../src/ui/kit/combobox.tsx'
import { Button, CheckBox, Field, ProgressBar, Tabs, TextBox } from '../../../src/ui/kit/index.ts'
import type { MenuItem } from '../../../src/ui/kit/index.ts'

describe('labels', () => {
  test.each([
    ['&File', { text: 'File', index: 0, key: 'f' }], ['E&xit', { text: 'Exit', index: 1, key: 'x' }], ['Drag && Drop', { text: 'Drag & Drop', index: -1 }],
    ['文件(&F)', { text: '文件(F)', index: 3, key: 'f' }], ['A&&&B', { text: 'A&B', index: 2, key: 'b' }], ['Trailing &', { text: 'Trailing &', index: -1 }], ['', { text: '', index: -1 }],
  ])('%s', (label, expected) => { expect(parseLabel(label)).toEqual(expected) })
  test('mnemonic keys follow the layout and survive Alt characters', () => {
    expect(mnemonicKey({ key: 'F', code: 'KeyF' })).toBe('f')
    expect(mnemonicKey({ key: 'z', code: 'KeyY' })).toBe('z')
    expect(mnemonicKey({ key: '†', code: 'KeyT' })).toBe('t')
    expect(mnemonicKey({ key: 'Enter', code: 'Enter' })).toBeUndefined()
  })
})

describe('menus', () => {
  const sep: MenuItem = { separator: true }
  const item = (label: string): MenuItem => ({ label })
  test('superfluous separators disappear', () => {
    expect(tidy([sep, item('a'), sep, sep, item('b'), sep]).map(i => i.label ?? '-')).toEqual(['a', '-', 'b'])
    expect(tidy([sep, sep])).toEqual([])
  })
  test('arrow keys skip separators and wrap', () => {
    const items = [item('a'), sep, item('b')]
    expect([step(items, -1, 1), step(items, 0, 1), step(items, 2, 1), step(items, 0, -1), step(items, -1, -1), step([sep], 0, 1)]).toEqual([0, 2, 0, 2, 2, -1])
  })
  test('letters prefer mnemonics', () => {
    const items = [item('Delta'), item('&Delete'), item('E&dit'), item('Zoom')]
    expect(byLetter(items, 'd', -1)).toEqual({ index: 1, unique: false })
    expect(byLetter(items, 'd', 1)).toEqual({ index: 2, unique: false })
    expect(byLetter(items, 'z', -1)).toEqual({ index: 3, unique: true })
    expect(byLetter(items, 'q', -1)).toBeUndefined()
  })
})

describe('list view model', () => {
  test('tree lines continue while a sibling follows', () => {
    // a > (b > c), d ; e
    expect([...treeLines([0, 1, 2, 1, 0], l => l)]).toEqual([0b1, 0b11, 0b11, 0b1, 0])
    expect([...treeLines([0, 40, 40], l => l)]).toHaveLength(3)
  })
  test.each([['report.pdf', 6], ['backup.tar.gz', 6], ['.htaccess', 9], ['README', 6], ['a.b.c', 3], ['年度报告.docx', 4], ['.tar.gz', 4]])('base name of %s', (name, length) => { expect(baseNameLength(name)).toBe(length) })
  test('type-ahead', () => {
    const names = ['alpha', 'beta', 'bravo', 'Charlie', 'bb']
    const find = (typed: string, from: number) => typeAhead(names.length, i => names[i]!, typed, from)
    expect([find('b', -1), find('b', 1), find('b', 4), find('br', 1), find('c', 0), find('bb', 1), find('x', 0), find('aa', 0)]).toEqual([1, 2, 1, 2, 3, 4, -1, 0])
  })
  test('reordering skips the moved rows', () => {
    const key = (r: string) => r
    expect(insertBefore(['a', 'b', 'c'], key, 1, new Set(['b']))).toBe('c')
    expect(insertBefore(['a', 'b', 'c'], key, 3, new Set(['a']))).toBeUndefined()
  })
  test('index, selection comparison, text extraction', () => {
    const index = createIndex(['x', 'y'], r => r)
    expect([index('y'), index('z'), index(undefined)]).toEqual([1, -1, -1])
    expect([sameKeys(new Set(['a']), new Set(['a'])), sameKeys(new Set(['a']), new Set(['b'])), sameKeys(new Set(), new Set(['b']))]).toEqual([true, false, false])
    expect(nodeText(createElement('b', null, 'a', 1, [createElement('i', { key: 1 }, 'c')], null, false))).toBe('a1c')
    expect(textWeight('ab中')).toBe(4)
  })
})

test('tabs wrap into rows', () => {
  expect(tabRows([50, 50, 50], 200)).toEqual([[0, 1, 2]])
  expect(tabRows([50, 50, 50], 110)).toEqual([[0, 1], [2]])
  expect(tabRows([500, 50], 100)).toEqual([[0], [1]])
})
test('combo box skips separators and disabled items', () => {
  const items = [{ value: 'a', label: 'a' }, { value: '-', label: '', separator: true }, { value: 'b', label: 'b', disabled: true }, { value: 'c', label: 'c' }]
  expect([nextItem(items, 1, 1), nextItem(items, 2, -1), nextItem(items, 4, 1)]).toEqual([3, 0, -1])
})
test('controls render on their own with ARIA attributes', () => {
  const html = renderToStaticMarkup(createElement('div', null,
    createElement(Button, { label: '&Save', default: true }), createElement(Button, { icon: 'delete', title: 'Delete' }), createElement(CheckBox, { label: '', checked: true, onChange: () => {} }),
    createElement(ProgressBar, { value: 0.5 }), createElement(Field, { label: '&Name:', children: createElement(TextBox, { value: 'x', onChange: () => {}, className: 'mine', width: 90 }) }),
    createElement(Tabs, { value: 'a', tabs: [{ id: 'a', label: 'A' }], onChange: () => {}, children: 'page' })))
  expect(html).toContain('<u class="mn">S</u>ave')
  expect(html).toContain('aria-label="Delete"')
  expect(html).toContain('aria-valuenow="50"')
  expect(html).toMatch(/class="k-edit mine" style="width:90px"/)
  expect(html).toMatch(/role="tab" aria-selected="true"/)
  const id = /<span id="([^"]+)" class="k-field-label"/.exec(html)![1]
  expect(html).toContain(`aria-labelledby="${id}"`)
  expect(html).not.toMatch(/k-check[^>]*><input[^>]*>.*?k-label k-focus.*?<\/label>/)
})
