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
  'browser.columns': 'name,size,modified,permissions',
  'browser.toolbar': 'file.openConnection,quick.connect,action,file.info,go.refresh,file.edit,file.upload,window.transfers,go.disconnect',
  'browser.toolbar.visible': 'true',
  'browser.logdrawer.open': 'false',
  'browser.disconnect.bookmarks.show': 'true',
  'bookmark.icon.size': '32', // 16 | 32 | 64
  'bookmark.toggle.options': 'false',
  'bookmark.favicon.download': 'true',
  'rendezvous.enable': 'true',
  'rendezvous.notification.limit': '30',
  // Connection
  'connection.protocol.default': 'ftp',
  'connection.login.name': '',
  'connection.login.keychain': 'true',
  'connection.timeout.seconds': '30',
  'connection.retry': '1',
  'connection.retry.delay': '0',
  'connection.retry.max': '20',
  'connection.dns.ipv6': 'false',
  'connection.proxy.enable': 'true', // system proxy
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
  'queue.download.priority.regex': '', 'queue.upload.priority.regex': '',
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
  'ftp.encoding.default': 'UTF-8', 'ftp.command.send': '', 'ftp.anonymous.email': 'uploadduck@example.net',
  's3.default.region': 'us-east-1', 's3.default.storageclass': 'STANDARD', 's3.default.encryption': '', 's3.default.acl': '',
  's3.url.expire.seconds': '86400', 's3.upload.multipart.threshold': '104857600', 's3.upload.multipart.size': '10485760',
  'googlestorage.location': 'US', 'googlestorage.storageclass': 'STANDARD', 'googlestorage.acl.default': '',
  // Cryptomator
  'cryptomator.enable': 'true', 'cryptomator.vault.autodetect': 'true', 'cryptomator.vault.keychain': 'false', 'cryptomator.vault.version': '8',
  // Updates
  'update.check': 'true', 'update.check.interval': '86400', 'update.feed': 'release', // release | beta | nightly
}
