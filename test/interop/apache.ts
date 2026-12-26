import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createCertificate } from './certificates.ts'
import { program, run } from './install.ts'
import { dataFolder, freePorts, launch } from './process.ts'
import type { Target } from './target.ts'

const slashes = (path: string) => path.replaceAll('\\', '/')
const credentials = { username: 'duck', password: 'invented quack' }

/** A PKCS#12 file with a certificate for a client; made by the OpenSSL that comes with Apache. */
async function clientCertificate(folder: string): Promise<{ authority: string; file: string; passphrase: string }> {
  const ca = createCertificate('Invented Authority', { authority: true }), client = createCertificate('duck', { issuer: ca })
  const path = (name: string) => join(folder, name), passphrase = 'invented phrase'
  writeFileSync(path('ca.pem'), ca.pem)
  writeFileSync(path('client.pem'), client.pem + client.key)
  await run(join(dirname(program('apache')), 'openssl.exe'), ['pkcs12', '-export', '-in', path('client.pem'), '-out', path('client.p12'), '-passout', `pass:${passphrase}`], { env: { ...process.env, OPENSSL_CONF: 'NUL' } })
  return { authority: path('ca.pem'), file: path('client.p12'), passphrase }
}

export interface HttpTarget extends Target {
  /** PKCS#12 file the server accepts. */
  client?: { file: string; passphrase: string }
}

/** Apache httpd with mod_dav. */
export async function startApache(o: { auth?: 'basic' | 'digest'; tls?: boolean; clientCertificate?: boolean } = {}): Promise<HttpTarget> {
  const { auth = 'basic', tls = false } = o
  const folder = dataFolder('apache')
  const disk = join(folder, 'files')
  for (const name of ['files', 'locks']) mkdirSync(join(folder, name))
  const [port] = await freePorts(1) as [number]
  const { username, password } = credentials
  writeFileSync(join(folder, 'basic'), `${username}:{SHA}${createHash('sha1').update(password).digest('base64')}\n`)
  writeFileSync(join(folder, 'digest'), `${username}:invented:${createHash('md5').update(`${username}:invented:${password}`).digest('hex')}\n`)
  const { pem, key } = createCertificate('localhost')
  writeFileSync(join(folder, 'cert.pem'), pem)
  writeFileSync(join(folder, 'key.pem'), key)
  const client = o.clientCertificate ? await clientCertificate(folder) : undefined
  const at = (name: string) => `"${slashes(join(folder, name))}"`
  const modules = ['authn_core', 'authn_file', 'authz_core', 'authz_user', 'auth_basic', 'auth_digest', 'dav', 'dav_fs', 'mime', 'setenvif', 'socache_shmcb', 'ssl']
  writeFileSync(join(folder, 'httpd.conf'), `
ServerRoot "${slashes(dirname(dirname(program('apache'))))}"
Listen 127.0.0.1:${port}
ServerName localhost:${port}
PidFile ${at('httpd.pid')}
DefaultRuntimeDir ${at('')}
ErrorLog ${at('error.log')}
${modules.map(m => `LoadModule ${m}_module modules/mod_${m}.so`).join('\n')}
TypesConfig conf/mime.types
DavLockDB ${at('locks/db')}
DocumentRoot ${at('files')}
${tls ? `SSLEngine on\nSSLCertificateFile ${at('cert.pem')}\nSSLCertificateKeyFile ${at('key.pem')}` : ''}
${client ? `SSLCACertificateFile "${slashes(client.authority)}"\nSSLVerifyClient require\nSSLVerifyDepth 1` : ''}
<Directory ${at('files')}>
  Dav On
  AuthType ${auth}
  AuthName invented
  AuthUserFile ${at(auth)}
  Require valid-user
</Directory>
`)
  const service = await launch(folder, { command: program('apache'), args: ['-f', slashes(join(folder, 'httpd.conf'))], ports: [port] })
  return {
    protocol: tls ? 'davs' : 'dav', credentials, disk, root: '/', host: { port }, ...(client && { client }),
    kill: service.kill, start: service.start, close: service.close,
  }
}

/** nginx as TLS end point in front of another server, the usual setup of small installations. */
export async function startProxy(backend: Target, o: { rewriteDestination?: boolean; clientCertificate?: boolean } = {}): Promise<HttpTarget> {
  const { rewriteDestination = true } = o
  const client: { authority: string; file: string; passphrase: string }[] = []
  const started = await startNginx(async folder => {
    if (o.clientCertificate) client.push(await clientCertificate(folder))
    return `
    ${client[0] ? `ssl_client_certificate "${slashes(client[0].authority)}"; ssl_verify_client on;` : ''}
    location / {
      set $destination $http_destination;
      ${rewriteDestination ? 'if ($destination ~ "^https://(.*)$") { set $destination http://$1; }' : ''}
      proxy_set_header Destination $destination;
      proxy_set_header Host $http_host;
      proxy_pass http://127.0.0.1:${backend.host.port};
    }`
  }, true)
  return {
    ...started, credentials: backend.credentials, disk: backend.disk!, ...(client[0] && { client: client[0] }),
    async close() { await started.close(); await backend.close() },
  }
}

/** nginx with its own DAV module, which only knows PUT, DELETE, MKCOL, COPY and MOVE. */
export const startNginxDav = (): Promise<HttpTarget> => startNginx(async folder => `
    location / { root "${slashes(join(folder, 'files'))}"; dav_methods PUT DELETE MKCOL COPY MOVE; create_full_put_path on; }`, false)

async function startNginx(location: (folder: string) => Promise<string>, tls: boolean): Promise<HttpTarget> {
  const folder = dataFolder('nginx')
  for (const name of ['files', 'conf', 'logs', 'temp']) mkdirSync(join(folder, name))
  const [port] = await freePorts(1) as [number]
  const { pem, key } = createCertificate('localhost')
  writeFileSync(join(folder, 'conf', 'cert.pem'), pem)
  writeFileSync(join(folder, 'conf', 'key.pem'), key)
  writeFileSync(join(folder, 'conf', 'nginx.conf'), `
daemon off;
events { worker_connections 512; }
http {
  access_log off;
  server {
    listen 127.0.0.1:${port}${tls ? ' ssl' : ''};
    server_name localhost;
    ssl_certificate cert.pem;
    ssl_certificate_key key.pem;
    client_max_body_size 0;
    ${await location(folder)}
  }
}`)
  const service = await launch(folder, { command: program('nginx'), args: ['-p', slashes(folder) + '/', '-c', 'conf/nginx.conf'], ports: [port] })
  return { protocol: tls ? 'davs' : 'dav', credentials: { anonymous: true }, root: '/', host: { port }, kill: service.kill, start: service.start, close: service.close }
}
