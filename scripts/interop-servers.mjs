// Real servers for the tests in test/interop: portable Windows builds in `.tools`, data in `.tmp/real-servers`, only on 127.0.0.1.
import { CATALOG } from '../test/interop/catalog.ts'
import { install, installed } from '../test/interop/install.ts'
import { sweep } from '../test/interop/process.ts'
import { SERVERS } from '../test/interop/servers.ts'

const HELP = `Usage: node scripts/interop-servers.mjs <command>
  list                 packages and servers
  install [package...] download, verify and unpack packages (default: all)
  start <server>       run a server until Ctrl+C and print its address
  stop                 stop servers that are still running and remove their data`

const [command, ...names] = process.argv.slice(2)
const known = (name, table) => { if (!Object.hasOwn(table, name)) { console.error(`Unknown name ${name}. Known: ${Object.keys(table).join(', ')}`); process.exit(2) } return name }

if (command === 'list') {
  for (const [name, { version, license }] of Object.entries(CATALOG)) console.log(`${installed(name) ? 'installed' : 'missing  '}  ${name} ${version} (${license})`)
  console.log(`\nServers: ${Object.keys(SERVERS).join(', ')}`)
} else if (command === 'install') {
  let failed = false
  for (const name of names.length ? names.map(n => known(n, CATALOG)) : Object.keys(CATALOG)) {
    try { await install(name, console.log) } catch (e) { failed = true; console.error(e.message) }
  }
  process.exitCode = failed ? 1 : 0
} else if (command === 'start' && names.length === 1) {
  const target = await SERVERS[known(names[0], SERVERS)]()
  const { protocol, credentials, host, root } = target
  console.log(JSON.stringify({ protocol, host: '127.0.0.1', port: host.port, path: root, ...credentials }, undefined, 2))
  console.log('Press Ctrl+C to stop the server.')
  const waiting = setInterval(() => {}, 60_000)
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK']) process.once(signal, async () => { clearInterval(waiting); await target.close(); process.exit(0) })
} else if (command === 'stop') {
  const stopped = await sweep(true)
  console.log(stopped.length ? `Stopped:\n${stopped.join('\n')}` : 'No server is running.')
} else {
  console.error(HELP)
  process.exitCode = 2
}
