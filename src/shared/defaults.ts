/** Preference keys and default values. All values are strings; read them through `OptionReader`. Add keys here before using them. */
export const DEFAULTS: Record<string, string> = {
  // General / browser
  'application.language': '',
  'browser.serialize': 'true', // save workspace
  'browser.open.untitled': 'true',
  'browser.open.bookmark.default': '',
  'browser.default.view': 'outline', // list | outline
  'browser.showHidden': 'false',
  'browser.doubleclick.edit': 'false',
  'browser.enterkey.rename': 'true',
  'browser.info.inspector': 'true',
  'browser.confirm.disconnect': 'false',
  'browser.delete.trash': 'true',
  'browser.delete.confirm': 'true',
  'browser.move.confirm': 'true',
  'browser.duplicate.format': '{0} ({1}){2}',
  'browser.font.size': '11',
  'browser.springload': 'true',
  'browser.springload.delay.seconds': '1',
  'browser.appearance.scheme': '95', // 95 | 2000
  'browser.columns': 'name,size,modified,permissions', 'browser.columns.widths': '',
  'browser.sort.column': 'name', 'browser.sort.ascending': 'true',
  'browser.toolbar': 'file.openConnection,quick.connect,action,file.info,go.refresh,file.edit,file.upload,window.transfers,go.disconnect',
  'browser.toolbar.visible': 'true', 'browser.toolbar.labels': 'true',
  'browser.logdrawer.open': 'false', 'browser.logdrawer.size': '140',
  'browser.disconnect.bookmarks.show': 'true',
  'bookmark.icon.size': '32', // 16 | 32 | 64
  'bookmark.toggle.options': 'false',
  'bookmark.favicon.download': 'true', 'bookmark.import.offered': 'false',
  'rendezvous.enable': 'true',
  'rendezvous.notification.limit': '30',
  // Connection
  'connection.protocol.default': 'ftp',
  'connection.login.name': '',
  'connection.login.keychain': 'true',
  'connection.login.plaintext': 'false', // without a system credential store: save passwords unencrypted
  'connection.timeout.seconds': '30',
  'connection.retry': '1',
  'connection.retry.delay': '0',
  'connection.retry.max': '20',
  'connection.dns.ipv6': 'false',
  'connection.proxy.enable': 'true', // system proxy
  'connection.proxy.url': '', 'connection.proxy.bypass': '<local>', 'connection.pool.idle.seconds': '60',
  'ssh.config.file': '', // empty = ~/.ssh/config
  'ssh.authentication.agent.enable': 'true', 'ssh.authentication.gssapi.enable': 'true', 'ssh.authentication.publickey.default.enable': 'false',
  'ssh.authentication.gssapi.ticketcache': '', 'ssh.authentication.gssapi.realm': '', // empty = automatic
  'ssh.authentication.gssapi.mit': 'true', 'ssh.authentication.gssapi.mit.directory': '', 'ssh.authentication.gssapi.mit.directory.find': 'true', // MIT Kerberos for Windows
  'ssh.algorithms.legacy.enable': 'false', 'ssh.compression.enable': 'false', 'ssh.shell.enable': 'true',
  'sftp.read.maxunconfirmed': '64', 'sftp.write.maxunconfirmed': '64',
  'ssh.knownhosts': '~/.ssh/known_hosts', 'ssh.knownhosts.hostname.hash': 'false',
  'connection.unsecure.warning': 'true',
  'connection.keepalive.seconds': '60',
  'logging.level': 'info', // debug | info | warn | error
  // Transfers
  'queue.connections.limit': '5',
  'queue.connections.list.ratio': '0.2',
  'queue.maxtransfers': '5',
  'queue.transfer.type': 'multiple', // browser | single | multiple
  'queue.window.open.transfer.start': 'true',
  'queue.window.open.transfer.stop': 'false',
  'queue.removeItemWhenComplete': 'false',
  'queue.dock.badge': 'false',
  'queue.sleep.prevent': 'true',
  'queue.download.folder': '',
  'queue.download.action': 'ask', 'queue.download.reload.action': 'ask',
  'queue.upload.action': 'ask', 'queue.upload.reload.action': 'ask',
  'queue.copy.action': 'ask', 'queue.sync.action.default': 'upload',
  'queue.download.segments': 'true', 'queue.download.segments.threshold': '10485760', 'queue.download.segments.size': '5242880',
  'queue.download.listing.parallel': 'true', 'queue.upload.listing.parallel': 'false',
  'queue.download.complete.open': 'false', 'queue.download.quarantine': 'true', 'queue.download.wherefrom': 'true',
  'queue.upload.file.temporary': 'false', 'queue.upload.file.temporary.format': '{0}-{1}',
  'queue.download.skip.enable': 'true', 'queue.download.skip.regex': '.*~\\..*|\\.DS_Store|\\.svn|CVS',
  'queue.upload.skip.enable': 'true', 'queue.upload.skip.regex': '.*~\\..*|\\.DS_Store|\\.svn|CVS',
  'queue.download.include.regex': '', 'queue.upload.include.regex': '',
  'queue.download.priority.regex': '', 'queue.upload.priority.regex': '',
  'queue.download.file.rename.format': '{0} ({1}){2}', 'queue.upload.file.rename.format': '{0} ({1}){2}', // name, date and time, extension with dot
  'path.symboliclink.resolve': 'false', 'local.symboliclink.resolve': 'false',
  'queue.download.permissions.change': 'true', 'queue.download.permissions.default': 'false', 'queue.download.permissions.file.default': '644', 'queue.download.permissions.folder.default': '755',
  'queue.upload.permissions.change': 'true', 'queue.upload.permissions.default': 'false', 'queue.upload.permissions.file.default': '644', 'queue.upload.permissions.folder.default': '755',
  'queue.download.timestamp.change': 'true', 'queue.upload.timestamp.change': 'true',
  'queue.download.checksum.calculate': 'true', 'queue.upload.checksum.calculate': 'false',
  'queue.download.bandwidth.bytes': '-1', 'queue.upload.bandwidth.bytes': '-1',
  'queue.bandwidth.options': '5120,10240,20480,51200,102400,204800,512000,1048576,5242880,10485760,52428800,104857600',
  // Editor
  'editor.id': '', 'editor.alwaysUseDefault': 'false', 'editor.upload.temporary': 'true',
  'versioning.enable': 'false', 'versioning.limit': '5', 'versioning.include.regex': '.*',
  // Protocols
  'profiles.registry.url': '', // tar.gz with .cyberduckprofile files for the online profile list; empty = no online list
  'terminal.openssh.enable': 'true', 'terminal.command.ssh': '', 'terminal.bundle.identifier': '', // Open in Terminal; empty = automatic
  'ftp.command.mlsd': 'true', 'ftp.command.stat': 'true', 'ftp.command.lista': 'true',
  // `ftp.tls.implicit` has no default: unset means implicit TLS on port 990 only
  'ftp.tls.session.reuse': 'true', 'ftp.tls.datachannel': 'P', 'ftp.tls.datachannel.failOnError': 'true', 'ftp.datachannel.verify': 'true',
  'ftp.encoding.default': 'UTF-8', 'ftp.command.send': '', 'ftp.anonymous.email': 'uploadduck@example.net',
  's3.default.region': 'us-east-1', 's3.default.storageclass': 'STANDARD', 's3.default.encryption': '', 's3.default.acl': '',
  's3.url.expire.seconds': '86400', 's3.upload.multipart.threshold': '104857600', 's3.upload.multipart.size': '10485760',
  // Without a default, because it depends on the provider: `s3.upload.multipart.parts`, `s3.storage.class.options`;
  // `s3.acl.default` is Cyberduck's name of `s3.default.acl`
  's3.bucket.virtualhost.disable': 'false', 's3.bucket.requesterpays': 'true', 's3.endpoint.dualstack.enable': 'true', 's3.accelerate.enable': 'true',
  's3.listing.version': '2', 's3.listing.metadata.enable': 'false', 's3.listing.chunksize': '1000', 's3.connections.limit': '32', 's3.metadata.default': '', 's3.cache.seconds': '2052000', 's3.timestamp.enable': 'true',
  's3.mfa.serialnumber': '', 's3.glacier.restore.tier': 'Standard', 's3.glacier.restore.expiration.days': '2',
  's3.upload.expect-continue': 'true', 's3.upload.checksum.algorithm': 'crc64nvme', 's3.upload.put.limit': '5368709120',
  's3.copy.multipart.threshold': '5368709120', 's3.copy.multipart.size': '268435456',
  'b2.upload.largeobject.threshold': '200000000', 'b2.upload.largeobject.size': '', 'b2.listing.chunksize': '1000', // empty size = recommended by the server
  // AWS service endpoints; empty derives them from the region
  's3.sts.endpoint': '', 's3.kms.endpoint': '', 's3.sso.endpoint': '', 's3.sso-oidc.endpoint': '', 's3.signin.endpoint': '', 's3.cloudfront.endpoint': '',
  's3.aws.directory': '', // folder of the AWS CLI files `config` and `credentials`, default ~/.aws
  's3.sso.devicecode': 'false',
  's3.assumerole.rolearn': '', 's3.assumerole.mfa': '', 's3.assumerole.policy': '', 's3.assumerole.externalid': '',
  's3.assumerole.durationseconds': '', 's3.assumerole.rolesessionname': '',
  'cdn.provider': 'cloudfront', // cloudfront | keycdn
  'cdn.keycdn.endpoint': '',
  'googlestorage.location': 'US', 'googlestorage.storageclass': 'STANDARD', 'googlestorage.acl.default': '',
  'googlestorage.upload.multipart.threshold': '104857600', 'googlestorage.upload.multipart.size': '10485760',
  'googlestorage.url.expire.seconds': '86400',
  'openstack.metadata.default': '',
  'openstack.upload.largeobject': 'true', 'openstack.upload.largeobject.threshold': '2147483648', 'openstack.upload.largeobject.size': '100000000', 'openstack.delete.largeobject.segments': 'true',
  'storegate.api.version': 'v4.3', 'storegate.listing.chunksize': '500', 'storegate.lock.hours': '24',
  // `webdav.basic.preemptive` has no default: unset means on for HTTPS and off for HTTP
  'webdav.expect-continue': 'true', 'http.credentials.encoding': 'UTF-8', 'webdav.microsoftiis.header.translate': 'true',
  'webdav.negotiate.enable': 'true', 'webdav.ntlm.environment': 'false', 'webdav.ntlm.domain': '', 'webdav.ntlm.workstation': '', // environment = domain and computer name of this Windows session
  'smb.encrypt': 'true', 'smb.sign': 'true', 'smb.dfs.enable': 'true', 'smb.names.map': 'true', 'smb.domain.default': 'WORKGROUP',
  'azure.upload.blobtype': 'BLOCK_BLOB', 'azure.metadata.default': '', 'azure.upload.multipart.threshold': '104857600', 'azure.upload.multipart.size': '10485760',
  'googledrive.docs.export': 'false', // Google documents: false = links to the online editor, true = exported files
  'googledrive.docs.document': 'docx', 'googledrive.docs.spreadsheet': 'xlsx', 'googledrive.docs.presentation': 'pptx', 'googledrive.docs.drawing': 'pdf', 'googledrive.docs.script': 'json', // or link
  'googledrive.docs.link.format': '', // url | webloc | desktop, empty = by platform
  'googledrive.list.limit': '1000',
  'onedrive.upload.multipart.threshold': '10485760', 'onedrive.upload.multipart.size': '10485760', // multiple of 327680, below 60 MiB
  'sharepoint.groups.enable': 'false', // Groups folder of SharePoint; its permission GroupMember.Read.All needs the consent of an administrator
  'sharepoint.graph.url': 'https://graph.microsoft.com', // API of the sharepoint-site protocol, whose bookmark names the SharePoint host
  'dracoon.listing.chunksize': '500', 'dracoon.upload.multipart.chunksize': '10485760', 'dracoon.upload.multipart.threshold': '104857600', 'dracoon.upload.sharelinks.keep': 'true',
  'owncloud.spaces.enable': 'true', 'nextcloud.upload.multipart.threshold': '52428800', 'nextcloud.upload.multipart.size': '52428800',
  // Cryptomator
  'cryptomator.enable': 'true', 'cryptomator.vault.autodetect': 'true', 'cryptomator.vault.keychain': 'false', 'cryptomator.vault.version': '8',
  // Updates
  'update.check': 'true', 'update.check.interval': '86400', 'update.feed': 'release', // release | beta | nightly
}
