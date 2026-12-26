import { mkdirSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { java } from './ftpserver.ts'
import { program } from './install.ts'
import { dataFolder, freePorts, launch } from './process.ts'
import type { Target } from './target.ts'

const own = (folder: string) => ['-XX:-UsePerfData', `-Djava.io.tmpdir=${folder}`, `-Duser.home=${folder}`]
const credentials = { username: 'duck', password: 'invented quack' }

/** The WebDAV servlet of Apache Tomcat. */
export async function startTomcat(): Promise<Target> {
  const folder = dataFolder('tomcat')
  const disk = join(folder, 'files')
  for (const name of ['files', 'conf', 'logs', 'temp', 'webapps', 'work']) mkdirSync(join(folder, name))
  const [port] = await freePorts(1) as [number]
  const home = dirname(dirname(program('tomcat')))
  writeFileSync(join(folder, 'conf', 'server.xml'), `<Server port="-1"><Service name="Catalina">
  <Connector port="${port}" address="127.0.0.1" protocol="HTTP/1.1" URIEncoding="UTF-8" encodedSolidusHandling="decode" />
  <Engine name="Catalina" defaultHost="localhost">
    <Realm className="org.apache.catalina.realm.MemoryRealm" pathname="conf/users.xml" />
    <Host name="localhost" appBase="webapps" autoDeploy="false"><Context path="" docBase="${disk}"><Resources cachingAllowed="false" /></Context></Host>
  </Engine></Service></Server>`)
  writeFileSync(join(folder, 'conf', 'users.xml'), `<tomcat-users><user username="${credentials.username}" password="${credentials.password}" roles="writer" /></tomcat-users>`)
  writeFileSync(join(folder, 'conf', 'web.xml'), `<web-app xmlns="https://jakarta.ee/xml/ns/jakartaee" version="6.1">
  <servlet><servlet-name>webdav</servlet-name><servlet-class>org.apache.catalina.servlets.WebdavServlet</servlet-class>
    <init-param><param-name>readonly</param-name><param-value>false</param-value></init-param>
    <init-param><param-name>listings</param-name><param-value>true</param-value></init-param>
  </servlet>
  <servlet-mapping><servlet-name>webdav</servlet-name><url-pattern>/*</url-pattern></servlet-mapping>
  <security-constraint><web-resource-collection><web-resource-name>all</web-resource-name><url-pattern>/*</url-pattern></web-resource-collection><auth-constraint><role-name>writer</role-name></auth-constraint></security-constraint>
  <login-config><auth-method>BASIC</auth-method><realm-name>invented</realm-name></login-config>
  <security-role><role-name>writer</role-name></security-role>
</web-app>`)
  const service = await launch(folder, {
    command: java!, ports: [port],
    args: [...own(folder), `-Dcatalina.home=${home}`, `-Dcatalina.base=${folder}`, '-cp', [join(home, 'bin', 'bootstrap.jar'), join(home, 'bin', 'tomcat-juli.jar')].join(delimiter), 'org.apache.catalina.startup.Bootstrap', 'start'],
  })
  return { protocol: 'dav', credentials, disk, root: '/', host: { port }, kill: service.kill, start: service.start, close: service.close }
}

/** Jackrabbit: a content repository, so its WebDAV has nothing to do with files on a disk. */
export async function startJackrabbit(): Promise<Target> {
  const folder = dataFolder('jackrabbit')
  const [port] = await freePorts(1) as [number]
  const service = await launch(folder, {
    command: java!, ports: [port], patience: 120_000,
    args: [...own(folder), '-jar', program('jackrabbit'), '-h', '127.0.0.1', '-p', String(port), '-r', join(folder, 'repository')],
    ready: async () => (await fetch(`http://127.0.0.1:${port}/repository/default/`)).status === 401,
  })
  return {
    // User name and password of a new repository.
    protocol: 'dav', credentials: { username: 'admin', password: 'admin' }, root: '/repository/default', host: { port, defaultPath: '/repository/default' },
    kill: service.kill, start: service.start, close: service.close,
  }
}
