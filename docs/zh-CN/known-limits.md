# 已知限制

[English](../known-limits.md)

本页说明 UploadDuck 不能做什么、哪些行为可能与您的预期不同，以及哪些情况还没有人试过。依据 2026 年 12 月 26 日的源代码编写。

## 可能造成数据丢失的情况

无法替代的文件请保留副本。UploadDuck 是新程序，大多数服务在测试中只是由其他程序模仿，参见[下文](#从未试过)。

### Samba 服务器上的链接

Samba 服务器上的符号链接在所有 SMB 程序看来都是普通文件夹，因为链接由服务器自己解析。**如果您删除包含该链接的文件夹，链接所指向的文件也会被删除。** 在默认设置下，Samba 只解析目标位于同一共享内的链接。

- 在有这类链接的 Samba 服务器上删除文件夹之前，请先在服务器上移除链接，或者改用 SFTP：通过 SFTP，UploadDuck 能识别链接，并且只删除链接本身。
- 这是由协议的工作方式决定的，目前还没有用真实的 Samba 服务器试过。

如果服务器把链接报告为链接（例如 Windows 服务器），则不受影响：UploadDuck 删除链接，不删除其目标。

### 连接中断后出现名称奇怪的文件

许多服务器不能一步替换文件或文件夹。这时 UploadDuck 会先给旧的项目换一个名称，把新的放到原来的位置，最后删除旧的。如果中途失败，它会恢复旧项目的名称。如果连接恰好在此期间中断，旧项目可能仍保留另一个名称，**而原来的名称可能不存在**。

| 协议 | 名称（以 `report.txt` 为例） | 内容 |
| --- | --- | --- |
| SMB，文件夹 | `.uduck-` 加一长串标识符 | 正在被替换的文件夹的旧版本。如果已经开始删除，内容可能不完整。 |
| SMB，文件 | `.uduck-` 加一长串标识符 | 在服务器上复制时未完成的副本，可以删除。 |
| SFTP | `report.txt.1a2b3c4d.tmp` | 旧版本，或者未完成的副本或归档 |
| FTP | `report.txt.mb2k7x1q~` | 旧版本 |
| iRODS | `report.txt.1a2b3c4d` | 旧版本，或者正在移动的项目 |
| OneDrive、SharePoint | `report.txt.1a2b3c4d` | 旧版本 |
| Dropbox | `report.txt.1a2b3c4d` | 旧版本，或者正在更改名称大小写的项目 |
| pCloud，仅文件夹 | `folder.` 加一长串标识符 | 旧版本 |
| Azure | `.` 加一长串标识符 | 已完整上传但还未能放到原位置的文件；使用分层命名空间时，也可能是文件夹的旧版本 |
| WebDAV | `~1a2b3c4d-report.txt` | 正在更改名称大小写的项目 |
| WebDAV | `~1a2b3c4d-uploadduck.tmp` | 四个字节的测试文件，可以删除。 |
| 本地磁盘 | `report.txt.`、一长串标识符和 `.duckpart` | 文件夹的旧版本，或者未完成的文件 |

处理方法：

1. 选择**查看 > 显示隐藏文件**（View > Show Hidden Files）。否则以点开头的名称不会显示。
2. 检查原来的名称是否存在、内容是否正确。
3. 如果不存在或内容不对，把名称奇怪的项目改回原来的名称。
4. 只有在确定不再需要该项目时才删除它。

如果 UploadDuck 当时还能报告，错误消息或日志中会写明该项目的名称。

### 每个文件只保留一个版本的 Spectra BlackPearl

如果存储桶的数据策略只为每个文件保留一个版本，网关会拒绝替换文件。因此 UploadDuck 会在上传新文件**之前**删除旧文件。如果随后上传失败，旧文件已经不在，新文件也不存在；错误消息会说明这一点。请在传输完成之前保留本地文件，或者使用保留多个版本的数据策略。

### 加密保险库

- **服务器做的某些改动不会被发现。** 服务器或控制服务器的人可以把某个加密文件换回较旧的完整版本，或者把两个完整的文件互换。它们各自仍然是有效的文件，所以 UploadDuck 会直接显示，不会警告。所有保险库格式都有这个特性。在格式 6、7 和 8 中，如果文件恰好在 32 KiB 数据块的边界处被截断，也不会被发现。内容的其他损坏则会被发现。
- **两个程序在同一时刻创建同一个文件夹。** 在 Amazon S3 等对象存储上，其中一个程序刚上传的文件在极少数情况下可能变得不可见，尽管上传已报告成功。文件没有被删除：加密的文件仍在服务器上，但没有文件夹指向它。请重新上传该文件。如果保险库是格式 8，并且您的磁盘上有它的副本，Cryptomator 的健康检查可以找到这个文件，修复功能会把它放入 `LOST+FOUND` 文件夹。这种情况只在模拟中出现过，从未在真实服务器上出现；修复是用 Cryptomator 的程序库试过的，没有用其应用程序试过。
- **忘记的密码无法恢复。**

## 缺少或不同的功能

### 登录

| 主题 | 状态 |
| --- | --- |
| 智能卡（PKCS#11） | 不支持。对于 SFTP，如果 SSH 代理程序（agent）能提供卡中的密钥，也许可以使用；这一点没有用真实的卡试过。卡中的客户端证书无法使用。 |
| 操作系统的证书 | 不能选择 Windows 证书存储或 macOS 钥匙串中的客户端证书。请把证书连同密钥导出为 PKCS#12 文件（`.p12`、`.pfx`）。系统信任的证书颁发机构会被接受。 |
| FIDO2 安全密钥 | 只能通过持有该密钥的 SSH 代理程序使用（`ssh-add`）。 |
| 使用 Windows 会话登录 | 代理服务器、WebDAV 和 SMB 都不支持。请输入用户名和密码。 |
| Kerberos | 仅用于 SFTP、WebDAV 和代理服务器，而且只能使用[票据文件](protocols.md#kerberos)。不会使用 Windows 域登录的票据和由 macOS 管理的票据。 |
| SMB 的 Kerberos 登录 | 不支持。不允许 NTLM 的服务器无法使用。 |
| CTERA Portal | 不支持单点登录。 |
| 云服务 | 许多服务需要[您自己的客户端 ID](oauth.md)。Cyberduck 自带客户端 ID。 |

### 服务

- **GMX、WEB.DE 和 mail.com：** 只能访问文件，不能使用这些服务的共享、回收站和版本。
- **CTERA Portal：** 不显示文件的权限。
- **CloudFront：** 在中国和 AWS 欧洲主权云中不能打开访问日志，因为 AWS 的文档没有说明那里的日志存储桶应如何命名。在中国新建分发很可能会失败，因为它使用缓存策略，而那里不提供缓存策略。这一点没有试过。
- **通过未加密的令牌服务登录：** 选项 `s3.sts.endpoint`、`s3.kms.endpoint` 以及其他 `s3.….endpoint` 选项中的地址必须以 `https://` 开头，只有您自己电脑上的服务器例外。因此，对于只提供 `http://` 的服务器（例如 MinIO），不能使用角色或 OpenID Connect 登录，但可以使用访问密钥。请在服务器上设置证书。
- **SharePoint：** 只有打开选项 `sharepoint.groups.enable` 之后才会出现 *Groups* 文件夹。
- **连接配置文件：** 没有在线列表，只有附带的配置文件和您自己安装的文件。可以在选项 `profiles.registry.url` 中填写列表的地址。配置文件中的图标会被忽略。
- **保险库：** 重命名或移动保险库时，它保持加密。Cyberduck 则会以解密的形式存储其中的文件。

### Windows 与 macOS

- **把文件拖到其他程序**需要按住 `Alt` 键，文件会先下载。
- **从 PuTTY 和 WinSCP 导入**时用 Windows PowerShell 读取注册表。如果 PowerShell 被禁止，只能导入 `WinSCP.ini`。
- **Windows PowerShell 5.1** 会改变 `uduck` 参数中的引号，参见[命令行](cli.md#地址)。
- **Windows 上的终端：** 可用 `ssh.exe` 或 PuTTY，不能使用适用于 Linux 的 Windows 子系统。
- **macOS：** 窗口没有标签页，“服务”菜单中没有条目，标题栏中没有可拖动的图标，也不能用“聚焦”搜索。

### 安装

没有自动更新，因为还没有设置更新服务器。没有 MSI 安装包，没有 Homebrew、Chocolatey、apt 或 yum 软件包，没有 Docker 映像，也没有 GitHub Action。

## 从未试过

- **真实帐户。** 还没有人用 UploadDuck 连接过以下任何服务：Amazon S3 和所有其他 S3 服务商、CloudFront、KeyCDN、Google Drive、Google Cloud Storage、OneDrive、SharePoint、Azure、Dropbox、Box、Backblaze B2、Rackspace、Files.com、DRACOON、pCloud、Storegate、DeepBox、CTERA Portal、GMX、WEB.DE、mail.com 和 freenet。Spectra BlackPearl 也是如此。[协议](protocols.md)一页说明了测试时用什么代替它们。
- **macOS 和 Linux。** 所有开发和测试都在使用 x64 处理器的 Windows 11 上进行。
- **安装程序。** 在 Windows 上从文件夹启动过打包好的应用程序。在任何系统上都没有实际安装过任何安装包。
- **GitHub 工作流。** 没有一个运行过，参见[构建](building.md#用-github-actions-发布)。
- **签名。** 没有任何安装包用证书签名过，也没有经过 Apple 公证。
