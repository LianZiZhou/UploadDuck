import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Credentials } from '../../src/core/contracts/index.ts'
import { createCertificate } from './certificates.ts'
import { program } from './install.ts'
import { dataFolder, freePorts, launch } from './process.ts'
import type { Target } from './target.ts'

export interface User {
  username: string
  password?: string
  public_keys?: string[]
  /** Changes to the user in the format of the REST API. */
  more?: Record<string, unknown>
}
export interface Sftpgo {
  /** Server certificate, PEM. */
  certificate: string
  /** Adds a user with an empty home folder and returns that folder. */
  addUser(user: User): Promise<string>
  /** Calls the REST API as the user. */
  asUser(user: Credentials, method: string, path: string, body?: unknown): Promise<any>
  target(protocol: 'sftp' | 'ftp' | 'ftps' | 'dav' | 'davs', credentials: Credentials, disk: string): Target
  output(): string
  close(): Promise<void>
}

/** SFTPGo with all of its protocols on ports of its own. */
export async function startSftpgo(): Promise<Sftpgo> {
  const folder = dataFolder('sftpgo')
  const executable = program('sftpgo')
  const [http, sftp, ftp, dav, davs] = await freePorts(5) as [number, number, number, number, number]
  const { pem, key } = createCertificate('localhost')
  writeFileSync(join(folder, 'cert.pem'), pem)
  writeFileSync(join(folder, 'key.pem'), key)
  const config = JSON.parse(readFileSync(join(dirname(executable), 'sftpgo.json'), 'utf8'))
  const address = '127.0.0.1'
  const certificate = { certificate_file: 'cert.pem', certificate_key_file: 'key.pem' }
  Object.assign(config.common, { max_per_host_connections: 0, setstat_mode: 0 })
  Object.assign(config.sftpd, { bindings: [{ port: sftp, address }] })
  Object.assign(config.ftpd, { bindings: [{ ...config.ftpd.bindings[0], port: ftp, address, ...certificate }], enable_site: true, hash_support: 1 })
  Object.assign(config.webdavd, { bindings: [{ ...config.webdavd.bindings[0], port: dav, address }, { ...config.webdavd.bindings[0], port: davs, address, enable_https: true, ...certificate }] })
  Object.assign(config.httpd, { bindings: [{ ...config.httpd.bindings[0], port: http, address }], templates_path: join(dirname(executable), 'templates'), static_files_path: join(dirname(executable), 'static'), openapi_path: join(dirname(executable), 'openapi') })
  config.smtp.templates_path = join(dirname(executable), 'templates')
  config.data_provider.create_default_admin = true
  config.data_provider.name = 'sftpgo.db'
  writeFileSync(join(folder, 'sftpgo.json'), JSON.stringify(config))
  const admin = { username: 'admin', password: randomBytes(12).toString('hex') }
  const base = `http://127.0.0.1:${http}`
  const service = await launch(folder, {
    command: executable, args: ['serve', '--config-dir', folder, '--log-file-path', join(folder, 'sftpgo.log')],
    env: { SFTPGO_DEFAULT_ADMIN_USERNAME: admin.username, SFTPGO_DEFAULT_ADMIN_PASSWORD: admin.password },
    ports: [http, sftp, ftp, dav, davs], ready: async () => (await fetch(`${base}/healthz`)).ok,
  })

  async function call(login: string, user: Credentials, method: string, path: string, body?: unknown): Promise<any> {
    const { access_token: token } = await (await fetch(`${base}/api/v2/${login}`, { headers: { authorization: 'Basic ' + Buffer.from(`${user.username}:${user.password}`).toString('base64') } })).json() as { access_token: string }
    const response = await fetch(`${base}/api/v2/${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body !== undefined && { body: JSON.stringify(body) }) })
    const answer = await response.text()
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${answer}`)
    return answer ? JSON.parse(answer) : undefined
  }
  return {
    certificate: pem, output: () => service.output() + readFileSync(join(folder, 'sftpgo.log'), 'utf8'), close: () => service.close(),
    async addUser({ more, ...user }) {
      const home_dir = join(folder, 'users', user.username)
      mkdirSync(home_dir, { recursive: true })
      await call('token', admin, 'POST', 'users', { ...user, status: 1, home_dir, permissions: { '/': ['*'] }, ...more })
      return home_dir
    },
    asUser: (user, method, path, body) => call('user/token', user, method, path, body),
    target: (protocol, credentials, disk) => ({
      // The passive ports of SFTPGo listen on all interfaces, whatever the configuration says. With active mode only the client listens.
      protocol, credentials, disk, root: '/', host: { port: { sftp, ftp, ftps: ftp, dav, davs }[protocol], ftpConnectMode: 'active' },
      kill: () => service.kill(), start: () => service.start(), close: () => service.close(),
    }),
  }
}
