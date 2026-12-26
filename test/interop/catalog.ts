/**
 * Portable builds of real servers, used as black-box peers by the tests in this folder. They are downloaded from the release page
 * of their vendor into `.tools`, are not part of UploadDuck and are never shipped. Every version is pinned with the checksum that the
 * vendor published; `published` names the source, so that an update can be checked.
 */
export interface Package {
  version: string
  url: string
  /** SHA-256 or SHA-512 in hex. */
  checksum: string
  /** Where the vendor publishes the checksum or signature. */
  published: string
  /** File that has to exist after unpacking, relative to the package folder. */
  file: string
  /** The download is the program itself and is stored under the name `file`. */
  single?: boolean
  license: string
}

const github = (repo: string, tag: string, name: string) => `https://github.com/${repo}/releases/download/${tag}/${name}`

export const CATALOG = {
  sftpgo: {
    version: '2.8.0', license: 'AGPL-3.0', file: 'sftpgo.exe',
    url: github('drakkan/sftpgo', 'v2.8.0', 'sftpgo_v2.8.0_windows_portable.zip'),
    checksum: 'd093d592827998e4a09a5f4040d267839c3d9433e5a2586e485e288862388adc', published: 'digest on the GitHub release page',
  },
  rclone: {
    version: '1.76.1', license: 'MIT', file: 'rclone-v1.76.1-windows-amd64/rclone.exe',
    url: github('rclone/rclone', 'v1.76.1', 'rclone-v1.76.1-windows-amd64.zip'),
    checksum: 'dd427474e0cdb8bf1461c742340c893f153ec7bede92e5c1c80659248ec1dfa8', published: github('rclone/rclone', 'v1.76.1', 'SHA256SUMS'),
  },
  apache: {
    version: '2.4.72', license: 'Apache-2.0', file: 'Apache24/bin/httpd.exe',
    url: 'https://www.apachelounge.com/download/VS18/binaries/httpd-2.4.72-261209-Win64-VS18.zip',
    checksum: '12940ba85884332b3cbf6c0e3b03dd74819087df6bc42032b4105b7d847c61a2', published: 'https://www.apachelounge.com/download/VS18/binaries/httpd-2.4.72-261209-Win64-VS18.zip.txt',
  },
  nginx: {
    version: '1.30.9', license: 'BSD-2-Clause', file: 'nginx-1.30.9/nginx.exe',
    url: 'https://nginx.org/download/nginx-1.30.9.zip',
    // The vendor publishes signatures only. This is the checksum of the archive whose signature by Roman Arutyunyan was verified
    // with the key from nginx.org, fingerprint 43387825DDB1BB97EC36BA5D007C8D7C15D87369.
    checksum: 'db2abd0f1a9fcee92a07ecaeb929a721fe40efe1171ea8cecb3317297791559a', published: 'https://nginx.org/download/nginx-1.30.9.zip.asc',
  },
  tomcat: {
    version: '11.0.30', license: 'Apache-2.0', file: 'apache-tomcat-11.0.30/bin/bootstrap.jar',
    url: 'https://dlcdn.apache.org/tomcat/tomcat-11/v11.0.30/bin/apache-tomcat-11.0.30.zip',
    checksum: '808d0d26ab6a7d32af910e4764c50776ea0c92d6d172d89957a07981b43384f5a08aa2a00c692eb1e33ea8d947d8737707d73303a6d1fea46b7d075054c8c87b', published: 'https://downloads.apache.org/tomcat/tomcat-11/v11.0.30/bin/apache-tomcat-11.0.30.zip.sha512',
  },
  jackrabbit: {
    version: '2.22.5', license: 'Apache-2.0', file: 'jackrabbit-standalone.jar', single: true,
    url: 'https://dlcdn.apache.org/jackrabbit/2.22.5/jackrabbit-standalone-2.22.5.jar',
    checksum: '89836e498555b7d9378ed6df1c2d5a7cf1765b5c6972eaf8098886465af46536f20715cc2877e355c9498ac341e1d2102840a07e538822a42280a376334e149a', published: 'https://downloads.apache.org/jackrabbit/2.22.5/jackrabbit-standalone-2.22.5.jar.sha512',
  },
  ftpserver: {
    version: '1.2.1', license: 'Apache-2.0', file: 'apache-ftpserver-1.2.1/common/lib/ftpserver-core-1.2.1.jar',
    url: 'https://dlcdn.apache.org/mina/ftpserver/1.2.1/apache-ftpserver-1.2.1-bin.zip',
    checksum: '962486a935685fe96e13bc73c7303e958c864e58f40720328e7ffb7edfab6985a3e32b6d00d56ffa152c3bf0ea8dcb7ef70942500b6377578aaedb364c814ad2', published: 'https://downloads.apache.org/mina/ftpserver/1.2.1/apache-ftpserver-1.2.1-bin.zip.sha512',
  },
  rustfs: {
    version: '1.1.0', license: 'Apache-2.0', file: 'rustfs.exe',
    url: github('rustfs/rustfs', '1.1.0', 'rustfs-windows-x86_64-v1.1.0.zip'),
    checksum: '4252b25f06682cd08de9b4a97ed5aed95dad3fa0c8cb0cf46b7f08a7276ac664', published: github('rustfs/rustfs', '1.1.0', 'SHA256SUMS'),
  },
  versitygw: {
    version: '1.12.0', license: 'Apache-2.0', file: 'versitygw_v1.12.0_Windows_x86_64/versitygw.exe',
    url: github('versity/versitygw', 'v1.12.0', 'versitygw_v1.12.0_Windows_x86_64.zip'),
    checksum: '7781769570a5e85cdeb3bcb02f9206f51267a335a16bf536123e07397f45a31d', published: github('versity/versitygw', 'v1.12.0', 'checksums.txt'),
  },
  seaweedfs: {
    version: '4.59', license: 'Apache-2.0', file: 'weed.exe',
    url: github('seaweedfs/seaweedfs', '4.59', 'windows_amd64.zip'),
    checksum: '319d9bcf31f5b3bf011519c141a7670cb03db219240353c5a5703f72f8a94481', published: 'digest on the GitHub release page',
  },
  'fake-gcs-server': {
    version: '1.56.1', license: 'BSD-2-Clause', file: 'fake-gcs-server.exe',
    url: github('fsouza/fake-gcs-server', 'v1.56.1', 'fake-gcs-server_1.56.1_Windows_amd64.tar.gz'),
    checksum: '79c1a92b6d666c6fc2a60439f8ebee9e01b918dad90cae6f003ade4a5877a566', published: github('fsouza/fake-gcs-server', 'v1.56.1', 'checksums.txt'),
  },
  ocis: {
    version: '2.0.0-rc.1', license: 'Apache-2.0', file: 'ocis.exe', single: true,
    url: github('owncloud/ocis', 'v2.0.0-rc.1', 'ocis-2.0.0-rc.1-windows-amd64'),
    checksum: '4f34670663f99b163e17eb076e7d3a9cb571f43b791a0e4ea819164811fe7b46', published: github('owncloud/ocis', 'v2.0.0-rc.1', 'ocis-2.0.0-rc.1-windows-amd64.sha256'),
  },
  nextcloud: {
    version: '35.0.4', license: 'AGPL-3.0', file: 'nextcloud/version.php',
    url: 'https://download.nextcloud.com/server/releases/nextcloud-35.0.4.zip',
    checksum: 'd36c6fb0675e3acdba645ef866a669d218d9717ee643832db8878c8d93dff3f2', published: 'https://download.nextcloud.com/server/releases/nextcloud-35.0.4.zip.sha256',
  },
  owncloud: {
    version: '20260522', license: 'AGPL-3.0', file: 'owncloud/version.php',
    url: 'https://download.owncloud.com/server/stable/owncloud-complete-20260522.zip',
    checksum: 'e007f91d9f296b27569df19e14b60eddc27ed8eccb5712aad582803c6a512a0c', published: 'https://download.owncloud.com/server/stable/owncloud-complete-20260522.zip.sha256',
  },
  /** Runs Nextcloud. */
  php8: {
    version: '8.4.29', license: 'PHP-3.01', file: 'php-cgi.exe',
    url: 'https://windows.php.net/downloads/releases/php-8.4.29-nts-Win32-vs17-x64.zip',
    checksum: 'ed349675f2a8d34dd19867285465ee594e24157c4969c1fe7538366892f0eaa6', published: 'https://windows.php.net/downloads/releases/sha256sum.txt',
  },
  /** Runs ownCloud 10, which does not support PHP 8. */
  php7: {
    version: '7.4.33', license: 'PHP-3.01', file: 'php-cgi.exe',
    url: 'https://windows.php.net/downloads/releases/php-7.4.33-nts-Win32-vc15-x64.zip',
    checksum: '14ae3250d4447c8ccfc4c45a70d90adfbcd61e728d85f0be56a7ddf8f9c8aace', published: 'https://windows.php.net/downloads/releases/sha256sum.txt',
  },
  smblibrary: {
    version: '1.5.8', license: 'LGPL-3.0', file: 'SMBServer/net40/SMBLibrary.dll',
    url: github('TalAloni/SMBLibrary', 'v1.5.8', 'SMBServer_1.5.8.zip'),
    checksum: '6bfccd584e52e20e4d121f3c4da67c59d0d2d97a1cb6bbe3e07d89919a0246aa', published: 'digest on the GitHub release page',
  },
} satisfies Record<string, Package>

export type PackageName = keyof typeof CATALOG
