import { t } from '../../../shared/i18n.ts'
import { visibleText } from '../../kit/text.ts'
import { columnById } from './columns.ts'
import type { Row } from './rows.ts'

const escape = (text: string) => text.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)

/** Page for the print dialog: the visible rows with the visible columns. */
export function listingHtml(title: string, rows: Row[], columns: string[]): string {
  const specs = columns.flatMap(id => columnById(id) ?? [])
  const align = (right: boolean) => right ? ' style="text-align:right"' : ''
  const head = specs.map(c => `<th${align(c.align === 'right')}>${escape(t(c.label))}</th>`).join('')
  const body = rows.map(row => '<tr>' + specs.map(c => {
    const indent = c.id === 'name' && row.level ? ` style="padding-left:${row.level * 1.5 + 0.4}em"` : align(c.align === 'right')
    return `<td${indent}>${escape(visibleText(c.id === 'name' ? row.label ?? c.text(row.item) : c.text(row.item)))}</td>`
  }).join('') + '</tr>').join('\n')
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escape(title)}</title><style>
body{font:9pt Tahoma,sans-serif}h1{font-size:12pt}table{border-collapse:collapse;width:100%}th{text-align:left;border-bottom:1px solid #000}td,th{padding:1px 6px}tr{break-inside:avoid}</style></head>
<body><h1>${escape(title)}</h1><table><thead><tr>${head}</tr></thead><tbody>
${body}</tbody></table></body></html>`
}
