import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { terminalCommand, windowsQuote } from '../src/main/terminal.ts'
const t = resolve('.tmp/terminal test'); mkdirSync(t, { recursive: true }); const echo = join(t, 'echo.cjs'); writeFileSync(echo, 'require("node:fs").writeFileSync(__dirname + "/received.json", JSON.stringify(process.argv.slice(2)))')
const c = terminalCommand('win32', { uuid: 'u', protocol: 'sftp', hostname: 'example.net', port: 2222, username: 'alice' }, '/plain', { find: n => n === 'ssh.exe' ? 'C:\\Windows\\System32\\OpenSSH\\ssh.exe' : undefined })
console.log('@@ keys', Object.keys(process.env).filter(k => /system|path$|comspec|term|shell|msys/i.test(k)).map(k => k + '=' + process.env[k]!.slice(0, 80)).join(' | '))
const program = [process.execPath, echo].map(windowsQuote).join(' ')
for (const [name, base] of [['all', { ...process.env }], ['few', Object.fromEntries(['SystemRoot', 'PATH', 'TEMP', 'USERPROFILE'].map(k => [k, process.env[k]]))]] as const) for (const out of ['pipe', 'ignore'] as const) {
  rmSync(join(t, 'received.json'), { force: true })
  const from = Date.now(), p = spawn(c.file, [`--headless ${c.args[0]}`], { env: { ...base, ...c.env, DUCK_COMMAND: c.env!.DUCK_COMMAND!.replace(/^\S+/, () => program) }, windowsVerbatimArguments: true, stdio: ['pipe', out, out], timeout: 15000 })
  let text = ''; p.stdout?.on('data', d => { text += d }); p.stderr?.on('data', d => { text += d })
  const code = await new Promise(done => p.on('exit', (x, s) => done([x, s]))); console.log('@@', process.argv[2], name, out, JSON.stringify(code), Date.now() - from, 'ms', existsSync(join(t, 'received.json')), JSON.stringify(text.slice(0, 500)))
}
process.exit(0)
