import { beforeAll, expect, it } from 'vitest'
import { buildHarness, onPage } from './page.ts'

beforeAll(buildHarness)

it('proposes s3.cache.seconds for a new header Cache-Control', async () => {
  const sent = await onPage('info', 'cache-seconds', async () => {
    ui.handlers['prefs.all'] = async () => ({ 's3.cache.seconds': '77' })
    ui.handlers['info.read'] = async (_b, refs) => ({ items: refs.map((r: { path: string; type: string }) => ({ ...r, name: 'index.html', attributes: {} })), metadata: { value: {}, suggestions: ['Cache-Control'] } })
    await ui.press('General')
    await ui.wait(150)
    await ui.press('Metadata')
    await ui.wait(200)
    await ui.press('Add...')
    await ui.press('Cache-Control')
    await ui.wait(150)
    return ui.called('info.setMetadata').map(c => c[2])
  }, { params: { browserId: 'mock', items: [{ path: '/home/webmaster/public_html/index.html', type: 'file' }], tab: 'metadata' } })
  expect(sent).toEqual([{ 'Cache-Control': 'public,max-age=77' }])
}, 30_000)
