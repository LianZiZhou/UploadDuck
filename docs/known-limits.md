# Known limits

[简体中文](zh-CN/known-limits.md)

What UploadDuck cannot do, does differently than you may expect, or what nobody has tried. State of the source code of 26 December 2026.

## What can cost data

Keep a copy of files that you cannot replace. UploadDuck is new, and most services were only imitated in the tests, see [below](#never-tried).

### Interrupted transfers

> **Did you use a build from before 26 December 2026, 11:00?** Up to then, an SFTP upload that was interrupted and then continued could end as a damaged file, with wrong data in the middle, although UploadDuck reported it as complete. This is corrected. If you continued SFTP uploads with such a build, upload these files again. **You cannot recognise a damaged file by its size or date**, both look right. Only the contents show it: compare checksums, for example with `sha256sum` on the server, or download the file and compare it with the original. Uploads that ran through in one go are not affected.

**On servers such as FTP, SFTP, SMB and WebDAV, an upload can replace the old file from the first byte.** It is normally written under its final name. If it is interrupted, an incomplete file lies there and the old one is gone.

| Transfer | What an interruption leaves |
| --- | --- |
| Upload to such a server | An incomplete file under the final name |
| Upload with a temporary name (see below) | `report.txt-` and a long identifier. The old file stays until the new one is complete. |
| Synchronization with FTP, SFTP, WebDAV, SMB and the local disk | `report.txt-`, a long identifier and `.duckpart`. The old file stays, unless the server does not allow renaming. The same applies to append and page blobs on Azure, and to iRODS before version 4.2.9. |
| Synchronization with iRODS 4.2.9 or later | An incomplete file under the final name. The old one is gone, but the server marks the new one as incomplete, so that nobody takes it for a finished file. |
| Upload to Azure as block blob, the default | The old file stays until the new one is complete. |
| Upload in parts, for example to Amazon S3 | No visible file and the old one unchanged, but the parts are stored and **may cost money** |
| Download | `report.txt.duckpart` and `report.txt.duckpart.json`. The file under the final name is never incomplete. |

What to do:

- Continue the transfer in the window **Transfers**, or upload the file again.
- Turn on **Edit > Preferences > Transfers > Upload with temporary filename** if other people or programs read the files while you upload them, or if the old file must not be lost.
- Do not write to the same file with the application and with `uduck` at the same time. Only the transfers of one program wait for each other.
- When you remove a transfer from the list, UploadDuck deletes its temporary files and parts from the server. It tries this for up to a minute and does not ask for a password. If it does not succeed, they stay.
- **An upload, or a copy on the server, that is canceled at the very end or while the application quits can leave unfinished parts on Amazon S3 and Backblaze B2, which may cost money.** Choose **View > Show Hidden Files**: UploadDuck then shows them as grayed out files, and you can delete them. A lifecycle rule of the bucket that cancels incomplete uploads removes them automatically.
- **Google Cloud Storage** also keeps the parts of unfinished uploads without a time limit and [charges for their storage](https://docs.cloud.google.com/storage/docs/multipart-uploads). UploadDuck cannot show them there. Give the bucket a [lifecycle rule](https://docs.cloud.google.com/storage/docs/lifecycle) with the action `AbortIncompleteMultipartUpload` and the condition `age`, for example in the Google Cloud console.

**A continued file can be wrong in rare cases.** Before it continues a file, UploadDuck compares the first and the last 64 KB of the existing part with the source. If they differ or cannot be read, it starts from the beginning. Servers for SFTP and SMB may store data in any order, so UploadDuck does not trust the last 4 MB (SFTP) or 8 MB (SMB) before the interruption and sends them again. It does not notice a difference that lies only in the middle of the older part, for example if the source was changed there, or if another program had begun the file. With the action *Resume*, files of the same size are skipped, unless a checksum shows that they differ. If in doubt, choose *Overwrite*.

**What a synchronization and an upload with a temporary name do not keep.** The new file takes the place of the old one by renaming. UploadDuck sets permissions, owner and group again if the server allows it. Some properties of the old file are lost: custom properties on WebDAV, an access control list of its own on SMB and on a local Windows disk (the file gets the list of its folder), and extended attributes and access control lists on SFTP. If they matter, upload these files with *Overwrite* and without a temporary name instead. This writes into the existing file, but an interruption then leaves it incomplete.

**Previous versions in `.duckversions`.** This concerns you only if you have switched on *Keep previous versions of edited files* in the preferences, which is off by default. If the connection breaks and the server carries out the renaming late, the new file can end up in the folder `.duckversions` instead of its place. It is not lost: choose **View > Show Hidden Files** and move it back from there.

**Power failure of an SMB server.** The server confirms data before they are on its disk, and UploadDuck does not ask it to write them there during an upload, except for files that UploadDuck has locked. After a power failure or crash of the server, data of a finished upload can therefore be missing. Upload the files again that you uploaded shortly before.

### Links on Samba servers

A symbolic link on a Samba server looks like an ordinary folder to every SMB program, because the server follows the link itself. **If you delete the folder that contains the link, the files that the link points to are deleted as well.** With its default settings Samba only follows links whose target is inside the same share.

- Before you delete folders on a Samba server that has such links, remove the links on the server itself, or use SFTP: there UploadDuck sees the link and deletes only the link.
- This follows from how the protocol works. It has not been tried with a real Samba server yet.

Links that the server reports as links, such as those of Windows servers, are not affected: UploadDuck deletes the link and not its target.

### Files with strange names after a lost connection

Many servers cannot replace a file or folder in one step. UploadDuck then gives the old one another name, puts the new one in its place, and deletes the old one at the end. If this fails halfway, it gives the old one its name back. If the connection is lost in between, the old one can stay under the other name, **and the original name may be missing**.

| Protocol | Name, for `report.txt` | What it is |
| --- | --- | --- |
| SMB, folder | `.uduck-` and a long identifier | The previous version of a folder that was being replaced. It can be incomplete if it was already being deleted. |
| SMB, file | `.uduck-` and a long identifier | An unfinished copy made on the server. It can be deleted. |
| SFTP | `report.txt.1a2b3c4d.tmp` | The previous version, or an unfinished copy or archive |
| FTP | `report.txt.mb2k7x1q~` | The previous version |
| iRODS | `report.txt.1a2b3c4d` | The previous version, or the item that was being moved |
| OneDrive, SharePoint | `report.txt.1a2b3c4d` | The previous version |
| Dropbox | `report.txt.1a2b3c4d` | The previous version, or the item whose name was being changed between upper and lower case |
| pCloud, folders only | `folder.` and a long identifier | The previous version |
| Azure | `.` and a long identifier | A complete upload that could not take its place yet, or, with a hierarchical namespace, the previous version of a folder |
| WebDAV | `~1a2b3c4d-report.txt` | The item whose name was being changed between upper and lower case |
| WebDAV | `~1a2b3c4d-uploadduck.tmp` | A test file of four bytes. It can be deleted. |
| Local disk | `report.txt.`, a long identifier and `.duckpart` | The previous version of a folder, or an unfinished file |

What to do:

1. Choose **View > Show Hidden Files**. Names that begin with a dot are hidden otherwise.
2. Look whether the original name exists and has the right contents.
3. If it is missing or wrong, rename the entry with the strange name back.
4. Delete the entry only when you are sure that you do not need it.

If UploadDuck could still tell, the error message or the log names the entry.

### Spectra BlackPearl with one version per file

If the data policy of a bucket keeps only one version of a file, the gateway refuses to replace a file. UploadDuck therefore deletes the old file **before** it uploads the new one. If the upload then fails, the old file is gone and the new one is not there; the error message says so. Keep the local file until the transfer is complete, or use a data policy that keeps several versions.

### Encrypted vaults

- **Some changes made by the server are not noticed.** The server, or somebody who controls it, can put an older complete version of an encrypted file back, or exchange two complete files. UploadDuck shows them without a warning, because each of them is a valid file. This is a property of all vault formats. In the formats 6, 7 and 8 a file that was cut off exactly at the border of a 32 KiB block is not noticed either. Other damage to the contents is noticed.
- **Two programs create the same folder at the same moment.** On object stores such as Amazon S3, a file that one of them has just uploaded can become invisible in very rare cases, although the upload was reported as successful. Nothing is deleted: the encrypted file is still on the server, but no folder leads to it. Upload the file again. If the vault has format 8 and you have a copy of it on your disk, the health check of Cryptomator can find the file; its repair puts it into the folder `LOST+FOUND`. This was seen in a simulation, never on a real server, and the repair was tried with the library of Cryptomator, not with the application.
- **Interrupted connections.** If the connection breaks and the server still carries out the last request some time later, an emptied entry can remain in a vault. The browser then reports *1 item could not be read* for the folder. Nothing is lost, but the folder cannot be copied or moved out of the vault while the entry is there. If you know its former name, uploading any file with that name and deleting it again should remove the entry. In very rare cases, a removal that the server carries out more than three seconds late can delete a file with a long name that was uploaded to the same place in the meantime. Upload this file again.
- **Links into a vault.** UploadDuck protects the key files of a vault and its folder `d`, which holds the encrypted files, as long as the [detection of vaults](cli.md#commands) is switched on. It does not recognise a symbolic link on the server that leads directly to the folder `d`. **Files that you upload through such a link are stored unencrypted.**
- **Short names on Windows servers.** A key file that is addressed by its short DOS name, such as `MASTER~1.CRY`, is not recognised and can be deleted. Without it the vault cannot be opened.
- **Vaults inside of vaults.** An outer and an inner vault cannot be unlocked at the same time.
- **There is no way to recover a forgotten passphrase.**

## Missing or different

### Login

| Topic | State |
| --- | --- |
| Smartcards (PKCS#11) | Not supported. For SFTP, a card may work through an SSH agent that offers its keys; this was not tried with a real card. There is no way for client certificates on a card. |
| Certificates of the operating system | Client certificates in the Windows certificate store or the macOS Keychain cannot be chosen. Export the certificate with its key to a PKCS#12 file (`.p12`, `.pfx`). Certificate authorities that the system trusts are accepted. |
| FIDO2 security keys | Only through an SSH agent that holds the key (`ssh-add`). |
| Login with the Windows session | Not supported for proxies, WebDAV and SMB. Enter user name and password. |
| Kerberos | For SFTP, WebDAV and proxies, and only with [ticket files](protocols.md#kerberos). Tickets of a Windows domain login and those that macOS manages are not used. |
| SMB with Kerberos | Not supported. Servers that do not allow NTLM cannot be used. |
| CTERA Portal | No single sign-on. |
| Cloud services | Many need [a client ID of your own](oauth.md). Cyberduck brings its own along. |

### Services

- **GMX, WEB.DE and mail.com:** files only. Shares, trash and versions of these services are not available.
- **CTERA Portal:** the permissions of files are not shown.
- **CloudFront:** access logs cannot be switched on in China and in the AWS European Sovereign Cloud, because the documentation of AWS does not say how the bucket for the logs has to be named there. Creating a new distribution in China will probably fail, because it uses a cache policy, which is not available there. This was not tried.
- **Logins through a token service without encryption:** the addresses in the options `s3.sts.endpoint`, `s3.kms.endpoint` and the other `s3.….endpoint` options must begin with `https://`, except for servers on your own computer. Logins with a role or with OpenID Connect therefore do not work with a server, for example MinIO, that only offers `http://`. Access keys do work there. Set up a certificate on the server.
- **SharePoint:** the folder *Groups* appears only after you have switched on the option `sharepoint.groups.enable`.
- **Connection profiles:** there is no online list, only the included profiles and files that you install. You can enter the address of a list in the option `profiles.registry.url`. Icons in profiles are ignored.
- **Default permissions for uploads** never change access control lists. For Amazon S3 and Google Cloud Storage, use the options `s3.default.acl` and `googlestorage.acl.default`.
- **Vaults:** a vault that you rename or move stays encrypted. Cyberduck stores its files decrypted.

### Windows and macOS

- **Dragging files to other programs** needs the `Alt` key. The files are downloaded first.
- **Import from PuTTY and WinSCP** reads the registry with Windows PowerShell. Where PowerShell is blocked, only `WinSCP.ini` can be imported.
- **Windows PowerShell 5.1** changes quotation marks in the arguments of `uduck`; see [Command line](cli.md#addresses).
- **Terminal on Windows:** `ssh.exe` or PuTTY, not the Windows Subsystem for Linux.
- **macOS:** no tabs in windows, no entry in the menu *Services*, no icon in the title bar for dragging, and no search with Spotlight.

### Installation

[Updates](installation.md#updates) were tested with a stand-in for GitHub up to the point where a new version is found; none was ever installed that way. The portable version, the archives and the unsigned application for macOS cannot update themselves. There is no MSI package and no package for Homebrew, Chocolatey, apt or yum, no Docker image and no GitHub Action.

## Never tried

- **Real accounts.** Nobody has connected to one of these services with UploadDuck: Amazon S3 and all other S3 providers, CloudFront, KeyCDN, Google Drive, Google Cloud Storage, OneDrive, SharePoint, Azure, Dropbox, Box, Backblaze B2, Rackspace, Files.com, DRACOON, pCloud, Storegate, DeepBox, CTERA Portal, GMX, WEB.DE, mail.com and freenet. The same goes for a Spectra BlackPearl. [Protocols](protocols.md) says what they were replaced with.
- **macOS and Linux.** All development and all tests took place on Windows 11 with an x64 processor.
- **Installers.** On Windows the packed application was started from its folder. No installer or package was ever installed, on any system.
- **GitHub workflows.** None of them has run; see [Building](building.md#releases-with-github-actions).
- **Signing.** No package was signed with a certificate or notarised by Apple.
