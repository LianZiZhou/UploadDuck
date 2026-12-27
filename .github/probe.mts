import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join, resolve } from 'node:path'
import { writeFileAtomic } from '../src/core/preferences/files.ts'
import { terminalCommand } from '../src/main/terminal.ts'
const say = (...a: unknown[]) => console.log('@@', ...a)
const dir = mkdtempSync(join(tmpdir(), 'uduck-files-')); say(dir, userInfo().username, process.env.USERDOMAIN, process.env.USERNAME)
const ps = (c: string) => { const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', c], { encoding: 'utf8' }); return (r.stdout + r.stderr).trim() }
say('parent sddl', ps(`(Get-Acl '${dir}').Sddl`)); say('temp sddl', ps(`(Get-Acl '${tmpdir()}').Sddl`))
const plain = join(dir, 'plain'); writeFileSync(plain, 'x'); say('plain', ps(`(Get-Acl '${plain}').Sddl`))
const secret = join(dir, 'secret'); await writeFileAtomic(secret, 'x', { private: true }); say('secret', ps(`(Get-Acl '${secret}').Sddl`)); say(execFileSync('icacls.exe', [secret], { encoding: 'utf8' }))
say('open', ps(`$f = [IO.File]::Open('${plain}', 'Open', 'Read', 'None'); 'locked'; $f.Close()`))
const child = spawn(join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-Command', `$f = [IO.File]::Open('${plain}', 'Open', 'Read', 'None'); 'locked'; Start-Sleep -Milliseconds 8000; $f.Close()`], { stdio: ['ignore', 'pipe', 'inherit'] })
const first = await new Promise(done => child.stdout.once('data', d => done(JSON.stringify(String(d))))); say('first output', first)
try { say('read while locked', readFileSync(plain, 'utf8')) } catch (e) { say('refused', String(e)) }
const t = resolve('.tmp/terminal test'); mkdirSync(t, { recursive: true }); const echo = join(t, 'echo.cjs'); writeFileSync(echo, 'require("node:fs").writeFileSync(__dirname + "/received.json", JSON.stringify(process.argv.slice(2)))')
const c = terminalCommand('win32', { uuid: 'u', protocol: 'sftp', hostname: 'example.net', port: 22, username: 'a' }, '/plain', { find: n => n === 'ssh.exe' ? 'C:\\Windows\\System32\\OpenSSH\\ssh.exe' : undefined })
say(c.file, c.args, c.env)
for (const headless of [true, false]) for (const input of ['pipe', 'ignore'] as const) {
  const from = Date.now(), p = spawn(c.file, [(headless ? '--headless ' : '') + c.args[0]], { env: { ...process.env, ...c.env, DUCK_COMMAND: c.env!.DUCK_COMMAND!.replace(/^\S+/, () => `"${process.execPath}" "${echo}"`) }, windowsVerbatimArguments: true, stdio: [input, 'pipe', 'pipe'], timeout: 15000 })
  let out = ''; p.stdout!.on('data', d => { out += d }); p.stderr!.on('data', d => { out += d })
  const code = await new Promise(done => p.on('exit', (x, s) => done([x, s]))); say('headless', headless, input, code, Date.now() - from, 'ms', existsSync(join(t, 'received.json')), JSON.stringify(out.slice(0, 600)))
}
say('where', ps('Get-Command zip,unzip,tar -ErrorAction SilentlyContinue | Format-Table Name,Source | Out-String'), ps("Get-ChildItem 'C:/Program Files/Git/usr/bin' -Filter '*zip*' | Select-Object -ExpandProperty Name"))
process.exit(0)
