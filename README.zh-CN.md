# UploadDuck

[English](README.md)

一款适用于 Windows、macOS 和 Linux 的文件传输客户端，外观如同 20 世纪 90 年代的程序。它可以连接 FTP、SFTP、WebDAV 和 SMB 服务器，Amazon S3、Google Cloud Storage、Azure 等云存储，以及 Google Drive、OneDrive、Dropbox、Box 等服务。

> **早期版本。** 目前还没有正式发布的版本。云服务是用替代服务器测试的，没有使用真实帐户；[协议](docs/zh-CN/protocols.md)一页说明了每个协议测试了什么、如何测试。重要文件请保留副本。**[已知限制](docs/zh-CN/known-limits.md)列出了可能造成数据丢失的情况、缺少的功能和从未试过的内容，请先阅读。**

![浏览器窗口：上方是带大按钮的工具栏，下方以树状结构显示服务器上的文件，以及大小、日期和权限](docs/images/browser.png)

## 功能

- **浏览器**：大纲视图和列表视图、书签、历史记录、快速连接和搜索
- **传输**：中断后可以继续，可以使用多个连接，也可以限制带宽
- **同步**文件夹，并可事先预览
- **编辑**：用任意应用编辑远程文件，每次保存后自动上传
- **属性**：权限、访问控制列表、元数据、版本、存储类别、加密、生命周期规则等，取决于服务器
- **加密保险库**：采用 Cryptomator 的格式
- **命令行客户端** `uduck`：使用相同的协议、书签和设置
- **书签和连接配置文件**采用 Cyberduck 的文件格式；可从 FileZilla、WinSCP、PuTTY 等程序导入

![“传输”窗口：一个已完成的上传任务，包含三个文件，上方有继续、重新加载、停止和移除传输的按钮](docs/images/transfers.png)

## 文档

| | |
| --- | --- |
| [安装](docs/zh-CN/installation.md) | 安装包、命令行客户端、文件夹 |
| [第一次连接](docs/zh-CN/getting-started.md) | 连接、书签、传输、保险库 |
| [使用自己的 OAuth 客户端](docs/zh-CN/oauth.md) | Google Drive、OneDrive、Dropbox、Box 等需要在浏览器中登录的服务所必需 |
| [协议](docs/zh-CN/protocols.md) | 每个协议的功能及测试方式 |
| [已知限制](docs/zh-CN/known-limits.md) | 可能造成数据丢失的情况、缺少的功能、从未试过的内容 |
| [命令行](docs/zh-CN/cli.md) | `uduck` 的命令和选项 |
| [从源代码构建](docs/zh-CN/building.md) | 构建、测试、发布 |
| [架构](docs/zh-CN/architecture.md) | 面向贡献者 |

## 从源代码快速开始

需要 [Node.js](https://nodejs.org/) 24：

```sh
npm ci
npm run dev
```

## 许可证

UploadDuck 是自由软件：您可以按照 [GNU Affero 通用公共许可证第 3 版](LICENSE)（AGPL-3.0-only）的条款使用、修改和分发它。无论是否修改过，只要您分发它，或者让他人通过网络使用您修改过的版本，就必须以同样的许可证向他们提供源代码。本软件不提供任何担保。

Copyright © 2026 The UploadDuck contributors

所含软件包的许可证见 [THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt)。来自其他项目的测试数据，在文件中或文件旁注明了出处和许可证。

## 与 Cyberduck 的关系

UploadDuck 是独立的程序，与 Cyberduck 的开发者 iterate GmbH 没有关联，也未得到其认可，并且不包含 Cyberduck 的代码、图标或连接配置文件。它的功能和文件格式依据 Cyberduck 的公开文档。产品和服务的名称是其所有者的商标。
