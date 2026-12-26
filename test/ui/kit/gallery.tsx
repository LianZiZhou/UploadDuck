/** Every control in every state. Built by `harness.ts`; `?page=` selects the part, `?scheme=2000` the colours. */
import { useState } from 'react'
import type { ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import '../../../src/ui/kit/kit.css'
import {
  Button, CheckBox, ComboBox, Dialog, DialogHost, Field, GroupBox, Icon, iconNames, ListView, MenuBar, ProgressBar, RadioGroup, Separator, showContextMenu, showDialog, showMessageBox,
  Slider, SpinBox, Splitter, StatusBar, Tabs, TextBox, Toolbar, WindowFrame,
} from '../../../src/ui/kit/index.ts'
import type { Column, MenuItem } from '../../../src/ui/kit/index.ts'

const query = new URLSearchParams(location.search)
if (query.get('scheme')) document.documentElement.dataset.scheme = query.get('scheme')!
document.documentElement.dataset.platform = query.get('platform') ?? 'win32'
const log: string[] = []
Object.assign(window, { log, showMessageBox, showDialog, showContextMenu })
const say = (...parts: unknown[]) => { log.push(parts.join(' ')) }

const MENUS: { id: string; label: string; items: MenuItem[] | (() => MenuItem[]) }[] = [
  { id: 'file', label: '&File', items: () => [
    { id: 'new', label: '&New Browser', icon: 'window-new', shortcut: 'Ctrl+N', onClick: () => say('menu new') },
    { id: 'open', label: '&Open Connection...', icon: 'connect', shortcut: 'Ctrl+O', default: true, onClick: () => say('menu open') },
    { separator: true },
    { id: 'editwith', label: 'Edit Wit&h', submenu: [{ label: '&Notepad', onClick: () => say('menu notepad') }, { label: '&Visual Studio Code', onClick: () => say('menu vscode') }, { separator: true }, { label: '&More', submenu: [{ label: '&Deep', onClick: () => say('menu deep') }] }] },
    { id: 'async', label: 'Open &URL', icon: 'globe', submenu: () => new Promise(r => setTimeout(() => r([{ label: 'http://www.example.net/' }]), 50)) },
    { id: 'delete', label: '&Delete', icon: 'delete', shortcut: 'Delete', disabled: true, onClick: () => say('menu delete') },
    { separator: true },
    { id: 'exit', label: 'E&xit', shortcut: 'Ctrl+Q', onClick: () => say('menu exit') },
  ] },
  { id: 'view', label: '&View', items: [{ label: '&Toolbar', checked: true }, { label: 'as &List', radio: true, checked: false }, { label: 'as O&utline', radio: true, checked: true }, { label: '&Log', icon: 'log', checked: true }, { label: '&Hidden Files', checked: false, disabled: true }] },
  { id: 'help', label: '&Help', items: [{ label: '&About UploadDuck', onClick: () => say('menu about') }] },
]

interface Node { id: string; name: string; size?: number; level: number; dir: boolean }
const FILES: Node[] = [
  { id: 'images', name: 'images', level: 0, dir: true }, { id: 'thumbs', name: 'thumbs', level: 1, dir: true }, { id: 'thumb1', name: 'photo-01-small.jpg', size: 9211, level: 2, dir: false }, { id: 'photo1', name: 'photo-01.jpg', size: 180000, level: 1, dir: false }, { id: 'photo2', name: 'photo-02.jpg', size: 187331, level: 1, dir: false },
  { id: 'css', name: 'css', level: 0, dir: true }, { id: 'style', name: 'style.css', size: 21830, level: 1, dir: false },
  { id: 'index', name: 'index.html', size: 14231, level: 0, dir: false }, { id: 'report', name: '\u5e74\u5ea6\u62a5\u544a.docx', size: 482113, level: 0, dir: false }, { id: 'backup', name: 'backup.tar.gz', size: 48231424, level: 0, dir: false }, { id: 'setup', name: 'setup.exe', size: 1048576, level: 0, dir: false },
]
const iconOf = (n: Node) => ({ name: n.dir ? 'folder' : { css: 'file-code', jpg: 'file-image', html: 'file-web', docx: 'file-doc', gz: 'file-archive', exe: 'file-exe' }[n.name.split('.').at(-1)!] ?? 'file', ghosted: n.id === 'setup', badge: n.id === 'style' ? 'readonly' : undefined })
const COLUMNS: Column<Node>[] = [
  { id: 'name', label: 'Filename', width: 180, render: n => n.name, editText: n => n.name },
  { id: 'size', label: 'Size', width: 80, align: 'right', render: n => n.size?.toLocaleString('en') ?? '--' },
  { id: 'modified', label: 'Modified', width: 120, render: () => '6/1/2026 9:30 AM' },
  { id: 'kind', label: 'Kind', width: 90, sortable: false, render: n => n.dir ? 'Folder' : 'File' },
]

function Files({ outline = true, multiple = true }: { outline?: boolean; multiple?: boolean }) {
  const [nodes, setNodes] = useState(FILES)
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set(['css']))
  const [selection, setSelection] = useState<ReadonlySet<string>>(new Set(query.get('select')?.split(',') ?? ['photo1']))
  const [sort, setSort] = useState({ column: 'name', ascending: true })
  const [columns, setColumns] = useState(COLUMNS)
  const [editing, setEditing] = useState<{ key: string; column: string } | undefined>(query.get('edit') ? { key: query.get('edit')!, column: 'name' } : undefined)
  const rows: Node[] = []
  let hidden = Infinity
  for (const n of nodes) { if (n.level > hidden) continue; hidden = closed.has(n.id) ? n.level : Infinity; if (outline || !n.level) rows.push(n) }
  Object.assign(window, { setSelection: (...keys: string[]) => setSelection(new Set(keys)), setEditing, setNodes, state: { selection: [...selection], columns: columns.map(c => [c.id, c.width]), sort, closed: [...closed] } })
  return <ListView<Node> className="files" rows={rows} rowKey={n => n.id} columns={columns} icon={iconOf} multiple={multiple} autoFocus selection={selection} onSelectionChange={setSelection} sort={sort} onSortChange={setSort}
    tree={outline ? { level: n => n.level, expandable: n => n.dir, expanded: n => !closed.has(n.id), onToggle: (n, open) => { say('toggle', n.id, open); setClosed(old => { const next = new Set(old); if (open) next.delete(n.id); else next.add(n.id); return next }) } } : undefined}
    onColumnsChange={list => setColumns(list.map(c => ({ ...COLUMNS.find(x => x.id === c.id)!, width: c.width })))} onActivate={n => say('activate', n.id)}
    onKeyDown={e => { if (e.key === 'F2') { e.preventDefault(); const [key] = selection; if (key) setEditing({ key, column: 'name' }) } }} editing={editing}
    onEditEnd={(n, text) => { say('edit', n.id, text); setEditing(undefined); if (text) setNodes(old => old.map(x => x.id === n.id ? { ...x, name: text } : x)) }}
    onContextMenu={(e, n) => { say('context', n?.id); void showContextMenu(e, [{ label: '&Open', default: true, onClick: () => say('ctx open') }, { label: '&Delete', icon: 'delete', onClick: () => say('ctx delete') }]).then(() => say('ctx closed')) }}
    onDragStart={(list, e) => { say('drag', list.map(n => n.id).join(',')); e.dataTransfer.setData('text/plain', list.map(n => n.name).join('\n')) }}
    onDragOver={(n, e) => n && !n.dir ? 'none' : e.ctrlKey ? 'copy' : 'move'} onDrop={(n, e) => say('drop', n?.id, e.dataTransfer.getData('text/plain').replaceAll('\n', ','))} springLoadDelay={400} />
}

