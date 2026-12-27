# UploadDuck

[简体中文](README.zh-CN.md)

A file transfer client for Windows, macOS and Linux that looks like a program from the 1990s. It connects to FTP, SFTP, WebDAV and SMB servers, to cloud storage such as Amazon S3, Google Cloud Storage and Azure, and to services such as Google Drive, OneDrive, Dropbox and Box.

> **Early version.** There is no published release yet. The cloud services were tested with stand-ins and not with real accounts; [Protocols](docs/protocols.md) says for each protocol what was tested and how. Keep copies of important files. **[Known limits](docs/known-limits.md) lists what can cost data, what is missing, and what was never tried. Read it first.**

![The browser window: a toolbar with large buttons above the files of a server, with folders opened as a tree, sizes, dates and permissions](docs/images/browser.png)

## Features

- **Browser** with outline and list view, bookmarks, history, quick connect, and search
- **Transfers** that continue after an interruption, use several connections, and can be limited in bandwidth
- **Synchronization** of folders with a preview
- **Editing** of remote files in any application, with an upload after every save
- **Properties**: permissions, access control lists, metadata, versions, storage classes, encryption, lifecycle rules and more, depending on the server
- **Encrypted vaults** in the format of Cryptomator
- **Command line client** `uduck` with the same protocols, bookmarks and settings
- **Bookmarks and connection profiles** in the file formats of Cyberduck; import from FileZilla, WinSCP, PuTTY and others

![The window Transfers: a finished upload of three files, with buttons to resume, reload, stop and remove transfers](docs/images/transfers.png)

## Documentation

| | |
| --- | --- |
| [Installation](docs/installation.md) | Packages, command line client, folders |
| [First connection](docs/getting-started.md) | Connecting, bookmarks, transfers, vaults |
| [Your own OAuth clients](docs/oauth.md) | Needed for Google Drive, OneDrive, Dropbox, Box and other services with a login in the browser |
| [Protocols](docs/protocols.md) | Features of each protocol, and how they were tested |
| [Known limits](docs/known-limits.md) | What can cost data, what is missing, what was never tried |
| [Command line](docs/cli.md) | Commands and options of `uduck` |
| [Building from source](docs/building.md) | Building, testing, making releases |
| [Architecture](docs/architecture.md) | For contributors |

## Quick start from source

With [Node.js](https://nodejs.org/) 24:

```sh
npm ci
npm run dev
```

## Licence

UploadDuck is free software: you may use, change and pass it on under the terms of the [GNU Affero General Public License, version 3](LICENSE) (AGPL-3.0-only). If you distribute it, changed or not, or let others use a changed version over a network, you have to give them the source code under the same licence. It comes with no warranty.

Copyright © 2026 The UploadDuck contributors

The licences of the included packages are in [THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt). Test data from other projects names its origin and licence in the files or beside them.

## Relation to Cyberduck

UploadDuck is an independent program. It is neither affiliated with nor endorsed by iterate GmbH, the makers of Cyberduck, and contains none of its code, icons or connection profiles. Its features and file formats follow the public documentation of Cyberduck. Names of products and services are trademarks of their owners.
