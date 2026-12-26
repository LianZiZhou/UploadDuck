# Protocols

[简体中文](zh-CN/protocols.md)

What each protocol can do, and how far that has been tested. The tables follow the source code and the tests of December 2026.

> **No protocol has been tested with a real cloud account.** Services such as Dropbox, Amazon S3 or Google Drive were replaced in the tests by other programs, as the last column of each table says. Try out important work with copies of your files first. [Known limits](known-limits.md) describes what can cost data.

## How to read the last column

| Term | Meaning |
| --- | --- |
| **Server** | A program of another project that implements the same protocol. It does not know UploadDuck, so an agreement means something. |
| **Stand-in** | A server that was written for the tests of UploadDuck from the documentation of the vendor. It rejects what the documentation does not allow, but it repeats our misunderstandings. |
| **Stand-in, API description** | The same, and every request is also checked against the machine-readable API description of the vendor. |
| **Vectors** | Published examples with known results, for signatures and encryption. |

Every protocol also runs a common test of the basics: listing, reading, writing, renaming and deleting files and folders, with unusual names, empty files, missing files and cancellation.

The tests in `test/interop` connect to real server programs. They are started separately. So far only their results for SMB are included here.

## Overview

| Protocol | Identifier | Addresses | Login | Tested with |
| --- | --- | --- | --- | --- |
| [FTP](#ftp-and-ftp-ssl) | `ftp` | `ftp://` | password, anonymous | server |
| [FTP-SSL](#ftp-and-ftp-ssl) | `ftps` | `ftps://` | password, client certificate, anonymous | server |
| [SFTP](#sftp) | `sftp` | `sftp://` | password, key, certificate, agent, one-time codes, Kerberos | server |
| [WebDAV](#webdav) | `dav`, `davs` | `dav://`, `davs://` | password (Basic, Digest, NTLM), Kerberos, client certificate, anonymous | server |
| [SMB](#smb) | `smb` | `smb://` | password (NTLM), guest, anonymous | server (SMB 2.0.2, 2.1, 3.0), stand-in (SMB 3.1.1) |
| [iRODS](#irods) | `irods` | `irods://` | password, PAM, anonymous | stand-in |
| [Nextcloud](#nextcloud-owncloud-and-opencloud) | `nextcloud` | `nextcloud://` | app password | stand-in in front of a server |
| [ownCloud, OpenCloud](#nextcloud-owncloud-and-opencloud) | `owncloud` | `owncloud://` | app password, browser | stand-in in front of a server |
| [CTERA Portal](#hosted-webdav-services) | `ctera` | `ctera://` | password | stand-in in front of a server |
| [GMX, WEB.DE, mail.com](#hosted-webdav-services) | `eue` | `eue:/` | application password | server |
| [freenet Cloud](#hosted-webdav-services) | `freenet` | `freenet:/` | password | server |
| [Amazon S3 and compatible](#amazon-s3-and-compatible-services) | `s3` | `s3:/` | access key, AWS logins, browser, anonymous | server |
| [Google Cloud Storage](#google-cloud-storage) | `googlestorage` | `gs:/` | browser, service account | stand-in, API description |
| [Azure Blob Storage](#azure-blob-storage) | `azure` | `azure:/` | access key, SAS, browser, anonymous | server |
| [Backblaze B2](#backblaze-b2) | `b2` | `b2:/` | application key | stand-in |
| [OpenStack Swift, Rackspace](#openstack-swift) | `swift` | `swift://` | password, application credential, API key | stand-in |
| [Spectra BlackPearl](#spectra-blackpearl) | `spectra` | `spectra://` | access key | stand-in |
| [Google Drive](#google-drive) | `googledrive` | `googledrive:/` | browser | stand-in, API description |
| [Microsoft OneDrive](#microsoft-onedrive-and-sharepoint) | `onedrive` | `onedrive:/` | browser | stand-in |
| [Microsoft SharePoint](#microsoft-onedrive-and-sharepoint) | `sharepoint`, `sharepoint-site` | `sharepoint:/` | browser | stand-in |
| [Dropbox](#dropbox) | `dropbox` | `dropbox:/` | browser | stand-in, API description |
| [Box](#box) | `box` | `box:/` | browser | stand-in, API description |
| [Files.com](#filescom) | `filescom` | `files.com://` | password, API key | stand-in, API description |
| [DRACOON](#dracoon) | `dracoon` | `dracoon:/` | browser, password | stand-in, API description |
| [pCloud](#pcloud) | `pcloud` | `pcloud:/` | password, browser | stand-in |
| [Storegate](#storegate) | `storegate` | `storegate:/` | browser | stand-in |
| [DeepBox](#deepbox) | `deepbox` | `deepbox:/` | browser | stand-in, API description |
| [Local disk](#local-disk) | `file` | `file:/` | none | real file system, Windows only |

*Browser* means a login on the website of the service. It needs an [OAuth client of your own](oauth.md).

### Kerberos

SFTP, WebDAV and HTTP proxies accept a Kerberos ticket instead of a password. UploadDuck does not log in to Kerberos itself: get a ticket with `kinit` first, and connect with the full host name of the server.

- **Tickets:** files in the format of MIT Kerberos (versions 3 and 4), and folders with several of them (`DIR:`). Verified with files of `kinit` from Java and of Apache Kerby; the folders were made by the tests.
- **Encryption:** AES with SHA-1 (RFC 3962) and with SHA-2 (RFC 8009), no RC4 and no DES. Verified with the examples of the RFCs and the GSS-API of Java; for SHA-2 the KDC was written for the tests.
- **Configuration:** `krb5.conf` with realms, `domain_realm`, encryption types and the lookup of the KDC in DNS. Verified with Apache Kerby; DNS was replaced by the tests.
- **Several realms:** trust between realms, verified with Apache Kerby, and referrals, verified with a KDC written for the tests.

**The ticket of the Windows login and the tickets in the memory of macOS cannot be used**, because only libraries of the system can read them; the same goes for `KEYRING:` and `KCM:` on Linux. Select a file and log in again, for example with `KRB5CCNAME=/tmp/krb5cc_1000` in the environment of `kinit` and UploadDuck. A default file must belong to you and must not be readable by others.

The options `ssh.authentication.gssapi.enable` and `webdav.negotiate.enable` switch Kerberos off. The profile *SFTP (Kerberos Authentication)* adds a field for the realm of the server to the bookmark.

Not tested: MIT Kerberos and Active Directory as KDC, OpenSSH, IIS and Apache as servers, and the use on macOS and Linux. A test with MIT Kerberos, OpenSSH and Apache on Linux is prepared in `.github/interop`, but has never run.

## FTP and FTP-SSL

| Area | Supported | Verified with |
| --- | --- | --- |
| Connection | Active and passive mode, IPv6, proxy; TLS with `AUTH TLS`, resumed TLS sessions on the data channel, client certificates | Server: pyftpdlib with pyOpenSSL |
| Listings | MLSD, STAT, LIST; formats of UNIX, IIS, OS/2, NetWare, VMS, z/OS, AS/400 and EPLF | Samples of listings; stand-in for z/OS and VMS |
| Transfers | Resuming downloads and uploads, large files | Server: pyftpdlib |
| Attributes | Permissions, owner, group, dates and checksums, if the server has a command for them | Stand-in |
| Other | Any FTP command, character sets, time zones | Server: pyftpdlib |

Not tested: vsftpd, ProFTPD, Pure-FTPd, IIS and other widespread servers.

## SFTP

| Area | Supported | Verified with |
| --- | --- | --- |
| Login | Password, keyboard-interactive with one-time codes, several steps, expired passwords; keys in OpenSSH, PEM and PuTTY format, OpenSSH certificates, agents, FIDO2 keys of an agent; [Kerberos](#kerberos) (`gssapi-with-mic`) | Server: asyncssh; keys made by OpenSSH and PuTTY; Apache MINA SSHD for Kerberos |
| Connection | `~/.ssh/config` with aliases, jump hosts and `ProxyCommand`; `known_hosts` | Server: asyncssh |
| Files | Resuming, symbolic links, permissions, owner, group, dates, free space, copying on the server | Server: SFTP server of OpenSSH, asyncssh |
| With a shell on the server | Commands, checksums, creating and unpacking archives (tar, zip) | Shell of Git for Windows; `zip` replaced by a test program |

Not tested: a complete OpenSSH server with its own login. FIDO2 keys without an agent are not supported.

## WebDAV

| Area | Supported | Verified with |
| --- | --- | --- |
| Login | Basic, Digest (MD5, SHA-256, SHA-512/256), NTLM, [Kerberos](#kerberos) (`Negotiate`), client certificates | Server: wsgidav, Apache Tomcat for Kerberos; examples of RFC 2617 and RFC 7616; the NTLM implementation of Windows |
| Files | Moving and copying on the server, quota, locks, resuming where the server allows it | Server: wsgidav |
| Attributes | Dates, custom properties | Server: wsgidav |
| Peculiarities | nginx, IIS, SharePoint, SabreDAV | Stand-in that imitates them |

Not tested: Apache, nginx, IIS and SharePoint themselves. The included profiles for WebDAV providers contain addresses from their documentation; none was tried out.

## SMB

| Area | Supported | Verified with |
| --- | --- | --- |
| Versions | SMB 2.0.2 to 3.1.1; signing; encryption with AES-CCM and AES-GCM. No SMB 1 | SMB 2.0.2: server (impacket). SMB 2.1 and 3.0 with signing: server (SMBLibrary). SMB 3.1.1 and encryption: stand-in, which the clients of smbprotocol and impacket accept; recordings published by Microsoft |
| Login | NTLMv2, guest, anonymous. No Kerberos | Server: impacket; published examples |
| Files | List of shares, resuming, copying on the server, renaming, locks, dates, DOS attributes, symbolic links, free space | Servers: impacket, SMBLibrary; stand-in |
| Other | DFS; previous versions from snapshots, also in listings; replaced files keep their permissions | Stand-in |

Not tested: Windows servers, Samba and network storage devices.

## iRODS

| Area | Supported | Verified with |
| --- | --- | --- |
| Connection | iRODS 4.2, 4.3 and 5; TLS; native login, PAM, interactive PAM, anonymous | Stand-in, which also works with the official Python client |
| Files | Parallel uploads, resuming, checksums, moving and copying on the server, trash | Stand-in |
| Attributes | Access rights, attribute-value-unit triples, dates | Stand-in |

Not tested: a real iRODS server.

## Nextcloud, ownCloud and OpenCloud

| Area | Supported | Verified with |
| --- | --- | --- |
| Login | App password; browser for Infinite Scale and OpenCloud | Stand-in |
| Uploads | Large files in parts (Nextcloud, ownCloud 10) or with TUS (Infinite Scale, OpenCloud); resuming; checksums | Stand-in in front of a server (wsgidav) |
| Versions and trash | Listing, reading and restoring | Stand-in |
| Sharing | Links for downloads and uploads with password and expiry, shares with users | Stand-in |
| Other | Spaces, locks, quota, dates | Stand-in; locks and files: wsgidav |

Not tested: real installations of these products.

## Hosted WebDAV services

| Service | Supported in addition to WebDAV | Verified with |
| --- | --- | --- |
| CTERA Portal | Login form, versions, public links, permissions of the user | Stand-in in front of a server (wsgidav); examples of the CTERA API guide |
| GMX, WEB.DE, mail.com | Addresses of the services. No locks, because they are said to be unreliable there | Server: wsgidav |
| freenet Cloud | Length announced for every upload | Server: wsgidav that rejects other uploads |

Not tested: the services themselves.

## Amazon S3 and compatible services

| Area | Supported | Verified with |
| --- | --- | --- |
| Signatures | Version 4, also for chunks and pre-signed links; version 2 for old servers | Vectors of the AWS test suite and the developer guide; moto, which checks every request |
| Files | Uploads in parallel parts, resuming them, checksums, copying on the server, search | Server: moto |
| Attributes | ACL, metadata, storage class, encryption (also KMS), lifecycle, versioning, logging, transfer acceleration, restoring from Glacier | Server: moto |
| Links | Public and pre-signed links | Server: moto |
| AWS logins | AssumeRole, MFA, OpenID Connect, profiles of the AWS command line, instance and container roles | STS: moto; others: stand-in checked against the service models of botocore |
| | IAM Identity Center, AWS console login | Stand-in checked against the service models of botocore |
| Distribution | CloudFront, KeyCDN, static websites | CloudFront and websites: moto; KeyCDN: stand-in |

Not tested: Amazon S3 itself and compatible servers other than moto. The included profiles for S3 providers contain addresses from their documentation; none was tried out.

## Google Cloud Storage

| Area | Supported | Verified with |
| --- | --- | --- |
| Login | Browser, service account | Stand-in |
| Files | Continued and parallel uploads, checksums, copying on the server, search | Stand-in, API description; parallel uploads also with moto |
| Attributes | ACL, metadata, storage class, versioning, lifecycle, logging, dates, website | Stand-in, API description |
| Links | Public and signed links | Google's vectors for signed links |

Not tested: the real service.

## Azure Blob Storage

| Area | Supported | Verified with |
| --- | --- | --- |
| Login | Access key, shared access signature, anonymous | Server: Azurite, the emulator of Microsoft |
| | Microsoft Entra ID in the browser | Azurite with test tokens; discovery of the tenant: stand-in |
| Files | Uploads in parts, resuming, append and page blobs, copying on the server | Server: Azurite |
| Attributes | Metadata, access tiers, restoring from the archive, versions, snapshots, public access, logging | Server: Azurite |
| Hierarchical namespace | Renaming folders, permissions, owner, access control lists (Data Lake Storage) | Stand-in |
| Links | Signed links | Server: Azurite |

Not tested: the real service.

## Backblaze B2

| Area | Supported | Verified with |
| --- | --- | --- |
| Login | Application keys, also limited to a bucket, prefix or permission | Stand-in |
| Files | Large files in parallel parts, resuming, checksums, copying on the server, search | Stand-in; published examples for names |
| Attributes | Versions, lifecycle, encryption, private and public buckets, metadata | Stand-in |
| Links | Public links and links that expire | Stand-in |

Not tested: the real service.

## OpenStack Swift

| Area | Supported | Verified with |
| --- | --- | --- |
| Login | Keystone 3 with password or application credential, Keystone 2, version 1, Rackspace API key; several regions | Stand-in |
| Files | Large files as static or dynamic objects, resuming, checksums, copying on the server | Stand-in |
| Attributes | Access lists, metadata, storage policies, versions, quota | Stand-in |
| Links | Temporary links; Rackspace Cloud Files CDN | Published examples; stand-in |

Not tested: a real Swift cluster and the Rackspace service.

## Spectra BlackPearl

| Area | Supported | Verified with |
| --- | --- | --- |
| Transfers | Jobs with several files, waiting for tapes and cache, checksums | Stand-in; examples of the vendor's libraries |
| Buckets | Data policies, versions, position of the copies, bringing files back from tape | Stand-in |

Files cannot be renamed on the server. Not tested: a real BlackPearl gateway.

## Google Drive

| Area | Supported | Verified with |
| --- | --- | --- |
| Files | My Drive, shared drives, files shared with you, shortcuts; continued uploads, copying on the server, trash, search | Stand-in, API description |
| Google documents | As links or exported (docx, xlsx, pptx, pdf) | Stand-in, API description |
| Attributes | Versions, custom properties, dates, checksums, storage space | Stand-in, API description |
| Sharing | Public links | Stand-in, API description |

Not tested: the real service.

## Microsoft OneDrive and SharePoint

| Area | Supported | Verified with |
| --- | --- | --- |
| Accounts | OneDrive for home and business, SharePoint sites and libraries, libraries of Microsoft 365 groups | Stand-in |
| Files | Continued uploads, copying and moving on the server, recycle bin, search | Stand-in |
| Attributes | Versions, dates, storage space, check-out (not for home accounts) | Stand-in |
| Checksums | QuickXorHash | Vectors made with Microsoft's implementation |
| Sharing | Links with password and expiry | Stand-in |

Not tested: the real services, including the cloud of 21Vianet in China.

## Dropbox

| Area | Supported | Verified with |
| --- | --- | --- |
| Files | Personal and team folders, parallel uploads, copying and moving on the server, deleted files, search | Stand-in, API description |
| Attributes | Versions, checksums, storage space, locks | Stand-in, API description; published example of a checksum |
| Sharing | Links with password and expiry, file requests, temporary links | Stand-in, API description |

Not tested: the real service.

## Box

| Area | Supported | Verified with |
| --- | --- | --- |
| Files | Parallel uploads, resuming, copying and moving on the server, trash, search | Stand-in, API description |
| Attributes | Versions, metadata, checksums, storage space, locks | Stand-in, API description |
| Sharing | Shared links | Stand-in, API description |

Not tested: the real service.

## Files.com

| Area | Supported | Verified with |
| --- | --- | --- |
| Login | Password with one-time codes, API key | Stand-in, API description |
| Files | Parallel uploads, resuming, copying and moving on the server, search | Stand-in, API description |
| Attributes | Metadata, dates, checksums, locks | Stand-in, API description |
| Sharing | Links for downloads and uploads | Stand-in, API description |

Not tested: the real service.

## DRACOON

| Area | Supported | Verified with |
| --- | --- | --- |
| Files | Rooms and folders, parallel uploads, resuming, copying and moving on the server, search | Stand-in, API description |
| Encryption | End-to-end encrypted rooms with 2048 and 4096 bit keys | Vectors of the vendor's libraries; stand-in |
| Attributes | Classification, expiry, notes, dates, versions, quota | Stand-in, API description |
| Sharing | Links for downloads and uploads | Stand-in, API description |

Not tested: a real server.

## pCloud

| Area | Supported | Verified with |
| --- | --- | --- |
| Login | Password without sending it, second factor, browser; both regions | Stand-in |
| Files | Uploads in parts, resuming, copying and moving on the server, trash, search | Stand-in |
| Attributes | Versions, dates, checksums, storage space | Stand-in |
| Sharing | Links for downloads and uploads | Stand-in |

Trash and versions depend on what pCloud permits to applications. Not tested: the real service.

## Storegate

| Area | Supported | Verified with |
| --- | --- | --- |
| Files | Uploads in parts, resuming, copying and moving on the server, recycle bin, search | Stand-in |
| Attributes | Versions, locks, storage space | Stand-in |
| Sharing | Links for downloads and uploads | Stand-in |

Storegate publishes no API description that the stand-in could be checked against. Not tested: the real service.

## DeepBox

| Area | Supported | Verified with |
| --- | --- | --- |
| Files | Boxes with inbox, documents and trash; copying and moving on the server; dates | Stand-in, API description |
| Sharing | Links for downloads and uploads | Stand-in, API description |

Uploads cannot be resumed. Not tested: the real service.

## Local disk

| Area | Supported | Verified with |
| --- | --- | --- |
| Files | Resuming, copying, moving, symbolic links, dates, checksums, free space, paths beyond 260 characters | File system of Windows (NTFS) |
| Attributes | Permissions, owner and group on macOS and Linux | Not verified: the tests have not run there yet |

## Cryptomator vaults

Vaults work on top of every protocol.

| Area | Supported | Verified with |
| --- | --- | --- |
| Formats | 6, 7 and 8 (SIV_CTRMAC, SIV_GCM); Unified Vault Format | Vaults written by Cryptomator's own library (cryptofs) |
| New vaults | Formats 7 and 8 | Read back by UploadDuck. **Not verified** with Cryptomator |
| Primitives | AES-SIV, AES-GCM, scrypt, key wrapping | Published vectors |