function Bookmarks() {
  const [rows, setRows] = useState(['alpha', 'beta', 'gamma', 'delta'])
  const [selection, setSelection] = useState<ReadonlySet<string>>(new Set())
  const [checked, setChecked] = useState(false)
  Object.assign(window, { bookmarks: { rows, selection: [...selection], checked } })
  return <ListView<string> className="bookmarks" rows={rows} rowKey={r => r} headerHidden rowHeight={38} selection={selection} onSelectionChange={setSelection} columns={[{ id: 'a', label: '', width: 60, render: r => <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}><CheckBox label="" checked={checked} onChange={setChecked} /><Icon name="protocol/sftp" size={32} /><b>{r}</b><Button label="Stop" onClick={() => say('stop', r)} /></div> }]}
    reorderable={{ onReorder: (keys, before) => { say('reorder', keys, before); setRows(old => { const rest = old.filter(r => !keys.includes(r)); const at = before === undefined ? rest.length : rest.indexOf(before); return [...rest.slice(0, at), ...keys, ...rest.slice(at)] }) } }} />
}

const HUGE = Array.from({ length: 100_000 }, (_, i) => ({ id: `r${i}`, name: `file-${String(i).padStart(6, '0')}.dat` }))
function Huge() {
  const [selection, setSelection] = useState<ReadonlySet<string>>(new Set())
  Object.assign(window, { hugeSelection: selection })
  return <ListView rows={HUGE} rowKey={r => r.id} multiple autoFocus icon={() => ({ name: 'file' })} selection={selection} onSelectionChange={setSelection} columns={[{ id: 'name', label: 'Filename', width: 200, render: r => r.name }, { id: 'size', label: 'Size', width: 80, align: 'right', render: r => r.name.length }]} />
}

