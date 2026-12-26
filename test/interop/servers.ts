import { startApache, startProxy } from './apache.ts'
import { startAzurite, startGcs } from './clouds.ts'
import { startFtpServer } from './ftpserver.ts'
import { startJackrabbit, startTomcat } from './java.ts'
import { startRustfs, startSeaweed, startVersity } from './objects.ts'
import { startRclone } from './rclone.ts'
import { startSftpgo } from './sftpgo.ts'
import { startSmb } from './smb.ts'
import type { Target } from './target.ts'

const sftpgo = (protocol: 'sftp' | 'ftp' | 'ftps' | 'dav' | 'davs') => async (): Promise<Target> => {
  const server = await startSftpgo(), user = { username: 'duck', password: 'invented quack' }
  return server.target(protocol, user, await server.addUser(user))
}

/** Servers that can be started by hand with `scripts/interop-servers.mjs`. */
export const SERVERS: Record<string, () => Promise<Target>> = {
  'sftpgo-sftp': sftpgo('sftp'), 'sftpgo-ftp': sftpgo('ftp'), 'sftpgo-ftps': sftpgo('ftps'), 'sftpgo-dav': sftpgo('dav'), 'sftpgo-davs': sftpgo('davs'),
  'rclone-sftp': () => startRclone('sftp'), 'rclone-ftp': () => startRclone('ftp'), 'rclone-dav': () => startRclone('dav'), 'rclone-s3': () => startRclone('s3'),
  'ftpserver-ftp': () => startFtpServer('ftp'), 'ftpserver-ftps': () => startFtpServer('ftps'),
  apache: () => startApache(), 'apache-tls': () => startApache({ tls: true }), nginx: async () => startProxy(await startApache()), tomcat: () => startTomcat(), jackrabbit: () => startJackrabbit(),
  rustfs: () => startRustfs(), seaweedfs: () => startSeaweed(), versitygw: () => startVersity(), 'fake-gcs-server': () => startGcs(), azurite: () => startAzurite(), smblibrary: () => startSmb(3),
}
