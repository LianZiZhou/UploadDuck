import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from './support/app.ts'
import { connectSftp, press, row, state, transfer } from './support/ui.ts'
for (const [n, delay] of [0, 0, 100, 400, 2000].entries()) test(`probe ${delay} ${n}`, async ({ duck, servers }) => {
  const server = await servers.sftp({ password: 'secret' })
  writeFileSync(join(server.root, 'a.txt'), 'a')
  const page = await duck.start()
  await connectSftp(page, server, 'secret')
  await row(page, 'a.txt').click()
  await press(page, 'Alt+Shift+ArrowDown')
  const transfers = await duck.window(/^Transfers$/)
  await transfer(transfers, 'a.txt').and(transfers.locator('[data-state=complete]')).waitFor()
  await page.waitForTimeout(delay)
  await duck.app.evaluate(({ app }) => { setImmediate(() => app.quit()) }).catch(() => undefined)
  const asked = await Promise.race([duck.exited().then(() => 'exited'), new Promise(r => setTimeout(r, 5000, 'still there'))])
  const d = asked === 'exited' ? undefined : await duck.desktop()
  console.log(`delay ${delay}: ${asked} ${d?.messages.map(m => m.message).join() ?? ''}`)
  if (d) { await duck.answer('Exit'); await duck.exited() }
})