function Controls() {
  const [text, setText] = useState('ftp.example.org')
  const [memo, setMemo] = useState('Multi-line\n\u591a\u884c\u6587\u672c')
  const [check, setCheck] = useState<boolean | 'mixed'>(true)
  const [radio, setRadio] = useState('passive')
  const [spin, setSpin] = useState(21)
  const [combo, setCombo] = useState('sftp')
  const [url, setUrl] = useState('')
  const [slide, setSlide] = useState(40)
  const [tab, setTab] = useState('general')
  Object.assign(window, { controls: { text, check, radio, spin, combo, url, slide, tab } })
  const protocols = [{ value: 'ftp', label: 'FTP (File Transfer Protocol)', icon: 'protocol/ftp' }, { value: 'sftp', label: 'SFTP (SSH File Transfer Protocol)', icon: 'protocol/sftp' }, { value: '-', label: '', separator: true }, { value: 's3', label: 'Amazon S3', icon: 'protocol/s3' }, { value: 'x', label: 'Not available', disabled: true }, { value: 'dav', label: 'WebDAV (HTTP)', icon: 'protocol/dav' }]
  return <div style={{ display: 'grid', gridTemplateColumns: '270px 1fr', gap: 10, padding: 8, alignItems: 'start' }}>
    <div>
      <GroupBox label="&Connection">
        <Field label="&Server:" labelWidth={60}><TextBox id="server" value={text} onChange={setText} onCommit={v => say('commit', v)} selectOnFocus /></Field>
        <Field label="P&ort:" labelWidth={60}><SpinBox id="port" value={spin} min={1} max={65535} onChange={setSpin} /></Field>
        <Field label="&Protocol:" labelWidth={60}><ComboBox id="protocol" value={combo} items={protocols} onChange={setCombo} /></Field>
        <Field label="&URL:" labelWidth={60}><ComboBox id="url" editable value={url} placeholder="Quick Connect" onChange={setUrl} onCommit={v => say('connect', v)} items={['ftp://ftp.example.org', 'sftp://www.example.net'].map(value => ({ value, label: value }))} /></Field>
        <Field label="Password:" labelWidth={60}><TextBox value="secret" password onChange={() => {}} /></Field>
        <Field label="Disabled:" labelWidth={60} disabled><TextBox value="disabled" disabled onChange={() => {}} /></Field>
      </GroupBox>
      <GroupBox label="Options">
        <CheckBox id="anonymous" label="&Anonymous Login" checked={check} onChange={setCheck} /><br />
        <CheckBox label="Mixed state" checked="mixed" onChange={() => {}} /><br />
        <CheckBox label="Disabled unchecked" disabled checked={false} onChange={() => {}} /><br />
        <CheckBox label="Disabled checked" disabled checked onChange={() => {}} />
        <Separator />
        <RadioGroup value={radio} onChange={setRadio} options={[{ value: 'default', label: '&Default' }, { value: 'active', label: 'Acti&ve' }, { value: 'passive', label: 'Passive' }, { value: 'none', label: 'Disabled', disabled: true }]} inline />
      </GroupBox>
    </div>
    <div>
      <Tabs value={tab} onChange={setTab} style={{ height: 150 }} tabs={[{ id: 'general', label: '&General', icon: 'info' }, { id: 'permissions', label: 'Per&missions' }, { id: 'metadata', label: 'Metadata' }, { id: 'off', label: 'Disabled', disabled: true }, { id: 'versions', label: 'Versions' }]}>
        <TextBox multiline rows={5} value={memo} onChange={setMemo} />
        <div style={{ marginTop: 6 }}>Page {tab} 中文界面</div>
      </Tabs>
      <div style={{ display: 'flex', gap: 6, margin: '10px 0', flexWrap: 'wrap' }}>
        <Button label="OK" default onClick={() => say('ok')} /><Button label="&Cancel" onClick={() => say('cancel')} /><Button label="Disabled" disabled /><Button label="&Browse..." icon="folder-open" title="Choose a folder" /><Button icon="delete" title="Delete" style={{ minWidth: 26 }} /><Button icon="delete" label="Off" disabled />
      </div>
      <ProgressBar value={0.45} /><div style={{ height: 6 }} /><ProgressBar /><div style={{ height: 6 }} />
      <Slider value={slide} min={0} max={100} ticks={11} onChange={setSlide} />
      <div style={{ display: 'flex', height: 24, alignItems: 'center' }}>Left<Separator vertical />Right</div>
    </div>
  </div>
}

