import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { createHash } from 'node:crypto'
import tls from 'node:tls'
import { createCertificate } from './certificates.ts'
import { program, run } from './install.ts'
import { dataFolder, freePorts, launch } from './process.ts'
import type { Target } from './target.ts'

/** Java is not downloaded; an installed one is used. */
export const java = (process.env.PATH ?? '').split(delimiter).map(p => join(p, process.platform === 'win32' ? 'java.exe' : 'java')).find(p => existsSync(p))
if (!java) console.warn('Java is missing: tests with Apache FtpServer, Tomcat and Jackrabbit are skipped')

function greeted(port: number): Promise<boolean> {
  return new Promise(done => {
    const socket = tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false })
    const end = (ok: boolean) => { socket.destroy(); done(ok) }
    socket.once('data', () => end(true)).once('error', () => end(false)).setTimeout(5000, () => end(false))
  })
}

/** Apache MINA FtpServer: the listing formats and commands of a server that is not written in Go or Python. */
export async function startFtpServer(protocol: 'ftp' | 'ftps', implicit = false): Promise<Target> {
  const folder = dataFolder('ftpserver')
  const disk = join(folder, 'files')
  mkdirSync(disk)
  const home = dirname(dirname(dirname(program('ftpserver'))))
  const [port, passive] = await freePorts(2) as [number, number]
  const credentials = { username: 'duck', password: 'invented quack' }
  const slashes = (path: string) => path.replaceAll('\\', '/')
  writeFileSync(join(folder, 'users.properties'), [
    `userpassword=${createHash('md5').update(credentials.password).digest('hex').toUpperCase()}`, `homedirectory=${slashes(disk)}`, 'enableflag=true', 'writepermission=true',
    'maxloginnumber=0', 'maxloginperip=0', 'idletime=0', 'uploadrate=0', 'downloadrate=0',
  ].map(l => `ftpserver.user.duck.${l}`).join('\n'))
  const { pem, key } = createCertificate('localhost')
  writeFileSync(join(folder, 'cert.pem'), pem + key)
  await run(join(dirname(java!), 'keytool.exe'), ['-genkeypair', '-alias', 'server', '-keyalg', 'RSA', '-keysize', '2048', '-dname', 'CN=localhost', '-validity', '30', '-storetype', 'JKS', '-keystore', join(folder, 'keys.jks'), '-storepass', 'invented', '-keypass', 'invented', '-J-XX:-UsePerfData'])
  writeFileSync(join(folder, 'server.xml'), `<?xml version="1.0" encoding="UTF-8"?>
<server xmlns="http://mina.apache.org/ftpserver/spring/v1" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://mina.apache.org/ftpserver/spring/v1 https://mina.apache.org/ftpserver-project/ftpserver-1.0.xsd" id="server" max-logins="0" anon-enabled="false" max-login-failures="5" login-failure-delay="0">
  <listeners>
    <nio-listener name="default" port="${port}" local-address="127.0.0.1" implicit-ssl="${implicit}">
      <ssl><keystore file="${slashes(join(folder, 'keys.jks'))}" password="invented" /></ssl>
      <data-connection idle-timeout="60"><passive ports="${passive}-${Math.min(passive + 200, 65535)}" address="127.0.0.1" /></data-connection>
    </nio-listener>
  </listeners>
  <file-user-manager file="${slashes(join(folder, 'users.properties'))}" encrypt-passwords="md5" />
</server>`)
  const libraries = join(home, 'common', 'lib')
  const service = await launch(folder, {
    command: java!, ports: [port],
    // Right after the start this server may send its greeting before the TLS handshake is complete, which no client accepts.
    ...(implicit && { ready: () => greeted(port) }),
    args: ['-XX:-UsePerfData', `-Djava.io.tmpdir=${folder}`, `-Duser.home=${folder}`, '-cp', [join(home, 'common', 'classes'), ...readdirSync(libraries).filter(n => n.endsWith('.jar')).map(n => join(libraries, n))].join(delimiter), 'org.apache.ftpserver.main.CommandLine', join(folder, 'server.xml')],
  })
  return {
    protocol, credentials, disk, root: '/', host: { port }, ...(implicit && { options: { 'ftp.tls.implicit': 'true' } }),
    kill: service.kill, start: service.start, close: service.close,
  }
}