function Browser() {
  const [size, setSize] = useState(120)
  return <>
    <Toolbar labels={query.has('labels')} iconSize={query.has('labels') ? 32 : 16} items={[
      { id: 'connect', label: 'Open Connection', icon: 'connect', tooltip: 'Open Connection', onClick: () => say('tool connect') }, { id: 's1', kind: 'separator' },
      { id: 'action', label: 'Action', icon: 'action', menu: [{ label: '&Info', onClick: () => say('tool info') }] }, { id: 'back', label: 'Back', icon: 'back', onClick: () => say('tool back'), menu: () => [{ label: 'images' }, { label: 'css' }] }, { id: 'up', label: 'Up', icon: 'up', disabled: true },
      { id: 's2', kind: 'separator' }, { id: 'refresh', label: 'Refresh', icon: 'refresh', onClick: () => say('tool refresh') }, { id: 'edit', label: 'Edit', icon: 'edit' }, { id: 'upload', label: 'Upload', icon: 'upload' }, { id: 'delete', label: 'Delete', icon: 'delete', disabled: true }, { id: 'log', label: 'Log', icon: 'log', pressed: true },
      { id: 'quick', kind: 'custom', render: () => <ComboBox editable width={140} value="" placeholder="Quick Connect" onChange={() => {}} items={[]} /> }, { id: 'space', kind: 'space' }, { id: 'disconnect', label: 'Disconnect', icon: 'disconnect', onClick: () => say('tool disconnect') },
    ]} />
    <Splitter direction="vertical" size={size} onResize={setSize} first={<Files outline={!query.has('list')} />} second={<Bookmarks />} />
  </>
}

function Icons() {
  const size = Number(query.get('size') ?? 32) as 16 | 24 | 32 | 48 | 64
  const names = iconNames.filter(n => !query.get('filter') || new RegExp(query.get('filter')!).test(n))
  return <div style={{ display: 'flex', flexWrap: 'wrap', gap: query.has('names') ? 6 : 8, padding: 6, background: query.has('white') ? '#fff' : undefined, alignContent: 'flex-start', overflow: 'auto', height: '100%' }}>
    {names.map(n => <div key={n} style={{ textAlign: 'center', width: query.has('names') ? 76 : undefined, overflow: 'hidden' }}><Icon name={n} size={size} disabled={query.has('disabled')} />{query.has('names') && <div style={{ fontSize: 9 }}>{n.replace('protocol/', 'p/')}</div>}</div>)}
    {query.has('badges') && query.get('badges')!.split(',').map(b => <Icon key={b} name="folder" badge={b} size={size} />)}
  </div>
}

function DialogDemo() {
  const [open, setOpen] = useState(true)
  const [name, setName] = useState('untitled folder')
  Object.assign(window, { openDialog: () => setOpen(true), dialogOpen: open })
  return <><Controls />{open && <Dialog caption="Create new folder" icon="folder-new" width={300} onClose={() => { say('dialog close'); setOpen(false) }} onSubmit={() => { say('dialog submit', name); setOpen(false) }}
    footer={<><Button label="Create" default onClick={() => { say('dialog create'); setOpen(false) }} /><Button label="&Cancel" onClick={() => { say('dialog cancel'); setOpen(false) }} /></>}>
    <Field label="&Name:"><TextBox id="name" value={name} onChange={setName} autoFocus selectOnFocus /></Field>
    <Field label="&Region:"><ComboBox id="region" value="us" items={[{ value: 'us', label: 'US East' }, { value: 'eu', label: 'Frankfurt' }]} onChange={() => {}} /></Field>
  </Dialog>}</>
}

const PAGES: Record<string, () => ReactNode> = { controls: Controls, browser: Browser, huge: Huge, icons: Icons, dialog: DialogDemo }
const Page = PAGES[query.get('page') ?? 'controls']!
createRoot(document.getElementById('root')!).render(
  <WindowFrame caption="UploadDuck - /home/webmaster/public_html" icon="app" buttons={{ help: query.has('help') }} menu={<MenuBar menus={MENUS} />} onClose={() => say('window close')}>
    <Page />
    <StatusBar panels={[{ id: 'text', content: '11 Files' }, { id: 'lock', content: <Icon name="lock" />, width: 24, onClick: () => say('status lock') }, { id: 'host', content: 'www.example.net', width: 150 }]} />
    <DialogHost />
  </WindowFrame>,
)
